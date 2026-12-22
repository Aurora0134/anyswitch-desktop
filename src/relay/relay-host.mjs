// Resident model gateway supervised by Anyswitch Desktop.
import {
  isModelManaged,
  isModelTakeoverProtected,
  listModelTakeoverProtected,
} from "../agents/model-takeover.mjs";
import { createWriteStream, mkdirSync, realpathSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createOpenAIRelayServer, listenLoopback } from "./openai-server.mjs";
import { createProductionDeps } from "../launchers/launch.mjs";
import { storePaths } from "../store/store-io.mjs";
import { loadOrGenerateToken, createRelayTokenValidator, checkAndRotateRelayToken } from "../launchers/pi-relay-token.mjs";
import { createLogger, formatLogStamp } from "../shared/logger.mjs";
import { createLoggingEnabledGate, defaultSettingsPath, relayDataRoot } from "./relay-settings.mjs";
import { createSessionReportHandler } from "../agents/session-report.mjs";
import { createAgentMetricsCollector } from "../agents/agent-metrics.mjs";
import { createUsageJournal } from "../shared/usage-journal.mjs";
import { createStoreWatcher } from "../agents/agent-sync.mjs";
import { spawnAgentSync } from "../agents/agent-sync-spawn.mjs";
import { writeSyncStatus, syncStatusFromResult } from "../shared/sync-status.mjs";
import { createInstanceSocketOwner } from "../agents/instance-socket-owner.mjs";
import { rotateLogIfNeeded } from "../shared/host-log.mjs";
import { createServiceHealth } from "../shared/service-health.mjs";
import { desktopMode, desktopPorts, desktopRestricted, desktopClientSyncAllowed } from "../shared/desktop-runtime.mjs";

// 导出给 port 一致性护栏：绑定常量本身必须能被直接断言，不能只经由报错文案
// 间接可见（文案与绑定各自漂移时护栏会假绿）。
export const RELAY_PORT = desktopPorts.relay;
export { rotateLogIfNeeded };

// Synchronous crash trace. process.exit() truncates any pending async stream
// writes, so the fatal handlers below must land their line with appendFileSync
// BEFORE exiting — otherwise the crash trace is lost exactly when it matters.
//
// Deliberately OUTSIDE the 运行日志 switch: a fatal fault is not a log line, it is
// the evidence of why the process died, and a user who turned recording off is
// exactly the user who will later ask what happened.
export function appendCrashLog(logPath, label, detail) {
  try {
    appendFileSync(logPath, `[${formatLogStamp(Date.now())}] [${label}] ${detail?.stack ?? detail}\n`, "utf8");
  } catch {
    /* log file may be unwritable; exiting anyway */
  }
}

// Daily check of the weekly rotation cadence. Unref'd timers: the relay's
// HTTP listener owns the process lifetime; tests inject their own scheduler.
function defaultTokenRotationSchedule(check) {
  const first = setTimeout(check, 30_000);
  const interval = setInterval(check, 24 * 3600_000);
  first.unref?.();
  interval.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
}

