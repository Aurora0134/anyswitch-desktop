# Anyswitch Desktop 1.1.5-preview

## 中文

- **MCP 服务器管理**：在侧栏集中添加、导入和配置 MCP 服务器，并按需同步用户级配置到 11 个客户端。导入本机配置会保留原启停状态；项目级配置仍由客户端管理。导出的 ZIP 未加密，可能包含凭据，请勿公开分享。
- **模型路由映射**：把多个渠道或号池的模型合并为一个可选名称，支持顺序回退和负载分流。旧虚拟模型保留名称与顺序；使用旧 `auto` 入口的用户需启用迁移后的映射，并在客户端重新选择。
- **中转与面板**：限制慢客户端和跨段续接产生的缓冲增长；修正看板运行日志卡片的叠放错位。
- **关于与更新**：关于页聚焦第三方客户端更新，按选中的安装实例核对版本和实际命令入口。预览频道现在会同时考虑正式版和预览版，稳定频道仍不会收到预览版。
- **开发同步**：开发构建身份与安装版版本解耦；开发同步可一并更新内置 Node，无需仅为运行时变化重打安装包。

**升级**：从 1.1.3 或 1.1.4 升级，可切换到预览频道，在「关于」中检查、下载并应用更新。1.1.2 或更早版本请手动运行本页的 Windows x64 安装包。安装后重新打开桌面版；只刷新面板不会更新应用或中转。

## English

- **MCP server management:** Add and import MCP servers from the sidebar, then sync user-level settings to any of 11 supported clients. Imports preserve the original enabled state. Clients still manage project-level settings. Exported ZIPs are unencrypted and may contain credentials; do not share them publicly.
- **Model routing:** Combine models from multiple channels or pools under one selectable name, with ordered fallback or load balancing. Existing virtual model names and order are kept. If you used the old `auto` entry, enable the migrated mapping and select it in your client.
- **Relay and dashboard:** Limit buffering for slow clients and continued streams. Fix the alignment of stacked runtime log cards.
- **About and updates:** The About page focuses on third-party client updates and checks the version and command entry point for the selected installation. The preview channel now considers stable and preview versions; the stable channel still excludes previews.
- **Developer sync:** Development builds have an identity independent of the installed version. Dev sync can update the bundled Node runtime without rebuilding the installer for a runtime-only change.

**Upgrade:** On 1.1.3 or 1.1.4, switch to the preview channel, then check, download, and apply the update from About. On 1.1.2 or earlier, run the Windows x64 installer from this release page. Reopen the desktop app after installing; refreshing the panel alone does not update the app or relay.
