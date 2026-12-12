import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { contentHash, casWriteFile, atomicWriteFile, withFileLock, LockTimeoutError } from "../store/atomic-write.mjs";
import { readSidecar as readSidecarFile, writeSidecar as writeSidecarFile, ANYSWITCH_CHANNEL_NAME, isAggregatePlaceholder, isAggregatePlaceholderKey, withAggregateChannel } from "./merge-common.mjs";
// Shared endpoint-aware derivation of the virtual auto-routing channel
// (merge-common.mjs) — re-exported so the launcher/tests import one module.
export { deriveAutoRouteChannel, deriveAnyswitchChannel } from "./merge-common.mjs";
// Single shared implementation (pool-providers.mjs) — the merge modules must
// never carry their own catalog semantics again.
export { extractManagedProviders } from "../channels/pool-providers.mjs";
import { resolveEndpointEfforts, effortWireValue } from "../catalog/effort-catalog.mjs";
import { fallbackContextWindow } from "../catalog/context-fallback.mjs";

const SIDECAR_FILENAME = "pi-sidecar.json";

// Static x-agent-instance value written into models.json. The pi CLI expands
// $VAR/${VAR} placeholders in apiKey and header values and THROWS when the
// variable is missing, and its template syntax has no ${VAR:-default} form
// (pi-coding-agent dist/core/resolve-config-value.js: a "${...}" whose content
// is not a plain variable name is kept as a literal string, never a default).
// Placeholders would therefore chain every start to the launcher; real values
// on disk keep a direct (launcher-bypassing) start working, attributed to this
// one stable bucket. The launcher retags the managed entries with its
// per-launch instance id right before spawn (tagManagedProvidersForLaunch).
export const DIRECT_INSTANCE_ID = "direct";

export function sidecarPath(root) {
  return join(root, SIDECAR_FILENAME);
}

// Sidecar storage is shared (merge-common.mjs); only the filename is
// module-specific.
export function readSidecar(root) {
  return readSidecarFile(sidecarPath(root));
}

export function writeSidecar(root, providerIds, state) {
  writeSidecarFile(sidecarPath(root), providerIds, state);
}

// The on-disk provider key of a channel. Pi's model picker renders the
// provider id verbatim as each row's "[provider]" badge
// (pi-coding-agent dist/modes/interactive/components/model-selector.js), so the
// Anyswitch pseudo-channel's key IS the channel name users see — it carries no
// "_" prefix. Real channels keep the managed-id prefix. The pseudo-channel is
// recognized by its aggregatePlaceholder mark: under a name collision its map
// key is the fallback ("anyswitch", …) while a real channel named "auto" takes
// the ordinary `_auto` key.
export function piProviderId(providerId, provider) {
  return isAggregatePlaceholder(provider) ? ANYSWITCH_CHANNEL_NAME : `_${providerId}`;
}

// Every on-disk key a managed id may be stored under. The placeholder rides
// whichever map key withAggregateChannel gave it — "auto" normally,
// "anyswitch"(…-N) on collision — but its disk key is always the display name;
// a real channel with one of those ids keeps the ordinary "_" form. Both
// candidates are returned so the cleanup loop retires the right key no matter
// which side of the collision the departed id stood on.
export function piManagedKeys(providerId) {
  const id = String(providerId);
  if (isAggregatePlaceholderKey(id)) return [ANYSWITCH_CHANNEL_NAME, `_${id}`];
  return [piProviderId(id)];
}

export function buildPiProviderEntry(providerId, provider, port, catalog = null, token = null) {
  const prefixedId = piProviderId(providerId, provider);
  // Pseudo-channels (auto routing) name a different relay URL segment than
  // their own id; real channels never set baseUrlSegment.
  const segment = provider.baseUrlSegment ?? providerId;
  const baseUrl = `http://127.0.0.1:${port}/openai/${encodeURIComponent(segment)}/v1`;
  const models = Object.keys(provider.models ?? {}).map((modelId) => {
    const m = { id: modelId };
    const sm = provider.models[modelId];
    if (sm?.displayName) m.name = sm.displayName;
    // Same priority chain as the other five merge modules: store value wins,
    // context-fallback tier map fills the gap when the upstream /models
    // response never carried a context_length (the common case — most
    // upstreams omit it). Without the fallback pi's own binary defaults every
    // model to 128e3, which is what the user sees as "all models 128k".
    m.contextWindow = sm?.contextWindow ?? fallbackContextWindow(modelId);
    if (sm?.maxOutputTokens !== undefined) m.maxTokens = sm.maxOutputTokens;
    const efforts = catalog
      ? resolveEndpointEfforts(modelId, { catalog, agent: "pi", model: sm, provider })
      : null;
    if (efforts) {
      // Pi reads the level list out of thinkingLevelMap: `off: null` is its
      // own "thinking off" entry, and every offered level maps to the exact
      // wire spelling the upstream expects.
      m.reasoning = true;
      m.thinkingLevelMap = {
        off: null,
        ...Object.fromEntries(efforts.levels.map((level) => [level, effortWireValue(efforts, level)])),
      };
      if (efforts.thinkingFormat) m.compat = { thinkingFormat: efforts.thinkingFormat };
    }
    return m;
  });
  return {
    [prefixedId]: {
      name: provider.channelName ?? providerId,
      baseUrl,
      // The real stable relay token (loadOrGenerateToken), not a placeholder —
      // see DIRECT_INSTANCE_ID above for why ${VAR} must never land on disk.
      // Omitted entirely when no token reaches the builder, so a misconfigured
      // call site degrades to "provider without key" instead of a crash file.
      ...(token ? { apiKey: token } : {}),
      api: "openai-completions",
      // Tag all Pi-managed providers so the relay can route their requests to
      // the Pi metrics bucket instead of the default ZCode bucket. The
      // instance header carries the static DIRECT_INSTANCE_ID; the launcher
      // rewrites it (and apiKey) to this launch's values right before spawn
      // and restores the static values on exit.
      headers: { "x-agent-id": "pi", "x-agent-instance": DIRECT_INSTANCE_ID },
      models,
    },
  };
}