// options.createProductionDeps 是依赖来源注入缝：装配测试用真实工厂包一层、只
// 覆写出网两键（upstreamFetch/loadCredential），其余 loadStore/getKeepAliveConfig/
// getClaudeTierMapping/effortInjector 等仍由真实工厂产出并经下方透传接线——
// 默认行为与副作用顺序不变。
function createResidentDeps(options = {}) {
  const paths = options.paths ?? storePaths();
  const claudeDeps = (options.createProductionDeps ?? createProductionDeps)({ paths });
  const root = relayDataRoot(options.base ?? process.env);
  const logger = options.logger ?? createLogger();
  // Per-request usage journal lives next to the stability file under the
  // Anyswitch data root. A journal failure must never block relay startup — fall
  // back to no journal (the collector treats it as absent).
  let usageJournal = null;
  try {
    // A4 闭环：journal 与收集器的旁路告警（落盘失败、ps 探针楔住、DSH 孤进程
    // 收割）注入本进程 logger——[ts] [level] 封套、落 relay-host.log、上面板
    // 总线，不再裸写 stderr。两者缺省都退回 console，其他调用方行为不变。
    usageJournal = createUsageJournal({ dir: join(root, "usage"), logger });
  } catch (error) {
    logger.warn?.(`usage journal unavailable; continuing without it: ${error.message}`);
  }
  const metricsCollector = options.metricsCollector ?? (desktopRestricted ? null
    : createAgentMetricsCollector({ persistRoot: root, journal: usageJournal, logger,
      ...(desktopMode ? { killFn: () => {} } : {}) }));
  // 启动预热：等第一笔请求才建 zcode 父子映射会留下冷窗口，重启后正在跑的
  // workflow / subagent 会先铸成独立实例。这里按一次流量打标并触发首轮扫描，
  // 异步进行，不阻塞 relay 监听。
  metricsCollector?.noteZcodeSessionRequest?.();
  // Socket→PID 兜底归组的共享 netstat 快照（TTL 内整个 relay 只 spawn 一次
  // netstat；机制见 instance-socket-owner.mjs）。per-launch 路径（launch.mjs）
  // 不下发——那里保持原行为。测试可注入替身。
  const socketOwner = options.socketOwner ?? createInstanceSocketOwner();
  // 中继自检：请求路径在「自身原因失败」与「真的送达上游」两处打点，根路由把
  // 结果随探针下发，面板与 watchdog 才问得出「它还能不能服务」。见 service-health.mjs。
  const serviceHealth = options.serviceHealth ?? createServiceHealth();
  const token = loadOrGenerateToken(root);
  // Rotation-aware gate for every inbound token check in this process: adopts
  // rotated generations through its mtime cache, keeps recently used chained
  // generations alive (see relay-token.mjs).
  const tokenValidator = options.tokenValidator ?? createRelayTokenValidator(root);
  const hasLiveMainProcessStartedBefore = createTakeoverLivenessProbe(metricsCollector, logger);
  const isAgentProtected = desktopMode
    ? id => isModelTakeoverProtected(id, root, hasLiveMainProcessStartedBefore)
    : null;
  const getModelTakeoverProtected = desktopMode
    ? () => listModelTakeoverProtected(root, hasLiveMainProcessStartedBefore)
    : null;

  return {
    token,
    tokenValidator,
    loadStore: claudeDeps.loadStore,
    loadCredential: claudeDeps.loadCredential,
    buildUpstreamURLs: claudeDeps.buildUpstreamURLs,
    upstreamFetch: claudeDeps.upstreamFetch,
    recordGeneration: claudeDeps.recordGeneration,
    readGeneration: claudeDeps.readGeneration,
    effortInjector: claudeDeps.effortInjector,
    getKeepAliveConfig: options.getKeepAliveConfig ?? claudeDeps.getKeepAliveConfig,
    getClaudeTierMapping: options.getClaudeTierMapping ?? claudeDeps.getClaudeTierMapping,
    socketOwner,
    serviceHealth,
    desktopOwned: desktopMode,
    isAgentManaged: desktopMode ? id => isModelManaged(id, options.base) : null,
    isAgentProtected,
    getModelTakeoverProtected,
    handleSessionReport: createSessionReportHandler({
      metricsCollector, usageJournalLazy: () => usageJournal ??= createUsageJournal({ dir: join(root, "usage"), logger }),
    }),
    metricsCollector,
    logger,
  };
}

// Tee stderr into a log file so a crash leaves a trace even though the process
// is windowless. logger's sink already writes to process.stderr; this layers a
// file capture underneath without changing that path.
function redirectStderrToFile(logPath) {
  mkdirSync(join(logPath, ".."), { recursive: true });
  const stream = createWriteStream(logPath, { flags: "a" });
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, encoding, callback) => {
    try {
      stream.write(chunk, encoding);
    } catch {
      /* file stream may be gone; never block stderr */
    }
    return origWrite(chunk, encoding, callback);
  };
  // Late-bound fatal hook: startResidentRelay installs the metrics flush once
  // the collector exists. Registered here because this handler exits the
  // process, so a second listener registered later would never run.
  let onFatal = null;
  process.on("uncaughtException", (err) => {
    // Flush the display-metric snapshot before exiting: the restart that
    // follows this crash must come back with the board's history, not zeros.
    try { onFatal?.(); } catch { /* the crash path must not throw twice */ }
    appendCrashLog(logPath, "uncaughtException", err?.stack ?? err);
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    // Log-only, deliberately: a stray promise rejection must not take down
    // the resident relay and reset every connected agent's API session (the
    // ESC-abort "ReadableStream is locked" rejection did exactly that).
    // Synchronous faults above still exit.
    appendCrashLog(logPath, "unhandledRejection", reason?.stack ?? reason);
  });
  return (fn) => { onFatal = fn; };
}

