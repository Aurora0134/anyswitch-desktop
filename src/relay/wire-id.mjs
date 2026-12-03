// Anthropic wire IDs use "anthropic/provider/model". Strip the literal
// lowercase prefix once, then split at the first '/'; model ids may contain
// additional '/'. OpenAI routes select the provider in the URL.
// The store disallows '/' in provider ids.
//
// Pools take precedence when their id overlaps with a provider's. Model
// membership is checked by the caller after resolving the target.

import { resolvePool } from "../channels/pool-routing.mjs";
import { deriveVisibleChannels } from "../channels/pool-providers.mjs";
import { fallbackContextWindow } from "../catalog/context-fallback.mjs";

export const WIRE_PREFIX = "anthropic/";

export function packWireId(providerId, modelId) {
  if (typeof providerId !== "string" || providerId.length === 0) {
    throw new Error("packWireId: providerId must be a non-empty string");
  }
  if (providerId.includes("/")) {
    throw new Error(
      `packWireId: provider id "${providerId}" must not contain '/' (wire-ID invariant)`,
    );
  }
  if (typeof modelId !== "string" || modelId.length === 0) {
    throw new Error("packWireId: modelId must be a non-empty string");
  }
  return `${WIRE_PREFIX}${providerId}/${modelId}`;
}

// Statistics-facing model name: strip the provider or pool segment from an
// Anthropic wire ID. Pass bare model names through unchanged, including '/'.
export function wireIdToStatModel(wireId) {
  if (typeof wireId !== "string" || wireId.length === 0) return null;
  if (!wireId.startsWith(WIRE_PREFIX)) return wireId;
  const rest = wireId.slice(WIRE_PREFIX.length);
  const cut = rest.indexOf("/");
  return cut === -1 ? rest : rest.slice(cut + 1);
}

// Statistics group by the provider or pool segment of a qualified model ID.
// Bare virtual models get their attribution from the chain planner instead.
export function wireIdToTargetId(wireId) {
  if (typeof wireId !== "string" || !wireId.startsWith(WIRE_PREFIX)) return null;
  const rest = wireId.slice(WIRE_PREFIX.length);
  const cut = rest.indexOf("/");
  return cut > 0 && cut < rest.length - 1 ? rest.slice(0, cut) : null;
}

// Reasons are stable identifiers so the HTTP layer can map them to status codes
// without string matching on prose.
export const UNPACK_REASON = {
  NOT_A_STRING: "model-not-a-string",
  MISSING: "model-missing",
  NOT_WIRE_ID: "not-a-wire-id",
  NO_SEPARATOR: "no-provider-model-separator",
  EMPTY_PROVIDER: "empty-provider-segment",
  EMPTY_MODEL: "empty-model-segment",
};

function reject(reason, message) {
  return { ok: false, reason, message };
}

export function unpackWireId(wireId, store) {
  if (wireId === undefined || wireId === null) {
    return reject(UNPACK_REASON.MISSING, "request body is missing a `model` field");
  }
  if (typeof wireId !== "string") {
    return reject(UNPACK_REASON.NOT_A_STRING, "`model` must be a string");
  }
  if (!wireId.startsWith(WIRE_PREFIX)) {
    return reject(
      UNPACK_REASON.NOT_WIRE_ID,
      `model "${wireId}" must start with "${WIRE_PREFIX}"; use the full model id from /v1/models`,
    );
  }
  const rest = wireId.slice(WIRE_PREFIX.length);
  const cut = rest.indexOf("/");
  if (cut === -1) {
    return reject(
      UNPACK_REASON.NO_SEPARATOR,
      `model "${wireId}" has no '/' separating provider from model after the prefix`,
    );
  }
  const providerId = rest.slice(0, cut);
  const modelId = rest.slice(cut + 1);
  if (providerId.length === 0) {
    return reject(UNPACK_REASON.EMPTY_PROVIDER, `model "${wireId}" has an empty provider segment`);
  }
  if (modelId.length === 0) {
    return reject(UNPACK_REASON.EMPTY_MODEL, `model "${wireId}" has an empty model segment`);
  }
  // Pools resolve before providers: a pool id may reuse a member's id, and
  // the pool wins the tie. Store-less callers get the plain provider shape.
  if (store !== undefined && resolvePool(store, providerId)) {
    return { ok: true, providerId, poolId: providerId, modelId, canonicalId: `${providerId}/${modelId}`, pool: true };
  }
  return { ok: true, providerId, modelId, canonicalId: `${providerId}/${modelId}` };
}

// Build the full wire catalog for a validated v2 store.
// If two canonical ids ever collapse onto the same wire ID, the WHOLE
// catalog generation fails. Never emit a partial catalog.
//
// displayName is the picker label. It is prefixed with the provider id, because
// the same model display name legitimately appears under several providers that
// differ in billing multiplier; a bare model name would make those rows visually
// identical and the cost difference invisible. The provider *id* is used rather
// than the provider displayName so the label matches the wire ID, `--model` and
// the Anyswitch CLI exactly. This field is presentation metadata only and is
// excluded from the catalog generation digest (see catalog-generation.mjs), so
// relabelling never invalidates a live session.
//
// Pool awareness: the visible channel table comes from the single derivation
// in pool-providers.mjs — every pool appears as ONE catalog unit carrying the
// union of its members' catalogs, and member providers are absorbed (never
// listed on their own), exactly as in the agent-sync endpoint configs.
// Absorption is not just cosmetic — a pool id may reuse one of its own
// member's ids (store schema allows that), so listing both would be a
// wire-ID collision and fail the whole catalog. Routing already resolves the
// pool segment before providers (unpackWireId), so every emitted pool wireId
// stays callable.
export function buildWireCatalog(store) {
  const channels = deriveVisibleChannels(store);
  const entries = [];
  const seen = new Map();

  function emit(providerId, modelId, modelLabel, contextWindow) {
    const wireId = packWireId(providerId, modelId);
    if (seen.has(wireId)) {
      throw new Error(
        `wire ID collision: "${wireId}" is produced by both "${seen.get(wireId)}" and "${providerId}/${modelId}"; refusing to emit a partial catalog`,
      );
    }
    seen.set(wireId, `${providerId}/${modelId}`);
    entries.push({
      wireId,
      providerId,
      modelId,
      displayName: `[${providerId}] ${modelLabel}`,
      // 上下文库三级链的目录侧出口：与 codex/zcode 等七个写手同一优先级
      // （store 真值优先，档位关键词表兜底，未命中 1M）——目录行把它交给
      // 客户端的模型元数据字段，Claude 系客户端据此派生 1M 变体。
      contextWindow,
    });
  }

  for (const [providerId, channel] of Object.entries(channels)) {
    for (const [modelId, model] of Object.entries(channel?.models ?? {})) {
      const contextWindow =
        Number.isInteger(model?.contextWindow) && model.contextWindow > 0
          ? model.contextWindow
          : fallbackContextWindow(modelId);
      emit(providerId, modelId, model?.displayName ?? modelId, contextWindow);
    }
  }
  return entries;
}
