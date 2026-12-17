import { desktopBuild, desktopServiceHostAllowed, desktopMode, desktopPorts, watchOwnedParent } from "../src/shared/desktop-runtime.mjs";

const kind = process.argv[2];
if (!desktopMode || !desktopBuild.version || !desktopBuild.buildId || !process.connected
    || !["panel", "relay"].includes(kind) || !desktopServiceHostAllowed(kind)) {
  process.exit(1);
}

let host;
let shuttingDown = false;
let shutdownId;
const pending = new Map();
let sequence = 0;

function send(message) {
  if (process.connected) process.send(message, () => {});
}

function requestFromDesktop(request) {
  if (!process.connected || shuttingDown) return Promise.resolve({ status: 503, body: { ok: false } });
  const id = String(++sequence);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ status: 504, body: { ok: false } });
    }, 45_000);
    timer.unref();
    pending.set(id, { resolve, timer });
    send({ type: "request", id, request });
  });
}

process.on("message", (message) => {
  if (message?.type === "client-sync-authorized" && kind === "relay" && !shuttingDown) {
    process.env.ANYSWITCH_DESKTOP_CLIENT_SYNC = "1";
    host?.authorizeClientSync?.();
  }
  if (message?.type !== "response") return;
  const waiter = pending.get(message.id);
  if (!waiter) return;
  clearTimeout(waiter.timer);
  pending.delete(message.id);
  waiter.resolve({ status: message.status, body: message.body,
    finish: message.acknowledge ? () => send({ type: "response-finished", id: message.id }) : undefined });
});

async function shutdown(id) {
  if (id !== undefined) shutdownId = id;
  if (shuttingDown) return;
  shuttingDown = true;
  for (const { timer, resolve } of pending.values()) {
    clearTimeout(timer);
    resolve({ status: 503, body: { ok: false } });
  }
  pending.clear();
  if (!host) return;
  try {
    await host.shutdown("desktop runtime");
    if (kind === "panel") {
      // Let pending IPC and socket close callbacks finish on Windows. Bound
      // the wait if a background operation still keeps the event loop alive.
      if (process.connected) process.disconnect();
      setTimeout(() => process.exit(0), 1000).unref();
    } else process.exit(0);
  } catch (error) {
    process.stderr.write(error.stack || String(error));
    shuttingDown = false;
    if (process.connected) send({ type: "shutdown-error", id: shutdownId, error: error.message });
    else setTimeout(shutdown, 1000);
  }
}

watchOwnedParent(shutdown);
try {
  if (kind === "panel") {
    const { startPanelHost } = await import("../src/panel/panel-host.mjs");
    if (shuttingDown) process.exit(0);
    host = await startPanelHost({ port: desktopPorts.panel, requestFromDesktop, desktopPid: process.ppid });
  } else {
    const { startResidentRelay } = await import("../src/relay/relay-host.mjs");
    if (shuttingDown) process.exit(0);
    host = await startResidentRelay({ relayPort: desktopPorts.relay });
  }
  if (shuttingDown) {
    shuttingDown = false;
    await shutdown();
  } else {
    send({ type: "ready", kind, port: host.port, pid: process.pid, ...desktopBuild });
  }
} catch (error) {
  if (process.connected) {
    process.send({ type: "startup-error", code: error.code, error: error.message }, () => process.exit(1));
  } else process.exit(1);
}
