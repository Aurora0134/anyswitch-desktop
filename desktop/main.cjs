"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { pathToFileURL } = require("node:url");

const APP_ID = "com.anyswitch.desktop";
const SPLASH_PATH = path.join(__dirname, "splash.html");
const SPLASH_URL = pathToFileURL(SPLASH_PATH).href;
const ICON_PATH = path.join(__dirname, "..", "anyswitch.ico");
const TRAY_OPEN = "打开 Anyswitch";
const TRAY_BROWSER = "在浏览器中打开";
const TRAY_EXIT = "退出 Anyswitch";
const DEV_EXIT_FLAG = "--desktop-dev-exit";
const DEV_BUILD_PREFIX = "dev-";
const IPC = {
  minimize: "anyswitch:window:minimize",
  toggleMaximize: "anyswitch:window:toggle-maximize",
  hide: "anyswitch:window:hide",
  isMaximized: "anyswitch:window:is-maximized",
  maximized: "anyswitch:window:maximized",
  externalLink: "anyswitch:window:external-link",
};

function absolutePath(value) {
  return typeof value === "string" && !value.includes("\0") && path.isAbsolute(value)
    && (process.platform !== "win32" || path.parse(value).root.length > 1);
}

function parseStartupArgs(argv) {
  // A dev-sync exit request carries no other option: it only asks the running
  // instance to leave through its own shutdown path.
  const devExitArgs = argv.filter(arg => arg === DEV_EXIT_FLAG);
  const devExit = devExitArgs.length > 0;
  if (devExit && (devExitArgs.length !== 1 || argv.some(arg => arg !== DEV_EXIT_FLAG
      && (arg === "--tray" || arg === "--start-relay" || arg === "--desktop-verify-installed"
        || arg.startsWith("--desktop-health-file") || arg.startsWith("--desktop-health-token"))))) {
    throw new Error("Invalid " + DEV_EXIT_FLAG);
  }
  function option(name) {
    const matches = argv.filter(arg => arg === name || arg.startsWith(name + "="));
    if (matches.length === 0) return null;
    if (matches.length !== 1 || !matches[0].startsWith(name + "=")) throw new Error("Invalid " + name);
    return matches[0].slice(name.length + 1);
  }
  const file = option("--desktop-health-file");
  const token = option("--desktop-health-token");
  if ((file !== null || token !== null) && (!absolutePath(file) || !/^[A-Za-z0-9_-]{1,256}$/.test(token ?? ""))) {
    throw new Error("Invalid desktop health proof options");
  }
  const installedFlag = "--desktop-verify-installed";
  const installedArgs = argv.filter(arg => arg === installedFlag || arg.startsWith(installedFlag + "="));
  const verifyInstalled = installedArgs.length > 0;
  if (verifyInstalled && (installedArgs.length !== 1 || installedArgs[0] !== installedFlag || file === null)) {
    throw new Error("Invalid " + installedFlag);
  }
  return {
    tray: argv.includes("--tray"),
    startRelay: argv.includes("--start-relay"),
    health: file === null ? null : { file: path.normalize(file), token },
    verifyInstalled,
    devExit,
  };
}

function assertMayStart(app, _env, sandboxRoot, { health, verifyInstalled }) {
  if (health && fs.existsSync(health.file)) throw new Error("Desktop health proof already exists");
  if (sandboxRoot) return;
  if (!app.isPackaged && verifyInstalled) throw new Error("Installed verification requires an explicit desktop sandbox in development");
}


function readBuild(app, resourcesPath) {
  if (!app.isPackaged) return { version: app.getVersion(), buildId: "dev" };
  const build = JSON.parse(fs.readFileSync(path.join(resourcesPath, "desktop-build.json"), "utf8"));
  if (build.version !== app.getVersion() || typeof build.buildId !== "string" || !build.buildId) {
    throw new Error("Invalid desktop build identity");
  }
  return { version: build.version, buildId: build.buildId };
}