// Fire-and-forget warm-up of the collector's process-scan cache. The first
// scan round a collector ever runs is a cold probe (over a second on machines
// without fast WMI); if that round only starts when the panel's first
// /api/agents read arrives, the read can outrun the panel's cross-process pull
// budget and the panel substitutes its own zero-traffic collector — a
// "0 requests" frame on endpoints that are in fact busy. That is exactly the
// backgrounded-panel shape: a relay restart while the tab is hidden means no
// poll ever primes this cache, so the first read after switching back pays the
// cold probe inline. Kicking the round at startup means a snapshot has long
// landed by the time anyone polls. Failures are contained inside the
// collector's probe chain; the catches here only guard injected doubles so the
// warm-up can never disturb startup.
export function warmProcessScanCache(metricsCollector) {
  try {
    metricsCollector?.scanProcesses?.()?.catch(() => {});
  } catch {
    /* a double that throws synchronously must not disturb startup either */
  }
}

// Calls the collector's generation probe and turns an unknown answer into a
// one-time warning. Unknown must keep the Agent admitted, so only an explicit
// false may close a direct-switch protection window.
export function createTakeoverLivenessProbe(metricsCollector, logger) {
  const warned = new Set();
  return function hasLiveMainProcessStartedBefore(agentId, since) {
    let result = null;
    try {
      const check = metricsCollector?.hasLiveMainProcessStartedBefore;
      result = typeof check === "function" ? check.call(metricsCollector, agentId, since) : null;
    } catch {
      result = null;
    }
    if (result === null && !warned.has(agentId)) {
      warned.add(agentId);
      try {
        logger?.warn?.("Direct takeover protection for " + agentId
          + " is unknown; keeping the Agent admitted until a complete process scan is available");
      } catch { /* logging must not block the admission decision */ }
    }
    return result;
  };
}

// 启动失败的归因。抽出来是为了能验：这一段以前是子进程直写的裸文本，没有时间、
// 没有 PID，而多个实例共写同一个文件，事后只能靠前后文反推时间线；更要紧的是
// 「端口被外人占用」和「自家 relay 在、只是没答上来」被压成同一句话，而这两者的
// 处置完全不同（前者要用户去看谁占了端口，后者是自家进程卡住了）。
//
// 措辞刻意只说「那个进程不按我们的 relay 应答」，不断言它一定是外人：探针认不出
// 自家 relay 时，两种情况都可能。
export function describeRelayStartupFailure(error, pid = process.pid) {
  const foreign = error?.code === "RELAY_PORT_FOREIGN";
  return {
    label: foreign ? "relayStartupBlocked" : "relayStartupFailed",
    detail: foreign
      ? `port ${RELAY_PORT} is held by a process that does not answer as our relay; this resident host will not start (pid ${pid})`
      : `${error?.stack ?? error} (pid ${pid})`,
  };
}

