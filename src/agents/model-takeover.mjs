import { readFileSync } from "node:fs";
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

export function isModelManaged(id, base = process.env) {
  try {
    return readModelTakeover(resolveAnyswitchDataRoot(base))[id] === true;
  } catch {
    return false;
  }
}

// Called under the same inter-process lock as withdrawal, sync and launchers.
// Publish only after the client write succeeds. Undo a partial write if possible.
export async function changeModelTakeover(root, { agentId, enabled }, apply, logger) {
  if (!AGENT_ENDPOINTS.includes(agentId) || typeof enabled !== "boolean") throw new Error("Invalid model takeover request");
  const previous = readModelTakeover(root);
  const before = previous[agentId];
  if (before === enabled) return { ok: true, results: { [agentId]: { ok: true, unchanged: true } } };
  try {
    const result = await apply(enabled, [agentId]);
    const entry = result.results?.[agentId];
    if (!result.ok) return result;
    // Claude Code receives its settings from the launcher even when there is
    // no Desktop gateway profile to refresh. Only a targeted toggle counts it.
    if (entry?.launcherOnly) delete entry.notInstalled;
    if (entry?.notInstalled) return result;
    if (!entry?.ok) throw new Error("Client model configuration failed for " + agentId);
    saveModelTakeover(root, { ...previous, [agentId]: enabled });
    return result;
  } catch (error) {
    try {
      const rollback = await apply(before, [agentId]);
      if (!rollback.results?.[agentId]?.ok) logger?.error?.("Model rollback incomplete for " + agentId);
    } catch (rollbackError) {
      logger?.error?.("Model rollback failed for " + agentId + ": " + rollbackError.message);
    }
    throw error;
  }
}