function getPanelTarget(runtime, ready, build) {
  const url = new URL(ready?.panelUrl);
  if (ready.edition !== "desktop" || ready.version !== build.version || ready.buildId !== build.buildId
    || url.href !== runtime.panelUrl || url.protocol !== "http:" || url.hostname !== "127.0.0.1"
    || !url.port || Number(url.port) !== ready.port || url.pathname !== "/panel"
    || url.search || url.hash || url.username || url.password) {
    throw new Error("Invalid desktop panel identity");
  }
  return url;
}

function publishHealth(health, build, panelUrl) {
  const tmp = path.join(path.dirname(health.file), ".anyswitch-health-" + randomUUID() + ".tmp");
  const descriptor = fs.openSync(tmp, "wx");
  try {
    try {
      fs.writeFileSync(descriptor, JSON.stringify({
        token: health.token, version: build.version, buildId: build.buildId, edition: "desktop", panelUrl, pid: process.pid,
      }) + "\n");
    } finally {
      fs.closeSync(descriptor);
    }
    // Do not yield between the shutdown check and publishing the complete proof.
    fs.linkSync(tmp, health.file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

async function launchDesktop({
  electron, createRuntime, createUpdater, argv = process.argv, env = process.env, resourcesPath = process.resourcesPath,
}) {
  const { app, BrowserWindow, Tray, Menu, dialog, ipcMain, session, shell } = electron;
  const options = parseStartupArgs(argv);
  const sandboxRoot = env.ANYSWITCH_DESKTOP_SANDBOX_ROOT;
  if (sandboxRoot !== undefined && !absolutePath(sandboxRoot)) throw new Error("Invalid desktop sandbox root");
  assertMayStart(app, env, sandboxRoot, options);
  const build = readBuild(app, resourcesPath);

  if (sandboxRoot || !app.isPackaged) {
    const root = sandboxRoot || fs.mkdtempSync(path.join(os.tmpdir(), "anyswitch-desktop-"));
    env = { ...env, ANYSWITCH_DESKTOP_SANDBOX_ROOT: root };
    const profile = path.join(root, "electron-profile");
    fs.mkdirSync(profile, { recursive: true });
    app.setPath("userData", profile);
    app.setPath("sessionData", profile);
  }
  if (!app.requestSingleInstanceLock({ healthRequest: Boolean(options.health), devExitRequest: options.devExit })) {
    app.quit();
    return;
  }
  // No other instance holds the lock, so there is nothing for the request to exit.
  if (options.devExit) {
    app.quit();
    return;
  }

  let wantVisible = !options.tray;
  let record = null;
  let panel = null;
  let panelUnavailable = false;
  let tray = null;
  let runtime = null;
  let updater = null;
  let shutdownTask = null;
  let quitAllowed = false;
  let confirmingExit = false;
  let desktopReady = false;
  let stopPoll = null;
  let healthPublished = false;
  let healthInterrupted = false;

  function report(error) {
    console.error("Anyswitch Desktop:", error);
  }

  function isPanelUrl(value) {
    if (!panel) return false;
    try {
      const url = new URL(value);
      return url.origin === panel.origin && url.pathname === panel.pathname && !url.username && !url.password;
    } catch { return false; }
  }

  function validDocument(frame, panelOnly = false) {
    if (!frame) return false;
    if (isPanelUrl(frame.url)) return frame.origin === panel.origin;
    return !panelOnly && frame.url === SPLASH_URL && (frame.origin === "file://" || frame.origin === "null");
  }

  function fromWindow(event, panelOnly = false) {
    const window = record?.window;
    if (!window || window.isDestroyed() || event.sender !== window.webContents
      || event.senderFrame !== window.webContents.mainFrame || !validDocument(event.senderFrame, panelOnly)) {
      throw new Error("Unexpected desktop window IPC sender");
    }
    return window;
  }

  function registerIpc() {
    ipcMain.handle(IPC.minimize, event => fromWindow(event).minimize());
    ipcMain.handle(IPC.toggleMaximize, event => {
      const window = fromWindow(event);
      if (window.isMaximized()) window.unmaximize();
      else window.maximize();
    });
    ipcMain.handle(IPC.hide, event => {
      const window = fromWindow(event);
      wantVisible = false;
      window.hide();
    });
    ipcMain.handle(IPC.isMaximized, event => fromWindow(event).isMaximized());
    ipcMain.handle(IPC.externalLink, (event, destination) => {
      fromWindow(event, true);
      if (typeof destination !== "string") return;
      let url;
      try { url = new URL(destination); } catch { return; }
      if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) {
        return shell.openExternal(url.href);
      }
    });
  }

  function canShow(current) {
    const { window } = current;
    if (!current.documentReady || window.isDestroyed()) return false;
    const contents = window.webContents;
    return !contents.isDestroyed() && validDocument(contents.mainFrame);
  }

  function showOnLoad(current) {
    const { window } = current;
    if (wantVisible && !shutdownTask && canShow(current) && !window.isMinimized() && !window.isVisible()) window.show();
  }

  function loadSplash(current) {
    if (current.splashLoading) return current.splashLoading;
    current.splashStarted = true;
    current.documentReady = false;
    current.splashLoading = (async () => {
      await current.window.loadFile(SPLASH_PATH);
      current.documentReady = !current.window.isDestroyed() && current.window.webContents.getURL() === SPLASH_URL;
    })().catch(report).finally(() => { current.splashLoading = null; });
    return current.splashLoading;
  }

  function showFallback(current) {
    void loadSplash(current).then(() => showOnLoad(current));
  }

  async function loadWithFirstPaint(window, load) {
    const contents = window.webContents;
    let painted, failed, timeout;
    const firstPaint = new Promise(resolve => {
      painted = resolve;
      window.once("ready-to-show", painted);
    });
    const failure = new Promise((_, reject) => {
      failed = () => reject(new Error("Desktop panel renderer stopped before it was ready"));
      window.once("closed", failed);
      contents.once("render-process-gone", failed);
      // A stalled first navigation or paint falls back; it never reveals an empty window.
      timeout = setTimeout(() => reject(new Error("Desktop panel did not become ready")), 15_000);
    });
    try {
      await Promise.race([Promise.all([load(), firstPaint]), failure]);
    } finally {
      clearTimeout(timeout);
      window.removeListener("ready-to-show", painted);
      window.removeListener("closed", failed);
      contents.removeListener("render-process-gone", failed);
    }
  }

  function loadPanel(current, recovering = false) {
    if (current.panelLoading) return current.panelLoading;
    current.panelLoading = (async () => {
      await current.splashLoading;
      if (current.window.isDestroyed() || (shutdownTask && !recovering)) throw new Error("Desktop window closed during startup");
      const contents = current.window.webContents;
      current.documentReady = false;
      const firstDocument = !current.panelNavigationStarted && !current.splashStarted;
      let succeeded = false;
      const navigated = (event, url, code) => {
        succeeded = isPanelUrl(event.url ?? url?.url ?? url) && (event.httpResponseCode ?? url?.httpResponseCode ?? code) === 200;
      };
      contents.on("did-navigate", navigated);
      try {
        const target = new URL(panel.href);
        // 仅首次前台导航消费开屏标记；健康证明、托盘链接及恢复继续使用原地址。
        if (!current.panelNavigationStarted && wantVisible && !recovering && !target.searchParams.has("startup")) {
          target.searchParams.set("startup", "1");
        }
        current.panelNavigationStarted = true;
        const load = async () => {
          await current.window.loadURL(target.href);
          if (!succeeded || !isPanelUrl(contents.getURL())) throw new Error("Desktop panel did not load");
        };
        // Electron only signals the first paint once. Recovery and retries use the validated load.
        if (firstDocument) await loadWithFirstPaint(current.window, load);
        else await load();
        if (current.window.isDestroyed() || contents.isDestroyed() || !validDocument(contents.mainFrame, true)) {
          throw new Error("Desktop panel is unavailable");
        }
        current.documentReady = true;
      } finally {
        contents.removeListener("did-navigate", navigated);
      }
      showOnLoad(current);
    })();
    return current.panelLoading;
  }

  function ensureWindow() {
    if (record) return record;
    const window = new BrowserWindow({
      width: 1180, height: 780, minWidth: 480, minHeight: 420, show: false,
      frame: false, icon: ICON_PATH, title: "Anyswitch", backgroundColor: "#10131a",
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"), nodeIntegration: false,
        contextIsolation: true, sandbox: true, webSecurity: true, webviewTag: false,
      },
    });
    window.removeMenu();
    const current = record = {
      window, panelLoading: null, splashLoading: null, panelNavigationStarted: false,
      splashStarted: false, documentReady: false,
    };
    const contents = window.webContents;
    const navigationAllowed = url => isPanelUrl(url) || (!panel && url === SPLASH_URL);
    const guardNavigation = (event, details, _isInPlace, isMainFrame) => {
      const url = event.url ?? details?.url ?? details;
      const mainFrame = event.isMainFrame ?? details?.isMainFrame ?? isMainFrame;
      if (mainFrame === false || !navigationAllowed(url)) event.preventDefault();
    };
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", guardNavigation);
    contents.on("will-frame-navigate", guardNavigation);
    contents.on("will-redirect", guardNavigation);
    contents.on("will-attach-webview", event => event.preventDefault());
    window.on("close", event => {
      if (quitAllowed) return;
      event.preventDefault();
      wantVisible = false;
      window.hide();
    });
    window.on("closed", () => { if (record === current) record = null; });
    function sendMaximized() {
      if (!contents.isDestroyed() && validDocument(contents.mainFrame)) {
        contents.send(IPC.maximized, window.isMaximized());
      }
    }
    window.on("maximize", sendMaximized);
    window.on("unmaximize", sendMaximized);
    return current;
  }

  function openWindow() {
    if (shutdownTask) return;
    wantVisible = true;
    // Before the service settles there is no document to present. Keep only the open intent.
    if (!desktopReady || (!panel && !panelUnavailable)) return;
    const current = ensureWindow();
    if (panel && !current.panelLoading) void loadPanel(current).catch(error => handlePanelLoadFailure(current, error));
    if (!panel && panelUnavailable && !current.splashLoading && !canShow(current)) showFallback(current);
    const { window } = current;
    if (canShow(current)) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    }
  }

  function handlePanelLoadFailure(current, error) {
    if (shutdownTask || current.window.isDestroyed()) return;
    report(error);
    current.panelLoading = null;
    showFallback(current);
  }

  async function restoreRelay() {
    if ((await runtime.startRelay())?.ok !== true) throw new Error("Desktop Relay did not become ready");
  }

  function quitAfterStop() {
    try { updater?.dispose(); } catch (error) { report(error); }
    clearInterval(stopPoll);
    quitAllowed = true;
    app.quit();
  }

  function getRestartArgs(relayWasRunning) {
    const window = record?.window;
    const args = !window?.isVisible() || window.isMinimized() ? ["--tray"] : [];
    if (relayWasRunning) args.push("--start-relay");
    return args;
  }

  async function retryStopAndQuit() {
    try {
      await runtime.stop();
    } catch (error) {
      report(error);
      return false;
    }
    quitAfterStop();
    return true;
  }

  async function recoverAfterFailedShutdown(relayWasRunning) {
    panel = null;
    panelUnavailable = false;
    refreshTray();
    function showSplash(current) {
      if (!current || current.window.isDestroyed()) return;
      current.panelLoading = null;
      showFallback(current);
    }
    try {
      panel = getPanelTarget(runtime, await runtime.start(), build);
    } catch (error) {
      report(error);
      if (!await retryStopAndQuit()) {
        panelUnavailable = true;
        showSplash(record ?? (wantVisible ? ensureWindow() : null));
      }
      return;
    }
    refreshTray();
    const current = record;
    if (current) current.panelLoading = null;
    await Promise.all([
      current && loadPanel(current, true).catch(error => { report(error); showSplash(current); }),
      relayWasRunning && (async () => {
        if (!await runtime.isRelayRunning()) await restoreRelay();
      })().catch(report),
    ]);
  }

  function shutdown({ exitForInstall, recover = true } = {}) {
    if (shutdownTask) return shutdownTask;
    healthInterrupted = true;
    shutdownTask = Promise.resolve().then(async () => {
      let relayWasRunning = false;
      if (recover && runtime) {
        try { relayWasRunning = await runtime.isRelayRunning(); } catch (error) {
          if (exitForInstall) throw error;
          report(error);
        }
      }
      const restartArgs = exitForInstall && getRestartArgs(relayWasRunning);
      try {
        await runtime?.stop();
        if (exitForInstall) await exitForInstall(restartArgs);
      } catch (error) {
        // A rejected install gate has not committed. A failed stop never reaches it.
        if (recover) await recoverAfterFailedShutdown(relayWasRunning);
        else if (await retryStopAndQuit()) return;
        throw error;
      }
      quitAfterStop();
    }).catch(error => {
      if (!quitAllowed) {
        shutdownTask = null;
        if (record) showOnLoad(record);
      }
      throw error;
    });
    return shutdownTask;
  }

  function listenForCandidateStop(health) {
    const stopFile = health.file + ".stop";
    stopPoll = setInterval(() => {
      if (shutdownTask) return;
      function matchesRequest(file) {
        try {
          const stat = fs.lstatSync(file);
          if (!stat.isFile() || stat.size > 1024) return false;
          const request = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
          return request?.token === health.token && request.pid === process.pid;
        } catch { return false; }
      }
      if (matchesRequest(stopFile)) {
        clearInterval(stopPoll);
        void shutdown({ recover: false }).catch(report);
        return;
      }
      const acceptedFile = health.file + ".accepted";
      if (options.verifyInstalled && healthPublished && matchesRequest(acceptedFile)) {
        clearInterval(stopPoll);
        runtime?.authorizeClientSync?.();
        try { fs.rmSync(acceptedFile, { force: true }); } catch { /* worker retains the accepted transaction */ }
      }
    }, 200);
    stopPoll.unref();
  }

  async function confirmExit() {
    if (confirmingExit || shutdownTask) return;
    confirmingExit = true;
    try {
      const settings = {
        type: "warning", title: "退出 Anyswitch？", message: "退出 Anyswitch？",
        detail: "退出将停止 Relay，并结束正在运行的内置终端。",
        buttons: ["取消", TRAY_EXIT], defaultId: 0, cancelId: 0, noLink: true,
      };
      const window = record?.window;
      const result = window?.isVisible() && !window.isMinimized()
        ? await dialog.showMessageBox(window, settings) : await dialog.showMessageBox(settings);
      if (result.response === 1) await shutdown();
    } catch (error) { report(error); }
    finally { confirmingExit = false; }
  }

  function refreshTray() {
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: TRAY_OPEN, click: openWindow },
      { label: TRAY_BROWSER, enabled: Boolean(panel), click: () => { if (panel) void shell.openExternal(panel.href).catch(report); } },
      { type: "separator" },
      { label: TRAY_EXIT, click: () => { void confirmExit(); } },
    ]));
  }

  // Dev-sync asks a running development build to leave through the same shutdown
  // path as the tray exit. Official builds ignore the request, and a request never
  // interrupts the user's own exit confirmation.
  app.on("second-instance", (_event, _argv, _cwd, data) => {
    if (data?.devExitRequest) {
      if (build.buildId.startsWith(DEV_BUILD_PREFIX) && !shutdownTask && !confirmingExit) {
        void shutdown().catch(report);
      }
      return;
    }
    if (!data?.healthRequest) openWindow();
  });
  app.on("activate", openWindow);
  app.on("window-all-closed", () => {});
  app.on("before-quit", event => {
    if (quitAllowed) return;
    event.preventDefault();
    void shutdown().catch(report);
  });

  await app.whenReady();
  if (shutdownTask) return;
  app.setAppUserModelId(APP_ID);
  const allowClipboard = (contents, permission, requestingUrl, isMainFrame) => permission === "clipboard-sanitized-write"
    && contents === record?.window.webContents && isMainFrame === true && isPanelUrl(requestingUrl);
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    allowClipboard(contents, permission, details.requestingUrl, details.isMainFrame));
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(allowClipboard(contents, permission, details.requestingUrl, details.isMainFrame)));
  registerIpc();
  tray = new Tray(ICON_PATH);
  tray.setToolTip("Anyswitch");
  tray.on("click", openWindow);
  refreshTray();
  desktopReady = true;

  try {
    runtime = createRuntime({
      app, isPackaged: app.isPackaged, resourcesPath, appRoot: app.getAppPath(), argv, env, build,
      verifyInstalled: options.verifyInstalled,
      clientSyncAuthorized: !options.health && !options.verifyInstalled,
      onUpdateRequest: request => updater.handleRequest(request),
    });
    updater = createUpdater({
      app, build, runtime, argv, verifyInstalled: options.verifyInstalled,
      restartArgs: async () => getRestartArgs(await runtime.isRelayRunning()),
      onInstall: ({ exitForInstall }) => {
        if (shutdownTask) throw new Error("Desktop is already exiting");
        if (typeof exitForInstall !== "function") throw new Error("Missing update installation callback");
        return shutdown({ exitForInstall });
      },
    });
    if (options.health) listenForCandidateStop(options.health);
    const ready = await runtime.start();
    if (shutdownTask) return;
    panel = getPanelTarget(runtime, ready, build);
    refreshTray();
    const current = wantVisible || record || options.health ? ensureWindow() : null;
    const loaded = current && loadPanel(current).then(() => true, error => {
      handlePanelLoadFailure(current, error);
      return false;
    });
    // --start-relay is the updater's relay-resume signal; the login autostart
    // path has no flag, so the runtime's persisted ledger ("was the relay
    // running when the desktop last stopped?") is what makes the relay boot
    // with the desktop. restoreRelay's failure path stays an error report +
    // panel-visible stopped state — the user retries from the panel.
    const restoreRelayIntent = options.startRelay
      || runtime.shouldRestoreRelayOnBoot?.() === true;
    if (!restoreRelayIntent) await runtime.withdrawModels?.();
    const restored = restoreRelayIntent ? restoreRelay().then(() => true, error => {
      if (!shutdownTask) report(error);
      return false;
    }) : true;
    const [loadResult, relayReady] = await Promise.all([loaded, restored]);
    if (options.health && loadResult === true && relayReady && !healthInterrupted) {
      publishHealth(options.health, build, panel.href);
      healthPublished = true;
    }
  } catch (error) {
    if (shutdownTask || quitAllowed) return;
    report(error);
    if (!panel) {
      panelUnavailable = true;
      if (wantVisible) showFallback(ensureWindow());
    }
  }
}

module.exports = { launchDesktop };

if (process.type === "browser" && process.versions.electron) {
  const electron = require("electron");
  launchDesktop({
    electron,
    createRuntime: options => require("./runtime.cjs").createDesktopRuntime(options),
    createUpdater: options => require("./updater.cjs").createDesktopUpdater(options),
  }).catch(error => {
    console.error("Anyswitch Desktop:", error);
    electron.app.exit(1);
  });
}
