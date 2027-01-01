// Compute the endpoint-facing metadata from the same model bindings the
// relay can call. Never copy channel identity or store-only fields to aliases.
import { expandChainNode } from "./chain-routing.mjs";
import { fallbackContextWindow } from "../catalog/context-fallback.mjs";
import { knownAudioInput, modalitiesFromStoreModel } from "../catalog/modalities-fallback.mjs";
import { requestModelIsTextOnly } from "../catalog/text-models.mjs";
import { resolveDeclaredEfforts } from "../catalog/effort-catalog.mjs";

export function catalogTargets(store, chain) {
  const targets = [];
  for (const entry of chain) {
    const node = expandChainNode(store, entry, { includeDisabled: true });
    if (!node) continue;
    for (const id of node.kind === "pool" ? node.memberIds : [node.providerId]) {
      const provider = store.providers[id];
      targets.push({ modelId: node.model, model: provider.models?.[node.model] ?? {}, provider });
    }
  }
  // An all-disabled channel remains listed for saved selections. Use its
  // configured capabilities until at least one binding is callable again.
  const active = targets.filter(({ provider }) => !provider.disabled);
  return active.length ? active : targets;
}

function intersection([first, ...rest]) {
  return first.filter((value) => rest.every((list) => list.includes(value)));
}

export function commonContextWindow(targets) {
  if (!targets.length) return undefined;
  return Math.min(...targets.map(({ model, modelId }) =>
    Number.isInteger(model.contextWindow) && model.contextWindow > 0
      ? model.contextWindow
      : fallbackContextWindow(modelId)));
}

export function commonModel(displayName, targets, catalog = null) {
  const result = { displayName };
  if (!targets.length) return result;
  result.contextWindow = commonContextWindow(targets);
  if (targets.every(({ model }) => Number.isInteger(model.maxOutputTokens) && model.maxOutputTokens > 0)) {
    result.maxOutputTokens = Math.min(...targets.map(({ model }) => model.maxOutputTokens));
  }

  const modalities = targets.map(({ model, modelId }) => {
    const modes = modalitiesFromStoreModel(model, modelId);
    if (!Array.isArray(model.inputModalities)) modes.input = knownAudioInput(modelId) ?? modes.input;
    return modes;
  });
  result.inputModalities = intersection(modalities.map((m) => m.input));
  result.outputModalities = intersection(modalities.map((m) => m.output));
  // Keep the registry verdict separate: Codex applies the user's image
  // heuristic switch later, when writing the catalog under the alias.
  if (result.inputModalities.includes("image") && targets.some(({ model, modelId }) => requestModelIsTextOnly(model, modelId, true))) {
    result.textOnlyByHeuristic = true;
  }

  if (targets.some(({ model }) => model.supportsReasoning === false)) {
    result.supportsReasoning = false;
    return result;
  }
  const efforts = targets.map(({ modelId, model, provider }) =>
    resolveDeclaredEfforts(modelId, { catalog, model, provider }));
  const levels = intersection(efforts.map((effort) => effort.levels));
  if (levels.length && efforts.some((effort) => effort.origin !== "optimistic")) {
    result.supportsReasoning = true;
    result.reasoningEffortLevels = levels;
    const preferred = efforts[0].default;
    if (levels.includes(preferred) && efforts.every((effort) => effort.default === preferred)) {
      result.defaultEffort = preferred;
    }
  } else if (efforts.some(({ kind, origin }) => kind === "non-text" || origin === "store" || origin === "library")) {
    // A known empty intersection must suppress optimistic alias lookups.
    result.supportsReasoning = false;
  } else if (targets.every(({ model }) => model.supportsReasoning === true)) {
    result.supportsReasoning = true;
  }
  return result;
}
