import { readFileSync, existsSync, mkdirSync, statSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { atomicWriteFile, withFileLock } from "../store/atomic-write.mjs";

const TOKEN_FILENAME = "relay-token";
const CHAIN_FILENAME = "relay-token-chain.json";
const USAGE_FILENAME = "relay-token-usage.json";

export function getTokenPath(root) {
  return join(root, TOKEN_FILENAME);
}

export function getChainPath(root) {
  return join(root, CHAIN_FILENAME);
}

export function getUsagePath(root) {
  return join(root, USAGE_FILENAME);
}

export function loadOrGenerateToken(root) {
  const path = getTokenPath(root);
  if (existsSync(path)) {
    return readFileSync(path, "utf8").trim();
  }
  mkdirSync(dirname(path), { recursive: true });
  return withFileLock(path, () => {
    // The relay and launchers can start together on an empty data root.
    if (existsSync(path)) return readFileSync(path, "utf8").trim();
    const token = randomBytes(32).toString("hex");
    writeGeneration(root, [{ token, createdAt: Date.now() }]);
    return token;
  });
}

// ---- Automatic rotation ------------------------------------------------------
//
//   * rotateRelayToken() replaces the current generation and records the
//     previous one in a chain file, so sessions born before the rotation keep
//     working.
//   * createRelayTokenValidator() accepts the current generation plus any
//     chained generation whose last use is within RELAY_TOKEN_IDLE_TTL_MS.
//     Every request refreshes ("touches") its generation's clock, so an
//     actively used session survives any number of rotations; only a session
//     idle longer than the TTL finds its generation retired and must be
//     restarted (conversation identity survives via the existing resume
//     paths, which re-read the current token).
//   * checkAndRotateRelayToken() drives the schedule from the resident
//     relay's daily tick; the caller owns the post-rotation agent-config
//     resync that propagates the new generation to every endpoint.
//
// The TTL also bounds how long a leaked copy of an old generation stays
// usable: it dies 24h after the last legitimate request on that generation.
//
// File layout under the data root:
//   relay-token             current generation, read by launchers on use
//   relay-token-chain.json  rotation history, newest first, capped
//   relay-token-usage.json  per-generation last-used map. Advisory
//                              state written by every process that runs a
//                              validator (resident relay, terminal host):
//                              each throttles its own writes and last
//                              writer wins, so a dropped touch only
//                              shortens that generation's grace window.

// Weekly cadence, checked daily (plus once shortly after boot so an install
// that was offline catches up immediately).
export const RELAY_TOKEN_ROTATE_INTERVAL_MS = 7 * 24 * 3600_000;
// A generation with no request for a day is retired: covers terminals left
// open overnight, retires abandoned sessions' credentials, and is the upper
// bound on a leaked old-generation copy's useful life.
export const RELAY_TOKEN_IDLE_TTL_MS = 24 * 3600_000;
// History cap: at the weekly cadence this covers two months of generations,
// far beyond any plausible live session, while keeping the chain file small.
export const RELAY_TOKEN_CHAIN_CAP = 8;
// Usage-map persistence cadence (the map is advisory state: losing the last
// few minutes only shortens a generation's remaining grace by the same amount).
const USAGE_PERSIST_INTERVAL_MS = 60_000;

// Constant-time comparison, the discipline the relay's token gates have
// always used: length mismatch is reported without short-circuiting on
// content, and both temporary copies are zeroed on every path.
function tokenEquals(presented, expected) {
  if (typeof presented !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  try {
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  } finally {
    a.fill(0);
    b.fill(0);
  }
}

// Windows merges the mtimes of back-to-back writes into the same clock tick,
// and the token file's size never changes (always the same 64-char hex
// string), so the stat key the validator caches can come out identical
// before and after a rotation — and the rotation would then be missed
// forever. Restamp each rotation's files with a strictly increasing mtime,
// derived from what the write actually produced, so the new key is
// guaranteed to differ from the old one.
let lastRotationStamp = 0;
function stampRotationWrite(path) {
  try {
    const produced = Math.ceil(statSync(path).mtimeMs);
    lastRotationStamp = Math.max(Date.now(), produced + 1, lastRotationStamp + 1);
    const stamp = new Date(lastRotationStamp);
    utimesSync(path, stamp, stamp);
  } catch {
    /* best-effort: keep the natural mtime */
  }
}

function parseTokenChain(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SyntaxError(`Invalid JSON in ${CHAIN_FILENAME}`);
  }
  if (!Array.isArray(parsed)) throw new TypeError(`${CHAIN_FILENAME} must contain a JSON array`);
  return parsed.filter((g) => typeof g?.token === "string" && Number.isFinite(g.createdAt));
}

function loadTokenChain(root) {
  let raw;
  try {
    raw = readFileSync(getChainPath(root), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  return parseTokenChain(raw);
}

function writeGeneration(root, chain) {
  const chainPath = getChainPath(root);
  const tokenPath = getTokenPath(root);
  // Stage the new generation without dropping the published token's history.
  // If token publication fails, readers keep using that history and skip the
  // unpublished head.
  atomicWriteFile(chainPath, JSON.stringify(chain));
  stampRotationWrite(chainPath);
  atomicWriteFile(tokenPath, chain[0].token);
  stampRotationWrite(tokenPath);

  if (chain.length > RELAY_TOKEN_CHAIN_CAP) {
    try {
      atomicWriteFile(chainPath, JSON.stringify(chain.slice(0, RELAY_TOKEN_CHAIN_CAP)));
      stampRotationWrite(chainPath);
    } catch {
      // The token is already published. Validators enforce the cap even if
      // the staged chain could not be trimmed on disk.
    }
  }
}

export function rotateRelayToken(root, { now = Date.now } = {}) {
  const path = getTokenPath(root);
  mkdirSync(dirname(path), { recursive: true });
  return withFileLock(path, () => {
    // Verify the chain before writing, even when no token has been published yet.
    let chain = loadTokenChain(root);
    let previous;
    try {
      previous = readFileSync(path, "utf8").trim();
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      previous = randomBytes(32).toString("hex");
      chain = [{ token: previous, createdAt: Date.now() }];
      writeGeneration(root, chain);
    }
    const next = randomBytes(32).toString("hex");
    const rotatedAt = now();
    const previousIndex = chain.findIndex((g) => g.token === previous);
    const history = previousIndex < 0 ? [] : chain.slice(previousIndex, previousIndex + RELAY_TOKEN_CHAIN_CAP);
    writeGeneration(root, [{ token: next, createdAt: rotatedAt }, ...history]);
    return { token: next, previous, rotatedAt };
  });
}

// The current generation's age comes only from its chain entry.
export function currentGenerationAgeMs(root, { now = Date.now } = {}) {
  let entry;
  try {
    const current = readFileSync(getTokenPath(root), "utf8").trim();
    entry = loadTokenChain(root).find((g) => g.token === current);
  } catch {
    return 0;
  }
  return entry ? Math.max(0, now() - entry.createdAt) : 0;
}

export function checkAndRotateRelayToken(root, { now = Date.now, intervalMs = RELAY_TOKEN_ROTATE_INTERVAL_MS } = {}) {
  if (currentGenerationAgeMs(root, { now }) < intervalMs) return null;
  return rotateRelayToken(root, { now });
}

export function createRelayTokenValidator(root, {
  now = Date.now,
  idleTtlMs = RELAY_TOKEN_IDLE_TTL_MS,
  persistIntervalMs = USAGE_PERSIST_INTERVAL_MS,
} = {}) {
  let current = null;
  let chain = [];
  let usage = new Map();
  const fileKeys = new Map(); // path -> stat key of the last load
  const chainPath = getChainPath(root);
  let persistTimer = null;

  // Reload any file whose stat key changed. The validator is created once
  // per process and lives across rotations: this is how a running relay
  // adopts a rotated generation without a restart.
  function reload(path, apply) {
    let key;
    try {
      const st = statSync(path);
      key = `${st.mtimeMs}:${st.size}`;
    } catch (error) {
      if (path === chainPath && error?.code !== "ENOENT") return;
      key = "missing";
    }
    if (fileKeys.get(path) === key) return;
    let raw = null;
    if (key !== "missing") {
      try { raw = readFileSync(path, "utf8"); } catch (error) {
        if (error?.code !== "ENOENT") return;
        key = "missing"; raw = null;
      }
    }
    if (apply(raw) === false) return;
    fileKeys.set(path, key);
  }

  function refresh() {
    reload(getTokenPath(root), (raw) => { current = raw ? raw.trim() : null; });
    reload(chainPath, (raw) => {
      try {
        chain = raw === null ? [] : parseTokenChain(raw);
      } catch {
        // Keep the last valid chain and retry the read on the next refresh.
        return false;
      }
    });
    reload(getUsagePath(root), (raw) => {
      try {
        const parsed = raw ? JSON.parse(raw) : {};
        usage = new Map(Object.entries(parsed).filter(([k, v]) => typeof k === "string" && typeof v === "number"));
      } catch {
        usage = new Map();
      }
    });
  }

  function persist() {
    persistTimer = null;
    const alive = new Set([current, ...chain.map((g) => g.token)]);
    const cutoff = now() - idleTtlMs;
    const next = {};
    for (const [token, last] of usage) {
      if (!alive.has(token) || last < cutoff) continue;
      next[token] = last;
    }
    try { atomicWriteFile(getUsagePath(root), JSON.stringify(next)); } catch { /* advisory state, best-effort */ }
  }

  function touch(token) {
    usage.set(token, now());
    if (persistTimer === null) {
      persistTimer = setTimeout(persist, persistIntervalMs);
      persistTimer.unref?.();
    }
  }

  function isValid(presented) {
    if (typeof presented !== "string" || presented.length === 0) return false;
    refresh();
    if (current !== null && tokenEquals(presented, current)) {
      touch(current);
      return true;
    }
    const currentIndex = chain.findIndex((g) => g.token === current);
    if (currentIndex < 0) return false;
    const historyEnd = Math.min(chain.length, currentIndex + RELAY_TOKEN_CHAIN_CAP);
    for (let i = currentIndex + 1; i < historyEnd; i += 1) {
      const gen = chain[i];
      if (!tokenEquals(presented, gen.token)) continue;
      const lastUsedAt = usage.get(gen.token) ?? gen.createdAt;
      if (now() - lastUsedAt > idleTtlMs) return false; // idle beyond TTL: retired
      touch(gen.token);
      return true;
    }
    return false;
  }

  return {
    isValid,
    // The current generation, for callers that mint outbound requests and
    // must never send a value the relay cached at boot.
    getCurrent() {
      refresh();
      return current;
    },
    // Force the throttled usage write now (tests, shutdown paths).
    flush() {
      if (persistTimer !== null) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
      persist();
    },
  };
}

// Single seam for every inbound token check in the relay surface. Prefers
// the rotation-aware validator; falls back to the strict constant-time
// comparison against deps.token so per-launch relays and tests that pass a
// bare {token} keep their exact pre-rotation behavior.
export function relayTokenAccepted(deps, presented) {
  const validator = deps?.tokenValidator;
  if (validator && typeof validator.isValid === "function") return validator.isValid(presented);
  return typeof deps?.token === "string" && tokenEquals(presented, deps.token);
}
