# Anyswitch 桌面版开发同步（dev-sync）

面向开发迭代：把当前检出的 service 侧内容（`src/`、`panel-ui/` 与随行资产）按安装器同口径写入本机已安装的桌面版。开启后所有启动路径——手动启动、登录自启计划任务、托盘唤起——运行的都是 dev 内容，直到显式还原。

## 使用

前置条件：

1. 本机已通过安装器安装桌面版；
2. 检出内已执行 `npm install`（同步需要 `@electron/asar` 与 node-pty / xterm 资产）；
3. 除 `--status` 与 `--dry-run` 外，桌面版已从托盘完全退出（运行中的实例持有文件锁，且不会加载新代码）。

```bash
npm run dev-sync:desktop                # 检查 → 同步 → 启动（幂等，即「开启或刷新」）
npm run dev-sync:desktop -- --status    # 只读报告 dev 状态
npm run dev-sync:desktop -- --dry-run   # 只报告将写入的内容，不改动安装目录
npm run dev-sync:desktop -- --no-launch # 同步后不自动启动
npm run dev-sync:desktop -- --restore   # 还原官方版本并重新启动（关闭 dev）
```

安装目录默认 `%LOCALAPPDATA%\Programs\Anyswitch Desktop`，可用环境变量 `ANYSWITCH_DESKTOP_INSTALL_ROOT` 覆盖。

## 开关语义

- **开启**：同步把 service 内容镜像进 `resources\service\`，并把 `resources\desktop-build.json` 的 `buildId` 改写为 `dev-<git 短哈希>`（检出含未提交改动时为 `dev-<短哈希>-dirty`，git 不可用时退化为随机标识）；同时写入 `resources\dev-sync.json` 标记，记录来源检出、commit 与同步时间。版本号保持与安装包一致，关于页显示的版本号不变；当前检查点以 buildId 区分，`--status` 与面板接口（`/panel/api/status`、`/panel/api/app-info` 的 `buildId` 字段）读到的是同一个值。
- **关闭**：`--restore` 校验安装目录保留的官方安装器（`desktop-installed-setup.exe` 及其大小、SHA-512 记账，与内置更新器的恢复机制同源），把它复制到安装目录之外，以 `/S /currentuser /D=<安装目录>` 静默重装（保留安装器不能就地运行，内置更新器同样从安装目录之外运行安装器），核对还原后的版本与构建编号，删除 dev 标记并重新启动。
- **状态查询**：`--status` 报告开启状态、来源检查点、检出前移幅度（落后 HEAD 时提示再次同步即可刷新）与应用运行状态。构建编号与标记文件不一致的残留状态会被识别，并提示相应的处理方式。

## 边界

- 同步只覆盖 `resources\service\`。壳侧文件（进入 `app.asar` 的 `desktop/` 文件）、`installer/` 脚本或 `package.json` 版本号与安装版不一致时同步拒绝执行，提示完整构建后用安装器或静默参数（`/S /currentuser /D=<安装目录>`，与内置更新器一致）重装。壳侧基线落后于源码时同样拒绝——此时需要一次完整构建把基线拉平。
- 同步后 `desktop-build.json` 的构建编号与本机安装器记账（`desktop-installed-setup.exe/.json`）不再对应：应用内检查、下载更新照常，但「应用更新」会在准备阶段被产品自身的记账校验拒绝（面板提示更新失败）。要安装正式更新，先用 `--restore` 关闭 dev。手动运行安装包重装则把安装目录整体换回正式内容，等同于关闭 dev。
- 同步过程若因文件占用中断，安装目录可能处于新旧混合状态；确认退出后再次同步即可修复（同步幂等）。
- 该通道只服务本机开发实测，不改变发布流程；正式发布仍走 GitHub Releases 全量安装包。
