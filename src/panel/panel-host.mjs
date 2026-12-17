// Desktop control panel. The desktop runtime owns service lifecycle.
import { rotateLogIfNeeded, teeStderrToFile } from "../shared/host-log.mjs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { realpathSync, appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createPanelRouter, startRelayLogBridge } from "./panel.mjs";
import { createLogger, formatLogStamp } from "../shared/logger.mjs";
import { createAgentMetricsCollector } from "../agents/agent-metrics.mjs";
import { createSessionUsage } from "../agents/session-usage/service.mjs";
import { storePaths } from "../store/store-io.mjs";
import { defaultSettingsPath, createLoggingEnabledGate, relayDataRoot } from "../relay/relay-settings.mjs";
import { reconcileShims } from "../agents/shim-reconcile.mjs";
import { desktopMode, desktopRestricted, desktopPorts, desktopClientSyncAllowed, serveDesktopIdentity } from "../shared/desktop-runtime.mjs";

const __filename = fileURLToPath(import.meta.url);
export const PANEL_PORT = desktopPorts.panel;

function isLoopback(remoteAddress) {
  return remoteAddress === "127.0.0.1" || remoteAddress === "::1" || remoteAddress === "::ffff:127.0.0.1";
}

export function createPanelServer(options = {}) {
  const paths = options.paths ?? storePaths();
  // 运行日志开关：闸门每次调用现读 settings.json（不按 mtime 缓存——同刻度的连写会
  // 骗过 mtime，见 relay-settings.mjs 的 createSettingGate），关掉后下一次写入即停，
  // 不需要重启面板。中继条目经桥、各端点条目经 ingest 都汇入这同一个 logger；sink、
  // 环形缓冲、SSE 分发三条出路都过这道闸，所以关掉这一处，面板窗口与落盘文件
  // （stderr tee 进 logs/panel-host.log，见 startPanelHost 顶部）同停。
  const logger = options.logger ?? createLogger({
    sink: (line) => process.stderr.write(line),
    isEnabled: options.isLoggingEnabled ?? createLoggingEnabledGate(options.settingsFile ?? defaultSettingsPath()),
  });
  const metricsCollector = options.metricsCollector ?? (desktopRestricted
    ? { getAgentsStatus: async () => [] } : createAgentMetricsCollector());
  const startTime = options.startTime ?? Date.now();
  const router = createPanelRouter({
    storePaths: paths,
    logger,
    metricsCollector,
    startTime,
    requestFromDesktop: options.requestFromDesktop,
    desktopPid: options.desktopPid,
    reconcileShimsFn: options.reconcileShimsFn,
    // 预设注入回填 / 技能补齐预热与冷扫预热同一接线纪律：直接建 server 的测试
    // 注入 mock 兜住（environmentService / promptsService / skillsService 透传，
    // 见 panel.mjs 注入语义），生产不传即走真懒加载。
    environmentService: options.environmentService,
    promptsService: options.promptsService,
    skillsService: options.skillsService,
    // 测试注入缝（默认 undefined＝路由器真实现，生产行为不变）：prewarmColdScans
    // 的会话扫描腿与 prewarmWatchdogProbes 的探测腿。直建 server 的单测若不注入，
    // 启动预热就会真的起 worker 扫全机存档、真的跑 reg.exe/PowerShell 探针——
    // 与 environmentService/promptsService 透传是同一条纪律，见 panel.mjs 注入语义。
    sessionScanService: options.sessionScanService,
    sessionUsage: options.sessionUsage,
  });
  // Cold-scan prewarm (environment detection + sessions snapshot): same deal —
  // the first scan moves from the first user request to process startup. The
  // new-terminal menu's agent list and the terminal rail history stop paying
  // the cold scan inline. Fire-and-forget; failures fall back to lazy paths.
  if (!desktopMode) router.prewarmColdScans();
  // Prompts-injection backfill prewarm: the injector's only write trigger used
  // to be a preset mutation, so machines whose preset data predates the dual-
  // root write code never saw their injection files until the first mutation.
  // Same fire-and-forget deal; missing this wiring means no startup backfill —
  // the panel-host level test covers it.
  if (!desktopMode) router.prewarmPromptsBackfill();
  // Skills deployment backfill prewarm, same shape one face over: a junction is
  // only ever written by an explicit deploy, so a skills root that appeared
  // after the last deploy batch (a second region's data root, a freshly
  // installed agent) stays empty until the user clicks. Startup catch-up
  // closes that window; the panel-host level test covers the wiring.
  if (!desktopMode) router.prewarmSkillsBackfill();
  const server = createServer(async (req, res) => {
    if (!isLoopback(req.socket.remoteAddress)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "permission_error", message: "panel only serves loopback clients" }));
      return;
    }
    if (serveDesktopIdentity("panel", req, res)) return;
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/" && req.method === "GET") {
      res.writeHead(302, { Location: "/panel" });
      res.end();
      return;
    }
    if (url.pathname.startsWith("/panel")) return router.handle(req, res);
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  return { server, logger, metricsCollector, router };
}

