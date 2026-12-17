import { isModelManaged } from "../agents/model-takeover.mjs";
import { withModelSyncLock } from "../agents/model-sync-lock.mjs";
import { readFileSync } from "node:fs";
import { DEFAULT_RELAY_PORT, probeRelay as probeResidentRelay } from "../relay/openai-server.mjs";
import { relayDataRoot } from "../relay/relay-settings.mjs";
import { getTokenPath } from "./pi-relay-token.mjs";

export async function connectResidentRelay({
  root = relayDataRoot(),
  probe = probeResidentRelay,
  readToken = (path) => readFileSync(path, "utf8").trim(),
} = {}) {
  const port = DEFAULT_RELAY_PORT;
  if (!await probe(port)) throw new Error("Anyswitch Relay is not running. Start Anyswitch Desktop to use its channels.");
  const token = readToken(getTokenPath(root));
  if (!token) throw new Error("Anyswitch Relay is unavailable.");
  return { port, token, reused: true, close: async () => {} };
}

// Shared relay acquisition for the OpenAI-family launchers
// (grok / codex / qoder / opencode / dsh / zcode).
//
// The acquisition is two-level:
//   1. probe the resident relay on 47921 (only for launchers that wire a
//      probe) — a hit yields the caller-built resident handle, which borrows
//      the shared relay token file and closes as a no-op;
//   2. otherwise start a per-launch relay that dies with the tool.
//
// When BOTH levels fail (store unusable, 47921 held by a foreign process,
// token file unreadable, ...) the launch must NOT be refused: acquireRelayOrNative
// returns null and the launcher falls back to a native launch — the tool is
// spawned with its own configuration, exactly as if Anyswitch were not
// installed. Native mode means:
//   - no relay-related env is injected (no ANYSWITCH_*, no NO_PROXY);
//   - the tool's own credential variables are left untouched (relay mode's
//     stripping, e.g. grok's XAI_API_KEY removal, does not happen);
//   - one clear stderr line says the relay is unavailable and the tool is
//     starting on its native configuration.
// A native launch must leave the client configuration alone.

// probeRelay / residentRelay are optional as a pair (codex/opencode have no
// resident-probe level — their resident reuse happens inside listenLoopback).
// Returns the relay handle, or null when both levels failed and the caller
// must launch natively.
export async function acquireRelayOrNative({
  endpoint,
  base = process.env,
  port,
  log,
  probeRelay = null,
  residentRelay = null,
  startRelay,
}) {
  if (!isModelManaged(endpoint === "zcode-cli" ? "zcode" : endpoint, base)) return null;
  if (probeRelay && residentRelay) {
    let probeHit = false;
    try {
      probeHit = await probeRelay(port);
    } catch (error) {
      log(`probe failed (${error.message}); falling back to per-launch relay`);
    }
    if (probeHit) {
      try {
        const relay = await residentRelay();
        log(`resident relay already running on ${port}; reusing, no spawn of a new relay`);
        return relay;
      } catch (error) {
        log(`resident relay reuse failed (${error.message}); falling back to per-launch relay`);
      }
    }
  }
  try {
    return await startRelay();
  } catch (error) {
    log(`Anyswitch relay unavailable (${error.message}); launching ${endpoint} with its native configuration (no relay environment injected)`);
    return null;
  }
}

// Native-fallback child environment: the caller's environment passed through
// verbatim. Relay mode injects ANYSWITCH_* / NO_PROXY and (for grok) strips
// the tool's own credential variables; native mode must do neither, so the
// tool behaves exactly as if it had been started without Anyswitch.
export function buildNativeLauncherEnv({ base = {} } = {}) {
  return { ...base };
}

// Recheck after waiting for a simultaneous stop or store sync. Never hold the
// lock while the client itself runs.
export function residentModelWriter(write, { agentId, probeRelay = probeResidentRelay, base = process.env } = {}) {
  return (...args) => withModelSyncLock(relayDataRoot(base), async () => {
    if (!isModelManaged(agentId, base) || !await probeRelay(DEFAULT_RELAY_PORT)) return { ok: true, unchanged: true };
    return write(...args);
  });
}