// Pi persists its last choice separately from models.json. Keep just the
// native pair, and use a content precondition when the client is also running.
export function reconcilePiSelection(modelsPath, providers, remaining, previous) {
  const path = join(dirname(modelsPath), "settings.json");
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8");
  const settings = JSON.parse(stripBom(text));
  const id = settings?.defaultProvider;
  if (typeof id !== "string") return {};
  const selected = providers?.[id];
  const managed = selected ? isManagedEntry(id, selected) :
    previous.providers.length > 0 && (id === ANYSWITCH_CHANNEL_NAME || id.startsWith("_"));
  if (!managed) {
    return { defaultProvider: id, ...(typeof settings.defaultModel === "string" ? { defaultModel: settings.defaultModel } : {}) };
  }
  if (isManagedEntry(id, remaining?.[id])) {
    return { defaultProvider: previous.defaultProvider, defaultModel: previous.defaultModel };
  }
  delete settings.defaultProvider;
  delete settings.defaultModel;
  if (typeof previous.defaultProvider === "string" && previous.defaultProvider !== id) {
    settings.defaultProvider = previous.defaultProvider;
    if (typeof previous.defaultModel === "string") settings.defaultModel = previous.defaultModel;
  }
  casWriteFile(path, JSON.stringify(settings, null, 2) + "\n", { expectedHash: contentHash(text) });
  return {};
}

