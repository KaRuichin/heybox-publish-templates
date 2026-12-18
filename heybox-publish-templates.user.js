// ==UserScript==
// @name         小黑盒发布模板助手
// @namespace    https://github.com/KaRuichin/heybox-publish-templates
// @version      2.6.0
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
    async function waitFor(fn, timeout = 5000, interval = 200, active = () => true, delay = sleep) {
        const end = Date.now() + timeout;
        while (active() && Date.now() < end) {
            const v = fn();
            if (v) return v;
            await delay(interval);
        }
        return null;
    }

    const resumeSelection = Symbol();
    let activeFill = null;

    function waitForVisibility(signal, timeout) {
        return new Promise((resolve) => {
            const finish = () => {
                clearTimeout(timer);
                document.removeEventListener('visibilitychange', finish);
                signal.removeEventListener('abort', finish);
                resolve();
            };
            const timer = timeout === undefined ? null : setTimeout(finish, timeout);
            document.addEventListener('visibilitychange', finish, { once: true });
            signal.addEventListener('abort', finish, { once: true });
            if (signal.aborted) finish();
        });
    }

    function createFillSession(path, signal, updateStatus) {
        let visibilityRevision = 0;
        const checkDraft = () => {
            signal.throwIfAborted();
            if (location.pathname !== path) throw new DOMException('草稿已切换', 'AbortError');
        };
        document.addEventListener('visibilitychange', () => {
            visibilityRevision++;
            updateStatus(document.hidden ? '已暂停，返回标签页后继续' : '填充中…');
        }, { signal });

        return {
            async run(step) {
                for (;;) {
                    checkDraft();
                    if (document.hidden) {
                        updateStatus('已暂停，返回标签页后继续');
                        await waitForVisibility(signal);
                        continue;
                    }
                    const revision = visibilityRevision;
                    const active = () => {
                        checkDraft();
                        return !document.hidden && revision === visibilityRevision;
                    };
                    const wait = (fn, timeout, interval) => waitFor(
                        fn, timeout, interval, active, (ms) => waitForVisibility(signal, ms),
                    );
                    const result = await step({ active, wait });
                    if (result !== resumeSelection) return result;
                }
            },
        };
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

    const activeOptionElement = (label) => rowByLabel(label)?.querySelector('.selector__active');
    const activeOption = (label) => activeOptionElement(label)?.textContent.trim() || '';
    const optionSelected = (label, value) => {
        const current = activeOptionElement(label);
        return current && (current.textContent.trim() === value ||
            [...current.children].some((item) => item.textContent.trim() === value));
    };

    async function verifySelection(session, selected) {
        return session.run(async ({ active, wait }) => {
            const applied = await wait(selected, 2500, 100);
            return active() ? Boolean(applied) : resumeSelection;
        });
    }

    async function selectOption(session, label, optionText) {
        if (!optionText) return true;
        const selected = () => optionSelected(label, optionText);
        const options = () => [...(rowByLabel(label)?.querySelectorAll('.selector__pull-list-item') || [])]
            .filter((item) => item.getClientRects().length);
        const result = await session.run(async ({ active, wait }) => {
            if (selected()) return 'selected';
            const box = rowByLabel(label)?.querySelector('.selector__box');
            if (!box) return 'missing';
            if (!options().length) box.click();
            const item = await wait(() => options().find((entry) => entry.textContent.trim() === optionText), 1800, 100);
            if (!active()) return resumeSelection;
            if (!item) {
                if (options().length) rowByLabel(label)?.querySelector('.selector__box')?.click();
                return 'missing';
            }
            item.click();
            return 'clicked';
        });
        if (result !== 'clicked') return result === 'selected';
        const applied = await verifySelection(session, selected);
        await session.run(() => {
            if (options().length) rowByLabel(label)?.querySelector('.selector__box')?.click();
        });
        return applied;
    }

    // 关联社区 / 关联话题弹窗的选择器（两个弹窗的列表项类名不同）
    const RELATION_KINDS = {
        community: {
            label: '社区',
            btnText: '添加社区',
            itemSel: '.editor-model__topic-list-item',
            titleSel: '.topic-list-item__title',
            selectedSel: '.editor__topic-item .topic-item__text',
        },
        hashtag: {
            label: '话题',
            btnText: '添加话题',
            itemSel: '.editor-model__hashtag-list-item',
            titleSel: '.hashtag-list-item__title',
            selectedSel: '.editor__hashtag-item .hashtag-item__text',
        },
    };

    const relationPopupVisible = (frame) => Boolean(frame?.getClientRects().length &&
        getComputedStyle(frame).visibility !== 'hidden');
    const relationPopup = () => [...document.querySelectorAll('.editor__model-frame')].find(relationPopupVisible);
    const relationButton = (kind) => [...document.querySelectorAll('.editor__add-btn')]
        .find((button) => button.textContent.trim() === RELATION_KINDS[kind].btnText);
    const closeRelationPopup = (frame) => frame?.querySelector('.editor__model-frame--close')?.click();
    const relationName = (kind, item) => item.querySelector(RELATION_KINDS[kind].titleSel)?.textContent.trim();
    const selectedRelations = (kind) => [...document.querySelectorAll(RELATION_KINDS[kind].selectedSel)];

    async function finishRelationPopup(session, frame, clicked) {
        const closed = () => !relationPopupVisible(frame);
        let closeRequested = false;
        await session.run(async ({ active, wait }) => {
            if (closed()) return;
            // 草稿中的条目可能先于弹窗的退场动画更新。
            if (clicked && !closeRequested) {
                await wait(closed, 600, 50);
                if (!active()) return resumeSelection;
                if (closed()) return;
            }
            if (!closeRequested) {
                closeRequested = true;
                closeRelationPopup(frame);
            }
            await wait(closed, 3000, 100);
            if (!active()) return resumeSelection;
        });
    }

    // 提交一次后，只核对草稿中的结果。切回标签页时不重复点击。
    async function addRelation(session, kind, name) {
        const selected = () => selectedRelations(kind).some((item) => item.textContent.trim() === name);
        let frame;
        let opening = false;
        const result = await session.run(async ({ active, wait }) => {
            if (selected()) return 'selected';
            if (frame !== relationPopup()) frame = null;
            if (!frame) {
                if (opening) {
                    // 上一次点击可能在切标签前已经打开弹窗。
                    frame = await wait(relationPopup, 500, 100);
                    if (!active()) return resumeSelection;
                    opening = false;
                }
                if (!frame) {
                    const button = await wait(() => !relationPopup() && relationButton(kind), 3000, 100);
                    if (!active()) return resumeSelection;
                    if (selected()) return 'selected';
                    if (!button) return 'missing';
                    opening = true;
                    button.click();
                    frame = await wait(relationPopup, 3000, 100);
                    if (!active()) return resumeSelection;
                    opening = false;
                }
            }
            if (!frame) return 'missing';
            const input = await wait(() => frame.querySelector('.editor__search-input--input'), 3000, 100);
            if (!active()) return resumeSelection;
            if (!input || relationPopup() !== frame) return 'missing';
            if (input.value !== name) setNativeInput(input, name);
            const item = await wait(() => [...frame.querySelectorAll(RELATION_KINDS[kind].itemSel)]
                .find((entry) => entry.getClientRects().length && relationName(kind, entry) === name), 5000, 150);
            if (!active()) return resumeSelection;
            if (!item || relationPopup() !== frame) return 'missing';
            item.click();
            return 'clicked';
        });
        const clicked = result === 'clicked';
        const applied = result === 'selected' || (clicked && await verifySelection(session, selected));
        if (frame) await finishRelationPopup(session, frame, clicked);
        return applied;
    }

    /* =======================================================================
     *  从官方弹窗中拾取社区/话题名称（写入模板字段，不修改当前草稿）
     *  原理：打开小黑盒自带的选择弹窗，在捕获阶段拦截列表项点击，
     *  读取名称写入面板列表，并阻止事件传给页面（避免真正添加）。
     * ===================================================================== */
    let activePicker = null;

    function stopPick() {
        if (!activePicker) return;
        document.removeEventListener('click', activePicker.onClick, true);
        clearInterval(activePicker.watch);
        activePicker.btn.textContent = activePicker.btnLabel;
        closeRelationPopup(activePicker.frame || relationPopup());
        activePicker = null;
    }

    function startPick(kind, onPick, pickBtn) {
        if (activeFill) return;
        if (activePicker) { stopPick(); return; }
        const { btnText, itemSel } = RELATION_KINDS[kind];
        const addBtn = relationButton(kind);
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
            const name = relationName(kind, item);
            if (name) onPick(name, item);
        };
        document.addEventListener('click', onClick, true);
        // 用户关闭弹窗（点 ×）即结束拾取
        const watch = setInterval(() => {
            const frame = relationPopup();
            if (frame) activePicker.frame ||= frame;
            if (!frame || activePicker.frame !== frame) stopPick();
        }, 300);
        activePicker = { onClick, watch, frame: relationPopup(), btn: pickBtn, btnLabel: pickBtn.textContent };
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

        async apply(t, session) {
            const missing = [];
            await session.run(() => {
                stopPick();
                if (!setEditor(document.querySelector('.editor-title__container .ProseMirror'), t.title || '')) missing.push('标题');
                if (!setEditor(document.querySelector('.image-text__edit-content .ProseMirror'), t.body || '')) missing.push('正文');
            });
            const fillOption = async (label, value, enabled = true) => {
                if (!value) return true;
                const selected = enabled && await selectOption(session, label, value);
                if (!selected) missing.push(`${label}「${value}」`);
                return selected;
            };
            const declarationSelected = await fillOption('内容声明', t.contentDecl);
            if (t.contentDecl === '转载') {
                await fillOption('转载来源', t.reprintSource, declarationSelected);
                if (t.reprintInfo) await session.run(() => {
                    const mediaInput = document.querySelector('.declaration__input input');
                    if (declarationSelected && mediaInput) setNativeInput(mediaInput, t.reprintInfo);
                    else missing.push('转载信息');
                });
                await fillOption('转载声明', t.reprintStatement, declarationSelected);
            } else if (t.contentDecl === '原创') {
                await fillOption('转载权限', t.reprintPermission, declarationSelected);
            }
            const tags = t.otherDecl || [];
            for (const tag of tags) await selectOption(session, '其他声明', tag);
            if (tags.length) await session.run(() => {
                for (const tag of tags) {
                    if (!optionSelected('其他声明', tag)) missing.push(`其他声明「${tag}」`);
                }
            });
            for (const [kind, names] of [['community', t.communities], ['hashtag', t.topics]]) {
                for (const name of names || []) {
                    if (!await addRelation(session, kind, name)) missing.push(`${RELATION_KINDS[kind].label}「${name}」`);
                }
            }
            return missing;
        },

        // 读取当前编辑页内容 → 模板对象（“读取页面”按钮用）
        read() {
            const t = {};
            t.title = document.querySelector('.editor-title__container .ProseMirror')?.textContent.trim() || '';
            const body = document.querySelector('.image-text__edit-content .ProseMirror');
            t.body = body ? [...body.querySelectorAll('p')].map((p) => p.textContent).join('\n').trim() : '';
            t.communities = selectedRelations('community').map((e) => {
                const name = e.textContent.trim();
                rememberCommunityIcon(name, e.closest('.editor__topic-item'));
                return name;
            });
            t.topics = selectedRelations('hashtag').map((e) => e.textContent.trim());

            const decl = activeOption('内容声明');
            t.contentDecl = ['原创', '转载'].includes(decl) ? decl : '';
            if (t.contentDecl === '转载') {
                t.reprintSource = activeOption('转载来源') || '站外';
                t.reprintInfo = document.querySelector('.declaration__input input')?.value || '';
                t.reprintStatement = activeOption('转载声明') || '未选择';
            } else if (t.contentDecl === '原创') {
                t.reprintPermission = activeOption('转载权限') || '未选择';
            }
            t.otherDecl = OTHER_OPTS.filter((option) => optionSelected('其他声明', option));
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
        const m = location.pathname.match(/^\/creator\/editor\/(?:draft|edit)\/(image_text|article|video)(\/|$)/);
        return m ? m[1] : null;
    }

    /* =======================================================================
     *  存储（模板按发布类型分开保存，互不干扰）
     *  Tampermonkey 重新安装脚本时会清空 GM 存储，因此同时镜像一份到
     *  站点 localStorage；GM 存储为空而镜像存在时自动恢复。
     * ===================================================================== */
    const settingsKey = 'heybox_publish_settings';
    const iconsKey = 'heybox_publish_community_icons';
    const libraryKey = (type) => `heybox_publish_templates_${type}`;
    const legacyThemeKey = 'heybox_templates_theme';
    const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

    function parseStorage(raw) {
        try { return JSON.parse(raw); }
        catch { return null; }
    }

    function readMirror(key) {
        try { return localStorage.getItem(key) || ''; }
        catch { return ''; }
    }

    function saveTpls(type, templates) {
        const key = libraryKey(type);
        const raw = JSON.stringify({ version: 1, templates });
        GM_setValue(key, raw);
        try { localStorage.setItem(key, raw); } catch { /* GM 存储仍可使用 */ }
    }

    function isLibrary(data) {
        if (data?.version !== 1 || !Array.isArray(data.templates)) return false;
        const ids = new Set();
        return data.templates.every((entry) => {
            if (typeof entry?.id !== 'string' || ids.has(entry.id) ||
                typeof entry.name !== 'string' || typeof entry.revision !== 'string' || !isRecord(entry.fields)) return false;
            ids.add(entry.id);
            return true;
        });
    }

    function loadTpls(type) {
        const key = libraryKey(type);
        const primary = GM_getValue(key, '');
        const library = parseStorage(primary);
        if (isLibrary(library)) return library.templates;
        const mirror = readMirror(key);
        const backup = parseStorage(mirror);
        if (isLibrary(backup)) {
            // 只有主存储缺失时才自动恢复，以免覆盖损坏或较新版本的数据。
            if (primary) throw new Error('模板主存储格式无法读取，已保留主存储和备份。');
            GM_setValue(key, mirror);
            return backup.templates;
        }
        if (primary || mirror) throw new Error('模板库格式无法读取，已保留原始数据。');

        const legacyKey = `heybox_templates_${type}_v1`;
        const legacySources = [GM_getValue(legacyKey, ''), readMirror(legacyKey)];
        const legacy = legacySources.map(parseStorage).find((data) => Array.isArray(data) && data.every(isRecord));
        if (!legacy) {
            if (legacySources.some(Boolean)) throw new Error('旧模板无法读取，已保留原始数据。');
            return [];
        }
        const templates = legacy.map(({ __name, ...fields }, index) => ({
            id: crypto.randomUUID(),
            revision: crypto.randomUUID(),
            name: typeof __name === 'string' && __name.trim() ? __name : `模板${index + 1}`,
            fields,
        }));
        saveTpls(type, templates);
        return templates;
    }

    const themeLabels = { auto: '自动', light: '浅色', dark: '深色' };
    const normalizeTheme = (value) => Object.hasOwn(themeLabels, value) ? value : 'auto';

    function loadTheme() {
        const raw = GM_getValue(settingsKey, '');
        const settings = parseStorage(raw);
        if (settings?.version === 1) return normalizeTheme(settings.theme);
        const legacy = GM_getValue(legacyThemeKey, '');
        const theme = normalizeTheme(legacy);
        if (!raw && legacy) saveTheme(theme);
        return theme;
    }

    function saveTheme(theme) {
        const raw = GM_getValue(settingsKey, '');
        const settings = parseStorage(raw);
        if (raw && settings?.version !== 1) throw new Error('设置格式无法读取，已保留原始数据。');
        GM_setValue(settingsKey, JSON.stringify({ ...settings, version: 1, theme }));
    }

    function communityIcons(data = parseStorage(GM_getValue(iconsKey, ''))) {
        const entries = data?.version === 1 && Array.isArray(data.icons) ? data.icons : [];
        return new Map(entries.filter((entry) => Array.isArray(entry) &&
            typeof entry[0] === 'string' && validIconURL(entry[1])));
    }

    function validIconURL(value, base) {
        if (typeof value !== 'string' || !value) return '';
        try {
            const url = new URL(value, base);
            return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
        } catch { return ''; }
    }

    function rememberCommunityIcon(name, item) {
        const img = item?.querySelector('img');
        const styledIcon = item?.querySelector('[style*="background-image"]') || item;
        const backgroundURL = /^url\(["']?(.*?)["']?\)$/.exec(styledIcon?.style.backgroundImage || '')?.[1];
        const url = [img?.currentSrc, img?.getAttribute('data-src'), img?.getAttribute('src'), backgroundURL]
            .map((source) => validIconURL(source, document.baseURI)).find(Boolean);
        if (!name || !url) return;
        try {
            const raw = GM_getValue(iconsKey, '');
            const data = parseStorage(raw);
            if (raw && data?.version !== 1) return;
            const icons = communityIcons(data);
            if (icons.get(name) === url) return;
            icons.delete(name);
            icons.set(name, url);
            GM_setValue(iconsKey, JSON.stringify({ version: 1, icons: [...icons].slice(-300) }));
        } catch { /* 图标缓存失败时仍可编辑模板 */ }
    }

    /* =======================================================================
     *  面板 UI（根据 adapter.fields 动态生成，文章/视频将来自动复用）
     * ===================================================================== */
    const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
    // 新增面板按钮时优先复用线性图标，并提供文字或无障碍名称。
    const panelIcons = {
        templates: '<rect x="7" y="7" width="13" height="13" rx="2"/><path d="M16 4H6a2 2 0 0 0-2 2v10m6-5h7m-7 4h5"/>',
        auto: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M12 17v4m-4 0h8"/>',
        light: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>',
        dark: '<path d="M20.5 14.1A8.5 8.5 0 0 1 9.9 3.5a8.7 8.7 0 1 0 10.6 10.6Z"/>',
        close: '<path d="m6 6 12 12M18 6 6 18"/>',
        discard: '<path d="M3 12a9 9 0 1 1 2 5.7M3 12V6m0 6h6"/>',
        clear: '<path d="m4 13 8-9a2 2 0 0 1 3 0l5 5a2 2 0 0 1 0 3l-8 8H9l-5-5a1.5 1.5 0 0 1 0-2Zm4-4 8 8m-4 3h9"/>',
        delete: '<path d="M3 6h18m-11 4v7m4-7v7M6 6l1 14h10l1-14M9 6V3h6v3"/>',
        fill: '<path d="M3 12h12m-4-4 4 4-4 4m5-12h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/>',
        save: '<path d="M4 4h13l3 3v13H4zM8 4v5h8V4M8 20v-6h8v6"/>',
        read: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 8h18m-14 4h10M7 16h6"/>',
        export: '<path d="M12 3v12m-4-4 4 4 4-4M4 15v5h16v-5"/>',
        down: '<path d="M12 5v14m-5-5 5 5 5-5"/>',
        up: '<path d="M12 19V5m-5 5 5-5 5 5"/>',
        chevron: '<path d="m6 9 6 6 6-6"/>',
        community: '<path d="M5 6h14v12H5zM8 10h8m-8 4h5"/>',
        hashtag: '<path d="M10 4 8 20m8-16-2 16M5 9h15M4 15h15"/>',
        plus: '<path d="M12 5v14M5 12h14"/>',
        rename: '<path d="m14 6 4 4M4 20l4.5-1L20 7.5 16.5 4 5 15.5z"/>',
    };
    const panelIcon = (name) => `<svg class="hb-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${panelIcons[name]}</svg>`;

    function applyPanelTheme(root, preference) {
        root.dataset.themePreference = preference;
        root.dataset.theme = preference === 'auto' ? (systemTheme.matches ? 'dark' : 'light') : preference;
        const dock = document.getElementById('hb-undo-dock');
        if (dock) dock.dataset.theme = root.dataset.theme;
    }

    systemTheme.addEventListener('change', () => {
        const root = document.getElementById('hb-tpl-ui');
        if (root?.dataset.themePreference === 'auto') applyPanelTheme(root, 'auto');
    });

    function renderMenuControl(id, label, className = '') {
        return `<div class="hb-menu-control ${className}">
          <button type="button" class="hb-button hb-menu-trigger" id="${id}" aria-haspopup="menu"
            aria-expanded="false" aria-controls="${id}-menu" aria-label="${label}" data-menu-label="${label}">
            <span class="hb-menu-leading" hidden></span><span class="hb-menu-current"></span>${panelIcon('chevron')}
          </button>
          <div class="hb-menu" id="${id}-menu" role="menu" aria-label="${label}" popover="manual" hidden inert></div>
        </div>`;
    }

    function setMenuLabel(trigger, label, icon) {
        const leading = trigger.querySelector('.hb-menu-leading');
        leading.innerHTML = icon ? panelIcon(icon) : '';
        leading.hidden = !icon;
        trigger.querySelector('.hb-menu-current').textContent = label;
        const name = trigger.dataset.menuLabel;
        trigger.setAttribute('aria-label', name === label ? label : `${name}：${label}`);
    }

    function renderMenuOptions(menu, options, selected) {
        menu.replaceChildren(...options.map(({ value, label, icon, id, danger }) => {
            const item = document.createElement('button');
            item.type = 'button';
            item.className = danger ? 'hb-button hb-delete' : 'hb-button';
            if (id) item.id = id;
            item.tabIndex = -1;
            item.dataset.menuValue = value;
            item.setAttribute('role', selected === undefined ? 'menuitem' : 'menuitemradio');
            if (selected !== undefined) item.setAttribute('aria-checked', String(value === selected));
            if (icon) item.innerHTML = panelIcon(icon);
            const text = document.createElement('span');
            text.textContent = label;
            item.append(text);
            return item;
        }));
    }

    function updateMenuChoice(menu, value) {
        menu.querySelectorAll('[role="menuitemradio"]').forEach((item) => {
            item.setAttribute('aria-checked', String(item.dataset.menuValue === value));
        });
    }

    function createPanelMenus(signal) {
        let opened;
        const close = (restoreFocus = false) => {
            if (!opened) return;
            const { trigger, menu } = opened;
            opened = null;
            menu.inert = true;
            menu.hidden = true;
            menu.hidePopover?.();
            trigger.setAttribute('aria-expanded', 'false');
            if (restoreFocus) trigger.focus({ preventScroll: true });
        };
        const position = () => {
            if (!opened) return;
            const { trigger, menu } = opened;
            const { clientWidth: width, clientHeight: height } = document.documentElement;
            const anchor = trigger.getBoundingClientRect();
            const scrollRegion = trigger.closest('.hb-fields')?.getBoundingClientRect();
            if (!anchor.height || (scrollRegion && (anchor.bottom <= scrollRegion.top || anchor.top >= scrollRegion.bottom))) {
                close();
                return;
            }
            const edge = 8;
            const gap = 6;
            const below = height - edge - anchor.bottom - gap;
            const above = anchor.top - edge - gap;
            menu.style.minWidth = `${Math.min(width - 2 * edge, Math.max(anchor.width, 144))}px`;
            menu.style.maxWidth = `${width - 2 * edge}px`;
            const desiredHeight = Math.min(240, menu.scrollHeight + 2);
            const opensDown = below >= desiredHeight || below >= above;
            menu.style.maxHeight = `${Math.max(0, Math.min(240, opensDown ? below : above))}px`;
            menu.dataset.side = opensDown ? 'below' : 'above';
            menu.style.left = `${Math.max(edge, Math.min(anchor.left, width - edge - menu.offsetWidth))}px`;
            menu.style.top = `${opensDown ? anchor.bottom + gap : anchor.top - gap - menu.offsetHeight}px`;
        };
        document.addEventListener('pointerdown', (event) => {
            if (!opened) return;
            const { trigger, menu } = opened;
            if (!trigger.contains(event.target) && !menu.contains(event.target)) close();
        }, { signal });
        document.addEventListener('scroll', (event) => {
            if (!opened?.menu.contains(event.target)) position();
        }, { capture: true, signal });
        window.addEventListener('resize', position, { signal });
        signal.addEventListener('abort', () => close(), { once: true });

        function bind(trigger, menu, choose) {
            const getItems = () => [...menu.querySelectorAll('button:not(:disabled)')];
            const focusItem = (item) => {
                if (!item) return;
                item.focus({ preventScroll: true });
                const option = item.getBoundingClientRect();
                const view = menu.getBoundingClientRect();
                if (option.top < view.top) menu.scrollTop -= view.top - option.top;
                if (option.bottom > view.bottom) menu.scrollTop += option.bottom - view.bottom;
            };
            const open = (item) => {
                const target = item || menu.querySelector('[aria-checked="true"]') || getItems()[0];
                if (!target) return;
                if (opened?.menu !== menu) {
                    close();
                    opened = { trigger, menu };
                    menu.inert = false;
                    menu.hidden = false;
                    menu.showPopover?.();
                    trigger.setAttribute('aria-expanded', 'true');
                }
                position();
                if (opened?.menu !== menu) return;
                focusItem(target);
            };
            trigger.addEventListener('click', () => {
                if (opened?.menu === menu) close(true);
                else open();
            });
            trigger.addEventListener('keydown', (event) => {
                if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
                event.preventDefault();
                const items = getItems();
                open(event.key === 'ArrowUp' ? items.at(-1) : items[0]);
            });
            menu.addEventListener('keydown', (event) => {
                const items = getItems();
                const index = items.indexOf(document.activeElement);
                switch (event.key) {
                    case 'ArrowDown': focusItem(items[(index + 1) % items.length]); break;
                    case 'ArrowUp': focusItem(items[(index - 1 + items.length) % items.length]); break;
                    case 'Home': focusItem(items[0]); break;
                    case 'End': focusItem(items.at(-1)); break;
                    case 'Escape': close(true); break;
                    case 'Tab':
                        // 让浏览器从触发按钮继续移动焦点。
                        close(true);
                        return;
                    default: return;
                }
                event.preventDefault();
                event.stopPropagation();
            });
            menu.addEventListener('click', (event) => {
                const item = event.target.closest('button[data-menu-value]');
                if (!item || opened?.menu !== menu) return;
                close(true);
                choose(item.dataset.menuValue);
            });
        }
        return { bind, close, position };
    }

    const cleanRelationNames = (names) => Array.isArray(names)
        ? names.filter((name) => typeof name === 'string').map((name) => name.trim()).filter(Boolean)
        : [];

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

    function animatePanelElement(element, keyframes) {
        if (reducedMotion.matches) return;
        const style = getComputedStyle(element);
        const duration = Number.parseFloat(style.getPropertyValue('--hb-motion-duration'));
        if (!duration) return;
        return element.animate(keyframes, { duration, easing: style.getPropertyValue('--hb-motion-easing').trim() });
    }

    function bindPanelResize(panel, signal) {
        let animation;
        const cancel = () => {
            animation?.cancel();
            animation = undefined;
        };
        signal.addEventListener('abort', cancel, { once: true });
        reducedMotion.addEventListener('change', () => {
            if (reducedMotion.matches) cancel();
        }, { signal });

        const update = (render) => {
            if (panel.hidden || reducedMotion.matches) {
                cancel();
                render();
                return;
            }
            const previousHeight = panel.getBoundingClientRect().height;
            cancel();
            panel.classList.add('hb-resizing');
            let nextHeight;
            try {
                render();
                nextHeight = panel.getBoundingClientRect().height;
            } finally {
                panel.classList.remove('hb-resizing');
            }
            if (Math.abs(nextHeight - previousHeight) < 1) return;
            animation = animatePanelElement(panel, [
                { height: previousHeight + 'px' }, { height: nextHeight + 'px' },
            ]);
        };
        return { update, cancel };
    }

    function createRelationField(field, element, onChange) {
        const input = element.querySelector('input');
        const list = element.querySelector('ol');
        const status = element.querySelector('.hb-relation-status');
        const hint = element.querySelector('.hb-relation-limit');
        const addButton = element.querySelector('.hb-relation-add');
        const addTarget = addButton.parentElement;
        const inputNames = () => input.value.split(/[,，]/).map((name) => name.trim()).filter(Boolean);
        let items = [];

        const updateAdd = () => {
            const full = items.length >= field.max;
            const message = full ? `列表已满（${items.length}/${field.max}）` : '';
            addButton.disabled = full || !inputNames().length;
            addTarget.title = message || (addButton.disabled ? '请先填写名称，名称不能为空' : '');
            if (hint.textContent !== message) hint.textContent = message;
        };

        const render = () => {
            const icons = field.pick === 'community' ? communityIcons() : null;
            const rows = items.map((name, index) => {
                const row = document.createElement('li');
                const avatar = document.createElement('span');
                avatar.className = 'hb-relation-icon';
                avatar.innerHTML = panelIcon(icons ? 'community' : 'hashtag');
                if (icons) {
                    const url = icons.get(name);
                    if (url) {
                        const img = document.createElement('img');
                        img.alt = '';
                        img.hidden = true;
                        img.referrerPolicy = 'no-referrer';
                        img.addEventListener('load', () => { img.hidden = false; });
                        img.addEventListener('error', () => img.remove());
                        img.src = url;
                        avatar.append(img);
                    }
                }
                row.append(avatar);
                const label = document.createElement('span');
                label.className = 'hb-relation-name';
                label.textContent = name;
                row.append(label);
                for (const [icon, title, offset] of [['up', '上移', -1], ['down', '下移', 1], ['close', '移除', 0]]) {
                    const control = document.createElement('button');
                    control.type = 'button';
                    control.className = 'hb-button hb-relation-control';
                    control.innerHTML = panelIcon(icon);
                    control.title = title;
                    control.setAttribute('aria-label', `${title}${name}`);
                    const target = index + offset;
                    control.disabled = target < 0 || target >= items.length;
                    control.addEventListener('click', () => {
                        const animate = offset && !reducedMotion.matches;
                        const previousTop = animate ? new Map(items.map((item, i) => [
                            item, list.children[i].getBoundingClientRect().top,
                        ])) : null;
                        items.splice(index, 1);
                        if (offset) items.splice(target, 0, name);
                        status.textContent = offset ? `${name}已移至第 ${target + 1} 项` : `已移除${name}`;
                        render();
                        onChange();
                        const nextRow = list.children[Math.min(target, items.length - 1)];
                        const controls = nextRow?.querySelectorAll('button');
                        const next = controls?.[offset === -1 ? 0 : offset === 1 ? 1 : 2];
                        (next && !next.disabled ? next : controls?.[2] || input).focus({ preventScroll: true });
                        if (!previousTop) return;
                        items.forEach((item, i) => {
                            const row = list.children[i];
                            const delta = previousTop.get(item) - row.getBoundingClientRect().top;
                            if (delta) animatePanelElement(row, [
                                { transform: `translateY(${delta}px)` }, { transform: 'translateY(0)' },
                            ]);
                        });
                    });
                    row.append(control);
                }
                return row;
            });
            list.replaceChildren(...rows);
            updateAdd();
        };

        const add = (names, picked = false) => {
            const incoming = cleanRelationNames(names);
            const before = items.length;
            const unique = [...new Set([...items, ...incoming])];
            items = unique.slice(0, field.max);
            if (picked && items.length > before) {
                status.textContent = `已添加「${items.at(-1)}」（${items.length}/${field.max}）`;
            } else if (unique.length > field.max && !picked) {
                status.textContent = `已添加 ${items.length - before} 项，超出上限的名称未加入`;
            } else {
                status.textContent = picked && incoming.length && items.includes(incoming[0])
                    ? `「${incoming[0]}」已在列表中` : '';
            }
            render();
        };
        const commitInput = () => {
            const names = inputNames();
            if (!names.length || items.length >= field.max) return;
            input.value = '';
            add(names);
            onChange();
        };
        addButton.addEventListener('click', () => {
            commitInput();
            input.focus({ preventScroll: true });
        });
        input.addEventListener('input', updateAdd);
        updateAdd();
        input.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' || event.isComposing) return;
            event.preventDefault();
            commitInput();
        });
        const pick = element.querySelector('.hb-pick');
        pick.addEventListener('click', () => startPick(field.pick, (name, item) => {
            if (field.pick === 'community') rememberCommunityIcon(name, item);
            add([name], true);
            onChange();
        }, pick));
        return {
            read(commit = true) {
                if (commit) commitInput();
                return [...items];
            },
            write(names) {
                input.value = '';
                items = [];
                add(names);
            },
        };
    }

    const pendingUndo = new Map();
    let lastPanelTop;

    function measureEditor(shifted, offset, viewportWidth) {
        const title = document.querySelector('.editor-title__container');
        const body = document.querySelector('.image-text__edit-content');
        if (!title || !body) return null;

        const scope = body.closest('main, [role="main"]') || document.body;
        const readBounds = (element) => {
            const bounds = element.getBoundingClientRect();
            const correction = shifted?.contains(element) ? offset : 0;
            return { left: bounds.left + correction, right: bounds.right + correction,
                top: bounds.top, bottom: bounds.bottom, width: bounds.width, height: bounds.height };
        };
        const bodyBounds = readBounds(body);
        const titleBounds = readBounds(title);
        if (!titleBounds.width || !bodyBounds.width) return null;
        const preview = [...scope.querySelectorAll('[class*="preview"], h1, h2, h3, h4, [role="heading"]')]
            .filter((element) => !body.contains(element) &&
                (String(element.className).includes('preview') || element.textContent.trim() === '预览'))
            .find((element) => {
                const bounds = readBounds(element);
                return bounds.width && bounds.height && bounds.left >= bodyBounds.right - 10 &&
                    bounds.top < bodyBounds.bottom && bounds.bottom > titleBounds.top;
            });
        const previewBounds = preview ? readBounds(preview) : bodyBounds;
        const content = {
            left: Math.min(titleBounds.left, bodyBounds.left, previewBounds.left),
            right: Math.max(titleBounds.right, bodyBounds.right, previewBounds.right),
        };
        let layout;
        for (let candidate = body.parentElement; candidate && candidate !== document.body; candidate = candidate.parentElement) {
            if (candidate.contains(title) && (!preview || candidate.contains(preview))) {
                const style = getComputedStyle(candidate);
                const canMove = candidate === shifted || style.position === 'static' ||
                    (style.position === 'relative' && ['auto', '0px'].includes(style.left) && style.right === 'auto');
                const bounds = readBounds(candidate);
                if (canMove && bounds.left <= content.left + 1 && bounds.right >= content.right - 1) {
                    const bounded = bounds.left > 0 && bounds.right < viewportWidth;
                    if (bounded) layout = { element: candidate, left: bounds.left, right: preview ? content.right : bounds.right };
                    else {
                        // A full-width wrapper can still contain a bounded editor and preview.
                        layout ||= { element: candidate, ...content };
                        break;
                    }
                }
            }
            if (candidate === scope) break;
        }
        return layout;
    }

    function bindEditorAvoidance(panel, signal, onPositionChange) {
        const minPanelWidth = 280;
        const gap = 12;
        let shifted;
        let offset = 0;
        let observedEditor;
        let pendingUpdate;
        const resetOffset = () => {
            shifted?.removeAttribute('data-hb-editor-offset');
            shifted?.style.removeProperty('--hb-editor-offset');
            shifted = null;
            offset = 0;
        };
        const setPanelPosition = (width = 0, right = 0) => {
            const values = [
                ['--hb-avoid-width', width ? width + 'px' : ''],
                ['--hb-docked-right', right ? right + 'px' : ''],
            ];
            let changed = false;
            for (const [property, value] of values) {
                if (panel.style.getPropertyValue(property) === value) continue;
                if (value) panel.style.setProperty(property, value);
                else panel.style.removeProperty(property);
                changed = true;
            }
            if (changed) onPositionChange();
        };
        const update = () => {
            if (signal.aborted || panel.hidden) { resetOffset(); setPanelPosition(); return; }
            const viewportWidth = document.documentElement.clientWidth;
            const style = getComputedStyle(panel);
            const edge = Number.parseFloat(style.getPropertyValue('--hb-edge')) || 8;
            const preferredWidth = Number.parseFloat(style.getPropertyValue('--hb-panel-width')) || 400;
            const layout = measureEditor(shifted, offset, viewportWidth);
            if (layout?.element !== observedEditor) {
                if (observedEditor) resizeObserver.unobserve(observedEditor);
                observedEditor = layout?.element;
                if (observedEditor) resizeObserver.observe(observedEditor);
            }
            if (!layout) { resetOffset(); setPanelPosition(); return; }
            if (shifted !== layout.element) resetOffset();
            const rightSpace = Math.floor(viewportWidth - edge - gap - layout.right);
            const leftSpace = Math.floor(layout.left - edge);
            const availableWidth = Math.min(preferredWidth, rightSpace + Math.max(0, leftSpace));
            if (availableWidth < minPanelWidth || leftSpace < 0) { resetOffset(); setPanelPosition(); return; }
            const unusedRightSpace = Math.max(0, rightSpace - availableWidth);
            setPanelPosition(availableWidth < preferredWidth ? availableWidth : 0, edge + unusedRightSpace);
            const distance = Math.max(0, availableWidth - rightSpace);
            if (!distance) { resetOffset(); return; }
            if (distance === offset) return;
            shifted = layout.element;
            offset = distance;
            shifted.style.setProperty('--hb-editor-offset', '-' + offset + 'px');
            shifted.setAttribute('data-hb-editor-offset', '');
        };
        const schedule = () => {
            if (panel.hidden || pendingUpdate !== undefined) return;
            pendingUpdate = setTimeout(() => {
                pendingUpdate = undefined;
                update();
            }, 16);
        };
        const observer = new MutationObserver(schedule);
        const resizeObserver = new ResizeObserver(schedule);
        const stopObserving = () => {
            observer.disconnect();
            resizeObserver.disconnect();
            observedEditor = undefined;
            if (pendingUpdate !== undefined) clearTimeout(pendingUpdate);
            pendingUpdate = undefined;
            resetOffset();
            setPanelPosition();
        };
        window.addEventListener('resize', schedule, { signal });
        window.visualViewport?.addEventListener('resize', schedule, { signal });
        window.addEventListener('hb-editor-route', schedule, { signal });
        signal.addEventListener('abort', stopObserving, { once: true });
        return (open) => {
            if (!open) { stopObserving(); return; }
            observer.observe(document.body, { childList: true, subtree: true });
            resizeObserver.observe(document.documentElement);
            update();
        };
    }

    function positionPanelPopups() {
        const panel = document.getElementById('hb-tpl-panel');
        const root = panel?.closest('#hb-tpl-ui');
        const dialog = document.querySelector('#hb-template-dialog[open]');
        const dock = document.getElementById('hb-undo-dock');
        if (!dialog && !dock) {
            root?.style.removeProperty('--hb-popup-space');
            return;
        }
        const width = document.documentElement.clientWidth;
        const height = document.documentElement.clientHeight;
        const edge = width <= 420 || height <= 540 ? 8 : 16;
        const gap = 8;
        const visible = panel && !panel.hidden;
        const panelLeft = visible ? panel.getBoundingClientRect().left : Math.max(edge, width - edge - 400);
        const sideWidth = panelLeft - gap - 8;
        const dialogBeside = sideWidth >= 232;
        const dockBeside = sideWidth >= 200;
        const setSize = (popup, beside, preferredWidth, compactHeight) => {
            popup.style.width = `${Math.min(preferredWidth, beside ? sideWidth : width - 16)}px`;
            popup.style.maxHeight = `${beside ? height - 16 : compactHeight}px`;
        };
        if (dialog) setSize(dialog, dialogBeside, 360, Math.floor(height * .44));
        if (dock) {
            setSize(dock, dockBeside, 244, Math.min(88, Math.floor(height * .26)));
            if (dockBeside) dock.style.maxHeight = `${Math.min(240, Math.floor(height * .4))}px`;
        }
        const stackHeight = dialog && dock ? dialog.offsetHeight + dock.offsetHeight + gap : 0;
        const stackBeside = stackHeight > 0 && dialogBeside && dockBeside && stackHeight <= height - 16;
        // 空间不足以同时展示时，仍继续撤回计时。
        const hideDock = stackHeight > 0 && dialogBeside === dockBeside && !stackBeside;
        if (dock) dock.style.visibility = hideDock ? 'hidden' : '';
        const above = dialog && !dialogBeside ? dialog : dock && !dockBeside && !hideDock ? dock : null;
        if (root) root.style.setProperty('--hb-popup-space', `${above ? above.offsetHeight + gap : 0}px`);

        if (visible) lastPanelTop = panel.offsetTop;
        const panelTop = lastPanelTop ?? edge + (above ? above.offsetHeight + gap : 0);
        const place = (popup, beside, anchorTop = panelTop) => {
            const x = beside ? panelLeft - gap - popup.offsetWidth : panelLeft;
            const y = beside ? anchorTop : anchorTop - gap - popup.offsetHeight;
            popup.style.left = `${Math.max(8, Math.min(x, width - 8 - popup.offsetWidth))}px`;
            popup.style.top = `${Math.max(8, Math.min(y, height - 8 - popup.offsetHeight))}px`;
        };
        if (stackBeside) {
            const top = Math.min(panelTop, height - 8 - stackHeight);
            place(dock, true, top);
            place(dialog, true, top + dock.offsetHeight + gap);
        } else {
            if (dialog) place(dialog, dialogBeside);
            if (dock && !hideDock) place(dock, dockBeside);
        }
    }

    window.addEventListener('resize', positionPanelPopups);

    function offerTemplateUndo(type, before, after, previousOrder, message) {
        const id = before.id;
        const key = `${type}:${id}`;
        pendingUndo.get(key)?.();
        let dock = document.getElementById('hb-undo-dock');
        if (!dock) {
            dock = document.createElement('section');
            dock.id = 'hb-undo-dock';
            dock.dataset.theme = document.getElementById('hb-tpl-ui')?.dataset.theme || 'light';
            dock.setAttribute('aria-label', '模板操作');
            document.body.append(dock);
        }
        const toast = document.createElement('div');
        const status = document.createElement('span');
        status.setAttribute('role', 'status');
        const undo = document.createElement('button');
        undo.type = 'button';
        undo.textContent = '撤回';
        undo.setAttribute('aria-label', `撤回：${message}`);
        toast.append(status, undo);
        dock.prepend(toast);
        status.textContent = `${message} · 可在 15 秒内撤回`;
        positionPanelPopups();
        const deadline = Date.now() + 15000;
        const dismiss = () => {
            const restoreFocus = document.activeElement === undo;
            clearTimeout(timer);
            pendingUndo.delete(key);
            toast.remove();
            if (!dock.childElementCount) dock.remove();
            positionPanelPopups();
            if (restoreFocus) {
                const panel = document.getElementById('hb-tpl-panel');
                document.getElementById(panel && !panel.hidden ? 'tpl-select' : 'hb-tpl-toggle')?.focus();
            }
        };
        const timer = setTimeout(dismiss, 15000);
        pendingUndo.set(key, dismiss);
        undo.addEventListener('click', () => {
            try {
                const templates = loadTpls(type);
                const currentIndex = templates.findIndex((template) => template.id === id);
                if (Date.now() >= deadline || templates[currentIndex]?.revision !== after?.revision) {
                    alert('撤回已过期，或该模板已有更新。');
                    return;
                }
                const restored = { ...before, revision: crypto.randomUUID() };
                if (currentIndex >= 0) templates[currentIndex] = restored;
                else {
                    const index = previousOrder.indexOf(id);
                    const following = new Set(previousOrder.slice(index + 1));
                    const preceding = new Set(previousOrder.slice(0, index));
                    const next = templates.findIndex((template) => following.has(template.id));
                    const prior = templates.findLastIndex((template) => preceding.has(template.id));
                    templates.splice(next >= 0 ? next : prior >= 0 ? prior + 1 : Math.min(index, templates.length), 0, restored);
                }
                saveTpls(type, templates);
                document.dispatchEvent(new CustomEvent('hb-template-undo', {
                    detail: {
                        type, id, restored, replacedRevision: after?.revision,
                        replacedFields: after?.fields !== before.fields ? after?.fields : null,
                    },
                }));
            } catch (error) {
                alert(error.message);
            } finally {
                dismiss();
            }
        });
    }

    let panelEvents;

    function bindFillButton(button, label, result, adapter, readForm, signal) {
        let resetTimer;
        signal.addEventListener('abort', () => {
            clearTimeout(resetTimer);
            activeFill?.controller.abort();
        }, { once: true });
        button.addEventListener('click', async () => {
            if (activeFill) return;
            const controller = new AbortController();
            const path = location.pathname;
            activeFill = { path, controller };
            label.textContent = '填充中…';
            result.textContent = '';
            button.disabled = true;
            try {
                const session = createFillSession(path, controller.signal, (status) => {
                    result.textContent = status === '填充中…' ? '' : status;
                });
                const missing = await adapter.apply(readForm(), session);
                label.textContent = missing.length ? '部分未填入' : '已填入';
                result.textContent = missing.length ? `未填入：${missing.join('、')}` : '';
            } catch (error) {
                const canceled = error?.name === 'AbortError';
                label.textContent = canceled ? '已取消' : '出错';
                result.textContent = canceled ? '填入已取消，已写入的内容保留在原草稿。' : '填入失败，请检查编辑器后重试。';
                if (!canceled) console.error('[发布模板助手]', error);
            } finally {
                controller.abort();
                activeFill = null;
                if (!signal.aborted) resetTimer = setTimeout(() => {
                    label.textContent = '填入编辑器';
                    button.disabled = false;
                }, 1500);
            }
        });
    }

    function ensurePanelStyles() {
        if (!document.getElementById('hb-tpl-style')) {
            const style = document.createElement('style');
            style.id = 'hb-tpl-style';
            style.textContent = `
      :is(#hb-tpl-ui, #hb-undo-dock) {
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
        --hb-toggle-bottom: max(var(--hb-edge), env(safe-area-inset-bottom, 0px));
        --hb-toggle-height: 34px;
        --hb-panel-bottom: calc(var(--hb-toggle-bottom) + var(--hb-toggle-height) + 8px);
        --hb-padding: 16px;
        --hb-popup-space: 0px;
        --hb-panel-width: 400px;
        --hb-motion-duration: 160ms;
        --hb-motion-easing: cubic-bezier(.2, .65, .3, 1);
        color: var(--hb-text);
        font: 14px/1.45 system-ui, sans-serif;
      }
      :is(#hb-tpl-ui, #hb-undo-dock)[data-theme="dark"] {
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
      #hb-undo-dock button, #hb-tpl-ui :is(button, select, input, textarea) {
        box-sizing: border-box;
        color: var(--hb-text);
        font: inherit;
      }
      :is(#hb-tpl-ui, #hb-undo-dock) button {
        min-height: 34px;
        padding: 5px 10px;
        border: 1px solid var(--hb-line);
        border-radius: 8px;
        background: var(--hb-surface);
        font-weight: 600;
        cursor: pointer;
      }
      :is(#hb-tpl-ui, #hb-undo-dock) button:not(:disabled):hover { background: var(--hb-hover); }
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
      :is(#hb-tpl-ui, #hb-undo-dock) :is(button, select, input, textarea):focus-visible {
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
        min-height: var(--hb-toggle-height);
        z-index: 99998;
        box-shadow: var(--hb-shadow);
      }
      :is(#hb-tpl-panel, #hb-tpl-panel .hb-menu, #hb-tpl-panel .grp-reprint, #hb-tpl-panel .grp-original) {
        --hb-motion-offset: -4px;
        transition-property: opacity, translate, display;
        transition-duration: var(--hb-motion-duration);
        transition-timing-function: var(--hb-motion-easing);
        transition-behavior: allow-discrete;
      }
      :is(#hb-tpl-panel, #hb-tpl-panel .hb-menu, #hb-tpl-panel .grp-reprint, #hb-tpl-panel .grp-original)[hidden] {
        display: none;
        opacity: 0;
        translate: 0 var(--hb-motion-offset);
        pointer-events: none;
      }
      @starting-style {
        :is(#hb-tpl-panel, #hb-tpl-panel .hb-menu, #hb-tpl-panel .grp-reprint, #hb-tpl-panel .grp-original):not([hidden]) {
          opacity: 0;
          translate: 0 var(--hb-motion-offset);
        }
      }
      [data-hb-editor-offset] {
        position: relative;
        left: var(--hb-editor-offset);
      }
      #hb-tpl-panel {
        position: fixed;
        right: var(--hb-docked-right, var(--hb-edge));
        bottom: var(--hb-panel-bottom);
        z-index: 99999;
        display: flex;
        flex-direction: column;
        box-sizing: border-box;
        width: min(var(--hb-avoid-width, var(--hb-panel-width)), calc(100% - 2 * var(--hb-edge)));
        max-height: calc(100vh - var(--hb-panel-bottom) - var(--hb-edge) - var(--hb-popup-space));
        max-height: calc(100dvh - var(--hb-panel-bottom) - var(--hb-edge) - var(--hb-popup-space));
        overflow: hidden;
        border: 1px solid var(--hb-line);
        border-radius: 16px;
        background: var(--hb-surface);
        box-shadow: var(--hb-shadow);
        --hb-motion-offset: 6px;
        transition-property: opacity, translate, display, background-color, border-color, box-shadow;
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
      #hb-tpl-panel .hb-menu-control { flex: none; min-width: 0; }
      #hb-tpl-panel .hb-menu-trigger { justify-content: space-between; }
      #hb-tpl-panel .hb-menu-leading { display: inline-flex; }
      #hb-tpl-panel .hb-menu-leading[hidden] { display: none; }
      #hb-tpl-panel .hb-menu {
        position: fixed;
        z-index: 100001;
        inset: auto;
        margin: 0;
        display: grid;
        gap: 2px;
        box-sizing: border-box;
        width: max-content;
        padding: 6px;
        overflow: auto;
        overscroll-behavior: contain;
        border: 1px solid var(--hb-line);
        border-radius: 10px;
        background: var(--hb-surface);
        color: var(--hb-text);
        box-shadow: var(--hb-shadow);
        transition-property: opacity, translate, display, overlay;
      }
      #hb-tpl-panel .hb-menu[data-side="above"] { --hb-motion-offset: 4px; }
      #hb-tpl-panel .hb-menu button {
        justify-content: flex-start;
        min-width: 0;
        text-align: start;
        border-color: transparent;
      }
      #hb-tpl-panel .hb-menu button[aria-checked="true"] { background: var(--hb-hover); }
      #hb-tpl-panel .hb-menu button[aria-checked="true"]::after {
        content: '';
        flex: none;
        width: 5px;
        height: 9px;
        margin-inline: auto 2px;
        border: solid var(--hb-accent);
        border-width: 0 2px 2px 0;
        rotate: 45deg;
      }
      #hb-tpl-panel .hb-template-choice { flex: 1; min-width: 0; }
      #hb-tpl-panel :is(.hb-template-choice, .hb-field-choice) .hb-menu-trigger {
        width: 100%;
        border-color: var(--hb-control-line);
      }
      #hb-tpl-panel :is(.hb-menu-current, .hb-menu button span) {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      #hb-tpl-panel .hb-menu-current { flex: 1; min-width: 0; text-align: start; }
      #hb-tpl-panel .hb-template-heading { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
      #hb-tpl-save-status { margin-bottom: 4px; color: var(--hb-muted); font-size: 12px; }
      #hb-tpl-save-status[data-state="saved"] { color: var(--hb-accent); }
      #hb-tpl-panel :is(.hb-header, .hb-actions, #hb-tpl-title, #tpl-select, label[for="tpl-select"]) {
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
      #hb-tpl-ui :is(textarea, input:not([type="checkbox"])) {
        width: 100%;
        min-width: 0;
        min-height: 34px;
        padding: 5px 8px;
        border: 1px solid var(--hb-control-line);
        border-radius: 8px;
        background: var(--hb-surface);
        transition: background-color var(--hb-motion-duration), border-color var(--hb-motion-duration),
          color var(--hb-motion-duration);
      }
      #hb-tpl-ui :is(input, textarea)::placeholder { color: var(--hb-muted); opacity: 1; }
      #hb-tpl-panel textarea { display: block; min-height: 88px; resize: vertical; }
      #hb-tpl-panel fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
      #hb-tpl-panel .hb-checks { display: flex; flex-wrap: wrap; gap: 6px 12px; }
      #hb-tpl-panel .hb-check { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
      #hb-tpl-panel .hb-check input { margin: 0; accent-color: var(--hb-accent); }
      #hb-tpl-panel .hb-row button { flex: none; }
      #hb-tpl-panel .hb-delete { color: var(--hb-danger); }
      #hb-tpl-panel .hb-relation-field {
        padding: 8px;
        border: 1px solid var(--hb-line);
        border-radius: 10px;
      }
      #hb-tpl-panel .hb-relation-entry { flex-wrap: wrap; gap: 6px; }
      #hb-tpl-panel .hb-relation-entry input { flex: 1 1 6em; }
      #hb-tpl-panel .hb-relation-add:disabled { pointer-events: none; }
      #hb-tpl-panel .hb-relation-list {
        display: grid;
        gap: 4px;
        list-style: none;
        margin: 6px 0 0;
        padding: 0;
      }
      #hb-tpl-panel .hb-relation-list:empty { margin: 0; }
      #hb-tpl-panel .hb-relation-list li {
        display: flex;
        align-items: center;
        gap: 5px;
        padding: 4px 6px;
        border: 1px solid var(--hb-line);
        border-radius: 8px;
        background: var(--hb-surface);
      }
      #hb-tpl-panel .hb-relation-name { flex: 1; min-width: 0; overflow-wrap: anywhere; }
      #hb-tpl-panel .hb-relation-control {
        flex: none;
        width: 28px;
        min-height: 28px;
        padding: 0;
      }
      #hb-tpl-panel .hb-relation-icon {
        position: relative;
        display: grid;
        place-items: center;
        flex: none;
        width: 24px;
        height: 24px;
        overflow: hidden;
        border-radius: 6px;
        background: var(--hb-hover);
        color: var(--hb-muted);
      }
      #hb-tpl-panel .hb-relation-icon img {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        object-fit: cover;
      }
      #hb-tpl-panel .hb-relation-icon img[hidden] { display: none; }
      #hb-tpl-panel :is(.hb-relation-status, .hb-relation-limit) { color: var(--hb-muted); font-size: 12px; }
      #hb-tpl-panel :is(.hb-relation-status, .hb-relation-limit):not(:empty) { display: block; margin-top: 4px; }
      #hb-tpl-panel .hb-field-group {
        padding-inline-start: 12px;
        border-inline-start: 2px solid var(--hb-line);
        margin-block: 12px;
      }
      /* 模板切换时先按最终字段布局测量面板，避免退场字段占位。 */
      #hb-tpl-panel.hb-resizing :is(.grp-reprint, .grp-original) { transition: none; }
      #hb-tpl-panel .hb-actions {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 6px 8px;
        border-top: 1px solid var(--hb-line);
      }
      #hb-tpl-panel .hb-actions .hb-button { min-width: 0; }
      #hb-tpl-panel .hb-field-change {
        display: inline-block;
        margin-inline: 6px;
        color: var(--hb-accent);
        font-size: 12px;
        font-weight: 600;
      }
      #hb-tpl-panel .hb-field-change[hidden] { display: none; }
      #hb-tpl-panel .hb-field-heading { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; margin-bottom: 4px; }
      #hb-tpl-panel .hb-field-heading > .hb-label { margin: 0; }
      #hb-tpl-panel .hb-field-heading > .hb-field-change { margin-inline: 0; }
      #hb-tpl-panel .hb-field[data-hb-changed] :is(textarea, input:not([type="checkbox"]), .hb-menu-trigger),
      #hb-tpl-panel .hb-relation-field[data-hb-changed] { border-color: var(--hb-accent); }
      #hb-tpl-panel .hb-field[data-hb-changed] legend { color: var(--hb-accent); }
      #hb-tpl-panel #tpl-discard:not(:disabled) { color: var(--hb-accent); }
      #hb-fill-result {
        grid-column: 1 / -1;
        color: var(--hb-muted);
        font-size: 12px;
        overflow-wrap: anywhere;
      }
      #hb-fill-result:empty { display: none; }
      #hb-template-dialog {
        position: fixed;
        inset: auto;
        margin: 0;
        box-sizing: border-box;
        width: min(360px, calc(100% - 24px));
        max-height: calc(100% - 24px);
        padding: 16px;
        border: 1px solid var(--hb-line);
        border-radius: 14px;
        background: var(--hb-surface);
        color: var(--hb-text);
        box-shadow: var(--hb-shadow);
      }
      #hb-template-dialog::backdrop { background: #101a2a70; }
      #hb-template-dialog h3 { margin: 0 0 6px; font: 700 17px/1.3 system-ui, sans-serif; }
      #hb-template-dialog p { margin: 0 0 12px; color: var(--hb-muted); overflow-wrap: anywhere; }
      #hb-template-dialog input { margin-top: 4px; }
      #hb-template-dialog .hb-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
      #hb-undo-dock {
        position: fixed;
        z-index: 100000;
        display: grid;
        align-content: start;
        gap: 4px;
        width: min(244px, calc(100% - 16px));
        max-height: min(40vh, 240px);
        overflow: auto;
        overscroll-behavior: contain;
      }
      #hb-undo-dock > div {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 4px 6px;
        border: 1px solid var(--hb-line);
        border-radius: 9px;
        background: var(--hb-surface);
      }
      #hb-undo-dock span { flex: 1; overflow-wrap: anywhere; }
      @media (max-width: 420px), (max-height: 540px) {
        #hb-tpl-ui { --hb-edge: 8px; --hb-padding: 10px; }
      }
      @media (max-height: 540px) {
        #hb-tpl-panel .hb-header, #hb-tpl-panel .hb-actions { padding-block: 6px; }
      }
      @media (prefers-reduced-motion: reduce) {
        #hb-tpl-ui { --hb-motion-duration: 0ms; }
        #hb-tpl-ui .hb-button:not(:disabled):active { translate: none; }
      }
    `;
            document.head.appendChild(style);
        }
    }

    // 根据 fields 生成表单 HTML
    function renderPanelField(f) {
        const relationClass = f.pick ? ' hb-relation-field' : '';
        const changed = '<span class="hb-field-change" hidden>已修改</span>';
        const wrap = (inner) => {
            return `<div class="hb-field${relationClass}">
                <div class="hb-field-heading"><label class="hb-label" for="fld-${f.key}">${f.label}</label>${changed}</div>${inner}</div>`;
        };
        if (f.type === 'text') {
            const input = `<input id="fld-${f.key}" ${f.attr || ''} ${f.pick ? `aria-describedby="hb-limit-${f.key}"` : ''} placeholder="${f.ph || ''}">`;
            if (f.pick) return wrap(`
                <div class="hb-row hb-relation-entry">
                    ${input}
                    <span><button type="button" class="hb-button hb-relation-add" disabled>${panelIcon('plus')}<span>添加</span></button></span>
                    <button type="button" class="hb-pick">从列表选</button>
                </div>
                <span class="hb-relation-limit" id="hb-limit-${f.key}"></span>
                <span class="hb-relation-status" role="status"></span>
                <ol class="hb-relation-list" role="list" aria-label="${f.label}已选条目"></ol>`);
            return wrap(input);
        }
        if (f.type === 'textarea') return wrap(`<textarea id="fld-${f.key}" placeholder="${f.ph || ''}"></textarea>`);
        if (f.type === 'select') {
            return wrap(renderMenuControl(`fld-${f.key}`, f.label, 'hb-field-choice'));
        }
        if (f.type === 'checkbox') {
            const boxes = f.opts.map((o) => `<label class="hb-check"><input type="checkbox" value="${o}">${o}</label>`).join('');
            return `<fieldset class="hb-field" id="fld-${f.key}">
                <legend>${f.label}${changed}</legend><div class="hb-checks">${boxes}</div></fieldset>`;
        }
        return '';
    }

    function renderPanelFields(fields) {
        const groups = new Map();
        for (const field of fields) {
            if (!field.group) continue;
            if (!groups.has(field.group)) groups.set(field.group, []);
            groups.get(field.group).push(field);
        }
        const rendered = new Set();
        return fields.map((field) => {
            if (!field.group) return renderPanelField(field);
            if (rendered.has(field.group)) return '';
            rendered.add(field.group);
            return `<div class="hb-field-group grp-${field.group}" hidden inert>${groups.get(field.group).map(renderPanelField).join('')}</div>`;
        }).join('');
    }

    function normalizeFieldValue(field, value) {
        if (field.type === 'select') return field.opts.includes(value) ? value : '';
        if (field.type === 'checkbox') return field.opts.filter((item) => Array.isArray(value) && value.includes(item));
        if (field.pick) return [...new Set(cleanRelationNames(value))].slice(0, field.max);
        const text = String(value || '');
        return field.type === 'textarea' ? text.replace(/\r\n?/g, '\n') : text.replace(/[\r\n]/g, '');
    }

    function bindTemplateForm(fields, p, $, menus, onChange) {
        const selections = new Map();
        const refreshGroups = () => {
            if (!selections.has('contentDecl')) return;
            const group = { '转载': 'grp-reprint', '原创': 'grp-original' }[selections.get('contentDecl').read()];
            p.querySelectorAll('.grp-reprint, .grp-original').forEach((element) => {
                const hidden = !group || !element.classList.contains(group);
                element.hidden = hidden;
                element.inert = hidden;
            });
        };
        fields.filter((field) => field.type === 'select').forEach((field) => {
            const trigger = $(`fld-${field.key}`);
            const menu = $(`fld-${field.key}-menu`);
            const options = field.opts.map((value, index) => ({ value, label: (field.optLabels || field.opts)[index] }));
            let value = field.opts[0];
            const write = (next) => {
                value = normalizeFieldValue(field, next);
                setMenuLabel(trigger, options.find((option) => option.value === value)?.label || '未选择');
                updateMenuChoice(menu, value);
            };
            renderMenuOptions(menu, options, value);
            write(value);
            menus.bind(trigger, menu, (next) => {
                write(next);
                refreshGroups();
                onChange();
            });
            selections.set(field.key, { read: () => value, write });
        });
        refreshGroups();

        const relations = new Map(fields.filter((field) => field.pick).map((field) => [
            field.key, createRelationField(field, $(`fld-${field.key}`).closest('.hb-field'), onChange),
        ]));
        const fieldRegion = p.querySelector('.hb-fields');
        fieldRegion.addEventListener('input', onChange);
        fieldRegion.addEventListener('change', onChange);

        // 读表单 → 模板对象
        const readForm = (commitRelations = true) => {
            const t = {};
            fields.forEach((f) => {
                if (f.type === 'checkbox') {
                    t[f.key] = [...p.querySelectorAll(`#fld-${f.key} input:checked`)].map((c) => c.value);
                } else if (f.pick) {
                    t[f.key] = relations.get(f.key).read(commitRelations);
                } else if (f.type === 'select') {
                    t[f.key] = selections.get(f.key).read();
                } else {
                    t[f.key] = $(`fld-${f.key}`).value;
                }
            });
            return t;
        };

        // 模板字段 → 写回表单
        const writeForm = (t) => {
            fields.forEach((f) => {
                if (f.type === 'checkbox') {
                    const checked = normalizeFieldValue(f, t[f.key]);
                    p.querySelectorAll(`#fld-${f.key} input`).forEach((c) => (c.checked = checked.includes(c.value)));
                } else if (f.pick) {
                    relations.get(f.key).write(t[f.key]);
                } else if (f.type === 'select') {
                    selections.get(f.key).write(t[f.key]);
                } else if ($(`fld-${f.key}`)) {
                    $(`fld-${f.key}`).value = t[f.key] || '';
                }
            });
            refreshGroups();
            onChange();
        };
        const fieldElements = new Map(fields.map(({ key }) => [key, $('fld-' + key).closest('.hb-field')]));
        const changedFields = (storedFields) => {
            if (!storedFields) return new Set();
            const current = readForm(false);
            return new Set(fields.filter((field) => {
                if (field.pick && $('fld-' + field.key).value.trim()) return true;
                const value = current[field.key];
                const stored = normalizeFieldValue(field, storedFields[field.key]);
                return Array.isArray(value)
                    ? value.length !== stored.length || value.some((item, index) => item !== stored[index])
                    : value !== stored;
            }).map(({ key }) => key));
        };
        const markChanges = (changed) => {
            const hiddenChange = [...changed].some((key) => fieldElements.get(key).closest('.hb-field-group[hidden]'));
            for (const [key, element] of fieldElements) {
                const indicatesHiddenChange = key === 'contentDecl' && hiddenChange;
                const dirty = changed.has(key) || indicatesHiddenChange;
                element.toggleAttribute('data-hb-changed', dirty);
                const marker = element.querySelector('.hb-field-change');
                const text = indicatesHiddenChange ? '有隐藏字段修改' : '已修改';
                if (marker.textContent !== text) marker.textContent = text;
                marker.hidden = !dirty;
            }
        };
        return { readForm, writeForm, changedFields, markChanges };
    }

    function bindTemplateDialog(dialog, panelSignal) {
        const $ = (id) => dialog.querySelector('#' + id);
        const nameInput = $('hb-dialog-name');
        const dialogForm = dialog.querySelector('form');
        const confirmButton = $('hb-dialog-confirm');
        let finishDialog;
        const closeTemplateDialog = (result) => {
            if (!dialog.open) return;
            dialog.close();
            positionPanelPopups();
            finishDialog?.(result);
            finishDialog = null;
        };
        nameInput.addEventListener('input', () => nameInput.setCustomValidity(''));
        nameInput.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' || event.isComposing) return;
            event.preventDefault();
            dialogForm.requestSubmit(confirmButton);
        });
        dialogForm.addEventListener('submit', (event) => {
            event.preventDefault();
            if (event.submitter !== confirmButton) {
                closeTemplateDialog(null);
                return;
            }
            const name = nameInput.value.trim();
            if (nameInput.required && !name) {
                nameInput.setCustomValidity('请输入模板名称。');
                nameInput.reportValidity();
                return;
            }
            closeTemplateDialog(name);
        });
        dialog.addEventListener('cancel', (event) => {
            event.preventDefault();
            closeTemplateDialog(null);
        });
        panelSignal.addEventListener('abort', () => closeTemplateDialog(null), { once: true });

        return ({ title, message, actionLabel, name, nameRequired = false }) => {
            if (dialog.open) return Promise.resolve(null);
            const showName = name !== undefined;
            $('hb-dialog-title').textContent = title;
            $('hb-dialog-message').textContent = message;
            confirmButton.textContent = actionLabel;
            $('hb-dialog-name-field').hidden = !showName;
            nameInput.disabled = !showName;
            nameInput.required = nameRequired;
            nameInput.value = name || '';
            nameInput.setCustomValidity('');
            dialog.showModal();
            positionPanelPopups();
            if (showName) {
                nameInput.focus();
                nameInput.select();
            } else $('hb-dialog-cancel').focus();
            return new Promise((resolve) => { finishDialog = resolve; });
        };
    }

    function buildPanel(pageType, adapter) {
        if (document.getElementById('hb-tpl-ui')) return;

        ensurePanelStyles();

        const root = document.createElement('div');
        root.id = 'hb-tpl-ui';
        root.innerHTML = `
      <button type="button" class="hb-button" id="hb-tpl-toggle" aria-controls="hb-tpl-panel" aria-expanded="false">${panelIcon('templates')}<span>${adapter.label}模板</span></button>
      <section id="hb-tpl-panel" aria-labelledby="hb-tpl-title" hidden inert>
        <header class="hb-header">
          <div class="hb-heading">
            <h3 id="hb-tpl-title">${adapter.label}发布模板</h3>
            ${renderMenuControl('hb-tpl-theme', '主题')}
            <button type="button" class="hb-button" id="hb-tpl-close" aria-label="关闭模板面板">${panelIcon('close')}</button>
          </div>
          <div class="hb-template-heading">
            <label class="hb-label" for="tpl-select">选择已存模板</label>
            <span id="hb-tpl-save-status" role="status">未保存</span>
          </div>
          <div class="hb-row">
            ${renderMenuControl('tpl-select', '选择已存模板', 'hb-template-choice')}
            ${renderMenuControl('tpl-manage', '管理')}
          </div>
        </header>
        <div class="hb-fields">
          ${renderPanelFields(adapter.fields)}
        </div>
        <footer class="hb-actions">
          <button type="button" class="hb-button hb-fill" id="tpl-fill">${panelIcon('fill')}<span id="tpl-fill-label">填入编辑器</span></button>
          <button type="button" class="hb-button" id="tpl-save">${panelIcon('save')}<span>保存模板</span></button>
          <button type="button" class="hb-button" id="tpl-read">${panelIcon('read')}<span>读取页面内容</span></button>
          <button type="button" class="hb-button" id="tpl-export">${panelIcon('export')}<span>导出 JSON</span></button>
          <button type="button" class="hb-button hb-delete" id="tpl-clear">${panelIcon('clear')}<span>清空内容</span></button>
          <button type="button" class="hb-button" id="tpl-discard" disabled>${panelIcon('discard')}<span>放弃修改</span></button>
          <span id="hb-fill-result" role="status"></span>
        </footer>
      </section>
      <dialog id="hb-template-dialog" aria-labelledby="hb-dialog-title" aria-describedby="hb-dialog-message">
        <form method="dialog">
          <h3 id="hb-dialog-title"></h3>
          <p id="hb-dialog-message"></p>
          <label id="hb-dialog-name-field" hidden>
            模板名称
            <input id="hb-dialog-name" maxlength="20" placeholder="留空则以标题命名">
          </label>
          <div class="hb-dialog-actions">
            <button type="submit" id="hb-dialog-cancel" value="cancel" formnovalidate>取消</button>
            <button type="submit" id="hb-dialog-confirm" class="hb-fill" value="confirm">确认</button>
          </div>
        </form>
      </dialog>
    `;
        const $ = (id) => root.querySelector('#' + id);
        const p = $('hb-tpl-panel');
        const toggle = $('hb-tpl-toggle');
        const theme = $('hb-tpl-theme');
        const themeMenu = $('hb-tpl-theme-menu');
        const manage = $('tpl-manage');
        const manageMenu = $('tpl-manage-menu');
        const select = $('tpl-select');
        const selectMenu = $('tpl-select-menu');
        const dialog = $('hb-template-dialog');
        const panelSignal = (panelEvents = new AbortController()).signal;
        const menus = createPanelMenus(panelSignal);
        renderMenuOptions(themeMenu, Object.entries(themeLabels).map(([mode, label]) => ({
            value: mode, label, icon: mode,
        })), 'auto');
        setMenuLabel(manage, '管理');
        renderMenuOptions(manageMenu, [
            { value: 'rename', label: '重命名', icon: 'rename', id: 'tpl-rename' },
            { value: 'delete', label: '删除', icon: 'delete', id: 'tpl-del', danger: true },
        ]);
        const refreshTheme = (mode) => {
            applyPanelTheme(root, mode);
            setMenuLabel(theme, themeLabels[mode], mode);
            updateMenuChoice(themeMenu, mode);
        };
        try { refreshTheme(loadTheme()); }
        catch { refreshTheme('auto'); }
        menus.bind(theme, themeMenu, (mode) => {
            try {
                saveTheme(mode);
                refreshTheme(mode);
            } catch (error) { alert(error.message); }
        });
        document.body.appendChild(root);
        const positionOverlays = () => {
            positionPanelPopups();
            menus.position();
        };
        const panelObserver = new ResizeObserver(positionOverlays);
        panelObserver.observe(p);
        const panelResize = bindPanelResize(p, panelSignal);
        const avoidEditor = bindEditorAvoidance(p, panelSignal, positionOverlays);
        panelSignal.addEventListener('abort', () => panelObserver.disconnect(), { once: true });

        let selectedTemplate;
        let formTemplateRevision;
        let libraryReadable = true;
        const saveStatus = $('hb-tpl-save-status');
        const discardButton = $('tpl-discard');
        const setSaveStatus = (state) => {
            if (saveStatus.dataset.state === state) return;
            saveStatus.dataset.state = state;
            saveStatus.textContent = {
                new: '未保存', saved: '已保存', dirty: '有未保存修改', unknown: '保存状态无法核对',
            }[state];
        };
        const refreshSaveStatus = () => {
            const changed = changedFields(libraryReadable ? selectedTemplate?.fields : null);
            markChanges(changed);
            discardButton.disabled = !selectedTemplate || !libraryReadable || !changed.size;
            if (!selectedTemplate) setSaveStatus('new');
            else if (!libraryReadable) setSaveStatus('unknown');
            else setSaveStatus(changed.size ? 'dirty' : 'saved');
        };
        const { readForm, writeForm, changedFields, markChanges } =
            bindTemplateForm(adapter.fields, p, $, menus, refreshSaveStatus);
        const renderTemplateChoices = (templates, selectedId) => {
            libraryReadable = true;
            selectedTemplate = templates.find(({ id }) => id === selectedId);
            setMenuLabel(select, selectedTemplate?.name || '新建', selectedTemplate ? undefined : 'plus');
            manage.disabled = !selectedTemplate;
            const options = [
                { value: '', label: '新建', icon: 'plus' },
                ...templates.map(({ id, name }) => ({ value: id, label: name })),
            ];
            renderMenuOptions(selectMenu, options, selectedTemplate?.id || '');
        };
        const refreshSelect = (selectedId = selectedTemplate?.id) => {
            renderTemplateChoices(loadTpls(pageType), selectedId);
            refreshSaveStatus();
        };
        try { refreshSelect(); }
        catch (error) {
            renderTemplateChoices([]);
            refreshSaveStatus();
            alert(error.message);
        }

        const loadTemplateForm = (id) => {
            renderTemplateChoices(loadTpls(pageType), id);
            formTemplateRevision = selectedTemplate?.revision;
            if (selectedTemplate) panelResize.update(() => writeForm(selectedTemplate.fields));
            else refreshSaveStatus();
        };
        menus.bind(select, selectMenu, (id) => {
            try { loadTemplateForm(id); }
            catch (error) { alert(error.message); }
        });

        const syncSelectedTemplate = () => {
            if (!selectedTemplate) return;
            try {
                const { id, revision } = selectedTemplate;
                const templates = loadTpls(pageType);
                libraryReadable = true;
                if (templates.find((template) => template.id === id)?.revision !== revision) {
                    if (!selectMenu.hidden) menus.close(true);
                    renderTemplateChoices(templates, id);
                }
                refreshSaveStatus();
            } catch {
                libraryReadable = false;
                refreshSaveStatus();
            }
        };
        window.addEventListener('focus', syncSelectedTemplate, { signal: panelSignal });
        window.addEventListener('storage', (event) => {
            if (event.key === libraryKey(pageType)) syncSelectedTemplate();
        }, { signal: panelSignal });

        document.addEventListener('hb-template-undo', (event) => {
            const { type, id, restored, replacedFields, replacedRevision } = event.detail;
            if (type !== pageType) return;
            const showRestoredFields = id === selectedTemplate?.id && replacedFields && !changedFields(replacedFields).size;
            if (id === selectedTemplate?.id && formTemplateRevision === replacedRevision) formTemplateRevision = restored.revision;
            renderTemplateChoices(loadTpls(pageType), selectedTemplate?.id);
            if (showRestoredFields) writeForm(restored.fields);
            else refreshSaveStatus();
        }, { signal: panelSignal });

        const confirmTemplateAction = bindTemplateDialog(dialog, panelSignal);

        $('tpl-read').addEventListener('click', async () => {
            if (!adapter.read) { alert('该页面类型暂不支持读取'); return; }
            const draftPath = location.pathname;
            const confirmed = await confirmTemplateAction({
                title: '读取页面内容',
                message: '读取会替换面板中当前编辑的内容。点击「保存模板」后才会写入模板库。',
                actionLabel: '确认读取',
            });
            if (confirmed === null || !root.isConnected || draftPath !== location.pathname) return;
            try { writeForm(adapter.read()); }
            catch (error) { alert(error.message); }
        });

        discardButton.addEventListener('click', async () => {
            if (discardButton.disabled) return;
            const { id, name } = selectedTemplate;
            const path = location.pathname;
            const confirmed = await confirmTemplateAction({
                title: '放弃修改',
                message: `恢复「${name}」的已保存内容？当前未保存的修改将被清除。`,
                actionLabel: '确认放弃',
            });
            if (confirmed === null || !root.isConnected || path !== location.pathname || selectedTemplate?.id !== id) return;
            try {
                loadTemplateForm(id);
                if (!selectedTemplate) alert('该模板已不存在。');
            } catch (error) { alert(error.message); }
        });

        $('tpl-clear').addEventListener('click', async () => {
            const path = location.pathname;
            const confirmed = await confirmTemplateAction({
                title: '清空模板内容',
                message: '清空只影响面板中正在编辑的内容。点击「保存模板」后才会写入模板库。',
                actionLabel: '确认清空',
            });
            if (confirmed === null || !root.isConnected || path !== location.pathname) return;
            panelResize.update(() => writeForm({}));
        });

        // 导出当前表单配置为 JSON 文件
        $('tpl-export').addEventListener('click', () => {
            const fields = readForm();
            const name = selectedTemplate?.name || (fields.title || '未命名').slice(0, 20);
            const data = { ...fields, __name: name };
            const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `${data.__name || '模板'}.json`;
            a.click();
            URL.revokeObjectURL(a.href);
        });

        const templateActions = {
            create: { title: '新建模板', actionLabel: '保存', message: '名称留空时使用标题。', name: '' },
            rename: { title: '重命名模板', actionLabel: '确认重命名', message: '输入并确认新的模板名称。', nameRequired: true },
            delete: { title: '删除模板', actionLabel: '确认删除' },
            overwrite: { title: '覆盖模板', actionLabel: '确认覆盖' },
        };

        const runTemplateAction = async (action) => {
            try {
                const id = selectedTemplate?.id;
                const before = id && loadTpls(pageType).find((template) => template.id === id);
                if (action !== 'create' && !before) {
                    refreshSelect('');
                    alert('该模板已不存在。');
                    return;
                }
                if (action === 'overwrite' && before.revision !== formTemplateRevision) {
                    refreshSelect();
                    alert('模板已更新，请在顶部重新选择该模板后再覆盖。');
                    return;
                }
                const options = { ...templateActions[action] };
                if (action === 'rename') options.name = before.name;
                if (action === 'delete' || action === 'overwrite') {
                    options.message = `要${action === 'delete' ? '删除' : '覆盖'}「${before.name}」吗？`;
                }
                const name = await confirmTemplateAction(options);
                if (name === null || !root.isConnected) return;

                const templates = loadTpls(pageType);
                if (action === 'create') {
                    const fields = readForm();
                    const entry = {
                        id: crypto.randomUUID(),
                        revision: crypto.randomUUID(),
                        name: (name || fields.title || '未命名').slice(0, 20),
                        fields,
                    };
                    saveTpls(pageType, [...templates, entry]);
                    formTemplateRevision = entry.revision;
                    refreshSelect(entry.id);
                    return;
                }
                const index = templates.findIndex((template) => template.id === id);
                if (templates[index]?.revision !== before.revision) {
                    refreshSelect();
                    alert('模板已更新，请重新选择后再试。');
                    return;
                }
                let after;
                const previousOrder = action === 'delete' ? templates.map((template) => template.id) : [];
                if (action === 'delete') {
                    templates.splice(index, 1);
                } else {
                    after = { ...before, revision: crypto.randomUUID() };
                    if (action === 'rename') after.name = name;
                    else after.fields = readForm();
                    templates[index] = after;
                }
                saveTpls(pageType, templates);
                if (!after || formTemplateRevision === before.revision) formTemplateRevision = after?.revision;
                refreshSelect(after?.id || '');
                if (!after) select.focus();
                const label = { rename: '已重命名', delete: '已删除', overwrite: '已覆盖' }[action];
                offerTemplateUndo(pageType, before, after, previousOrder, `${label}「${before.name}」`);
            } catch (error) { alert(error.message); }
        };
        $('tpl-save').addEventListener('click', () => runTemplateAction(selectedTemplate ? 'overwrite' : 'create'));
        menus.bind(manage, manageMenu, runTemplateAction);

        bindFillButton($('tpl-fill'), $('tpl-fill-label'), $('hb-fill-result'), adapter, readForm, panelSignal);

        const setPanelOpen = (open) => {
            if (!open) {
                menus.close();
                panelResize.cancel();
            }
            p.hidden = !open;
            p.inert = !open;
            toggle.setAttribute('aria-expanded', String(open));
            (open ? $('hb-tpl-close') : toggle).focus();
            avoidEditor(open);
            positionPanelPopups();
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
        panelEvents?.abort();
        document.getElementById('hb-tpl-ui')?.remove();
        positionPanelPopups();
        builtFor = null;
    }

    async function setup() {
        const type = detectPageType();
        const seq = ++setupSeq;
        if (type && type === builtFor) return; // 同类型页面内跳转（如 new→草稿id），面板保留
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
            15000, 400, () => seq === setupSeq && detectPageType() === type,
        );
        if (!ready || seq !== setupSeq || detectPageType() !== type) return;
        builtFor = type;
        buildPanel(type, adapter);
    }

    const onRoute = () => {
        if (activeFill && activeFill.path !== location.pathname) activeFill.controller.abort();
        window.dispatchEvent(new Event('hb-editor-route'));
        setTimeout(setup, 0);
    };
    const origPush = history.pushState;
    history.pushState = function (...args) { origPush.apply(this, args); onRoute(); };
    const origReplace = history.replaceState;
    history.replaceState = function (...args) { origReplace.apply(this, args); onRoute(); };
    window.addEventListener('popstate', onRoute);
    setup();
})();
