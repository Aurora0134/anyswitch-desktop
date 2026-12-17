const { spawn } = require("node:child_process");
const { createHmac, randomBytes } = require("node:crypto");
const { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, realpathSync } = require("node:fs");
const { rm, unlink } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { delimiter, dirname, isAbsolute, join, relative, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");

const webPorts = { panel: 47820, relay: 47821, terminal: 47823 };
const standalonePorts = { panel: 47920, relay: 47921, terminal: 47923 };
const isolatedPorts = { panel: 48920, relay: 48921, terminal: 48923 };
const START_TIMEOUT_MS = 15_000;
// Relay readiness includes the initial agent sync and must fit the IPC deadline.
const RELAY_START_TIMEOUT_MS = 40_000;
const PANEL_STOP_TIMEOUT_MS = 5000;
const RELAY_STOP_TIMEOUT_MS = 22_000;
const TERMINAL_STOP_TIMEOUT_MS = 16_000;
const TERMINAL_RESTART_WINDOW_MS = 10 * 60_000;
const TERMINAL_RESTART_BUDGET = 5;

function isWithin(root, target) {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("..\\") && !rel.startsWith("../"));
}

function createSandbox(root, env) {
  if (!isAbsolute(root)) throw new Error("ANYSWITCH_DESKTOP_SANDBOX_ROOT must be absolute");
  const protectedRoots = [env.USERPROFILE, env.LOCALAPPDATA, env.APPDATA].filter(Boolean).map((dir) => resolve(dir));
  const forbiddenTrees = [env.ANYSWITCH_INSTALL_ROOT, env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Anyswitch"),
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Anyswitch Desktop"),
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Programs", "Anyswitch Desktop")].filter(Boolean).map((dir) => resolve(dir));
  function checkPath(path) {
    if (protectedRoots.some((dir) => isWithin(path, dir)) || forbiddenTrees.some((dir) => isWithin(dir, path))) {
      throw new Error("desktop sandbox overlaps a live data or installation root");
    }
  }
  checkPath(resolve(root));
  mkdirSync(root, { recursive: true });
  const sandbox = realpathSync(root);
  checkPath(sandbox);
  const paths = {};
  for (const name of ["home", "local", "roaming", "temp", "install"]) {
    const path = join(sandbox, name);
    mkdirSync(path, { recursive: true });
    if (relative(path, realpathSync(path)) !== "") throw new Error("desktop sandbox paths must not be redirected");
    paths[name] = path;
  }
  const dataRoot = join(paths.local, "Anyswitch Desktop");
  mkdirSync(dataRoot, { recursive: true });
  if (relative(dataRoot, realpathSync(dataRoot)) !== "") throw new Error("desktop data root must not be redirected");
  return { sandbox, ...paths };
}

function readPorts(env, isolated) {
  const ports = {};
  for (const [kind, fallback] of Object.entries(isolated ? isolatedPorts : standalonePorts)) {
    const raw = env["ANYSWITCH_DESKTOP_" + kind.toUpperCase() + "_PORT"] ?? String(fallback);
    const port = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isInteger(port) || port < 1 || port > 65535
        || (isolated ? [...Object.values(webPorts), ...Object.values(standalonePorts)].includes(port) : port !== standalonePorts[kind])) {
      throw new Error("invalid desktop " + kind + " port: " + raw);
    }
    ports[kind] = port;
  }
  if (new Set(Object.values(ports)).size !== 3) throw new Error("desktop service ports must be distinct");
  return ports;
}

function systemNode(env) {
  if (env.ANYSWITCH_DESKTOP_NODE_PATH !== undefined) {
    if (!isAbsolute(env.ANYSWITCH_DESKTOP_NODE_PATH)) throw new Error("ANYSWITCH_DESKTOP_NODE_PATH must be absolute");
    return env.ANYSWITCH_DESKTOP_NODE_PATH;
  }
  const name = process.platform === "win32" ? "node.exe" : "node";
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    const absoluteDir = dir.replace(/^"|"$/g, "");
    if (isAbsolute(absoluteDir) && existsSync(join(absoluteDir, name))) return join(absoluteDir, name);
  }
  throw new Error("standalone Node executable not found");
}

