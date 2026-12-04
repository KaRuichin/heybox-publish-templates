# 小黑盒发布模板助手

为小黑盒图文发布页提供模板管理和一键填充的 Tampermonkey 用户脚本。模板可保存标题、正文、关联社区、话题和内容声明。当前支持图文发布。

## 安装

安装 [Tampermonkey](https://www.tampermonkey.net/) 后，点击下方任一徽章安装脚本。

[![在 Greasy Fork 安装](<https://img.shields.io/badge/Greasy%20Fork-安装-670000?logo=greasyfork&logoColor=white>)](https://greasyfork.org/zh-CN/scripts/586430)
[![在 GitHub 安装](https://img.shields.io/badge/GitHub-安装-24292F?logo=github&logoColor=white)](https://github.com/KaRuichin/heybox-publish-templates/raw/main/heybox-publish-templates.user.js)

## 使用

打开小黑盒创作中心的图文发布页，点击右下角的「图文模板」。

1. **✨ 新建模板**：在面板顶部选择「新建」，填写内容后点击「保存模板」。在弹窗里输入名称，再点击「保存」。名称留空时使用标题。
2. ⚡ **填充草稿**：在顶部选中模板，点击「填入编辑器」。检查填充结果，图片需手动上传。
3. 🗂️ **修改模板**：选中已有模板并修改内容，点击「保存模板」，再点「确认覆盖」。重命名和删除在顶部的「管理」菜单中。覆盖、重命名或删除后，15 秒内可以点击面板旁的「撤回」。

社区和话题可以输入名称后点「添加」，也可以点「从列表选」。已添加的条目可上移、下移或移除。

📥 **读取与导出**：确认「读取页面内容」后，草稿会替换面板里正在编辑的内容。顶部会显示保存状态，点击「保存模板」才会写入模板库。「导出 JSON」保存当前表单，模板库也可从站点本地副本恢复。

主题默认跟随系统，也可以在面板顶部手动选择浅色或深色。