export async function startResidentRelay(options = {}) {
  // logPath 是纯测试注入口：装配测试把 stderr tee 与崩溃记录引进临时沙箱，
  // 默认落数据根 logs/relay-host.log（relayDataRoot——跨版本连续，2026-11-20
  // 用户裁决：打包模型下清版本目录不能把日志带走；terminal-switch.log 早已
  // 同款落数据根）。目录只在走默认路径时才建，测试注入口不受影响。
  const defaultLogDir = join(relayDataRoot(options.base ?? process.env), "logs");
  const logPath = options.logPath ?? join(defaultLogDir, "relay-host.log");
  if (!options.logPath) {
    try { mkdirSync(defaultLogDir, { recursive: true }); } catch { /* 落盘尽力而为 */ }
  }
  rotateLogIfNeeded(logPath);
  const setFatalHook = redirectStderrToFile(logPath);
  // 运行日志开关的活闸门：中继拥有唯一持久化的日志文件，开关必须当场生效，否则
  // 用户刚关掉记录、文件却还在长，开关就等于没关。崩溃记录走 appendCrashLog 的
  // 直写路径，不受此闸门影响（见 appendCrashLog 的注释）。
  const logger = createLogger({
    sink: (line) => process.stderr.write(line),
    isEnabled: createLoggingEnabledGate(defaultSettingsPath(options.base ?? process.env)),
  });

  const deps = createResidentDeps({ ...options, logger });
  // 纯测试注入口：装配测试注入替身避免真实子进程；默认仍是真实 spawn，
  // 三处调用（启动同步 / store 变更同步 / 轮换后重同步）共用这一个口。
  const spawnAgentSyncFn = options.spawnAgentSync ?? spawnAgentSync;
  // Crash-path flush for the display-metric snapshot (see agent-metrics'
  // METRICS_SNAPSHOT_* block): wired after the collector exists, before any
  // request can be served.
  setFatalHook(() => deps.metricsCollector?.persistMetricsSnapshot?.());

  // Prime the process-scan cache now rather than on the panel's first read —
  // see warmProcessScanCache for the failure shape this pre-empts.
  if (deps.metricsCollector) warmProcessScanCache(deps.metricsCollector);

  // An unconfigured desktop can still receive its first channel.
  const probe = deps.loadStore();
  if (!probe.ok && desktopMode) {
    logger.warn("Anyswitch store unavailable; waiting for configuration");
  } else if (!probe.ok) {
    logger.error("Anyswitch store not usable; refusing to start resident relay");
    throw new Error("the Anyswitch global store is not usable; refusing to start the resident relay");
  }

  const server = createOpenAIRelayServer(deps);
  const startTime = Date.now();
  let listened;
  try {
    // options.relayPort 是纯测试注入口（装配测试绑 0 拿临时端口），默认仍绑定
    // RELAY_PORT 常量——该表达式本身被维护侧套件的端口一致性用例
    // 钉住：绑定不得漂离共享常量。
    if (desktopMode) listened = await listenLoopback(server, options.relayPort ?? RELAY_PORT, { strict: true });
    else listened = await listenLoopback(server, options.relayPort ?? RELAY_PORT);
  } catch (error) {
    // 启动失败必须落一条带时间戳、带自身进程号的记录，且不受运行日志开关影响：
    // 关掉记录的人正是事后要问「为什么起不来」的人。
    const { label, detail } = describeRelayStartupFailure(error);
    appendCrashLog(logPath, label, detail);
    error.loggedByRelayHost = true;
    throw error;
  }
  const { port, reused, close } = listened;

  if (reused) {
    // Port 47921 already answers the relay probe — another relay (likely a
    // per-launch zcode-launcher instance, or a prior resident host) is already
    // serving. Exit 0 rather than compete for the port: the existing instance
    // owns 47921, and the autostart entry will simply succeed
    // no-op next login if the resident host is already up.
    logger.warn(`port ${RELAY_PORT} already has a relay serving; this resident host will not double-bind. Exiting 0.`);
    return { port, token: deps.token, close, reused: true };
  }
  logger.info(`resident relay listening on 127.0.0.1:${port}`);

  const root = relayDataRoot(options.base ?? process.env);

  // Initial sync of all agent configs (zcode, dsh, pi, kimi, qoder, codex,
  // opencode, grok, claude, workbuddy, mcode) — the list had gone stale here
  // (claude/workbuddy never made it in; mcode rounds it to the full eleven).
  // Spawned as a child process so the merge logic always loads from disk —
  // catalog-writer fixes take effect on the next sync without restarting
  // this resident host.
  async function syncInitialClientConfigs() {
    try {
      const syncResult = await spawnAgentSyncFn({ port, logger });
      try {
        writeSyncStatus(root, syncStatusFromResult(syncResult, "startup"));
      } catch (err) {
        logger.warn?.(`sync status write failed: ${err.message}`);
      }
    } catch (err) {
      logger.error(`initial agent config sync failed: ${err.message}`);
    }
  }
  const paths = options.paths ?? storePaths(root);
  // options.storeWatcher 是纯测试注入口：fs.watch 的句柄会钉住事件循环，
  // 装配测试注入无句柄替身，让测试进程能正常退出；默认仍是真实 watcher。
  let storeWatcher = options.storeWatcher;
  let stopTokenRotation;
  let clientSyncStarted = false;

  async function startClientSync() {
    if (clientSyncStarted || desktopRestricted || !desktopClientSyncAllowed(port)) return;
    clientSyncStarted = true;
    const initial = syncInitialClientConfigs();
    storeWatcher ??= createStoreWatcher({
      storeFile: paths.storeFile,
      logger,
      onStoreChange: async () => {
        const syncResult = await spawnAgentSyncFn({ port, logger });
        try {
          writeSyncStatus(root, syncStatusFromResult(syncResult, "store-change"));
        } catch (err) {
          logger.warn?.(`sync status write failed: ${err.message}`);
        }
      },
    });

    // Keep the validator's grace period while propagating new tokens to clients.
    stopTokenRotation = (options.tokenRotationScheduleFn ?? defaultTokenRotationSchedule)(async () => {
      let rotated = null;
      try {
        rotated = checkAndRotateRelayToken(root);
      } catch (err) {
        logger.error(`relay token rotation check failed: ${err.message}`);
        return;
      }
      if (!rotated) return;
      logger.info("relay token rotated automatically; resyncing agent configurations");
      try {
        const syncResult = await spawnAgentSyncFn({ port, logger });
        try {
          writeSyncStatus(root, syncStatusFromResult(syncResult, "token-rotation"));
        } catch (err) {
          logger.warn?.(`sync status write failed: ${err.message}`);
        }
      } catch (err) {
        logger.error(`post-rotation agent config sync failed: ${err.message}`);
      }
    });
    // Register watchers before awaiting so edits during initial sync are replayed.
    await initial;
  }

  await startClientSync();

  function authorizeClientSync() {
    if (!desktopMode || desktopRestricted) return;
    process.env.ANYSWITCH_DESKTOP_CLIENT_SYNC = "1";
    void startClientSync().catch(error => logger.error(`client sync startup failed: ${error.message}`));
  }

  // Never phrase this as a panel URL: this line is bridged into the panel's
  // 实时输出 window, and 47921 serves no page — its /panel redirects to the
  // control plane. Only the session report endpoint remains on this prefix.
  logger.info(`relay data plane on 127.0.0.1:${port}; panel page lives on ${desktopPorts.panel} (this port's /panel redirects there)`);

  const shutdown = async (signal) => {
    logger.info(`${signal} received, shutting down`);
    // Final snapshot flush: the next relay (restart, login respawn) restores
    // the board's metric history from this file instead of starting at zero.
    try { deps.metricsCollector?.persistMetricsSnapshot?.(); } catch { /* shutdown must not fail on the sidecar */ }
    // Flush the throttled usage map: a touch dropped at shutdown would
    // shorten that generation's remaining grace window.
    try { deps.tokenValidator?.flush?.(); } catch { /* advisory state, best-effort */ }
    storeWatcher?.close();
    stopTokenRotation?.();
    try { await close(); } finally { deps.metricsCollector?.dispose?.(); }
  };
  if (!desktopMode) {
    process.on("SIGINT", () => shutdown("SIGINT").then(() => process.exit(0)));
    process.on("SIGTERM", () => shutdown("SIGTERM").then(() => process.exit(0)));
  }

  return { port, token: deps.token, close, logger, reused, shutdown, authorizeClientSync };
}

function isEntryModule(argv1, metaUrl) {
  if (typeof argv1 !== "string" || argv1.length === 0) return false;
  const norm = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  try {
    return norm(fileURLToPath(metaUrl)) === norm(argv1);
  } catch {
    return false;
  }
}

if (isEntryModule(process.argv[1], import.meta.url)) {
  if (desktopMode) process.exit(1); // Desktop starts this host through its IPC entry.
  startResidentRelay().then(
    () => {
      // keep alive; the server's listen() holds the event loop open
    },
    (error) => {
      // 兜底：startResidentRelay 已经归因记录过的（监听失败）不再重复落一条。
      // 走到这里的是更早的抛出——装配、store 预检之类——同样要带时间戳与进程号，
      // 否则又回到「裸文本、多个实例共写一个文件」那种事后无从归因的状态。
      if (error?.loggedByRelayHost !== true) {
        const { label, detail } = describeRelayStartupFailure(error);
        appendCrashLog(join(relayDataRoot(), "logs", "relay-host.log"), label, detail);
      }
      process.exit(1);
    },
  );
}
