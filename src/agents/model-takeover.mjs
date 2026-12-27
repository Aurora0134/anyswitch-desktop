import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../store/atomic-write.mjs";
import { resolveAnyswitchDataRoot } from "../shared/desktop-runtime.mjs";

export const AGENT_ENDPOINTS = ["claude", "zcode", "dsh", "pi", "kimi", "qoder", "codex", "opencode", "grok", "workbuddy", "mcode"];

function readOptional(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
    throw new Error("Invalid model takeover preferences");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

// Keep this machine's client choices separate from the portable model store.
// Before the first change, inherit the old desktop's last explicit Relay state.
export function readModelTakeover(root, { initialize = false } = {}) {
  const saved = readOptional(join(root, "model-takeover.json"));
  let defaultEnabled = false;
  if (!saved) {
    try {
      defaultEnabled = readOptional(join(root, "relay-intention.json"))?.running === true;
    } catch {
      // A damaged legacy ledger previously meant Relay was off.
    }
  }
  const choices = Object.fromEntries(AGENT_ENDPOINTS.map(id => {
    const enabled = saved ? saved[id] ?? false : defaultEnabled;
    if (typeof enabled !== "boolean") throw new Error("Invalid model takeover preference for " + id);
    return [id, enabled];
  }));
  // Only the authorized sync worker initializes preferences under the model lock.
  if (!saved && initialize) saveModelTakeover(root, choices);
  return choices;
}

function saveModelTakeover(root, choices) {
  atomicWriteFile(join(root, "model-takeover.json"), JSON.stringify(choices) + "\n");
}

function readDirectProtection(root) {
  const value = readOptional(join(root, "model-takeover-direct.json"));
  const result = {};
  if (!value) return result;
  for (const id of AGENT_ENDPOINTS) {
    const since = value[id];
    if (since === undefined) continue;
    if (typeof since !== "number" || !Number.isFinite(since) || since <= 0) {
      throw new Error("Invalid direct protection timestamp for " + id);
    }
    result[id] = since;
  }
  return result;
}

export function readModelTakeoverProtection(root) {
  return readDirectProtection(root);
}

export function recordModelTakeoverDirectProtection(root, agentId, at = Date.now()) {
  if (!AGENT_ENDPOINTS.includes(agentId)) throw new Error("Invalid model takeover agent");
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) throw new Error("Invalid direct protection timestamp");
  const current = readDirectProtection(root);
  current[agentId] = at;
  atomicWriteFile(join(root, "model-takeover-direct.json"), JSON.stringify(current) + "\n");
}

export function isModelManaged(id, base = process.env) {
  try {
    return readModelTakeover(resolveAnyswitchDataRoot(base))[id] === true;
  } catch {
    return false;
  }
}

function protectedByGeneration(since, hasLiveMainProcess, agentId) {
  if (!Number.isFinite(since) || since <= 0) return false;
  let alive;
  try {
    alive = typeof hasLiveMainProcess === "function" ? hasLiveMainProcess(agentId, since) : null;
  } catch {
    alive = null;
  }
  // An unavailable or incomplete process probe must not cut off a live
  // client. Only an explicit negative result ends the protection window.
  return alive !== false;
}

export function isModelTakeoverProtected(id, root, hasLiveMainProcess) {
  try {
    if (!AGENT_ENDPOINTS.includes(id)) return false;
    if (readModelTakeover(root)[id] !== false) return false;
    return protectedByGeneration(readDirectProtection(root)[id], hasLiveMainProcess, id);
  } catch {
    return false;
  }
}

export function listModelTakeoverProtected(root, hasLiveMainProcess) {
  try {
    const choices = readModelTakeover(root);
    const protections = readDirectProtection(root);
    return AGENT_ENDPOINTS.filter(id =>
      choices[id] === false && protectedByGeneration(protections[id], hasLiveMainProcess, id));
  } catch {
    return [];
  }
}

// Called under the same inter-process lock as withdrawal, sync and launchers.
// Enable publishes admission before client config; disable records the
// generation boundary before publishing direct. Undo a partial write if possible.
export async function changeModelTakeover(root, { agentId, enabled }, apply, logger) {
  if (!AGENT_ENDPOINTS.includes(agentId) || typeof enabled !== "boolean") throw new Error("Invalid model takeover request");
  const previous = readModelTakeover(root);
  const before = previous[agentId];
  if (before === enabled && !(agentId === "codex" && enabled)) return { ok: true, results: { [agentId]: { ok: true, unchanged: true } } };
  const preferencePath = join(root, "model-takeover.json");
  const hadPreferences = existsSync(preferencePath);
  let preferencePublished = false;
  const restorePreference = () => {
    if (hadPreferences) saveModelTakeover(root, previous);
    else {
      try { unlinkSync(preferencePath); } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    preferencePublished = false;
  };
  const publish = (value) => {
    saveModelTakeover(root, { ...previous, [agentId]: value });
    preferencePublished = value === enabled;
  };
  const rollbackClient = async () => {
    try {
      const rollback = await apply(before, [agentId]);
      if (!rollback.results?.[agentId]?.ok) logger?.error?.("Model rollback incomplete for " + agentId);
    } catch (rollbackError) {
      logger?.error?.("Model rollback failed for " + agentId + ": " + rollbackError.message);
    }
  };
  try {
    if (enabled && !before) publish(true);
    const result = await apply(enabled, [agentId], { enableCodex: agentId === "codex" && enabled });
    const entry = result.results?.[agentId];
    if (agentId === "codex" && enabled && !entry?.notInstalled && (!result.ok || !entry?.ok || entry.mode !== "managed")) {
      if (preferencePublished) restorePreference();
      // A failed repair must not strip the user's current configuration.
      if (!before && entry?.unchanged === false) await rollbackClient();
      return { ...result, ok: false, reason: "Codex 接管配置未生效" };
    }
    if (!result.ok) {
      if (enabled) restorePreference();
      await rollbackClient();
      return result;
    }
    // Claude Code receives its settings from the launcher even when there is
    // no Desktop gateway profile to refresh. Only a targeted toggle counts it.
    if (entry?.launcherOnly) delete entry.notInstalled;
    if (entry?.notInstalled) {
      if (preferencePublished) restorePreference();
      return result;
    }
    if (!entry?.ok) throw new Error("Client model configuration failed for " + agentId);
    if (!enabled) recordModelTakeoverDirectProtection(root, agentId, Date.now());
    if (!enabled) publish(false);
    return result;
  } catch (error) {
    if (enabled && preferencePublished) {
      try {
        restorePreference();
      } catch (rollbackError) {
        logger?.error?.("Model preference rollback failed for " + agentId + ": " + rollbackError.message);
      }
    }
    await rollbackClient();
    throw error;
  }
}
