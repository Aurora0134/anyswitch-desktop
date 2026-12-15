# Anyswitch 桌面版开发同步（dev-sync）

面向开发迭代：把当前检出的代码面按安装器同口径写入本机已安装的桌面版——service 目录（`src/`、`panel-ui/` 与随行资产）、`app.asar` 内的壳文件与两个随装脚本。开启后所有启动路径——手动启动、登录自启计划任务、托盘唤起——运行的都是 dev 内容，直到显式还原。

## 使用

前置条件：本机已通过安装器安装桌面版。检出内需要 `@electron/asar` 与 node-pty / xterm 资产，即已执行 `npm install`；未安装依赖的检出可用环境变量 `ANYSWITCH_DESKTOP_NODE_MODULES` 指向另一份锁文件相同的检出的 `node_modules`。

```bash
npm run dev-sync:desktop                # 检查 → 同步 → 启动 → 核对运行中的检查点（幂等，即「开启或刷新」）
npm run dev-sync:desktop -- --status    # 只读报告 dev 状态
npm run dev-sync:desktop -- --dry-run   # 只报告将写入的内容，不改动安装目录
npm run dev-sync:desktop -- --no-launch # 同步后不启动
npm run dev-sync:desktop -- --restore   # 还原官方版本并重新启动（关闭 dev）
npm run dev-sync:desktop -- --yes       # 应用在运行时不再确认，直接请它自行退出后继续
```

安装目录默认 `%LOCALAPPDATA%\Programs\Anyswitch Desktop`，可用环境变量 `ANYSWITCH_DESKTOP_INSTALL_ROOT` 覆盖。

## 应用在运行时

- 交互执行先确认一次。确认后经 `--desktop-dev-exit` 请求应用走自身的退出流程（与托盘退出相同：停止 Relay、结束内置终端），退出后才写入，再启动并等面板以新检查点就绪。
- 应用没有退出就停下报告，不强制结束进程。
- 安装内容与检查点已是当前检出时，运行中的应用原地不动：不确认、不退出，只报告运行中的检查点。
- 非交互调用（管道、自动化）不确认也不打扰，照旧拒绝；明确要它继续时加 `--yes`。
- 只有 dev 构建响应 `--desktop-dev-exit`，正式构建忽略该参数。从正式构建首次开启 dev 时，运行中的应用不响应自动退出，同步会提示先从托盘手动退出一次；dev 开启后即可自动退出。旧基线的 dev 壳（不含该参数）同样提示手动退出一次。

## 开关语义

- **开启**：同步把 service 内容镜像进 `resources\service\`，按检出重打只含壳文件集的 `resources\app.asar`（壳侧与安装版一致时不重写），更新随装的 `restore.ps1` 与 `anyswitch.cmd`，并把 `resources\desktop-build.json` 改写为源码版本与 `dev-<版本>-<git 短哈希>` 的构建编号（检出含未提交改动时为 `dev-<版本>-<短哈希>-dirty`，git 不可用时退化为随机标识）；内置 Node 与安装版不同时随本次同步一起投递；同时写入 `resources\dev-sync.json` 标记，记录来源检出、commit 与同步时间。版本号取源码版本——壳内版本、服务版本与构建编号由同一次同步一起改写，三者始终自洽，因此源码版本与安装版本不同也能同步。面板左栏与页脚的版本徽标显示 `v<源码版本>-dev`，当前检查点以 buildId 区分，`--status` 与面板接口（`/panel/api/status`、`/panel/api/app-info` 的 `buildId` 字段）读到的是同一个值。
- **关闭**：`--restore` 校验安装目录保留的官方安装器（`desktop-installed-setup.exe` 及其大小、SHA-512 记账，与内置更新器的恢复机制同源），把它复制到安装目录之外，以 `/S /currentuser /D=<安装目录>` 静默重装（保留安装器不能就地运行，内置更新器同样从安装目录之外运行安装器），核对还原后的版本与构建编号，删除 dev 标记并重新启动。
- **状态查询**：`--status` 报告开启状态、来源检查点、检出相对已同步检查点领先的提交数、源码版本与安装版本的差异与应用运行状态。构建编号与标记文件不一致的残留状态会被识别，并提示相应的处理方式。

## 边界

- 版本号与安装版不一致不再阻断同步：dev 构建的身份由源码版本与 `dev-` 前缀的构建编号组成，壳内版本、服务版本与构建编号同一次改写。发版之后继续迭代不必先重建安装包。
- Electron 版本与安装版不一致时同步拒绝执行：Electron 烤在可执行文件里，随安装包交付，同步通道换不了它，需完整构建后用安装器或静默参数（`/S /currentuser /D=<安装目录>`，与内置更新器一致）重装。
- 内置 Node 与安装版不一致时随本次同步投递（官方 Node 发行包经 SHA-256 校验后替换 `resources\node`）：它是可独立替换的文件，不必为它重建整个安装包。
- `electron-builder.yml` 的打包结构与 NSIS 安装脚本不在检测范围内：改动它们的检查点需要完整构建。安装器与卸载器内嵌的是打包时的 `restore.ps1`，`resources\installer\restore.ps1` 只是手工恢复用的副本。
- dev 状态下「应用更新」不开放：安装记账描述的是官方安装包，dev 身份与它没有对应关系。面板给出明确状态「当前为开发版本，不支持应用更新。请先还原官方版本后再更新。」，检查更新仍照常可用。安装正式更新前先用 `--restore` 关闭 dev；手动运行安装包重装则把安装目录整体换回正式内容，等同于关闭 dev。
- 同步过程若因文件占用中断，安装目录可能处于新旧混合状态；确认退出后再次同步即可修复（同步幂等）。
- 该通道只服务本机开发实测，不改变发布流程；正式发布仍走 GitHub Releases 全量安装包。
