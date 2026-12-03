# 小黑盒发布模板助手

为小黑盒图文发布页提供模板管理和一键填充的 Tampermonkey 用户脚本。模板可保存标题、正文、关联社区、话题和内容声明。当前支持图文发布。

## 安装

安装 [Tampermonkey](https://www.tampermonkey.net/) 后，点击下方任一徽章安装脚本。

[![在 Greasy Fork 安装](https://img.shields.io/badge/Greasy%20Fork-安装-670000?logo=greasyfork&logoColor=white)](https://greasyfork.org/zh-CN/scripts/586430)
[![在 GitHub 安装](https://img.shields.io/badge/GitHub-安装-24292F?logo=github&logoColor=white)](https://github.com/KaRuichin/heybox-publish-templates/raw/main/heybox-publish-templates.user.js)

## 使用

在小黑盒创作中心打开图文发布页，点击右下角的「图文模板」。

- **新建或更新模板**：选择「— 新建 —」或已有模板，填写字段后点击「保存模板」。新建时名称留空会使用标题。
- 🗂️ **管理模板**：在面板顶部选中模板后，可从「管理」重命名或删除。重命名、删除和覆盖已有模板都需要确认，确认后可在窗口左侧于 15 秒内撤回。
- **编辑社区与话题**：输入名称或点「从列表选」添加条目，再用列表按钮调整顺序或移除。
- ⚡ **填充草稿**：选择模板并点击「填入编辑器」。检查填充结果，手动上传图片后发布。
- 📥 **读取或备份**：「读取页面内容」将当前草稿内容载入面板，「导出 JSON」可备份面板中的内容。
- **切换主题**：在面板顶部选择「浅色」「深色」或「自动」。「自动」为默认设置，跟随系统配色。

脚本设置、模板和社区图标地址分别保存在本地。模板在站点本地存储中保留副本，脚本存储被重置后可从副本恢复。
