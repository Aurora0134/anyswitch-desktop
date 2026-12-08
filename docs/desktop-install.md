# 安装 Anyswitch Desktop

## Windows 安装

在 Windows x64 上，以日常使用 Anyswitch 的 Windows 用户运行安装包。安装包包含桌面程序、面板、Node.js 和终端组件，可无需管理员权限、全局 Node.js 或 Git 安装。

安装仅面向当前 Windows 用户。首次安装可选择本地程序目录，默认位置为 `%LOCALAPPDATA%\Programs\Anyswitch Desktop`；更新沿用现有目录。用户数据单独保存在 `%LOCALAPPDATA%\Anyswitch Desktop`，不随程序目录变化。桌面版作为独立应用运行，不读取或迁移旧历史格式数据与密文，默认使用端口 `47920`（Panel）、`47921`（Relay）和 `47923`（Terminal）。

桌面与开始菜单快捷方式默认都创建，可以分别取消。完成页可勾选 **运行 Anyswitch Desktop** 立即启动应用，默认不勾选。登录任务 **Anyswitch Desktop Panel** 用于登录后启动到托盘。安装根目录还提供 `anyswitch.cmd` 分发入口，例如：

~~~powershell
anyswitch.cmd src/launchers/codex-launcher.mjs
~~~

桌面版直接管理当前用户目录下的真实受支持客户端配置（如 `~/.codex/config.toml`、`~/.config/opencode/opencode.json` 等）与 `%USERPROFILE%\.config\anyswitch-bin` shim，并同步更新当前用户的 `HKCU` `Path` 与广播环境变更，行为与 Web 版一致。数据根（`%LOCALAPPDATA%\Anyswitch Desktop`）、安装根、DPAPI 熵与服务端口（`47920/47921/47923`）仍与 Web 版相互独立；若同一台机器同时运行 Web 版与桌面版，两者会读写同一批真实客户端配置文件，后同步的一方会覆盖先同步的一方，需自行控制两边 Relay 的启停与同步时序。

## 应用内更新

安装后的桌面版从官方 GitHub Releases 检查更新，发布格式、频道与校验规则见 [desktop-updates.md](desktop-updates.md)。`1.1.2` 及更早的版本没有这条链路，需要手动安装一次包含新逻辑的普通安装包，之后才能在应用内更新。安装包未做 Authenticode 代码签名，Windows 可能显示 SmartScreen 提示；下载完整性由 GitHub 记录的 SHA-256 与字节大小校验，应用时还会核对本地安装记录的 SHA-512。

## 卸载

卸载前请先从托盘退出应用。卸载会清理本安装拥有的 **Anyswitch Desktop.lnk** 和 **Anyswitch Desktop Panel** 登录任务，并删除桌面程序文件；若快捷方式或任务已被用户改写，卸载会保留它。默认保留 `%LOCALAPPDATA%\Anyswitch Desktop` 中的用户数据与凭据。只有在卸载向导中勾选 **卸载时删除当前用户的 Anyswitch Desktop 数据**，才会删除运行卸载程序的 Windows 用户的这份数据。

## 从源码打包

使用 Windows x64、Node.js 22 或 24 与 npm。从包含桌面入口的完整源码树运行：

~~~powershell
npm ci --ignore-scripts
npm run build:desktop
~~~

交付文件为 `dist/desktop/anyswitch-desktop-v<版本>-win-x64-setup.exe`。传入 `-- --dir` 只生成解包目录，传入 `-- --stage-only` 只准备和检查随包资源。构建不会发布到远端。

| 环境变量 | 用途 |
| --- | --- |
| ANYSWITCH_DESKTOP_NODE_ZIP | 本地官方 Node.js v22.23.5 Windows x64 ZIP；构建会校验固定 SHA-256。未设置时从官方站点下载。 |
| ANYSWITCH_DESKTOP_ELECTRON_DIST | 官方 Electron 45.5.0 Windows x64 ZIP 所在目录或已解压的发行目录。 |
| ANYSWITCH_DESKTOP_BUILD_ID | 上报和验证所用的构建编号；未设置时生成 UUID，与产品版本独立。 |

electron-builder 可复用 ELECTRON_BUILDER_NSIS_DIR、ELECTRON_BUILDER_NSIS_RESOURCES_DIR、ELECTRON_BUILDER_RCEDIT_PATH 和 ELECTRON_BUILDER_7ZIP_PATH 指定的预取工具。构建只写入产品版本与构建编号，不生成更新清单、不读取发布地址或签名密钥，也不访问 GitHub Releases。
