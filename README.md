<sub>🌐 <b>中文</b> · <a href="README.en.md">English</a></sub>

<div align="center">

<p><img src="docs/assets/logo.png" alt="Anyswitch Desktop" width="96"></p>

# Anyswitch Desktop

**Windows 独立本地 AI 模型路由与桌面控制面板**

集中管理模型渠道，将客户端请求经本地环回中继转发到指定上游，并在独立桌面窗口与内置终端中查看路由、用量与会话。

[下载 Windows x64 安装包](https://github.com/Aurora0134/anyswitch-desktop/releases/download/v1.0.0/anyswitch-desktop-v1.0.0-win-x64-setup.exe) · [v1.0.0 源码](https://github.com/Aurora0134/anyswitch-desktop/tree/v1.0.0) · [发布说明](https://github.com/Aurora0134/anyswitch-desktop/releases/tag/v1.0.0)

Windows 10/11 x64。安装器未作代码签名，首次运行时 Windows 可能提示发布者未知。

</div>

## 运行环境与目录布局

Anyswitch Desktop 通过 Electron 桌面主壳与托盘托管控制面板、中继与终端三个环回服务，随包附带 Node.js 与虚拟终端运行组件，安装和运行均无需管理员权限。

- **安装目录**：`%LOCALAPPDATA%\Programs\Anyswitch Desktop`
- **用户数据目录**：`%LOCALAPPDATA%\Anyswitch Desktop`（与浏览器版 `%LOCALAPPDATA%\Anyswitch` 分开保存；可在 Desktop 中导入 Web 导出的 `anyswitch-export-*.zip` 配置包，但这不是双向或完整迁移。导入后，渠道的逐模型自定义设置会按 `discovered` 中符合 `modelFilter` 的模型重置；`clientPolicies` 会保留为配置数据，但 Desktop 不会应用；导出包中列在 `skippedCredentials` 的渠道及缺少 API Key 的渠道需在导入后重新填写密钥。）
- **本地服务端口**：Panel `47920` / Relay `47921` / Terminal `47923`（仅监听 `127.0.0.1`）
- 在**看板**的 Agent 卡片上选择**接管**可同步托管模型，切回**直连**会撤下该 Agent 的托管模型并恢复原生选择。直连沿用客户端自己的地址和凭据，使用统计从本地会话补录用量。切换后需重启对应客户端才能使用原生配置；重启前，已运行的客户端进程仍可继续使用。Skills、预设和 MCP 独立管理。
- **Relay** 随桌面应用启动和退出。收起到托盘或把所有 Agent 切为直连后，Relay 和内置终端仍可用。首次安装默认直连，升级时沿用旧版最后记录的 Relay 开关作为各 Agent 的初始选择。
- **内置终端**由桌面应用独立管理。面板或 Relay 重启时，已有命令行进程继续运行，经过 Relay 的请求可能中断。手动停用终端后，下次打开应用仍保持停用。退出应用会结束内置终端中的进程。
- **客户端配置与 shim**：直接管理真实用户目录下的受支持客户端配置与 `%USERPROFILE%\.config\anyswitch-bin` shim（并同步维护当前用户的 `HKCU` `Path`）。若同一台机器同时运行浏览器版与桌面版，两边会读写同一批真实客户端配置，后同步的一方会覆盖先同步的一方，请避免两边同时接管同一客户端。
- **开机自启与入口**：安装后可通过桌面或开始菜单快捷方式 **Anyswitch Desktop.lnk** 启动应用，也可在 **设置 → 通用 → 启动** 打开 **开机自启**，由登录任务 **Anyswitch Desktop Panel** 启动到托盘；安装根目录提供 `anyswitch.cmd` 调度入口，例如 `anyswitch.cmd src/launchers/codex-launcher.mjs`。

## 发出第一条请求

1. 安装后启动 **Anyswitch Desktop**，在桌面窗口打开控制台（也可通过托盘菜单的「在浏览器中打开」访问 `http://127.0.0.1:47920/panel`）。
2. 在 **模型管理** 中新增渠道，填写渠道 ID、上游 Base URL 与 API Key；上游密钥由 Windows DPAPI 按当前用户及提供方熵 `AnyswitchDesktop|DPAPI|<ProviderId>` 封存，不以明文落盘。
3. 保存渠道并等待模型发现；上游不返回模型列表时可手动补充模型 ID。
4. 在**看板**找到要使用 Anyswitch 渠道的 Agent，选择**接管**。
5. 打开 **虚拟终端** 新建标签页并启动受支持客户端，或在安装根目录通过 `anyswitch.cmd` 拉起对应启动器，发送消息后可在 **看板** 与 **使用统计** 查看请求记录和延迟指标。

## 受管客户端与功能范围

Anyswitch Desktop 面向下列本地 AI 客户端提供配置同步、状态检测或启动器集成（未安装的端点自动跳过，不创建空配置）：

| 客户端 | 接入形态 | 启动器 / 配置同步模块 |
| --- | --- | --- |
| Claude Code | CLI / Desktop | [launcher.mjs](src/launchers/launcher.mjs) · [claude-merge-config.mjs](src/launchers/claude-merge-config.mjs) |
| Codex | CLI / Desktop | [codex-launcher.mjs](src/launchers/codex-launcher.mjs) · [codex-merge-config.mjs](src/launchers/codex-merge-config.mjs) |
| OpenCode | CLI | [opencode-launcher.mjs](src/launchers/opencode-launcher.mjs) · [opencode-merge-config.mjs](src/launchers/opencode-merge-config.mjs) |
| Pi | CLI | [pi-launcher.mjs](src/launchers/pi-launcher.mjs) · [pi-merge-models.mjs](src/launchers/pi-merge-models.mjs) |
| Kimi Code | CLI / Desktop / Web | [kimi-launcher.mjs](src/launchers/kimi-launcher.mjs) · [kimi-merge-config.mjs](src/launchers/kimi-merge-config.mjs) |
| DeepSeek Harness | CLI / Desktop | [dsh-launcher.mjs](src/launchers/dsh-launcher.mjs) · [dsh-merge-config.mjs](src/launchers/dsh-merge-config.mjs) |
| ZCode | Desktop / CLI | [zcode-launcher.mjs](src/launchers/zcode-launcher.mjs) · [zcode-cli-launcher.mjs](src/launchers/zcode-cli-launcher.mjs) · [zcode-merge-config.mjs](src/launchers/zcode-merge-config.mjs) |
| Qoder | CLI / Desktop | [qoder-launcher.mjs](src/launchers/qoder-launcher.mjs) · [qoder-merge-config.mjs](src/launchers/qoder-merge-config.mjs) |
| Grok Build | CLI | [grok-launcher.mjs](src/launchers/grok-launcher.mjs) · [grok-merge-config.mjs](src/launchers/grok-merge-config.mjs) |
| WorkBuddy | Desktop / CLI | [workbuddy-launcher.mjs](src/launchers/workbuddy-launcher.mjs) · [workbuddy-merge-models.mjs](src/launchers/workbuddy-merge-models.mjs) |
| MiniMax Code | Desktop | [mcode-merge-config.mjs](src/launchers/mcode-merge-config.mjs) |

注：ZCode CLI 形态需自行准备发行文件，并通过 `ZCODE_CLI_EXECUTABLE` 显式指定入口 `bin\zcode.mjs`。

主要能力：

- **多地址退避与协议透传**：支持配置 `fallbackURLs` 顺序退避与重试，支持 Anthropic Messages API 与 OpenAI Chat Completions / Responses 双向转换。
- **号池与[模型路由映射](docs/architecture.md#模型路由映射)**　把多个渠道或号池中的模型合并为一个可选名称。按顺序回退，或根据在途请求和响应质量分流。
- **使用统计与本地会话**支持按全部请求、仅直连或仅中继查看总览和请求日志。桌面应用启动后自动补录最近 90 天的本地会话用量，包括应用关闭期间留下的记录，随后监听日志和数据库变动，约每 30 秒巡检一次。无需开启模型接管。
  - 看板沿用会话行和全局汇总，显示本次运行的直连记录数、Token、最近使用的模型、缓存命中率及活动时间。客户端写入本地记录后通常几秒内可见。支持轮次或任务状态的客户端还会显示「工作中」。全局汇总合并去重后的直连与中继用量。看板按客户端提供的计时显示首字响应时间、生成速度和已工作时间，缺测位置显示 `-`。Codex 的轮次耗时包含工具执行时间，不能用于计算生成速度。
  - 直连用量取决于客户端保留的记录。已删除、未落盘或缺少用量的请求无法从会话补录。每条有效用量计一次，Grok Build 按每轮每个模型汇总。直连统一归入「直连」渠道。使用统计页的成功率、首字响应时间（TTFT）、生成速率（TPS）和活跃工时只统计中继请求。
  - 会话用量索引位于用户数据目录的 `usage/session-usage.sqlite`。索引保存用量、时间、模型、端点、去重摘要与读取进度，不保存对话正文和凭据。详细口径见[用量统计规格](docs/stats-spec.md)。
- **内置终端、Skills 与预设**：在虚拟终端中运行 PowerShell 或已安装客户端，集中管理共享提示词预设，并通过本地仓库与 NTFS junction 部署 Skills。

## MCP 服务器

在侧栏的 **MCP** 中，选择 **新增服务器** 填写表单或粘贴 JSON。支持单个连接配置和包含多条配置的 `mcpServers` 对象。保存后按需开启 Agent 开关。要导入已有的用户级配置，展开 **Agent 条目与异常** 并选择对应条目。导入时保留来源端的启停状态，不写入其他 Agent。项目级和插件内置配置仍由客户端管理。

- **按服务器管理** 时，列表显示已分配的 Agent 数量和已初始化的 Agent 总数。用 Ctrl 多选、Ctrl+A 全选可见项、Esc 取消选择。拖动列表可调整顺序。
- **全部部署 / 全部解除** 作用于详情中的一台服务器。确认前可查看目标 Agent 和跳过原因。本地同名配置、外部修改和不兼容的目标会跳过。全部解除会关闭对应的 Agent 开关，保留服务器定义。停用服务器则保留原来的开关状态，恢复时重新部署。
- **按 Agent 管理** 时，在列表标题栏选择当前 Agent。用 **添加已有** 搜索并勾选服务器，切换搜索词时保留已选项。配置独立于 Relay，已打开的客户端可能需要重新加载。Qoder 会覆盖已初始化的两个区域版目录，DeepSeek Harness 会处理已初始化的各个 profile。
- **Agent 条目与异常** 按与服务器库的关系列出本地配置。可保留在 Agent 中独立使用，也可逐条或批量导入。同名不同配置可先查看差异，再另名导入。已托管的配置在外部修改后，可保留本机配置并解除托管，或确认用库中的配置覆盖。删除服务器默认保留客户端配置。
- **检测连接** 只在手动确认后发起。stdio 会运行本地命令，启动器可能下载软件包。Streamable HTTP 和旧版 SSE 会请求配置的服务。只使用可信来源。需要 OAuth 的服务请在客户端完成登录。

连接定义在本机服务器库中由 Windows DPAPI 封存。客户端原生文件可能含明文凭据。**导出 ZIP 未加密，包含 MCP 连接参数和凭据**。导入 ZIP 只合并服务器定义，不自动分配 Agent 或运行命令。同名不同配置会另存。

导入本机条目时，Anyswitch 会按 Agent 保存可迁移的专用设置，如 Codex 的工具允许列表、禁用列表和超时时间。导出后在另一台设备部署时，这些设置只应用到对应的 Agent。Codex 自管的 `node_repl`、`computer-use` 始终留给客户端管理。

客户端专用字段可在「高级选项」内按 Agent 填写，例如 `{"overrides":{"codex":{"tool_timeout_sec":60}}}`。支持的目标和配置范围见[架构说明](docs/architecture.md#mcp-服务器管理)。

## 从源码构建

在 Windows x64 上安装 Node.js（`>=22.15.0 <23 || >=23.8.0`）与 npm，在仓库根目录执行：

```powershell
npm ci --ignore-scripts
npm run build:desktop
```

构建产物输出在 `dist/desktop/anyswitch-desktop-v<版本>-win-x64-setup.exe`。传入 `-- --dir` 可仅生成解包目录，传入 `-- --stage-only` 可仅检查并准备随包资源。预取离线 Node.js / Electron 发行包等构建变量说明见 [桌面版安装与打包说明](docs/desktop-install.md)。

## 更新与卸载

稳定通道只检查正式版。预览通道会同时检查正式版和预览版，按版本号选择其中最新的版本。

**设置 → 关于** 按组件列出客户端的本地版本和上游版本。全部更新仅处理已安装、可代管且检测到新版的组件。首次安装和 Claude 桌面端的主动检查需要单独点击。更新前请退出对应客户端。npm 安装会先检查 Node 版本和全局目录，并在临时目录验证入口。

- **应用内更新**：在 **设置 → 关于** 检查可用更新，或在 **设置 → 通用** 开启后台自动下载；更新从官方 GitHub Releases 检查并下载，下载后按 GitHub 记录的 SHA-256 与文件大小校验，并由用户在关于页确认「立即更新」后执行安装与回滚保护。若更新确认后出现未完成状态，可按 [桌面更新与离线恢复](docs/desktop-updates.md#安装结果未确认时的离线恢复) 处理。
- **卸载**：卸载前请先从托盘菜单退出 **Anyswitch Desktop**。卸载程序会清理自身创建的快捷方式、**Anyswitch Desktop Panel** 登录任务与安装目录，用户数据与凭据保留在 `%LOCALAPPDATA%\Anyswitch Desktop`。

## 相关文档

- [架构说明](docs/architecture.md) · [安全模型与漏洞报告](SECURITY.md)
- [桌面版安装与打包说明](docs/desktop-install.md) · [桌面更新与离线恢复](docs/desktop-updates.md)
- [用量统计规格](docs/stats-spec.md) · [运行日志规格](docs/runtime-log-spec.md)
- [贡献指南](CONTRIBUTING.md) · [问题反馈](https://github.com/Aurora0134/anyswitch-desktop/issues)
- [Apache-2.0](LICENSE) · [第三方声明](NOTICE)