export function listenLoopbackPanel(server, port = PANEL_PORT) {
  return new Promise((resolve, reject) => {
    server.once("error", (err) => {
      if (err.code === "EADDRINUSE" && !desktopMode) resolve({ port, reused: true, close: async () => {} });
      else reject(err);
    });
    server.listen(port, "127.0.0.1", () => {
      resolve({ port, reused: false, close: () => new Promise((r) => {
        server.close(r);
        if (desktopMode) server.closeAllConnections();
      }) });
    });
  });
}

export { rotateLogIfNeeded, teeStderrToFile };

// Crash trail, same shape as relay-host's appendCrashLog: a windowless process
// that dies of an uncaught fault otherwise vanishes without a line. Stamped
// with the same local wall-clock format as the logger lines beside it.
function appendCrashLog(logPath, label, detail) {
  try {
    appendFileSync(logPath, `[${formatLogStamp(Date.now())}] [${label}] ${detail?.stack ?? detail}\n`, "utf8");
  } catch {
    /* the crash path gets exactly one shot and must not die on its own evidence */
  }
}

function installCrashLog(logPath) {
  process.on("uncaughtException", (err) => {
    appendCrashLog(logPath, "uncaughtException", err);
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    // Log-only, deliberately: a stray rejection must not take down the control
    // panel and orphan every open settings/terminal session.
    appendCrashLog(logPath, "unhandledRejection", reason);
  });
}