export function mergeModelsJson(existing, managedProviders, port, previousManaged = [], autoChannel = null, catalog = null, token = null) {
  const merged = { ...existing, providers: { ...(existing.providers ?? {}) } };
  const currentManaged = [];
  // Append the virtual auto-routing channel outside the entry-builder system:
  // it flows through the same cleanup/inject loops as any real channel, so
  // deleting the endpoint's chain makes the next sync drop the Anyswitch
  // pseudo-channel via the ordinary previousManaged path.
  const providers = withAggregateChannel(managedProviders, autoChannel);
  // A map ID can change from a real channel to the aggregate (or back).
  // Compare disk keys so the old entry is still retired when that happens.
  const currentKeys = new Set(Object.entries(providers).map(([id, provider]) => piProviderId(id, provider)));
  for (const prevId of previousManaged) {
    const idStillInUse = Object.hasOwn(providers, prevId);
    for (const diskKey of piManagedKeys(prevId)) {
      if (currentKeys.has(diskKey) || !Object.hasOwn(merged.providers, diskKey)) continue;
      const entry = merged.providers[diskKey];
      // The client may have replaced a retired channel with a personal endpoint.
      if (!isManagedEntry(diskKey, entry) && (idStillInUse ||
        (entry?.baseUrl && !/^http:\/\/127\.0\.0\.1:\d+\/openai\//.test(entry.baseUrl)))) continue;
      delete merged.providers[diskKey];
    }
  }

  for (const [providerId, provider] of Object.entries(providers)) {
    const entry = buildPiProviderEntry(providerId, provider, port, catalog, token);
    Object.assign(merged.providers, entry);
    currentManaged.push(providerId);
  }

  return { config: merged, managed: currentManaged };
}

export class UnparseableModelsError extends Error {
  constructor(filePath) {
    super(`refusing to overwrite unparseable pi models.json: ${filePath}`);
    this.name = "UnparseableModelsError";
    this.code = "UNPARSEABLE_MODELS";
  }
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function readModelsJson(filePath) {
  if (!existsSync(filePath)) return { providers: {} };
  try {
    return JSON.parse(stripBom(readFileSync(filePath, "utf8")));
  } catch {
    // Fail closed: a config we cannot parse must never be treated as empty
    // and then overwritten, or the user's entire config would be lost.
    throw new UnparseableModelsError(filePath);
  }
}

// The unchanged-check → write sequence runs inside the cross-process
// file lock (atomic-write.mjs withFileLock) keyed on models.json — the same
// lock the launch-time retag/restore below take. A sync and a launcher's
// per-launch rewrite can run at once, so the check-and-write must not
// interleave with their read-modify-write. A lock timeout fails the round
// closed ({ok:false}, nothing written) — the next store change retries.
export function writeModelsJson(filePath, data, { lockWaitMs } = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });

  try {
    return withFileLock(
      filePath,
      () => {
        const text = JSON.stringify(data, null, 2) + "\n";
        const hash = contentHash(text);

        if (existsSync(filePath)) {
          const existing = readFileSync(filePath, "utf8");
          if (contentHash(existing) === hash) return { ok: true, unchanged: true };
        }

        atomicWriteFile(filePath, text);
        return { ok: true, unchanged: false };
      },
      lockWaitMs === undefined ? {} : { waitMs: lockWaitMs },
    );
  } catch (error) {
    if (error instanceof LockTimeoutError) {
      return { ok: false, unchanged: true, reason: error.message };
    }
    throw error;
  }
}

// A managed entry is recognized by the double marker mergeModelsJson writes:
// a managed key ("_" prefixed for real channels, the channel display name for
// the Anyswitch pseudo-channel) plus the static x-agent-id header. Requiring
// both keeps the launch-time retag away from any user-defined provider.
function isManagedEntry(key, provider) {
  return (key === ANYSWITCH_CHANNEL_NAME || key.startsWith("_")) &&
    provider?.headers?.["x-agent-id"] === "pi";
}

// Transient per-launch rewrite: same on-disk shape as the sync writer, but it
// takes no copy and mutates the file twice per launch.
function writeModelsJsonAtomic(modelsPath, config) {
  atomicWriteFile(modelsPath, JSON.stringify(config, null, 2) + "\n");
}

// Retag the managed providers' auth pair with this launch's values right before
// pi starts: the static on-disk values (DIRECT_INSTANCE_ID) keep direct
// launches crash-free, while a launcher run still gets its per-instance tag
// onto the wire. The read-modify-write runs inside the models.json file lock —
// the same lock the sync writer takes — so a concurrent sync can no longer land
// between the read and the write and be overwritten by this stale view.
// Fail-soft — a tagging problem (lock timeout included) must never stop a launch.
export function tagManagedProvidersForLaunch(modelsPath, { token, instanceId }, { lockWaitMs } = {}) {
  try {
    return withFileLock(
      modelsPath,
      () => {
        const config = readModelsJson(modelsPath);
        const tagged = [];
        for (const [key, provider] of Object.entries(config.providers ?? {})) {
          if (!isManagedEntry(key, provider)) continue;
          provider.apiKey = token;
          provider.headers["x-agent-instance"] = instanceId;
          tagged.push(key);
        }
        if (tagged.length > 0) writeModelsJsonAtomic(modelsPath, config);
        return { ok: true, tagged };
      },
      lockWaitMs === undefined ? {} : { waitMs: lockWaitMs },
    );
  } catch (error) {
    return { ok: false, tagged: [], reason: error.message };
  }
}

// Restore the static on-disk values after the launch — but only entries still
// carrying THIS launch's values: a concurrent launcher may have retagged the
// same entry with its own instance id, and that newer tag must win (last one
// out restores; the attribution overlap under concurrency is a precision
// issue, not a correctness one). Same models.json file lock as the retag and
// the sync writer: without it a sync landing between this read and write would
// be overwritten by the stale view, resurrecting whatever the sync removed.
export function restoreManagedProvidersAfterLaunch(modelsPath, { token, instanceId }, { lockWaitMs } = {}) {
  try {
    return withFileLock(
      modelsPath,
      () => {
        const config = readModelsJson(modelsPath);
        const restored = [];
        for (const [key, provider] of Object.entries(config.providers ?? {})) {
          if (!isManagedEntry(key, provider)) continue;
          if (provider.headers["x-agent-instance"] !== instanceId || provider.apiKey !== token) continue;
          // The token this launch wrote equals the static value sync writes (same
          // loadOrGenerateToken source), so only the instance header needs
          // restoring.
          provider.headers["x-agent-instance"] = DIRECT_INSTANCE_ID;
          restored.push(key);
        }
        if (restored.length > 0) writeModelsJsonAtomic(modelsPath, config);
        return { ok: true, restored };
      },
      lockWaitMs === undefined ? {} : { waitMs: lockWaitMs },
    );
  } catch (error) {
    return { ok: false, restored: [], reason: error.message };
  }
}

export function validatePiModelsConfig(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return { valid: false, error: "config must be a non-null object" };
  }
  if (!config.providers || typeof config.providers !== "object" || Array.isArray(config.providers)) {
    return { valid: false, error: "config must have a 'providers' object" };
  }
  for (const [providerId, provider] of Object.entries(config.providers)) {
    if (typeof provider !== "object" || provider === null) {
      return { valid: false, error: `provider "${providerId}" must be a non-null object` };
    }
    if (provider.models && Array.isArray(provider.models)) {
      for (let i = 0; i < provider.models.length; i++) {
        const m = provider.models[i];
        if (typeof m !== "object" || m === null) {
          return { valid: false, error: `provider "${providerId}" models[${i}] must be an object` };
        }
        if (typeof m.id !== "string" || m.id.length === 0) {
          return { valid: false, error: `provider "${providerId}" models[${i}] must have a non-empty 'id'` };
        }
      }
    }
  }
  return { valid: true };
}