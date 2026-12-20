# Anyswitch Desktop 1.1.6-preview

## 中文

- **使用统计**：总览和请求日志支持按全部请求、仅直连或仅中继筛选。桌面应用启动后自动补录最近 90 天的本地会话用量，包括应用关闭期间的记录，随后约每 30 秒增量同步；无需开启模型接管。直连用量取决于客户端保留的记录；成功率、首字响应时间、生成速率和活跃工时仍只统计中继请求。
- **桌面服务与内置终端**：Panel、Relay 和 Terminal 独立启动和恢复。面板或 Relay 重启时，内置终端中已运行的命令继续运行，经过 Relay 的请求可能中断。手动停用终端后保持停用；退出应用会结束终端中的进程。
- **关闭与性能**：Windows 上服务停止时会等待连接与本地句柄清理完成。会话扫描复用未变化文件的元数据，长记录按线性读取，实时指标与会话扫描分开处理；已关闭的弹窗不再持续参与背景模糊合成。

**升级**：从 1.1.5 升级，可切换到预览频道，在「设置 → 关于」中检查、下载并应用更新；1.1.5-preview 可直接在预览频道更新。1.1.2 或更早版本请手动运行本页的 Windows x64 安装包。安装后重新打开桌面版；只刷新面板不会更新应用或中转。

## English

- **Usage statistics:** The overview and request log can be filtered by all, direct, or relayed traffic. At startup the desktop app imports local usage from the last 90 days, including activity recorded while it was closed, then checks for changes about every 30 seconds. Model takeover can stay off. Direct usage depends on the records a client keeps; success rate, time to first token, tokens per second, and busy time still use relay measurements only.
- **Desktop services and built-in terminals:** Panel, Relay, and Terminal start and recover independently. When the panel or Relay restarts, commands already running in built-in terminals keep running; requests through Relay may be interrupted. A terminal you stop manually stays off. Quitting the app ends the processes in its terminals.
- **Shutdown and performance:** On Windows, service shutdown now waits for connections and native handles to finish closing. Session scans reuse metadata for unchanged files, read long records linearly, and run separately from live metrics. Closed dialogs no longer keep participating in background blur compositing.

**Upgrade:** On 1.1.5, switch to the preview channel, then check, download, and apply the update from Settings → About; 1.1.5-preview can update directly on the preview channel. On 1.1.2 or earlier, run the Windows x64 installer from this release page. Reopen the desktop app after installing; refreshing the panel alone does not update the app or relay.