export async function startPanelHost(options = {}) {
  // logPath 是纯测试注入口：装配测试把 stderr tee 与崩溃记录引进临时沙箱，
  // 默认落数据根 logs/panel-host.log（跨版本连续，2026-11-20 用户裁决：清版本
  // 目录不能把日志带走；terminal-switch.log 早已同款落数据根）。目录只在走
  // 默认路径时才建，测试注入口不受影响。
  const defaultLogDir = join(relayDataRoot(process.env), "logs");
  const logPath = options.logPath ?? join(defaultLogDir, "panel-host.log");
  if (!options.logPath) {
    try { mkdirSync(defaultLogDir, { recursive: true }); } catch { /* 落盘尽力而为 */ }
  }
  rotateLogIfNeeded(logPath);
  teeStderrToFile(logPath);
  installCrashLog(logPath);
  // 注入的测试实现默认保留。桌面端真实对账延后到生产客户端同步授权后；
  // web 模式仍在面板启动时对账。
  const reconcileShimsImpl = options.reconcileShimsFn ?? reconcileShims;
  const reconcileShimsFn = async (...args) => {
    if (desktopMode && !desktopClientSyncAllowed()) {
      return { ok: false, reason: "client-sync-not-authorized" };
    }
    return reconcileShimsImpl(...args);
  };
  let shimsReconciled = false;
  async function reconcileShimsWhenAuthorized() {
    if (!reconcileShimsFn || shimsReconciled || (desktopMode && !desktopClientSyncAllowed())) return;
    shimsReconciled = true;
    try {
      const shimReport = await reconcileShimsFn({
        log: (level, message) => logger[level]?.(message),
      });
      if (!shimReport?.ok) logger.warn("shims: left as-is (non-fatal): " + (shimReport?.reason ?? "unknown reason"));
    } catch (err) {
      logger.warn("shim reconcile failed (non-fatal): " + err.message);
    }
  }
  const createServerFn = options.createPanelServerFn ?? createPanelServer;
  const paths = options.paths ?? storePaths();
  const sessionUsage = desktopMode && !desktopRestricted
    ? createSessionUsage({ dir: join(paths.root, "usage") }) : null;
  const { server, logger, metricsCollector, router } = createServerFn({ ...options, reconcileShimsFn, sessionUsage });
  const preferredPort = options.port ?? PANEL_PORT;
  const { port, reused, close } = await listenLoopbackPanel(server, preferredPort);
  if (reused) {
    logger.warn(`panel port ${port} already in use; reusing existing panel`);
    return { port, close, reused: true };
  }
  logger.info(`Anyswitch control panel running at http://127.0.0.1:${port}/panel`);

  if (sessionUsage) {
    server.once("close", () => sessionUsage.close());
    sessionUsage.start(logger);
  }

  // Relay logs join the panel’s live output stream.
  const stopLogBridge = startRelayLogBridge(logger, paths.root);

  // 垫片对账：门牌跟随接线状态（shim-reconcile.mjs 头注释——「垫片随产品安
  // 装」语义）。升级路径也靠这一轮自愈：换树后新面板宿主起来，≤0.7.0 旧形态
  // 门牌就地改写成新路径。外围设施姿态与自启对账一致：失败记日志，不挡面板。
  await reconcileShimsWhenAuthorized();

  const shutdown = async (signal) => {
    logger.info(`${signal} received, closing panel host`);
    stopLogBridge();
    router.stopActivityBridge?.();
    // 导入预览可能正攥着解到 %TEMP% 的包与明文密钥内存副本；退出前丢掉。
    try {
      router.dropDataBundleTickets?.();
    } catch (err) {
      logger.warn(`导入暂存清理失败 (non-fatal): ${err.message}`);
    }
    try {
      await close();
    } catch {
      /* already closed */
    } finally {
      metricsCollector?.dispose?.();
    }
  };
  if (!desktopMode) {
    process.on("SIGINT", () => shutdown("SIGINT").then(() => process.exit(0)));
    process.on("SIGTERM", () => shutdown("SIGTERM").then(() => process.exit(0)));
  }

  if (desktopMode) {
    if (!desktopRestricted) setImmediate(() => router.prewarmColdScans());
    if (!desktopRestricted && !desktopClientSyncAllowed()) {
      process.on("message", message => {
        if (message?.type !== "client-sync-authorized" || process.env.ANYSWITCH_DESKTOP_CLIENT_SYNC === "1") return;
        process.env.ANYSWITCH_DESKTOP_CLIENT_SYNC = "1";
        setImmediate(() => {
          router.prewarmColdScans();
          void reconcileShimsWhenAuthorized();
        });
      });
    }
  }
  return { port, close, reused: false, shutdown };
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
    return norm(metaUrl) === norm(argv1);
  } catch {
    return false;
  }
}

if (isEntryModule(process.argv[1], __filename)) {
  if (desktopMode) process.exit(1); // Desktop starts this host through its IPC entry.
  startPanelHost().then(
    () => {
      // keep alive; server.listen() holds the event loop open
    },
    (error) => {
      process.stderr.write(`panel-host failed: ${error.message}\n`);
      process.exit(1);
    },
  );
}
