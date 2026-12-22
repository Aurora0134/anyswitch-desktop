<sub>🌐 <a href="README.md">中文</a> · <b>English</b></sub>

<div align="center">

<p><img src="docs/assets/logo.png" alt="Anyswitch Desktop" width="96"></p>

# Anyswitch Desktop

**A standalone Windows local AI model router and desktop control panel**

Manage model channels in one place, route client requests through a local loopback relay, and inspect routes, usage, and sessions inside an independent desktop window with an integrated terminal.

[Download Windows x64 installer](https://github.com/Aurora0134/anyswitch-desktop/releases/download/v1.0.0/anyswitch-desktop-v1.0.0-win-x64-setup.exe) · [v1.0.0 source](https://github.com/Aurora0134/anyswitch-desktop/tree/v1.0.0) · [Release notes](https://github.com/Aurora0134/anyswitch-desktop/releases/tag/v1.0.0)

Windows 10/11 x64. The installer is unsigned, so Windows may display an unknown-publisher prompt on first launch.

</div>

## Runtime environment and directory layout

Anyswitch Desktop runs an Electron shell and system tray that manage three local loopback services (panel, relay, and terminal). The installer bundles Node.js and virtual terminal components and installs per-user without administrator privileges.

- **Install directory**: `%LOCALAPPDATA%\Programs\Anyswitch Desktop`
- **User data directory**: `%LOCALAPPDATA%\Anyswitch Desktop` (separate from the browser edition's `%LOCALAPPDATA%\Anyswitch`; Desktop can import a Web-exported `anyswitch-export-*.zip` configuration bundle, but this is not a full or bidirectional migration. Per-model customizations in `provider.models` reset to discovered model data filtered by `modelFilter`; `clientPolicies` remain stored but are not applied by Desktop; channels listed in `skippedCredentials` or missing an API key must have their keys re-entered after import.)
- **Local service ports**: Panel `47920` / Relay `47921` / Terminal `47923` (bound to `127.0.0.1` only)
- On each agent card in **Dashboard (看板)**, select **Take over (接管)** to sync managed models or **Direct (直连)** to restore native selections. Direct traffic uses the client’s own configuration and credentials. Usage statistics can read the client’s local session records. Open clients may need a restart. Skills, presets and MCP remain independent.
- **Relay** starts and exits with the desktop app. It stays available in the tray and when all agents connect directly. New installations default to direct access. Upgrades initialize each agent from the last saved Relay state. Configure startup at sign-in under **Settings → General → Startup (设置 → 通用 → 启动)**.
- **Built-in terminals** keep running when the panel or Relay restarts. Requests through Relay may be interrupted. If you stop the terminal service manually, it stays off until you start it again. Quitting the app ends the processes in its terminals.
- **Client configs and shims**: Directly manages supported client configurations under the real user profile and shims under `%USERPROFILE%\.config\anyswitch-bin` (maintaining the per-user `HKCU` `Path`). If both the browser edition and desktop edition run on the same machine, both write to the same real client configs and the later sync overwrites the earlier one. Avoid managing the same client from both editions.
- **Launch & autostart entries**: After installation, launch from the desktop or Start menu shortcut **Anyswitch Desktop.lnk**, or start to the tray on sign-in via the **Anyswitch Desktop Panel** scheduled task. The install root also provides `anyswitch.cmd`, for example `anyswitch.cmd src/launchers/codex-launcher.mjs`.

## Send your first request

1. Launch **Anyswitch Desktop** to open the control panel window (you can also open `http://127.0.0.1:47920/panel` in a browser from the tray menu).
2. Add a channel under **Model management (模型管理)** with a channel ID, upstream Base URL, and API key. Upstream keys are sealed via Windows DPAPI for the current user using per-provider entropy `AnyswitchDesktop|DPAPI|<ProviderId>` and are never written to disk in plaintext.
3. Save the channel and wait for model discovery, or add model IDs manually if the upstream does not expose a model list.
4. In **Dashboard (看板)**, select **Take over (接管)** on each agent card that should use your Anyswitch channels.
5. Open a new tab in **Virtual terminal (虚拟终端)** to launch a supported client, or run a launcher via `anyswitch.cmd` from the install root. Send a message and inspect request status and latency metrics in **Dashboard** and **Usage stats (使用统计)**.

## Supported clients and capabilities

Anyswitch Desktop provides config synchronization, environment detection, or launcher integration for the clients below (endpoints not installed on the machine are skipped):

| Client | Entry forms | Launcher / config merge modules |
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

Note: ZCode CLI requires your own CLI distribution with `ZCODE_CLI_EXECUTABLE` pointing to its `bin\zcode.mjs` entry point.

Key capabilities:

- **Multi-URL failover and protocol translation**: Supports ordered retries across `fallbackURLs` and bidirectional translation between Anthropic Messages API and OpenAI Chat Completions / Responses.
- **Pools and model routing** — Expose models from several channels or pools under one name. Choose ordered fallback or load balancing based on active requests and response quality.
- **Usage statistics and local sessions** lets you filter both the overview and the request log by all, direct, or relayed traffic. Desktop reads the last 90 days of local usage at startup, including activity recorded while the app was closed, then watches for changes and rescans about every 30 seconds. Model takeover can stay off.
  - Dashboard session rows include direct usage. The current run’s totals combine direct and relayed usage after deduplication. Counts, tokens, the latest model, cache hit rate and activity time usually update within seconds of a local write. Clients with turn or task markers can also show a working state. The dashboard uses local timing data for first-token latency, generation speed and elapsed work where available. Missing readings show `-`. A Codex turn may include tool calls, so its duration cannot measure generation speed.
  - Direct usage depends on records the client has saved. Each usage entry counts once. Grok Build reports one total per model per turn. Direct entries share the Direct channel. On the statistics page, success rate, time to first token (TTFT), tokens per second (TPS), and busy time use relay measurements only.
  - The local index in `usage/session-usage.sqlite` stores usage, timestamps, model and client identifiers, deduplication hashes, and read positions. It omits conversation text and credentials.
- **Integrated terminal, Skills, and presets**: Run PowerShell or installed CLI clients in the virtual terminal, sync shared prompt presets, and deploy Skills from a local repository via NTFS junctions.
- **MCP servers**: Create a server with a form or JSON, or import existing user-level definitions. Assign servers to individual agents independently of Relay. Review external changes before overwriting them. Removing a library entry keeps client configurations by default. The optional connectivity check can execute a local command or contact a remote service. Use only trusted definitions.

MCP connection details are sealed with Windows DPAPI in the library. Native client files can contain plaintext credentials. Exported ZIP files are unencrypted and include MCP credentials. Importing a ZIP merges server definitions without deploying them or running commands.

## Build from source

Install Node.js (`>=22.15.0 <23 || >=23.8.0`) and npm on Windows x64, then run from the repository root:

```powershell
npm ci --ignore-scripts
npm run build:desktop
```

The setup executable is written to `dist/desktop/anyswitch-desktop-v<version>-win-x64-setup.exe`. Pass `-- --dir` for an unpacked directory only, or `-- --stage-only` to stage and validate bundled resources. See the [desktop installation and packaging guide](docs/desktop-install.md) for environment variables covering prefetched Node.js/Electron archives.

## Updates and uninstall

- **In-app updates**: Check for updates in **Settings → About**, or enable background downloads under **Settings → General**. Updates are discovered and downloaded from the official GitHub Releases; downloads are verified against the SHA-256 digest and size recorded by GitHub, then wait for confirmation before installing and retain rollback metadata. If an update stops in an unconfirmed state, follow the [offline recovery steps](docs/desktop-updates.md#安装结果未确认时的离线恢复).
- **Uninstall**: Exit **Anyswitch Desktop** from the tray menu before uninstalling. The uninstaller removes shortcuts it created, the **Anyswitch Desktop Panel** scheduled task, and the application files, while preserving user data and credentials in `%LOCALAPPDATA%\Anyswitch Desktop`.

## Documentation

- [Architecture](docs/architecture.md) · [Security policy](SECURITY.md)
- [Desktop installation & build guide](docs/desktop-install.md) · [Updates & offline recovery](docs/desktop-updates.md)
- [Usage stats specification](docs/stats-spec.md) · [Runtime log specification](docs/runtime-log-spec.md)
- [Contributing](CONTRIBUTING.md) · [Issues](https://github.com/Aurora0134/anyswitch-desktop/issues)
- [Apache-2.0](LICENSE) · [Third-party notices](NOTICE)
