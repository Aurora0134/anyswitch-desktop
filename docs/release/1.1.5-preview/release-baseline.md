# Anyswitch Desktop 1.1.5-preview 发布基线

- 发布目标：Aurora0134/anyswitch-desktop，GitHub 预发布；不设为 Latest。
- 上一正式版：v1.1.4（dcbeff8）；基线 master：fb1d4d7b5230fed7234f69d49f153e97131be9eb（准备时与 GitHub 一致）。候选：7f27b411287d243087948202d908c2d32b38bebe，仅增加 package.json 与 package-lock.json 的版本号提交。
- 范围：MCP 服务器与 11 个客户端配置、模型路由映射与迁移、流式中转缓冲、客户端更新识别、面板与开发同步。逐提交清单见 release-inventory.md；双语发布说明见 release-notes.md。
- 测试：6,347 通过、0 失败、9 跳过（2 项生产端口占用、7 项缺历史 CSS 对照）；打包契约 7 项通过；严格 DPAPI 10 项通过。隔离启动使用打包内的 Node v22.23.5，面板返回 HTTP 200。未在真实安装目录运行安装器。
- 构建：Electron 45.5.0、electron-builder 26.18.0、NSIS 3.12 原生入口。默认批处理包装器会破坏带引号的参数；复现后用 ELECTRON_BUILDER_NSIS_DIR 与 ELECTRON_BUILDER_NSIS_RESOURCES_DIR 指向同版本的 windows 工具目录构建，不修改源码。不含代码签名。
- 安装包：dist/desktop/anyswitch-desktop-v1.1.5-preview-win-x64-setup.exe
- 字节数：137201486
- SHA-256：5eac239afaceb42f57b13af8c84a4328112210a1955b90e59b412e1ad4afad34
- 发布说明 SHA-256：a117a71f00ceafba8e314f3c01b0197ac9e4d55738fac68300d408cc42ab5496
- 构建编号：preview-1.1.5-fb1d4d7
- 发布前：获得明确确认，再核对远端 master、同名标签/发布是否存在、候选与摘要是否变化。仅快进更新 master 并推送候选标签；在 GitHub 预发布草稿核对资产名、大小、摘要和说明，一致后公开。稳定频道不会收到该版本。
- 当前状态：已公开为 GitHub 预发布：https://github.com/Aurora0134/anyswitch-desktop/releases/tag/v1.1.5-preview 。发布资产的名称、字节数、SHA-256 和说明已复核；GitHub 最新正式版为 v1.1.4。
- 本机验收：已更新并在用户桌面启动；面板确认 1.1.5-preview / preview-1.1.5-fb1d4d7。