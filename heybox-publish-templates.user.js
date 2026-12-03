// ==UserScript==
// @name         小黑盒发布模板助手
// @namespace    https://github.com/KaRuichin/heybox-publish-templates
// @version      2.4.0
// @description  为小黑盒创作发布页注入模板面板，一键填充。支持图文（已完成）/文章（预留）/视频（预留）
// @author       you
// @match        https://www.xiaoheihe.cn/*
// @match        https://xiaoheihe.cn/*
// @grant        GM_setValue
// @grant        GM_getValue
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    /* =======================================================================
     *  通用工具函数（与页面类型无关，可被各适配器复用）
     * ===================================================================== */
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // 轮询直到 fn 返回真值或超时（搜索结果等异步内容用固定等待不可靠）
    async function waitFor(fn, timeout = 5000, interval = 200) {
        const end = Date.now() + timeout;
        while (Date.now() < end) {
            const v = fn();
            if (v) return v;
            await sleep(interval);
        }
        return null;
    }

    // 填充 ProseMirror 编辑器（标题 / 正文）
    function setEditor(el, text) {
        if (!el) return false;
        el.focus();
        const sel = window.getSelection();
        sel.selectAllChildren(el);
        document.execCommand('delete');
        if (text) document.execCommand('insertText', false, text); // \n 自动分段
        return true;
    }

    // 填充原生 input（触发框架响应）
    function setNativeInput(input, val) {
        if (!input) return false;
        const proto =
            input.tagName === 'TEXTAREA'
                ? window.HTMLTextAreaElement.prototype
                : window.HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, val);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
    }

    // 通过 label 文本找到发布设置里的表单行
    function rowByLabel(label) {
        const el = [...document.querySelectorAll('.creator-editor__form-label')].find(
            (e) => e.textContent.trim() === label
        );
        return el ? el.closest('.creator-editor__form-item') : null;
    }

    // 单值下拉选择
    async function selectOption(label, optionText) {
        if (!optionText) return true;
        const row = rowByLabel(label);
        if (!row) return false;
        const active = row.querySelector('.selector__active');
        if (active && active.textContent.trim() === optionText) return true;
        row.querySelector('.selector__box').click();
        await sleep(180);
        const item = [...row.querySelectorAll('.selector__pull-list-item')].find(
            (i) => i.textContent.trim() === optionText
        );
        if (!item) {
            row.querySelector('.selector__box').click();
            return false;
        }
        item.click();
        await sleep(180);
        return true;
    }

    // 多值下拉选择（其他声明）
    async function selectMulti(label, options) {
        if (!options || !options.length) return;
        const row = rowByLabel(label);
        if (!row) return;
        for (const opt of options) {
            row.querySelector('.selector__box').click();
            await sleep(180);
            const item = [...row.querySelectorAll('.selector__pull-list-item')].find(
                (i) => i.textContent.trim() === opt
            );
            if (item) item.click();
            await sleep(180);
        }
        document.body.click();
        await sleep(120);
    }

    // 关联社区 / 关联话题弹窗的选择器（两个弹窗的列表项类名不同）
    const RELATION_KINDS = {
        community: {
            btnText: '添加社区',
            itemSel: '.editor-model__topic-list-item',
            titleSel: '.topic-list-item__title',
        },
        hashtag: {
            btnText: '添加话题',
            itemSel: '.editor-model__hashtag-list-item',
            titleSel: '.hashtag-list-item__title',
        },
    };

    // 关联社区 / 关联话题：打开弹窗→搜索→点匹配项
    async function addRelation(kind, names) {
        if (!names || !names.length) return;
        const { btnText, itemSel, titleSel } = RELATION_KINDS[kind];
        for (const name of names) {
            const btn = [...document.querySelectorAll('.editor__add-btn')].find(
                (b) => b.textContent.trim() === btnText
            );
            if (!btn) return;
            btn.click();
            const input = await waitFor(
                () => document.querySelector('.editor__search-input--input'), 3000, 150
            );
            if (!input) continue;
            setNativeInput(input, name);
            // 等待搜索结果中出现精确匹配项（搜索有防抖+网络延迟）；超时则退回第一项
            const match =
                (await waitFor(() =>
                    [...document.querySelectorAll(itemSel)].find(
                        (i) => i.querySelector(titleSel)?.textContent.trim() === name
                    )
                )) || document.querySelector(itemSel);
            if (match) {
                match.click();
                await sleep(400);
            } else {
                document.querySelector('.editor__model-frame--close')?.click();
                await sleep(200);
            }
        }
    }

    /* =======================================================================
     *  从官方弹窗中拾取社区/话题名称（写入模板字段，不修改当前草稿）
     *  原理：打开小黑盒自带的选择弹窗，在捕获阶段拦截列表项点击，
     *  读取名称写入面板输入框，并阻止事件传给页面（避免真正添加）。
     * ===================================================================== */
    let activePicker = null;

    function stopPick() {
        if (!activePicker) return;
        document.removeEventListener('click', activePicker.onClick, true);
        clearInterval(activePicker.watch);
        activePicker.btn.textContent = activePicker.btnLabel;
        document.querySelector('.editor__model-frame--close')?.click();
        activePicker = null;
    }

    function startPick(kind, inputEl, max, pickBtn) {
        if (activePicker) { stopPick(); return; }
        const { btnText, itemSel, titleSel } = RELATION_KINDS[kind];
        const addBtn = [...document.querySelectorAll('.editor__add-btn')].find(
            (b) => b.textContent.trim() === btnText
        );
        if (!addBtn) {
            alert(`未找到「${btnText}」按钮，可能页面上该项已达上限`);
            return;
        }
        addBtn.click();

        const onClick = (ev) => {
            const item = ev.target.closest(itemSel);
            if (!item) return;
            // 拦截点击：只取名称写入模板，不让页面真正添加到草稿
            ev.preventDefault();
            ev.stopImmediatePropagation();
            const name = item.querySelector(titleSel)?.textContent.trim();
            if (!name) return;
            const cur = inputEl.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
            if (cur.includes(name)) return;
            if (cur.length >= max) {
                alert(`最多选择 ${max} 个`);
                return;
            }
            cur.push(name);
            inputEl.value = cur.join(',');
        };
        document.addEventListener('click', onClick, true);
        // 用户关闭弹窗（点 ×）即结束拾取
        const watch = setInterval(() => {
            if (!document.querySelector('.editor__model-frame')) stopPick();
        }, 300);
        activePicker = { onClick, watch, btn: pickBtn, btnLabel: pickBtn.textContent };
        pickBtn.textContent = '选完点×';
    }

    /* =======================================================================
     *  适配器：每种发布类型定义 fields（面板字段）与 apply（填充逻辑）
     * ===================================================================== */

    const OTHER_OPTS = ['包含AI辅助创作', '包含剧透', '虚构演绎，仅供娱乐'];

    /* ---------- 图文适配器（已完整实现） ---------- */
    const imageTextAdapter = {
        label: '图文',
        // 面板中要渲染的字段（供 UI 构建），保持声明式便于文章/视频复用
        fields: [
            { key: 'title', type: 'text', label: '标题', attr: 'maxlength="30"', ph: '填写标题（≤30字）' },
            { key: 'body', type: 'textarea', label: '正文（换行=分段）', ph: '正文文案' },
            { key: 'communities', type: 'text', label: '关联社区（逗号分隔，≤2）', ph: '如：碧蓝档案,盒友杂谈', pick: 'community', max: 2 },
            { key: 'topics', type: 'text', label: '关联话题（逗号分隔，≤5）', ph: '话题名，逗号分隔', pick: 'hashtag', max: 5 },
            { key: 'contentDecl', type: 'select', label: '内容声明', opts: ['', '原创', '转载'], optLabels: ['不设置', '原创', '转载'] },
            // 转载专属
            { key: 'reprintSource', type: 'select', label: '转载来源', opts: ['站外', '站内'], group: 'reprint' },
            { key: 'reprintInfo', type: 'text', label: '转载信息（媒体名称）', ph: '请输入转载媒体名称', group: 'reprint' },
            { key: 'reprintStatement', type: 'select', label: '转载声明', opts: ['未选择', '已授权', '未授权'], group: 'reprint' },
            // 原创专属
            { key: 'reprintPermission', type: 'select', label: '转载权限', opts: ['未选择', '未经授权禁止转载或摘编', '转载请注明作者及出处'], group: 'original' },
            { key: 'otherDecl', type: 'checkbox', label: '其他声明', opts: OTHER_OPTS },
        ],

        async apply(t) {
            setEditor(document.querySelector('.editor-title__container .ProseMirror'), t.title || '');
            setEditor(document.querySelector('.image-text__edit-content .ProseMirror'), t.body || '');

            if (t.contentDecl) {
                await selectOption('内容声明', t.contentDecl);
                await sleep(200);
            }
            if (t.contentDecl === '转载') {
                await selectOption('转载来源', t.reprintSource);
                const mediaInput = document.querySelector('.declaration__input input');
                if (mediaInput && t.reprintInfo) setNativeInput(mediaInput, t.reprintInfo);
                await selectOption('转载声明', t.reprintStatement);
            } else if (t.contentDecl === '原创') {
                await selectOption('转载权限', t.reprintPermission);
            }
            await selectMulti('其他声明', t.otherDecl);
            await addRelation('community', t.communities);
            await addRelation('hashtag', t.topics);
        },

        // 读取当前编辑页内容 → 模板对象（“读取页面”按钮用）
        read() {
            const t = {};
            t.title = document.querySelector('.editor-title__container .ProseMirror')?.textContent.trim() || '';
            const body = document.querySelector('.image-text__edit-content .ProseMirror');
            t.body = body ? [...body.querySelectorAll('p')].map((p) => p.textContent).join('\n').trim() : '';
            t.communities = [...document.querySelectorAll('.editor__topic-item .topic-item__text')].map((e) => e.textContent.trim());
            t.topics = [...document.querySelectorAll('.editor__hashtag-item .hashtag-item__text')].map((e) => e.textContent.trim());

            const activeOf = (label) =>
                rowByLabel(label)?.querySelector('.selector__active')?.textContent.trim() || '';
            const decl = activeOf('内容声明');
            t.contentDecl = ['原创', '转载'].includes(decl) ? decl : '';
            if (t.contentDecl === '转载') {
                t.reprintSource = activeOf('转载来源') || '站外';
                t.reprintInfo = document.querySelector('.declaration__input input')?.value || '';
                t.reprintStatement = activeOf('转载声明') || '未选择';
            } else if (t.contentDecl === '原创') {
                t.reprintPermission = activeOf('转载权限') || '未选择';
            }
            // 页面上“其他声明”实为单选，读到有效值就放入数组
            const other = activeOf('其他声明');
            t.otherDecl = OTHER_OPTS.includes(other) ? [other] : [];
            return t;
        },
    };

    /* ---------- 文章适配器（预留，TODO） ---------- */
    const articleAdapter = {
        label: '文章',
        fields: [],          // TODO: 参照 imageTextAdapter.fields 填写文章字段
        apply: null,         // TODO: 参照 imageTextAdapter.apply 实现文章填充
    };

    /* ---------- 视频适配器（预留，TODO） ---------- */
    const videoAdapter = {
        label: '视频',
        fields: [],          // TODO: 视频字段（视频文件需手动上传，模板只填标题/正文/声明等）
        apply: null,         // TODO
    };

    /* =======================================================================
     *  页面类型判断（小黑盒是 SPA，站内跳转不重新加载页面，需按当前 URL 实时判断）
     * ===================================================================== */
    const ADAPTERS = {
        image_text: imageTextAdapter,
        article: articleAdapter,
        video: videoAdapter,
    };

    // 从当前 URL 判断发布类型；非发布页返回 null
    function detectPageType() {
        const m = location.pathname.match(/\/creator\/editor\/draft\/(image_text|article|video)(\/|$)/);
        return m ? m[1] : null;
    }

    /* =======================================================================
     *  存储（模板按发布类型分开保存，互不干扰）
     *  Tampermonkey 重新安装脚本时会清空 GM 存储，因此同时镜像一份到
     *  站点 localStorage；GM 存储为空而镜像存在时自动恢复。
     * ===================================================================== */
    const storageKey = (type) => `heybox_templates_${type}_v1`;
    const loadTpls = (type) => {
        const key = storageKey(type);
        let raw = GM_getValue(key, '');
        if (!raw) {
            try { raw = localStorage.getItem(key) || ''; } catch (e) { /* 忽略 */ }
            if (raw) GM_setValue(key, raw); // 脚本重装后从镜像恢复
        }
        try { return JSON.parse(raw || '[]'); }
        catch (e) { return []; }
    };
    const saveTpls = (type, arr) => {
        const key = storageKey(type);
        const raw = JSON.stringify(arr);
        GM_setValue(key, raw);
        try { localStorage.setItem(key, raw); } catch (e) { /* 忽略 */ }
    };

    /* =======================================================================
     *  面板 UI（根据 adapter.fields 动态生成，文章/视频将来自动复用）
     * ===================================================================== */
    const themeKey = 'heybox_templates_theme';
    const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
    const panelIcons = {
        templates: '<rect x="7" y="7" width="13" height="13" rx="2"/><path d="M16 4H6a2 2 0 0 0-2 2v10m6-5h7m-7 4h5"/>',
        auto: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M12 17v4m-4 0h8"/>',
        light: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>',
        dark: '<path d="M20.5 14.1A8.5 8.5 0 0 1 9.9 3.5a8.7 8.7 0 1 0 10.6 10.6Z"/>',
        close: '<path d="m6 6 12 12M18 6 6 18"/>',
        delete: '<path d="M3 6h18m-11 4v7m4-7v7M6 6l1 14h10l1-14M9 6V3h6v3"/>',
        fill: '<path d="M3 12h12m-4-4 4 4-4 4m5-12h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/>',
        save: '<path d="M4 4h13l3 3v13H4zM8 4v5h8V4M8 20v-6h8v6"/>',
        read: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 8h18m-14 4h10M7 16h6"/>',
        export: '<path d="M12 3v12m-4-4 4 4 4-4M4 15v5h16v-5"/>',
    };
    const panelIcon = (name) => `<svg class="hb-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${panelIcons[name]}</svg>`;

    function applyPanelTheme(root, preference) {
        root.dataset.theme = preference === 'auto' ? (systemTheme.matches ? 'dark' : 'light') : preference;
    }

    systemTheme.addEventListener('change', () => {
        const root = document.getElementById('hb-tpl-ui');
        if (root?.querySelector('#hb-tpl-theme')?.value === 'auto') applyPanelTheme(root, 'auto');
    });

    function buildPanel(pageType, adapter) {
        if (document.getElementById('hb-tpl-ui')) return;

        if (!document.getElementById('hb-tpl-style')) {
            const style = document.createElement('style');
            style.id = 'hb-tpl-style';
            style.textContent = `
      #hb-tpl-ui {
        color-scheme: light;
        --hb-surface: #fff;
        --hb-inset: #f6f8fc;
        --hb-text: #182338;
        --hb-muted: #526179;
        --hb-line: #d5deeb;
        --hb-control-line: #8292ab;
        --hb-accent: #254fc0;
        --hb-accent-text: #fff;
        --hb-hover: #e9effb;
        --hb-primary-hover: #1e409e;
        --hb-danger: #aa253e;
        --hb-shadow: 0 12px 36px #18233829;
        --hb-edge: 16px;
        --hb-toggle-bottom: 96px;
        --hb-panel-bottom: calc(var(--hb-toggle-bottom) + 48px);
        --hb-padding: 16px;
        --hb-motion-duration: 160ms;
        --hb-motion-easing: cubic-bezier(.2, .65, .3, 1);
        color: var(--hb-text);
        font: 14px/1.45 system-ui, sans-serif;
      }
      #hb-tpl-ui[data-theme="dark"] {
        color-scheme: dark;
        --hb-surface: #172135;
        --hb-inset: #111a2b;
        --hb-text: #eff4ff;
        --hb-muted: #afbdd4;
        --hb-line: #344461;
        --hb-control-line: #778bad;
        --hb-accent: #a7baff;
        --hb-accent-text: #101d3c;
        --hb-hover: #263553;
        --hb-primary-hover: #c0ceff;
        --hb-danger: #ffabb9;
        --hb-shadow: 0 12px 36px #0008;
      }
      #hb-tpl-ui button, #hb-tpl-ui select, #hb-tpl-ui input, #hb-tpl-ui textarea {
        box-sizing: border-box;
        color: var(--hb-text);
        font: inherit;
      }
      #hb-tpl-ui button {
        min-height: 34px;
        padding: 5px 10px;
        border: 1px solid var(--hb-line);
        border-radius: 8px;
        background: var(--hb-surface);
        font-weight: 600;
        cursor: pointer;
      }
      #hb-tpl-ui button:not(:disabled):hover { background: var(--hb-hover); }
      #hb-tpl-ui button:disabled { opacity: .65; cursor: default; }
      #hb-tpl-ui .hb-button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        transition: background-color var(--hb-motion-duration), border-color var(--hb-motion-duration),
          color var(--hb-motion-duration), translate var(--hb-motion-duration) var(--hb-motion-easing);
      }
      #hb-tpl-ui .hb-button:not(:disabled):active { translate: 0 1px; }
      #hb-tpl-ui .hb-icon {
        display: block;
        flex: none;
        width: 16px;
        height: 16px;
      }
      #hb-tpl-ui button:focus-visible, #hb-tpl-ui :is(select, input, textarea):focus-visible {
        outline: 2px solid var(--hb-accent);
        outline-offset: 2px;
      }
      #hb-tpl-ui :is(#hb-tpl-toggle, .hb-fill) {
        border-color: transparent;
        background: var(--hb-accent);
        color: var(--hb-accent-text);
      }
      #hb-tpl-ui :is(#hb-tpl-toggle, .hb-fill):not(:disabled):hover {
        background: var(--hb-primary-hover);
      }
      #hb-tpl-toggle {
        position: fixed;
        right: var(--hb-edge);
        bottom: var(--hb-toggle-bottom);
        z-index: 99998;
        box-shadow: var(--hb-shadow);
      }
      #hb-tpl-panel {
        position: fixed;
        right: var(--hb-edge);
        bottom: var(--hb-panel-bottom);
        z-index: 99999;
        display: flex;
        flex-direction: column;
        box-sizing: border-box;
        width: min(400px, calc(100% - 2 * var(--hb-edge)));
        max-height: calc(100vh - var(--hb-panel-bottom) - var(--hb-edge));
        max-height: calc(100dvh - var(--hb-panel-bottom) - var(--hb-edge));
        overflow: hidden;
        border: 1px solid var(--hb-line);
        border-radius: 16px;
        background: var(--hb-surface);
        box-shadow: var(--hb-shadow);
        transition: opacity var(--hb-motion-duration) var(--hb-motion-easing),
          translate var(--hb-motion-duration) var(--hb-motion-easing),
          background-color var(--hb-motion-duration), border-color var(--hb-motion-duration),
          box-shadow var(--hb-motion-duration), display var(--hb-motion-duration);
        transition-behavior: allow-discrete;
      }
      #hb-tpl-panel[hidden] {
        display: none;
        opacity: 0;
        translate: 0 6px;
        pointer-events: none;
      }
      @starting-style {
        #hb-tpl-panel:not([hidden]) { opacity: 0; translate: 0 6px; }
      }
      #hb-tpl-panel .hb-header, #hb-tpl-panel .hb-actions {
        flex: none;
        padding: 10px var(--hb-padding);
      }
      #hb-tpl-panel .hb-header { border-bottom: 1px solid var(--hb-line); }
      #hb-tpl-panel .hb-heading, #hb-tpl-panel .hb-row {
        display: flex;
        align-items: center;
        gap: 8px;
      }
      #hb-tpl-panel .hb-heading { margin-bottom: 6px; }
      #hb-tpl-panel h3 {
        flex: 1;
        margin: 0;
        color: var(--hb-text);
        font: 700 17px/1.3 system-ui, sans-serif;
      }
      #hb-tpl-ui #hb-tpl-close { flex: none; width: 32px; min-height: 32px; padding: 0; }
      #hb-tpl-panel .hb-theme { position: relative; flex: none; }
      #hb-tpl-theme-icon {
        position: absolute;
        inset-inline-start: 8px;
        top: 50%;
        translate: 0 -50%;
        pointer-events: none;
      }
      #hb-tpl-ui #hb-tpl-theme { width: auto; padding-inline-start: 30px; }
      #hb-tpl-panel :is(.hb-header, .hb-actions, #hb-tpl-title, #hb-tpl-theme, #tpl-select, label[for="tpl-select"]) {
        transition: background-color var(--hb-motion-duration), border-color var(--hb-motion-duration),
          color var(--hb-motion-duration);
      }
      #hb-tpl-panel .hb-fields {
        min-height: 0;
        overflow: auto;
        overscroll-behavior: contain;
        padding: 12px var(--hb-padding);
        background: var(--hb-inset);
      }
      #hb-tpl-panel .hb-field + .hb-field { margin-top: 12px; }
      #hb-tpl-panel :is(.hb-label, legend) {
        display: block;
        margin-bottom: 4px;
        color: var(--hb-muted);
        font-weight: 600;
      }
      #hb-tpl-panel :is(select, textarea, input:not([type="checkbox"])) {
        width: 100%;
        min-width: 0;
        min-height: 34px;
        padding: 5px 8px;
        border: 1px solid var(--hb-control-line);
        border-radius: 8px;
        background: var(--hb-surface);
      }
      #hb-tpl-panel :is(input, textarea)::placeholder { color: var(--hb-muted); opacity: 1; }
      #hb-tpl-panel textarea { display: block; min-height: 88px; resize: vertical; }
      #hb-tpl-panel fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
      #hb-tpl-panel .hb-checks { display: flex; flex-wrap: wrap; gap: 6px 12px; }
      #hb-tpl-panel .hb-check { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
      #hb-tpl-panel .hb-check input { margin: 0; accent-color: var(--hb-accent); }
      #hb-tpl-panel .hb-row button { flex: none; }
      #hb-tpl-panel .hb-delete { color: var(--hb-danger); }
      #hb-tpl-panel .grp-reprint, #hb-tpl-panel .grp-original {
        display: none;
        padding-left: 10px;
        border-left: 2px solid var(--hb-line);
      }
      #hb-tpl-panel .hb-actions {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 6px 8px;
        border-top: 1px solid var(--hb-line);
      }
      #hb-tpl-panel .hb-actions .hb-button { min-width: 0; }
      @media (max-width: 420px), (max-height: 540px) {
        #hb-tpl-ui { --hb-edge: 8px; --hb-padding: 10px; }
      }
      @media (max-height: 540px) {
        #hb-tpl-ui { --hb-toggle-bottom: 8px; }
        #hb-tpl-panel .hb-header, #hb-tpl-panel .hb-actions { padding-block: 6px; }
      }
      @media (prefers-reduced-motion: reduce) {
        #hb-tpl-ui { --hb-motion-duration: 0ms; }
        #hb-tpl-ui .hb-button:not(:disabled):active { translate: none; }
      }
    `;
            document.head.appendChild(style);
        }

        // 根据 fields 生成表单 HTML
        const fieldHTML = (f) => {
            const groupClass = f.group ? ` grp-${f.group}` : '';
            const wrap = (inner) => {
                return `<div class="hb-field${groupClass}"><label class="hb-label" for="fld-${f.key}">${f.label}</label>${inner}</div>`;
            };
            if (f.type === 'text') {
                const input = `<input id="fld-${f.key}" ${f.attr || ''} placeholder="${f.ph || ''}">`;
                if (f.pick) return wrap(`<div class="hb-row">${input}<button type="button" class="hb-pick" data-key="${f.key}">从列表选</button></div>`);
                return wrap(input);
            }
            if (f.type === 'textarea') return wrap(`<textarea id="fld-${f.key}" placeholder="${f.ph || ''}"></textarea>`);
            if (f.type === 'select') {
                const opts = f.opts.map((o, i) => `<option value="${o}">${(f.optLabels || f.opts)[i]}</option>`).join('');
                return wrap(`<select id="fld-${f.key}">${opts}</select>`);
            }
            if (f.type === 'checkbox') {
                const boxes = f.opts.map((o) => `<label class="hb-check"><input type="checkbox" value="${o}">${o}</label>`).join('');
                return `<fieldset class="hb-field${groupClass}" id="fld-${f.key}"><legend>${f.label}</legend><div class="hb-checks">${boxes}</div></fieldset>`;
            }
            return '';
        };

        const root = document.createElement('div');
        root.id = 'hb-tpl-ui';
        root.innerHTML = `
      <button type="button" class="hb-button" id="hb-tpl-toggle" aria-controls="hb-tpl-panel" aria-expanded="false">${panelIcon('templates')}<span>${adapter.label}模板</span></button>
      <section id="hb-tpl-panel" aria-labelledby="hb-tpl-title" hidden inert>
        <header class="hb-header">
          <div class="hb-heading">
            <h3 id="hb-tpl-title">${adapter.label}发布模板</h3>
            <div class="hb-theme">
              <span id="hb-tpl-theme-icon" aria-hidden="true"></span>
              <select id="hb-tpl-theme" aria-label="主题">
                <option value="auto">自动</option>
                <option value="light">浅色</option>
                <option value="dark">深色</option>
              </select>
            </div>
            <button type="button" class="hb-button" id="hb-tpl-close" aria-label="关闭模板面板">${panelIcon('close')}</button>
          </div>
          <label class="hb-label" for="tpl-select">选择已存模板</label>
          <div class="hb-row">
            <select id="tpl-select"><option value="">— 新建 —</option></select>
            <button type="button" class="hb-button hb-delete" id="tpl-del">${panelIcon('delete')}<span>删除</span></button>
          </div>
        </header>
        <div class="hb-fields">
          <div class="hb-field">
            <label class="hb-label" for="tpl-name">模板名称</label>
            <input id="tpl-name" maxlength="20" placeholder="留空则以标题命名">
          </div>
          ${adapter.fields.map(fieldHTML).join('')}
        </div>
        <footer class="hb-actions">
          <button type="button" class="hb-button hb-fill" id="tpl-fill">${panelIcon('fill')}<span id="tpl-fill-label">填入编辑器</span></button>
          <button type="button" class="hb-button" id="tpl-save">${panelIcon('save')}<span>保存模板</span></button>
          <button type="button" class="hb-button" id="tpl-read">${panelIcon('read')}<span>读取页面内容</span></button>
          <button type="button" class="hb-button" id="tpl-export">${panelIcon('export')}<span>导出 JSON</span></button>
        </footer>
      </section>
    `;
        const $ = (id) => root.querySelector('#' + id);
        const p = $('hb-tpl-panel');
        const toggle = $('hb-tpl-toggle');
        const theme = $('hb-tpl-theme');
        const themeIcon = $('hb-tpl-theme-icon');
        const savedTheme = GM_getValue(themeKey, 'auto');
        theme.value = ['light', 'dark'].includes(savedTheme) ? savedTheme : 'auto';
        const refreshTheme = () => {
            applyPanelTheme(root, theme.value);
            themeIcon.innerHTML = panelIcon(theme.value);
        };
        refreshTheme();
        theme.addEventListener('change', () => {
            refreshTheme();
            GM_setValue(themeKey, theme.value);
        });
        document.body.appendChild(root);

        // 内容声明联动显示转载/原创分组
        const declSel = $('fld-contentDecl');
        const refreshGroups = () => {
            if (!declSel) return;
            const v = declSel.value;
            p.querySelectorAll('.grp-reprint').forEach((e) => (e.style.display = v === '转载' ? 'block' : 'none'));
            p.querySelectorAll('.grp-original').forEach((e) => (e.style.display = v === '原创' ? 'block' : 'none'));
        };
        if (declSel) declSel.addEventListener('change', refreshGroups);
        refreshGroups();

        // 「从列表选」：打开官方弹窗拾取社区/话题名称
        p.querySelectorAll('.hb-pick').forEach((btn) => {
            const f = adapter.fields.find((x) => x.key === btn.dataset.key);
            btn.addEventListener('click', () => startPick(f.pick, $(`fld-${f.key}`), f.max, btn));
        });

        // 读表单 → 模板对象
        const readForm = () => {
            const t = {};
            adapter.fields.forEach((f) => {
                if (f.type === 'checkbox') {
                    t[f.key] = [...p.querySelectorAll(`#fld-${f.key} input:checked`)].map((c) => c.value);
                } else if (f.pick) {
                    t[f.key] = $(`fld-${f.key}`).value.split(/[,，]/).map((s) => s.trim()).filter(Boolean).slice(0, f.max);
                } else {
                    t[f.key] = $(`fld-${f.key}`).value;
                }
            });
            // 模板名称：优先用单独配置的名称，留空则回退到标题
            t.__name = ($('tpl-name').value.trim() || t.title || '未命名').toString().slice(0, 20);
            return t;
        };

        // 模板对象 → 写回表单（t.__name 缺失时保留名称输入框现值，如“读取页面”）
        const writeForm = (t) => {
            if (t.__name !== undefined) $('tpl-name').value = t.__name || '';
            adapter.fields.forEach((f) => {
                if (f.type === 'checkbox') {
                    p.querySelectorAll(`#fld-${f.key} input`).forEach((c) => (c.checked = (t[f.key] || []).includes(c.value)));
                } else if (f.pick) {
                    $(`fld-${f.key}`).value = (t[f.key] || []).join(',');
                } else if ($(`fld-${f.key}`)) {
                    $(`fld-${f.key}`).value = t[f.key] || '';
                }
            });
            refreshGroups();
        };

        const refreshSelect = () => {
            const sel = $('tpl-select');
            const cur = sel.value;
            sel.innerHTML = '<option value="">— 新建 —</option>';
            loadTpls(pageType).forEach((t, i) => {
                const o = document.createElement('option');
                o.value = i;
                o.textContent = t.__name || `模板${i + 1}`;
                sel.appendChild(o);
            });
            sel.value = cur;
        };
        refreshSelect();

        $('tpl-select').addEventListener('change', (e) => {
            if (e.target.value === '') { $('tpl-name').value = ''; return; }
            writeForm(loadTpls(pageType)[e.target.value]);
        });

        // 读取当前编辑页内容到表单（不覆盖模板名称）
        $('tpl-read').addEventListener('click', () => {
            if (!adapter.read) { alert('该页面类型暂不支持读取'); return; }
            writeForm(adapter.read());
        });

        // 导出当前表单配置为 JSON 文件
        $('tpl-export').addEventListener('click', () => {
            const data = readForm();
            const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `${data.__name || '模板'}.json`;
            a.click();
            URL.revokeObjectURL(a.href);
        });

        $('tpl-save').addEventListener('click', () => {
            const arr = loadTpls(pageType);
            const data = readForm();
            const idx = $('tpl-select').value;
            if (idx !== '') arr[idx] = data; else arr.push(data);
            saveTpls(pageType, arr);
            refreshSelect();
            alert('已保存模板：' + data.__name);
        });

        $('tpl-del').addEventListener('click', () => {
            const i = $('tpl-select').value;
            if (i === '') return;
            const arr = loadTpls(pageType);
            arr.splice(i, 1);
            saveTpls(pageType, arr);
            $('tpl-select').value = '';
            refreshSelect();
        });

        $('tpl-fill').addEventListener('click', async () => {
            const btn = $('tpl-fill');
            const label = $('tpl-fill-label');
            label.textContent = '填充中…';
            btn.disabled = true;
            try {
                await adapter.apply(readForm());
                label.textContent = '已填入';
            } catch (e) {
                console.error('[发布模板助手]', e);
                label.textContent = '出错';
            }
            setTimeout(() => { label.textContent = '填入编辑器'; btn.disabled = false; }, 1500);
        });

        const setPanelOpen = (open) => {
            p.hidden = !open;
            p.inert = !open;
            toggle.setAttribute('aria-expanded', String(open));
            (open ? $('hb-tpl-close') : toggle).focus();
        };
        toggle.addEventListener('click', () => setPanelOpen(p.hidden));
        $('hb-tpl-close').addEventListener('click', () => setPanelOpen(false));
        p.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !activePicker) {
                e.stopPropagation();
                setPanelOpen(false);
            }
        });
    }

    /* =======================================================================
     *  启动 + SPA 路由监听
     *  小黑盒站内跳转（如点“发布内容”）走前端路由，不触发页面加载，
     *  因此 hook history 并在路由变化时按当前 URL 注入/移除面板。
     * ===================================================================== */
    let builtFor = null;  // 当前已注入面板的发布类型
    let setupSeq = 0;     // 路由连续变化时，作废旧的等待流程

    function teardown() {
        stopPick();
        document.getElementById('hb-tpl-ui')?.remove();
        builtFor = null;
    }

    async function setup() {
        const type = detectPageType();
        if (type === builtFor) return; // 同类型页面内跳转（如 new→草稿id），面板保留
        const seq = ++setupSeq;
        teardown();
        if (!type) return;
        const adapter = ADAPTERS[type];
        if (!adapter || !adapter.apply) {
            console.log(`[发布模板助手] "${adapter?.label || type}" 类型暂未支持，敬请期待。`);
            return;
        }
        // 等编辑器渲染完成
        const ready = await waitFor(
            () => document.querySelector('.creator-editor__form-label') || document.querySelector('.ProseMirror'),
            15000, 400
        );
        if (!ready || seq !== setupSeq) return; // 超时，或等待期间又发生了跳转
        builtFor = type;
        buildPanel(type, adapter);
    }

    const onRoute = () => setTimeout(setup, 0);
    const origPush = history.pushState;
    history.pushState = function (...args) { origPush.apply(this, args); onRoute(); };
    const origReplace = history.replaceState;
    history.replaceState = function (...args) { origReplace.apply(this, args); onRoute(); };
    window.addEventListener('popstate', onRoute);
    setup();
})();