function childEnvironment(env, sandbox, nodePath) {
  if (!sandbox) {
    const inherited = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(ANYSWITCH_|NODE_|ELECTRON_RUN_AS_NODE$)/i.test(key)));
    inherited.PATH = [dirname(nodePath), inherited.PATH].filter(Boolean).join(delimiter);
    return inherited;
  }
  const systemRoot = process.env.SystemRoot || process.env.WINDIR;
  const nodeDir = dirname(nodePath);
  return {
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    ComSpec: systemRoot ? join(systemRoot, "System32", "cmd.exe") : undefined,
    PATH: [nodeDir, ...(systemRoot ? [join(systemRoot, "System32"), systemRoot,
      join(systemRoot, "System32", "WindowsPowerShell", "v1.0")] : ["/usr/bin", "/bin"])].join(delimiter),
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    USERPROFILE: sandbox.home,
    HOME: sandbox.home,
    HOMEDRIVE: sandbox.home.slice(0, 2),
    HOMEPATH: sandbox.home.slice(2),
    LOCALAPPDATA: sandbox.local,
    APPDATA: sandbox.roaming,
    TEMP: sandbox.temp,
    TMP: sandbox.temp,
    TMPDIR: sandbox.temp,
  };
}

function createDesktopRuntime({
  app, isPackaged = app?.isPackaged ?? false, resourcesPath = process.resourcesPath,
  appRoot = app?.getAppPath?.() ?? join(__dirname, ".."), argv = process.argv,
  env = process.env, build = {}, onUpdateRequest, onPanelUnavailable, onPanelRecovered, verifyInstalled = false,
  clientSyncAuthorized = false,
} = {}) {
  // Windows input is case insensitive. Normalize before looking up flags or
  // assembling the child environment to avoid duplicate differently cased keys.
  const base = process.platform === "win32"
    ? Object.fromEntries(Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]))
    : env;
  // Installed verification remains isolated from client synchronization until
  // the main process receives the explicit accepted receipt.
  const isAutomaticSandbox = !isPackaged && base.ANYSWITCH_DESKTOP_SANDBOX_ROOT === undefined;
  const isolated = base.ANYSWITCH_DESKTOP_SANDBOX_ROOT !== undefined || isAutomaticSandbox;
  const ports = readPorts(base, isolated);
  const version = build.version ?? (!isPackaged ? "1.0.0" : null);
  const buildId = build.buildId ?? (!isPackaged ? "development" : null);
  if (typeof version !== "string" || !version || typeof buildId !== "string" || !buildId) {
    throw new Error("desktop build identity is missing");
  }
  const nodePath = isPackaged ? join(resourcesPath, "node", "node.exe") : systemNode(base);
  const serviceRoot = isPackaged ? join(resourcesPath, "service") : resolve(appRoot);
  const hostScript = join(serviceRoot, "desktop", "runtime-host.mjs");
  const suppliedRoot = isAutomaticSandbox ? mkdtempSync(join(tmpdir(), "anyswitch-desktop-")) : base.ANYSWITCH_DESKTOP_SANDBOX_ROOT;
  const sandbox = isolated ? createSandbox(suppliedRoot, base) : null;
  const localAppData = sandbox?.local ?? base.LOCALAPPDATA ?? (base.USERPROFILE && join(base.USERPROFILE, "AppData", "Local"));
  if (!localAppData || !isAbsolute(localAppData)) throw new Error("desktop user data root is unavailable");
  const dataRoot = join(localAppData, "Anyswitch Desktop");
  const exe = isPackaged ? app?.getPath?.("exe") ?? join(dirname(resourcesPath), "AnyswitchDesktop.exe") : null;
  const installRoot = sandbox?.install ?? dirname(exe);
  const owner = randomBytes(32).toString("hex");
  const serviceEnv = {
    ...childEnvironment(base, sandbox, nodePath),
    LOCALAPPDATA: localAppData,
    ANYSWITCH_INSTALL_ROOT: installRoot,
    ANYSWITCH_APP_ROOT: serviceRoot,
    ANYSWITCH_NODE_PATH: nodePath,
    ANYSWITCH_DESKTOP_RUNTIME: "1",
    get ANYSWITCH_DESKTOP_CLIENT_SYNC() { return !isolated && clientSyncAuthorized ? "1" : "0"; },
    ANYSWITCH_DESKTOP_OWNER: owner,
    ANYSWITCH_DESKTOP_VERSION: version,
    ANYSWITCH_DESKTOP_BUILD_ID: buildId,
    ANYSWITCH_DESKTOP_SANDBOX_ROOT: sandbox?.sandbox,
    ANYSWITCH_DESKTOP_PANEL_PORT: String(ports.panel),
    ANYSWITCH_DESKTOP_RELAY_PORT: String(ports.relay),
    ANYSWITCH_DESKTOP_TERMINAL_PORT: String(ports.terminal),
  };
  const panelUrl = "http://127.0.0.1:" + ports.panel + "/panel";
  const children = {};
  let stopping = null;
  let restarting = null;
  let stopGeneration = 0;
  let nextShutdownId = 0;

  function send(child, message) {
    if (child.connected) child.send(message, () => {});
  }

  function importService(path) {
    return import(pathToFileURL(join(serviceRoot, path)).href);
  }

  let updateReleaseService = null;
  function getUpdateReleaseService() {
    // The panel's release query lives in resources/service; reuse it instead of
    // staging another copy into app.asar for the updater.
    updateReleaseService ??= importService("src/ops/release-service.mjs")
      .then(({ createReleaseService }) => createReleaseService({ currentVersion: version }))
      .catch((error) => { updateReleaseService = null; throw error; });
    return updateReleaseService;
  }

  function loadUpdateNetwork() {
    return importService("src/ops/net-proxy.mjs");
  }

  function relayState(status, pid = null, health = {}) {
    return { status, pid, port: ports.relay, degraded: health.degraded === true,
      consecutiveFailures: health.consecutiveFailures ?? 0, lastFailureKind: health.lastFailureKind ?? null };
  }

  async function getRelayStatus() {
    const record = children.relay;
    if (!record || record.exited) return relayState("stopped");
    if (record.shutdownId !== undefined) return relayState("unknown", record.child.pid);
    if (!record.ready) return relayState("starting");
    const nonce = randomBytes(16).toString("hex");
    const proof = createHmac("sha256", owner).update("relay:" + nonce).digest("hex");
    try {
      const res = await fetch("http://127.0.0.1:" + ports.relay + "/.anyswitch-desktop/identity", {
        headers: { "x-anyswitch-probe": nonce }, redirect: "error", signal: AbortSignal.timeout(1200),
      });
      if (res.ok) {
        const body = await res.json();
        if (body.proof === proof && body.kind === "relay" && body.pid === record.child.pid && children.relay === record && record.shutdownId === undefined) {
          return { ...relayState("running", body.pid, body.health), startTime: record.startTime };
        }
      }
    } catch { /* unresolved owner or relay health */ }
    return children.relay === record ? relayState("unknown", record.child.pid) : relayState("stopped");
  }

  let withdrawal = null;
  const retries = new Map();
  const retryDelay = { relay: 1000, panel: 1000 };
  const supervised = new Set();

  function scheduleRecovery(kind) {
    if (!supervised.has(kind) || stopping || retries.has(kind) || children[kind]) return;
    const timer = setTimeout(() => {
      retries.delete(kind);
      if (kind === "relay") void startRelay();
      else void startPanel().then(ready => {
        if (!stopping && children.panel?.child.pid === ready.pid) return onPanelRecovered?.(ready);
      }).catch(error => console.error("Panel recovery failed", error));
    }, retryDelay[kind]);
    timer.unref();
    retries.set(kind, timer);
    retryDelay[kind] = Math.min(retryDelay[kind] * 2, 30_000);
  }

  // Relay may already have crashed. Wait for its independent sync worker before restarting.
  function withdrawModels() {
    if (isolated || !clientSyncAuthorized || children.relay) return Promise.resolve();
    withdrawal ??= (async () => {
      const { spawnAgentSync } = await importService("src/agents/agent-sync-spawn.mjs");
      const { syncStatusFromResult, writeSyncStatus } = await importService("src/shared/sync-status.mjs");
      const result = await spawnAgentSync({
        port: ports.relay, withdraw: true, nodePath, env: serviceEnv, timeoutMs: 30_000,
      });
      const status = syncStatusFromResult(result, "relay-stop");
      writeSyncStatus(dataRoot, status);
      if (!status.ok) console.error("Model withdrawal incomplete", status.failed, status.error);
    })().catch(error => console.error("Model withdrawal failed", error))
      .finally(() => { withdrawal = null; });
    return withdrawal;
  }

  function authorizeClientSync() {
    if (isolated || clientSyncAuthorized) return;
    clientSyncAuthorized = true;
    if (!children.relay) void withdrawModels();
    for (const record of Object.values(children)) {
      if (record.ready && !record.exited) send(record.child, { type: "client-sync-authorized" });
    }
  }

  // Boot, user actions and crash recovery share one queue. The IPC ready
  // receipt comes from the terminal after its own listener is bound.
  let terminalQueue = Promise.resolve();
  let terminalManualStop = null;
  let terminalRetry = null;
  let terminalExit = null;
  const terminalRestarts = [];
  function terminalStatus() {
    const record = children.terminal;
    const state = record ? (record.ready && !record.shutdownId ? "running" : "unknown")
      : terminalManualStop ? "stopped-manual" : terminalExit ? "crashed" : "stopped";
    return { state, pid: record?.child.pid ?? null, lastExit: terminalExit };
  }

  function scheduleTerminalRecovery() {
    if (terminalManualStop || stopping || terminalRetry || children.terminal) return;
    const now = Date.now();
    while (terminalRestarts[0] <= now - TERMINAL_RESTART_WINDOW_MS) terminalRestarts.shift();
    if (terminalRestarts.length >= TERMINAL_RESTART_BUDGET) return;
    terminalRestarts.push(now);
    terminalRetry = setTimeout(() => {
      terminalRetry = null;
      void terminalAction("recover").catch(console.error);
    }, 1000);
    terminalRetry.unref();
  }

  function terminalAction(action, clearSessions = false) {
    const generation = stopGeneration;
    const task = terminalQueue.then(async () => {
      const { loadSettings, saveSettings } = await importService("src/relay/relay-settings.mjs");
      if (stopping || generation !== stopGeneration) throw new Error("desktop is stopping");
      const file = join(dataRoot, "settings.json");
      terminalManualStop ??= loadSettings(file, serviceEnv).settings.terminalHostManualStop === true;
      if (action === "start" || action === "stop") {
        clearTimeout(terminalRetry);
        terminalRetry = null;
        terminalRestarts.length = 0;
      }
      if (action === "stop") {
        const host = children.terminal;
        await stopChild(host, clearSessions);
        if (clearSessions && !host) {
          // An already exited host has no live PTYs. Drop only its session index.
          await unlink(join(dataRoot, "terminal-sessions.json")).catch(error => {
            if (error.code !== "ENOENT") throw error;
          });
        }
        terminalManualStop = true;
        saveSettings(file, { terminalHostManualStop: true }, serviceEnv);
      } else if (!terminalManualStop || action === "start") {
        try {
          await startTerminal();
        } catch (error) {
          terminalExit ??= { code: error.code ?? null, signal: null, at: Date.now() };
          scheduleTerminalRecovery();
          throw error;
        }
        terminalExit = null;
        terminalManualStop = false;
        if (action === "start") saveSettings(file, { terminalHostManualStop: false }, serviceEnv);
      }
      return { status: 200, body: { ok: true, host: terminalStatus() } };
    });
    terminalQueue = task.catch(() => {});
    return task;
  }

  async function routePanelRequest(request) {
    if (stopping) return { status: 503, body: { ok: false } };
    const { method, path } = request;
    if (path === "/panel/api/status" && method === "GET") {
      const [relay, update] = await Promise.all([
        getRelayStatus(),
        Promise.resolve().then(() => onUpdateRequest?.({
          method: "GET", path: "/panel/api/self-update/frame", query: {},
        })).catch(() => null),
      ]);
      return { status: 200, body: { relay, terminalHost: terminalStatus(),
        selfUpdate: update?.status === 200 ? update.body : null } };
    }
    if (path === "/panel/api/terminal/host/status" && method === "GET") {
      return { status: 200, body: { ok: true, host: terminalStatus() } };
    }
    if (path === "/panel/api/terminal/host/start" && method === "POST") return terminalAction("start");
    if (path === "/panel/api/terminal/host/stop" && method === "POST") {
      return terminalAction("stop", request.body?.clearSessions === true);
    }
    if (method === "GET" && path === "/panel/api/relay/status") {
      return { status: 200, body: { ok: true, relay: await getRelayStatus() } };
    }
    if (method === "POST" && path === "/panel/api/panel-host/restart") {
      const generation = stopGeneration;
      return { status: 200, body: { ok: true, pid: children.panel?.child.pid }, afterResponse: () => {
        if (generation === stopGeneration) return restart();
      } };
    }
    if (path === "/panel/api/autostart" || path.startsWith("/panel/api/autostart/") || path === "/panel/api/desktop-shortcut/create") {
      const options = { exe, installRoot, dataRoot, restricted: isolated || !isPackaged };
      if (method === "GET" && path === "/panel/api/autostart") {
        const { desktopAutostart } = await importService("src/ops/autostart.mjs");
        return { status: 200, body: { enabled: await desktopAutostart("status", options) } };
      }
      if (method === "POST" && ["/panel/api/autostart/enable", "/panel/api/autostart/disable"].includes(path)) {
        const { desktopAutostart } = await importService("src/ops/autostart.mjs");
        const result = await desktopAutostart(path.split("/").pop(), options);
        return { status: result.ok ? 200 : 500, body: result };
      }
      if (method === "POST" && path === "/panel/api/desktop-shortcut/create") {
        const { createInstalledDesktopShortcut } = await importService("src/ops/desktop-shortcut.mjs");
        const result = await createInstalledDesktopShortcut(options);
        return { status: result.ok ? 200 : 500, body: result };
      }
      return { status: 405, body: { ok: false } };
    }
    if (path === "/panel/api/updates" || path.startsWith("/panel/api/updates/") || path === "/panel/api/self-update" || path.startsWith("/panel/api/self-update/")) {
      return onUpdateRequest?.(request) ?? { status: 503, body: { ok: false, error: "update_unavailable" } };
    }
    return { status: 404, body: { ok: false } };
  }

  async function handlePanelMessage(record, message) {
    if (children.panel !== record || record.exited || !record.ready) return;
    if (message?.type === "response-finished") {
      const completion = record.completions.get(message.id);
      if (!completion) return;
      clearTimeout(completion.timer);
      record.completions.delete(message.id);
      await completion.run();
      return;
    }
    if (message?.type !== "request" || typeof message.id !== "string") return;
    const { id, request } = message;
    try {
      const { status, body, afterResponse } = await routePanelRequest(request);
      if (record.exited) return;
      if (typeof afterResponse === "function") {
        const timer = setTimeout(() => record.completions.delete(id), 30_000);
        timer.unref();
        record.completions.set(id, { timer, run: afterResponse });
      }
      send(record.child, { type: "response", id, status, body, acknowledge: typeof afterResponse === "function" });
    } catch (error) {
      send(record.child, { type: "response", id, status: 500, body: { ok: false, error: error.message } });
    }
  }

  async function startTerminal() {
    if (children.terminal) return launch("terminal");
    const { rotateLogIfNeeded } = await importService("src/shared/host-log.mjs");
    if (stopping) throw new Error("desktop is stopping");
    // Native PTY failures can abort before JavaScript has a chance to log.
    // Hand stdout and stderr to the child and close our own handle on spawn.
    let fd;
    try {
      const dir = join(dataRoot, "logs");
      mkdirSync(dir, { recursive: true });
      const path = join(dir, "terminal-host.log");
      rotateLogIfNeeded(path);
      fd = openSync(path, "a");
    } catch { /* Logging must not prevent terminal startup. */ }
    try {
      return launch("terminal", fd);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  function launch(kind, output = "ignore") {
    if (stopping) return Promise.reject(new Error("desktop runtime is stopping"));
    if (children[kind]?.stop || children[kind]?.shutdownId !== undefined) {
      return Promise.reject(new Error(kind + " is stopping"));
    }
    if (children[kind]) return children[kind].started;
    if (isAutomaticSandbox && !existsSync(dataRoot)) createSandbox(suppliedRoot, base);
    const startedWithClientSync = serviceEnv.ANYSWITCH_DESKTOP_CLIENT_SYNC === "1";
    const terminal = kind === "terminal";
    const args = terminal ? [join(serviceRoot, "src/terminal/terminal-host.mjs")] : [hostScript, kind];
    const env = terminal ? { ...serviceEnv, ANYSWITCH_TERMINAL_PARENT_PID: String(process.pid) } : serviceEnv;
    const child = spawn(nodePath, args, {
      cwd: serviceRoot, env, stdio: ["ignore", output, output, "ipc"], windowsHide: true,
    });
    const record = { kind, child, startTime: Date.now(), ready: false, exited: false, completions: new Map() };
    children[kind] = record;
    let resolveExit;
    record.exit = new Promise((done) => { resolveExit = done; });
    function onExit(code, signal) {
      record.exited = true;
      if (children[kind] === record) {
        delete children[kind];
        if (kind === "relay") {
          record.withdrawal = withdrawModels();
          scheduleRecovery("relay");
        } else if (kind === "panel" && (record.shutdownId === undefined || record.forcedPanelStop)) {
          if (record.ready && !stopping) onPanelUnavailable?.();
          scheduleRecovery("panel");
        } else if (kind === "terminal" && record.shutdownId === undefined) {
          terminalExit = { code: code ?? null, signal: signal ?? null, at: Date.now() };
          scheduleTerminalRecovery();
        }
      }
      for (const completion of record.completions.values()) clearTimeout(completion.timer);
      record.completions.clear();
      const unsafeExit = record.ready && code !== 0 && !record.forcedPanelStop;
      record.finishStop?.(unsafeExit ? new Error(kind + " did not shut down cleanly (PID " + child.pid
        + ", exit " + (code ?? signal ?? "unknown") + ")") : null);
      resolveExit({ code, signal });
    }
    child.once("exit", onExit);
    child.on("message", (message) => {
      if (message?.type !== "shutdown-error" || message.id !== record.shutdownId) return;
      record.shutdownId = undefined;
      record.finishStop?.(new Error(message.error));
    });
    child.on("error", () => { if (!child.pid) onExit(); });
    const started = new Promise((done, reject) => {
      const timeout = setTimeout(() => reject(new Error(kind + " startup timed out")),
        kind === "relay" ? RELAY_START_TIMEOUT_MS : START_TIMEOUT_MS);
      child.once("error", reject);
      record.exit.then(() => {
        clearTimeout(timeout);
        reject(new Error(kind + " exited before it was ready"));
      });
      child.on("message", (message) => {
        if (message?.type === "startup-error") {
          clearTimeout(timeout);
          reject(Object.assign(new Error(message.error), { code: message.code }));
        }
        if (message?.type === "ready") {
          clearTimeout(timeout);
          if (message.kind !== kind || message.port !== ports[kind] || message.pid !== child.pid
              || message.edition !== "desktop" || message.version !== version || message.buildId !== buildId) {
            reject(new Error(kind + " returned an unexpected desktop identity"));
            return;
          }
          record.ready = true;
          if (!startedWithClientSync && serviceEnv.ANYSWITCH_DESKTOP_CLIENT_SYNC === "1") {
            send(child, { type: "client-sync-authorized" });
          }
          if (record.shutdownId !== undefined) reject(new Error(kind + " startup interrupted"));
          else done({ port: message.port, pid: message.pid, edition: message.edition, version, buildId });
        }
        if (kind === "panel") {
          handlePanelMessage(record, message).catch((error) => console.error("desktop response completion failed", error));
        }
      });
    });
    record.started = started.catch(async (error) => {
      await stopChild(record);
      throw error;
    });
    return record.started;
  }

  function stopChild(record, clearSessions = false) {
    if (!record || record.exited) return Promise.resolve();
    record.stop ??= new Promise((resolve, reject) => {
      // A stop timeout bounds the caller's wait. Only the exact child's exit
      // or an explicit failure from that child resolves its shutdown state.
      record.shutdownId = ++nextShutdownId;
      const timeoutMs = record.kind === "relay" ? RELAY_STOP_TIMEOUT_MS
        : record.kind === "terminal" ? TERMINAL_STOP_TIMEOUT_MS : PANEL_STOP_TIMEOUT_MS;
      const timer = setTimeout(() => {
        if (record.kind === "panel") {
          try { record.forcedPanelStop = record.child.kill(); } catch { /* wait for the exit event */ }
        }
        finish(new Error("desktop " + record.kind + " shutdown was not confirmed"));
      }, timeoutMs);
      function finish(error) {
        clearTimeout(timer);
        record.finishStop = null;
        if (error) reject(error);
        else resolve();
      }
      record.finishStop = finish;
      send(record.child, { type: "shutdown", id: record.shutdownId, clearSessions });
    }).finally(() => { record.stop = null; });
    return record.stop;
  }

  async function startPanel() {
    if (stopping) throw new Error("desktop runtime is stopping");
    supervised.add("panel");
    try {
      const ready = await launch("panel");
      retryDelay.panel = 1000;
      return { ...ready, panelUrl };
    } catch (error) {
      scheduleRecovery("panel");
      throw error;
    }
  }

  function start() {
    if (stopping) return Promise.reject(new Error("desktop runtime is stopping"));
    void terminalAction("boot").catch(error => console.error("Terminal startup failed", error));
    return startPanel();
  }

  async function startRelay() {
    if (stopping) return { ok: false, reason: "desktop runtime is stopping" };
    supervised.add("relay");
    const generation = stopGeneration;
    if (withdrawal) await withdrawal;
    if (generation !== stopGeneration) return { ok: false, reason: "desktop runtime stopped" };
    const reused = children.relay?.ready === true;
    try {
      await launch("relay");
      const relay = await getRelayStatus();
      if (relay.status !== "running") return { ok: false, relay, reused: false, reason: "desktop Relay readiness was not confirmed" };
      retryDelay.relay = 1000;
      return { ok: true, relay, reused };
    } catch (error) {
      scheduleRecovery("relay");
      return { ok: false, relay: await getRelayStatus(), reused: false, reason: error.message };
    }
  }

  async function restart() {
    if (stopping) throw new Error("desktop runtime is stopping");
    const generation = stopGeneration;
    restarting ??= (async () => {
      const previous = children.panel;
      try {
        await stopChild(previous);
      } catch (error) {
        if (!previous?.exited) throw error;
        console.error("Panel exited during restart", error);
      }
      if (generation !== stopGeneration) throw new Error("desktop panel restart interrupted");
      return startPanel();
    })().finally(() => { restarting = null; });
    return restarting;
  }

  async function stop() {
    if (stopping) return stopping;
    stopGeneration += 1;
    supervised.clear();
    for (const timer of retries.values()) clearTimeout(timer);
    retries.clear();
    clearTimeout(terminalRetry);
    terminalRetry = null;
    stopping = (async () => {
      const relay = children.relay;
      const results = await Promise.allSettled([stopChild(children.panel), stopChild(relay), stopChild(children.terminal), terminalQueue]);
      await (relay?.withdrawal ?? withdrawal);
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
      if (isAutomaticSandbox) await rm(sandbox.sandbox, { recursive: true, force: true });
    })().finally(() => { stopping = null; });
    return stopping;
  }

  async function readUpdateSettings() {
    const { loadSettings } = await importService("src/relay/relay-settings.mjs");
    const { autoDownloadUpdates, updateChannel } = loadSettings(join(dataRoot, "settings.json"), serviceEnv).settings;
    return { autoDownloadUpdate: autoDownloadUpdates, updateChannel };
  }

  return { start, stop, restart, startRelay, withdrawModels, isRelayRunning: async () => (await getRelayStatus()).status === "running",
    panelUrl, isolated, nodePath, dataRoot, readUpdateSettings, authorizeClientSync,
    getUpdateReleaseService, loadUpdateNetwork };
}

module.exports = { createDesktopRuntime };
