# Anyswitch Desktop 1.1.6-preview 发布基线

- 发布目标：Aurora0134/anyswitch-desktop，GitHub 预发布；不设为 Latest。
- 上一正式版：v1.1.5（5b07e85）；基线 master：bf2366a71cfc354d6311e6c06faa0ce248e5a110（准备时与 GitHub 一致）。候选：4627204be46dadc4681466c86169b14a3b742d82，仅增加 package.json 与 package-lock.json 的版本号提交。
- 范围：直连用量统计、Panel/Relay/Terminal 独立托管、Windows 服务关闭与面板/会话扫描性能。逐提交清单见 release-inventory.md；双语发布说明见 release-notes.md。
- 测试：6,285 项中 6,276 通过、0 失败、9 跳过（2 项生产端口 47921 被运行中的桌面端占用，7 项缺历史 CSS 对照）；打包契约 7 项通过；严格 DPAPI 10 项通过。解包版以隔离目录、空白合法 store 与单独端口（48920/48921/48923）启动，使用打包内的 Node v22.23.5；面板返回 HTTP 200，构建回执为 1.1.6-preview / preview-1.1.6-bf2366a，中转与终端启动后正常退出。未在现有安装目录运行安装器。
- 构建：Electron 45.5.0、electron-builder 26.18.0、NSIS 3.12 原生入口。默认批处理包装器会破坏带引号的参数；用 ELECTRON_BUILDER_NSIS_DIR 与 ELECTRON_BUILDER_NSIS_RESOURCES_DIR 指向同版本的 windows 工具目录构建，不修改源码。不含代码签名。
- 安装包：dist/desktop/anyswitch-desktop-v1.1.6-preview-win-x64-setup.exe
- 字节数：137201035
- SHA-256：f2897143225914297b5867f4689f34562774d9b88a3135f8bc281ef8014622d9
- 发布说明 SHA-256：76f9fedb4315a83a91c88233c3be9561ef9ba6b613901c2f9ebbbbc67d20a90d
- 构建编号：preview-1.1.6-bf2366a
- 发布前：获得明确确认，再核对远端 master、同名标签/发布是否存在、候选与摘要是否变化。仅快进更新 master 并推送候选标签；在 GitHub 预发布草稿核对资产名、大小、摘要和说明，一致后公开。稳定频道不会收到该版本。
- 当前状态：已公开为 GitHub 预发布：https://github.com/Aurora0134/anyswitch-desktop/releases/tag/v1.1.6-preview 。发布资产的名称、字节数、SHA-256 和说明已复核；GitHub 最新正式版为 v1.1.5。
- 本机验收：解包版在隔离目录、空白合法 store 与单独端口启动，面板确认 1.1.6-preview / preview-1.1.6-bf2366a；未改动现有安装。
