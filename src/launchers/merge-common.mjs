// Shared sidecar read/write for the per-agent merge modules
// (kimi/zcode/dsh/pi/qoder). The on-disk contract is one JSON object
// { "providers": [ids…], ...native selections } — ids sorted, 2-space indent, trailing newline —
// written through atomicWriteFile so a crash never leaves a half-written
// sidecar. The sidecar is a cache of "what we injected last time", never user
// data, so a missing or corrupt file reads back as an empty managed list
// (fail-open) rather than failing the merge.
//
import { activeMappings } from "../channels/model-routing.mjs";
import { catalogTargets, commonModel } from "../channels/model-capabilities.mjs";
import { getEffortCatalog } from "../catalog/effort-catalog.mjs";

import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { atomicWriteFile } from "../store/atomic-write.mjs";

export function readSidecar(path) {
  if (!existsSync(path)) return { providers: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.providers)) {
      return { providers: [] };
    }
    return parsed;
  } catch {
    return { providers: [] };
  }
}

export function writeSidecar(path, providerIds, state = {}) {
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFile(
    path,
    JSON.stringify({ ...state, providers: [...providerIds].sort() }, null, 2) + "\n",
  );
}

// Keep the managed provider key stable for existing selections and sidecar
// cleanup. The provider key is independent of the public model names.
export const AUTO_CHANNEL_KEY = "auto";
export const ANYSWITCH_CHANNEL_NAME = "Anyswitch";

export function deriveAnyswitchChannel(store) {
  const mappings = activeMappings(store);
  if (!mappings.length) return null;
  const catalog = getEffortCatalog();
  return {
    aggregatePlaceholder: true,
    channelName: ANYSWITCH_CHANNEL_NAME,
    baseUrlSegment: mappings[0].chain[0].node,
    models: Object.fromEntries(mappings.map((mapping) =>
      [mapping.name, commonModel(mapping.name, catalogTargets(store, mapping.chain), catalog)])),
  };
}

// The providers-map key the aggregate placeholder moves to when a real channel
// (or pool) already holds AUTO_CHANNEL_KEY in the visible channel view.
// "anyswitch" reads as the product name in the writers that expose the key to
// users (opencode's provider/model references, zcode's raw provider list), and
// matches the placeholder's display name ANYSWITCH_CHANNEL_NAME.
export const AGGREGATE_FALLBACK_KEY = "anyswitch";
// Numeric-suffix members of the fallback family ("anyswitch-2", …), built once
// from the constant so the two never drift.
const AGGREGATE_FALLBACK_SUFFIX_RE = new RegExp(`^${AGGREGATE_FALLBACK_KEY}-\\d+$`);

// The Anyswitch pseudo-channel as derived by deriveAnyswitchChannel. Keyed off the marker property rather than the map
// key: under a name collision the placeholder no longer sits on
// AUTO_CHANNEL_KEY, so a key comparison cannot tell it apart from a real
// channel named "auto" (whose rows must keep their normal channel-qualified
// shape instead).
export function isAggregatePlaceholder(provider) {
  return provider?.aggregatePlaceholder === true;
}

// Every providers-map key the placeholder may have been recorded under in a
// sidecar: AUTO_CHANNEL_KEY normally, AGGREGATE_FALLBACK_KEY on collision, and
// a numeric suffix of it when the fallback itself was also taken. Cleanup
// translations (dshManagedKeys, piManagedKeys) treat the whole family as
// possibly naming the placeholder's display-name disk key.
export function isAggregatePlaceholderKey(id) {
  return (
    id === AUTO_CHANNEL_KEY ||
    id === AGGREGATE_FALLBACK_KEY ||
    (typeof id === "string" && AGGREGATE_FALLBACK_SUFFIX_RE.test(id))
  );
}

// The providers-map key withAggregateChannel would give the placeholder for
// this managed map: AUTO_CHANNEL_KEY when free, else the first open fallback
// of the AGGREGATE_FALLBACK_KEY family. Exported so consumers that only see
// the merged result's key list (zcode's CLI slot default selection) can find
// the placeholder without re-running the merge.
export function aggregateMapKey(managedProviders) {
  if (managedProviders?.[AUTO_CHANNEL_KEY] === undefined) return AUTO_CHANNEL_KEY;
  let key = AGGREGATE_FALLBACK_KEY;
  let n = 2;
  while (managedProviders?.[key] !== undefined) {
    key = `${AGGREGATE_FALLBACK_KEY}-${n}`;
    n += 1;
  }
  return key;
}

// Append the aggregate placeholder to the managed providers map — the shared
// form of every merge module's old
// `autoChannel ? { ...managedProviders, [AUTO_CHANNEL_KEY]: autoChannel } : managedProviders`
// line. Without a collision the result is byte-identical to that line: the
// placeholder keeps the historical "auto" key. When the visible view already
// surfaces a channel under "auto" (a real provider with models, or a pool —
// the same store facts openai-path.mjs's AGGREGATE_ENTRY_SEGMENT deference
// keys off), the placeholder moves to AGGREGATE_FALLBACK_KEY so the real
// channel's rows stay in the map; a taken fallback walks a numeric suffix
// rather than silently overwriting a second real channel. The placeholder
// object carries the aggregatePlaceholder mark either way, so downstream
// builders never have to know which key it landed on.
export function withAggregateChannel(managedProviders, aggregateChannel) {
  if (!aggregateChannel) return managedProviders;
  return { ...managedProviders, [aggregateMapKey(managedProviders)]: aggregateChannel };
}
