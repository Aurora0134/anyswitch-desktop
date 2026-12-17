import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";

export const DEFAULT_PANEL_PORT = 47920;
export const DEFAULT_RELAY_PORT = 47921;
export const DEFAULT_TERMINAL_PORT = 47923;
export const DESKTOP_DATA_DIR_NAME = "Anyswitch Desktop";
export const DESKTOP_WEB_PORTS = Object.freeze({ panel: 47820, relay: 47821, terminal: 47823 });
export const DESKTOP_STANDALONE_PORTS = Object.freeze({ panel: DEFAULT_PANEL_PORT, relay: DEFAULT_RELAY_PORT, terminal: DEFAULT_TERMINAL_PORT });

export function resolveAnyswitchDataRoot(base = process.env, { requireBase = false } = {}) {
  const localAppData = base.LOCALAPPDATA ?? (base.USERPROFILE ? join(base.USERPROFILE, "AppData", "Local") : "");
  if (requireBase && !localAppData) throw new Error("LOCALAPPDATA is not set; cannot locate the Anyswitch store");
  return join(localAppData, DESKTOP_DATA_DIR_NAME);
}

// Runtime sets these before loading service modules. Isolated desktop tests may
// still use unique port overrides without weakening production ownership checks.
export const desktopMode = process.env.ANYSWITCH_DESKTOP_RUNTIME === "1";
export const desktopIsolated = desktopMode && Boolean(process.env.ANYSWITCH_DESKTOP_SANDBOX_ROOT);
export const desktopRestricted = desktopIsolated;
export const desktopPorts = Object.freeze({
  panel: desktopMode ? Number(process.env.ANYSWITCH_DESKTOP_PANEL_PORT ?? DEFAULT_PANEL_PORT) : DEFAULT_PANEL_PORT,
  relay: desktopMode ? Number(process.env.ANYSWITCH_DESKTOP_RELAY_PORT ?? DEFAULT_RELAY_PORT) : DEFAULT_RELAY_PORT,
  terminal: desktopMode ? Number(process.env.ANYSWITCH_DESKTOP_TERMINAL_PORT ?? DEFAULT_TERMINAL_PORT) : DEFAULT_TERMINAL_PORT,
});

export function desktopPortsAreProduction() {
  return desktopMode && desktopPorts.panel === DESKTOP_STANDALONE_PORTS.panel && desktopPorts.relay === DESKTOP_STANDALONE_PORTS.relay
    && desktopPorts.terminal === DESKTOP_STANDALONE_PORTS.terminal;
}

export function desktopClientSyncAllowed(port = desktopPorts.relay) {
  return desktopMode && !desktopIsolated && port === DESKTOP_STANDALONE_PORTS.relay && desktopPortsAreProduction()
    && process.env.ANYSWITCH_DESKTOP_CLIENT_SYNC === "1";
}

export function desktopServiceHostAllowed(kind) {
  if (!["panel", "relay", "terminal"].includes(kind)) return false;
  if (desktopIsolated) {
    const excludedPorts = [...Object.values(DESKTOP_WEB_PORTS), ...Object.values(DESKTOP_STANDALONE_PORTS)];
    return new Set(Object.values(desktopPorts)).size === 3
      && Object.values(desktopPorts).every(port => Number.isInteger(port) && port > 0 && port <= 65535
        && !excludedPorts.includes(port));
  }
  if (!desktopPortsAreProduction()) return false;
  return true;
}
export const desktopBuild = desktopMode ? Object.freeze({
  edition: "desktop",
  version: process.env.ANYSWITCH_DESKTOP_VERSION,
  buildId: process.env.ANYSWITCH_DESKTOP_BUILD_ID,
}) : null;

export const DESKTOP_IDENTITY_PATH = "/.anyswitch-desktop/identity";
const owner = process.env.ANYSWITCH_DESKTOP_OWNER;
function serviceProof(kind, nonce, key, role = "runtime") {
  const challenge = role === "runtime" ? kind + ":" + nonce : "relay-client:" + nonce;
  return createHmac("sha256", key).update(challenge).digest("hex");
}

// A PID in a file or a successful HTTP status is not an ownership proof.
// The runtime shares this instance value only with its own process family.
export function serveDesktopIdentity(kind, req, res, health, getRelayToken) {
  if (!desktopMode || !owner || req.method !== "GET" || req.url !== DESKTOP_IDENTITY_PATH) return false;
  const clientProbe = req.headers["x-anyswitch-probe-role"] === "relay-client";
  const nonce = req.headers["x-anyswitch-probe"];
  if (typeof nonce !== "string" || !/^[a-f0-9]{32}$/.test(nonce)) return false;
  const key = clientProbe ? getRelayToken?.() : owner;
  if (!key) return false;
  const proof = serviceProof(kind, nonce, key, clientProbe ? "relay-client" : "runtime");
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ ...desktopBuild, kind, proof, pid: process.pid, health }));
  return true;
}

export async function readDesktopServiceIdentity(kind, { signal, relayToken } = {}) {
  const key = relayToken ?? owner;
  if (!desktopMode || !key) return null;
  const nonce = randomBytes(16).toString("hex");
  const role = relayToken ? "relay-client" : "runtime";
  try {
    const res = await fetch(
      "http://127.0.0.1:" + desktopPorts[kind] + DESKTOP_IDENTITY_PATH,
      { redirect: "error", headers: { "x-anyswitch-probe": nonce, "x-anyswitch-probe-role": role },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(750)]) : AbortSignal.timeout(750) },
    );
    if (!res.ok) return null;
    const candidate = await res.json();
    if (candidate?.proof === serviceProof(kind, nonce, key, role) && candidate?.kind === kind
        && candidate?.edition === "desktop" && candidate?.version === desktopBuild.version
        && candidate?.buildId === desktopBuild.buildId) return candidate;
  } catch { /* A missing listener or invalid response is not an owned service. */ }
  return null;
}

export async function probeDesktopService(kind, signal) {
  return Boolean(await readDesktopServiceIdentity(kind, { signal }));
}

export async function fetchOwnedDesktopService(url, init = {}) {
  if (!desktopMode) return fetch(url, init);
  const target = new URL(url);
  const kind = Object.keys(desktopPorts).find((service) => String(desktopPorts[service]) === target.port);
  if (target.protocol !== "http:" || target.hostname !== "127.0.0.1" || !kind
      || !await probeDesktopService(kind, init.signal)) {
    throw new Error("desktop service unavailable");
  }
  return fetch(url, { ...init, redirect: "error" });
}

// Windows can terminate a process without delivering POSIX signals. A child
// with IPC can close its work both on an explicit stop and on parent death.
export function watchOwnedParent(shutdown, proc = process) {
  if (!desktopMode || typeof proc.send !== "function") return;
  proc.on("message", (message) => {
    if (message?.type === "shutdown") shutdown(message.id, message.clearSessions === true);
  });
  proc.on("disconnect", () => shutdown());
  if (!proc.connected) shutdown();
}

// On Windows, exiting directly in an IPC callback can interrupt native handle
// cleanup. Let close callbacks drain before the bounded fallback for background work.
export function finishOwnedShutdown(proc = process) {
  if (proc.connected) proc.disconnect();
  setTimeout(() => proc.exit(0), 1000).unref();
}
