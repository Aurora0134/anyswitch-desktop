// Codex config.toml merge — writes Anyswitch store channels into
// ~/.codex/config.toml as [model_providers.anyswitch-<seg>] tables so the
// codex CLI / desktop app routes through the local relay's Responses API
// surface (POST /openai/<seg>/v1/responses).
//
// The merge preserves user text. Use TOML ranges for selector edits. The
// managed block is regenerated wholesale on every merge and marked with
// comment markers, and because the desktop app rewrites config.toml itself and
// drops every comment line (the kimi :113-121 incident, same disease), any
// [model_providers.anyswitch-*] table found outside the markers is stripped as
// a stale leftover before the fresh block is appended — that is what keeps a
// rewrite from producing duplicate TOML table declarations.
//
// Auth header is a literal: the desktop GUI never sees the launcher's env, so
// env_key would be an unrecoverable hard failure there. env_http_headers only
// carries the per-instance id (value is an env var NAME, not a secret); when
// no launcher supplies ANYSWITCH_INSTANCE_ID (GUI), codex simply omits the
// header and traffic folds into the single codex bucket — acceptable.
//
// Model catalog (model_catalog_json): codex's picker lists the built-in 9
// official models unless config.toml points at a static ModelsResponse file.
// writeCodexConfig therefore also generates
// ~/.codex/model-catalogs/anyswitch-models.json from the same channel view as
// the provider tables and anchors a top-level `model_catalog_json` pointer on
// it. The pointer is managed state but lives outside the managed block —
// top-level keys must precede every table, so it can never sit between the
// markers. A pointer naming any other file is the user's own catalog and is
// left untouched; an empty model set writes neither file
// nor pointer, because codex hard-fails config load on an empty catalog.
//
// The model set is NOT part of config.toml's text, so the config result and
// the catalog's own result must be read together: a model-only edit leaves
// config.toml byte-identical (unchanged) while the picker's list is rewritten.
// writeCodexConfig therefore reports `catalog: { state, entries, reason }`
// beside the config result — state is one of written / unchanged / skipped /
// user-pointer / removed, entries is the entry count of the catalog we own
// (0 whenever we write none), reason is the user-facing Chinese line for the
// three states where the model list did NOT reach the picker. The two
// downgrades (no template asset, user's own pointer) keep the already
// generated catalog file instead of deleting it silently: without our pointer
// it is inert, and the next sync regenerates it as soon as the reason is gone.
//
// Catalog granularity is one entry per (channel, model) pair with the channel
// encoded in the slug (<channelId>~<modelId>, channel-model-slug.mjs): codex's
// picker namespace is global and flat, so per-model-id entries silently
// collapsed same-named models across channels, showed no channel name, and —
// because the provider is a single global selector — pinned every call to
// whichever channel the selector happened to point at. The relay strips the
// prefix at its entry and routes by it, so picking a model picks the channel.
//
// Managed providers authenticate only to the relay. Leave requires_openai_auth
// at its default (false): enabling it makes Codex wait for official workspace
// discovery at startup even with a relay token. Native login remains in
// Codex's own auth.json for direct mode; the writer never needs to read it.
//
// Official (direct) mode: when the live model_provider points at a codex
// built-in provider id (openai/ollama/lmstudio/bedrock) or is absent while
// Anyswitch traces remain on disk (detectCodexOfficialMode), the user has
// moved codex onto the official side and the writer respects that choice: the
// selector stays byte-untouched, our model_catalog_json pointer and
// channel-slug model names are withdrawn, and the managed tables go dormant —
// the table, its name/base_url/wire_api and the attribution headers stay,
// every credential field goes — because codex buckets sessions by provider id
// and deleting the tables would break old sessions' resume. The generated
// catalog file stays on disk as inert state (reported unchanged, no reason) so
// switching the selector back to a managed id restores credentials, pointer
// and catalog in full on the next sync. The legacy "openai" +
// openai_base_url manual pairing is NOT official mode and still migrates.

import { getStaticTOMLValue, parseTOML, traverseNodes } from "toml-eslint-parser";
import { nativeModelState, restoreNativeModel } from "./native-model.mjs";
import { readFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { contentHash, atomicWriteFile } from "../store/atomic-write.mjs";
import { readSidecar as readSidecarFile, writeSidecar as writeSidecarFile, AUTO_CHANNEL_KEY, deriveAnyswitchChannel, isAggregatePlaceholder, withAggregateChannel } from "./merge-common.mjs";
// Shared derivation of the Anyswitch mapping provider
// (merge-common.mjs) — re-exported so the launcher/tests import one module.
export { deriveAnyswitchChannel } from "./merge-common.mjs";
// Single shared implementation (pool-providers.mjs) — the merge modules must
// never carry their own catalog semantics again.
export { extractManagedProviders } from "../channels/pool-providers.mjs";
import { extractManagedProviders } from "../channels/pool-providers.mjs";
import { catalogForRoot, resolveEndpointEfforts, effortSupplementEnabled, isNonTextModel } from "../catalog/effort-catalog.mjs";
import { packChannelModelSlug, CHANNEL_MODEL_SEPARATOR } from "../channels/channel-model-slug.mjs";
import { resolvePool } from "../channels/pool-routing.mjs";
import { AGGREGATE_ENTRY_SEGMENT } from "../relay/openai-path.mjs";
import { guardedClientEnv } from "../shared/desktop-client-guardrail.mjs";
import { requestModelIsTextOnly } from "../catalog/text-models.mjs";
import { knownAudioInput } from "../catalog/modalities-fallback.mjs";
import { imageHeuristicEnabled } from "../relay/relay-settings.mjs";
import { fallbackContextWindow } from "../catalog/context-fallback.mjs";

const SIDECAR_FILENAME = "codex-sidecar.json";
export const MANAGED_BEGIN = "# >>> anyswitch-managed-codex (managed by Anyswitch; do not edit) >>>";
export const MANAGED_END = "# <<< anyswitch-managed-codex <<<";
// relay 认这个端点时用的 id（须与 store-schema 的 ROUTING_ENDPOINT_IDS 成员一致，
// relay 侧按 x-agent-id 同一条白名单校验）。
const CODEX_AGENT_ID = "codex";
const MANAGED_ID_PREFIX = "anyswitch-";
export const AUTO_PROVIDER_ID = `${MANAGED_ID_PREFIX}${AUTO_CHANNEL_KEY}`;
// codex-rs reserved built-in provider ids (config load errors out when a custom
// table reuses one). "openai" is handled by the legacy migration instead.
const BUILTIN_PROVIDER_IDS = new Set(["amazon-bedrock", "amazon-bedrock-runtime", "ollama", "lmstudio"]);
// Official (direct) mode's provider id vocabulary: the reserved built-ins
// above plus "openai" — a live model_provider naming one of these (with the
// legacy "openai" + openai_base_url pairing excluded, see
// detectCodexOfficialMode) means the user runs codex on the official side.
const OFFICIAL_PROVIDER_IDS = new Set([...BUILTIN_PROVIDER_IDS, "openai"]);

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

function tomlString(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

// Resolve the codex config.toml path from a process env-style base.
export function codexConfigPath(base = process.env) {
  base = guardedClientEnv(base);
  return join(base.USERPROFILE ?? "", ".codex", "config.toml");
}

// Codex 聚合供应商的地址段固定为保留名 "auto"（relay 在 openai-path.mjs 认领
// 该段做聚合分派），不再借用链头渠道名：链头写法让 codex 报错里的地址随路由
// 配置漂移并指错方向，裸模型还会静默按碰巧的链头路由。存量渠道/号池撞名
// auto 时回落链头段——relay 对同判据退场，两侧不会分叉。
export function deriveCodexAggregateChannel(store) {
  const channel = deriveAnyswitchChannel(store);
  if (!channel) return null;
  if (store?.providers?.[AGGREGATE_ENTRY_SEGMENT] !== undefined || resolvePool(store, AGGREGATE_ENTRY_SEGMENT)) return channel;
  return { ...channel, baseUrlSegment: AGGREGATE_ENTRY_SEGMENT };
}

// The auto pseudo-channel lands on `anyswitch-auto` whenever its map key is
// the historical AUTO_CHANNEL_KEY; under a name collision with a real "auto"
// channel the real channel owns this table id and the placeholder's table id
// follows its fallback key instead (see withAggregateChannel).
export function managedProviderId(providerId) {
  return `${MANAGED_ID_PREFIX}${providerId}`;
}

// --- model catalog (ModelsResponse for codex's ModelsManager) ---

const CATALOG_TEMPLATE_PATH = join(dirname(fileURLToPath(import.meta.url)), "../../codex-model-catalog-template.json");
// The pointer value is relative: codex resolves a relative model_catalog_json
// against the codex home dir (~/.codex), and the file travels with the config.
export const CATALOG_POINTER_VALUE = "model-catalogs/anyswitch-models.json";
const CATALOG_POINTER_RE = /^\s*model_catalog_json\s*=\s*(["'])((?:[^"\\]|\\.)*)\1\s*(?:#.*)?$/;

// The field template for generated catalog entries: one verbatim upstream
// models.json entry (shipped as a sibling asset, refreshable from
// openai/codex codex-rs/models-manager/models.json). Returns null when the
// asset is unreadable — the catalog feature then stays off for the sync,
// because a pointer to a catalog we cannot regenerate would hard-fail codex's
// config load, while a missing pointer never breaks the provider tables.
export function loadCodexCatalogTemplate() {
  try {
    return JSON.parse(readFileSync(CATALOG_TEMPLATE_PATH, "utf8"));
  } catch {
    return null;
  }
}

// Flatten the endpoint-visible channels into the catalog's entry list: one
// entry per (channel, model) pair, keyed by the channel-qualified slug so a
// model id offered by several channels shows up once per channel instead of
// collapsing onto the first. Mapping names remain bare on the wire. Use
// aggregatePlaceholder to identify these rows even when a real provider
// owns the legacy "auto" key and the shared provider uses a fallback key.
export function collectCodexCatalogModels(providers) {
  const models = new Map();
  for (const [providerId, provider] of Object.entries(providers ?? {})) {
    const channelLabel = provider?.channelName ?? provider?.displayName ?? providerId;
    for (const [modelId, model] of Object.entries(provider?.models ?? {})) {
      // The owning provider rides along with the model: the declaration check
      // needs both (provider-level reasoningVariants sits on the provider,
      // per-model levels on the model).
      if (isAggregatePlaceholder(provider)) {
        models.set(modelId, { modelId, model: model ?? {}, provider, channelLabel });
        continue;
      }
      models.set(packChannelModelSlug(providerId, modelId), { modelId, model: model ?? {}, provider, channelLabel });
    }
  }
  return models;
}

// One catalog entry per routable (channel, model) pair. The upstream entry is cloned verbatim
// so every capability codex gates features on (reasoning levels, truncation
// policy, per-model instructions, …) survives; only identity and the fields
// that would shape requests in ways non-OpenAI upstreams reject are
// overridden:
//   - prefer_websockets: the template carries upstream's true, but the relay
//     has no WebSocket surface — openai-server.mjs answers upgrade requests
//     with 404 so the client falls back to HTTP; a model codex insists on
//     reaching over WS would hang every request through the catalog
//   - support_verbosity / supports_image_detail_original: request knobs only
//     OpenAI's own backend honors
// Preserve supports_search_tool: Codex uses it for client-side tool discovery,
// which the relay translates to a function call without hosted search support.
// multi_agent_version is forced to "v2" even though the template entry leaves
// it null — without it codex disables the subagent tools.
export function buildCodexModelCatalog(models, template, catalog = null, imageHeuristic = true) {
  const entries = [];
  let index = 0;
  for (const [slug, collected] of models) {
    const { modelId, model, provider, channelLabel } = collected ?? {};
    const entry = structuredClone(template);
    entry.slug = slug;
    const modelLabel =
      typeof model?.displayName === "string" && model.displayName.length > 0 ? model.displayName : modelId;
    // 渠道名进显示名：选择器每行只读 display_name，跨渠道同名模型不带渠道名
    // 就是无法区分的重复行（wire-id.mjs 的 [provider] 前缀同款理由）。
    entry.display_name = channelLabel ? `${modelLabel} · ${channelLabel}` : modelLabel;
    entry.description = null;
    // Same priority chain as the other six writers: the store's discovered
    // contextWindow wins, otherwise the shared tier map (context-fallback.mjs)
    // fills the gap. The template's GPT-native 272K must not leak through: it
    // would compress every gateway model's session far below its real limit.
    const contextWindow =
      Number.isInteger(model?.contextWindow) && model.contextWindow > 0
        ? model.contextWindow
        : fallbackContextWindow(modelId);
    entry.context_window = contextWindow;
    entry.max_context_window = contextWindow;
    // Same lowercase text/image/audio alphabet on both sides (store-schema
    // ALLOWED_MODALITIES == codex's InputModality wire values).
    const input = model?.inputModalities ?? knownAudioInput(modelId);
    if (imageHeuristic && model?.textOnlyByHeuristic) {
      entry.input_modalities = ["text"];
    } else if (Array.isArray(input)) {
      entry.input_modalities = [...input];
    } else if (requestModelIsTextOnly(model, modelId, imageHeuristic)) {
      entry.input_modalities = ["text"];
    }
    // Reasoning levels are per-model: the template clone carries GPT-5.5's
    // frozen set, and every entry inheriting it would tell codex that a
    // gateway model speaks exactly what OpenAI's own model speaks. The
    // library (or the store's own declaration) answers per model instead;
    // codex reads its effort picker straight off these two fields.
    //
    // With the switch off there is no library answer, so the entry keeps the
    // template's set — codex's own baseline for the catalog, and the exact
    // behavior every model had before the library existed. Supplementation is
    // what the switch governs; the catalog's required fields are not ours to
    // blank (codex reads reasoning support off this list, and an empty one
    // would remove the picker rather than restore a default).
    //
    // With supplementation on, an explicit exclusion, empty vocabulary
    // intersection, or non-text model leaves no picker to offer, so both
    // fields are deleted from the entry instead of being left holding the
    // template's GPT set. Deleting is not blanking — the field goes away
    // entirely rather than stating an empty level list.
    const efforts = catalog
      ? resolveEndpointEfforts(modelId, { catalog, agent: "codex", model, provider })
      : null;
    if (efforts) {
      entry.supported_reasoning_levels = efforts.levels.map((level) => ({
        effort: level,
        description: entry.supported_reasoning_levels?.find((l) => l.effort === level)?.description
          ?? `${level} reasoning effort`,
      }));
      entry.default_reasoning_level = efforts.default;
    } else if (catalog && (model?.supportsReasoning === false || model?.reasoningEffortLevels?.length || isNonTextModel(modelId))) {
      delete entry.supported_reasoning_levels;
      delete entry.default_reasoning_level;
    }
    entry.priority = index + 1;
    entry.multi_agent_version = "v2";
    entry.prefer_websockets = false;
    entry.support_verbosity = false;
    entry.default_verbosity = null;
    entry.supports_image_detail_original = false;
    entries.push(entry);
    index += 1;
  }
  return entries.length > 0 ? { models: entries } : null;
}

function unquoteTomlString(raw) {
  return raw.replace(/\\(["\\])/g, "$1");
}

// Strip OUR catalog pointer from the top-level key region (a pointer naming
// our generated catalog is managed state, regenerated on every sync). A
// pointer naming any other file is the user's own catalog: reported back,
// never touched.
function extractCatalogPointer(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let inTopLevel = true;
  let userPointer = null;
  for (const line of lines) {
    if (/^\s*\[/.test(line)) inTopLevel = false;
    if (inTopLevel) {
      const kv = line.match(CATALOG_POINTER_RE);
      if (kv) {
        const value = unquoteTomlString(kv[2]);
        if (value === CATALOG_POINTER_VALUE) continue;
        userPointer ??= value;
      }
    }
    out.push(line);
  }
  return { text: out.join("\n"), userPointer };
}

// A top-level key must sit before the first table header. The match anchors
// the header LINE itself (line-start `[` with only horizontal whitespace
// before it): a `\s*` here would crawl across the blank-line band in front of
// the first table and match there, leaving the whole band in `after` — the
// sync then appended one blank line per round on top of it.
function insertTopLevelKey(text, keyLine) {
  const tableMatch = text.match(/^[ \t]*\[/m);
  if (!tableMatch) {
    const head = text.replace(/\s+$/, "");
    return (head ? `${head}\n\n` : "") + keyLine + "\n";
  }
  const before = text.slice(0, tableMatch.index).replace(/\s+$/, "");
  const after = text.slice(tableMatch.index);
  return (before ? `${before}\n${keyLine}\n\n` : `${keyLine}\n\n`) + after;
}

// A top-level selector key in any TOML key form — bare, double- or
// single-quoted. The re-point rules parse only the bare form; this detector
// exists so the default anchor never duplicates a quoted selector it
// cannot see (a duplicated model_provider key fails codex's config load
// outright).
const SELECTOR_KEY_LINE_RE = /^\s*(?:"model_provider"|'model_provider'|model_provider)\s*=/;

// The bare-form selector line (protectModelProvider's family): bare key,
// quoted value, optional trailing comment. Quoted KEY forms are deliberately
// invisible to this regex — only protectModelProvider re-points what it can
// parse, and only the parseable form decides official mode.
const BARE_SELECTOR_LINE_RE = /^(\s*model_provider\s*=\s*)(["'])([^"']*)\2(\s*(?:#.*)?)$/;

// Pure detection of official (direct) mode, run on the raw text BEFORE any
// strip so the legacy openai_base_url residue stays visible. Official when
// (A) the top-level bare selector names a built-in provider id — except the
// legacy manual pairing (selector "openai" plus a top-level openai_base_url
// line), which still migrates onto the managed set — or (B) no selector line
// in any key form exists while Anyswitch traces remain on disk (our managed
// markers or any anyswitch-* provider table): the selector was deleted under
// our management, i.e. the user moved to the official side. Everything else —
// user ids, dangling ids, stale managed ids, quoted key forms, pristine
// files — keeps the managed semantics. Deleting only the selector line while
// in official mode keeps judging official (the traces persist); switching
// back is pointing the selector at a managed id again — no automatic
// switch-back probing, by design.
const LEGACY_RELAY_URL = /^\s*openai_base_url\s*=\s*(["'])https?:\/\/(?:127\.0\.0\.1|localhost):47[89]21\/?\1\s*(?:#.*)?$/i;

export function detectCodexOfficialMode(existingText) {
  const text = existingText ?? "";
  let bareSelector = null;
  let hasSelectorLine = false;
  let hasOpenAIBaseUrl = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break; // top-level keys end at the first table
    if (SELECTOR_KEY_LINE_RE.test(line)) hasSelectorLine = true;
    if (bareSelector === null) {
      const kv = line.match(BARE_SELECTOR_LINE_RE);
      if (kv) bareSelector = kv[3];
    }
    if (LEGACY_RELAY_URL.test(line)) hasOpenAIBaseUrl = true;
  }
  if (bareSelector !== null && OFFICIAL_PROVIDER_IDS.has(bareSelector)) {
    return !(bareSelector === "openai" && hasOpenAIBaseUrl);
  }
  if (hasSelectorLine) return false;
  return text.includes(MANAGED_BEGIN) || text.includes(MANAGED_END)
    || /^\s*\[model_providers\."?anyswitch-/m.test(text);
}

// Only change the top-level scalar. Preserve the key spelling, comments and profiles.
function providerSelection(text) {
  const tree = parseTOML(text);
  const field = tree.body[0].body.find(node => node.type === "TOMLKeyValue" &&
    node.key.keys.length === 1 && getStaticTOMLValue(node.key)[0] === "model_provider");
  if (!field) return { value: null };
  const value = getStaticTOMLValue(field.value);
  if (typeof value !== "string" || !value || /[\x00-\x1f]/.test(value)) throw new Error("Invalid Codex provider");
  const [start, end] = field.value.range;
  return { value, replace: id => text.slice(0, start) + tomlString(id) + text.slice(end) };
}

// A Relay stop temporarily restores the native selector. Only resume when
// that exact choice is still on disk; an intervening user edit takes priority.
export function resumeAfterWithdrawal(root, path) {
  const previous = readSidecar(root);
  const current = providerSelection(readCodexConfigToml(path)).value;
  if (current?.startsWith(MANAGED_ID_PREFIX)) return previous.nativeProvider ?? null;
  return current && current === previous.resume ? current : null;
}

export function restoreCodexProvider(text, previous) {
  const id = previous.nativeProvider;
  if (typeof id !== "string" || !id || id.startsWith(MANAGED_ID_PREFIX) || /[\x00-\x1f]/.test(id)) return text;
  const selection = providerSelection(text);
  return selection.value?.startsWith(MANAGED_ID_PREFIX) ? selection.replace(id) : text;
}

// Fresh installs never carried a manual config, so codex resolves its
// built-in "openai" provider and sends every catalog model to
// api.openai.com — persistent "request timed out" (2026-11-20). Anchor the
// default selector (the aggregate placeholder when present — aggregateKey is
// its providers-map key — else the first managed id; the relay routes by the
// channel-qualified model slug, so one global selector serves every channel). Runs on the head, before the pointer writer and the
// managed block: the pointer line is stripped and re-inserted every sync,
// so anchoring on the merged text would flip the two keys' order on the
// second merge, and anchoring inside the managed block would be dropped by
// the next stripManagedBlock. Any selector the head already carries —
// bare or quoted, parseable or not — blocks the anchor, so no duplicate
// key can be created; protectModelProvider owns re-pointing and removal.
function anchorDefaultModelProvider(head, managed, aggregateKey) {
  if (managed.length === 0) return head;
  const lines = head.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    if (/^\s*\[/.test(lines[index])) break; // top-level keys end at the first table
    if (SELECTOR_KEY_LINE_RE.test(lines[index])) return head;
  }
  const target = aggregateKey !== null && managed.includes(aggregateKey)
    ? managedProviderId(aggregateKey)
    : managedProviderId(managed[0]);
  const keyLine = `model_provider = ${tomlString(target)}`;
  const tableMatch = head.match(/^[ \t]*\[/m);
  if (!tableMatch) {
    const trimmed = head.replace(/\s+$/, "");
    return (trimmed ? `${trimmed}\n` : "") + keyLine + "\n";
  }
  const before = head.slice(0, tableMatch.index).replace(/\s+$/, "");
  const after = head.slice(tableMatch.index);
  return (before ? `${before}\n${keyLine}\n\n` : `${keyLine}\n\n`) + after;
}

// One table per channel. codex speaks only the Responses API
// (wire_api="responses"); base_url is a plain string concat target with no
// auto "/v1" suffix, so the full prefix is written out. Pseudo-channels (auto
// routing) name a different relay URL segment than their own id; real channels
// never set baseUrlSegment.
//
// In direct mode, dormant tables omit both relay credentials but keep the
// provider ids Codex uses to resume old sessions.
// An empty managedProviders set degenerates to the marker-only block in both
// forms (the uninstall/clean-out shape).
export function buildCodexManagedToml(managedProviders, port, token, { dormant = false } = {}) {
  const lines = [MANAGED_BEGIN, "# OpenAI Responses API channels routed through the local Anyswitch relay.", ""];
  const managed = [];

  for (const [providerId, provider] of Object.entries(managedProviders)) {
    const segment = provider?.baseUrlSegment ?? providerId;
    const baseUrl = `http://127.0.0.1:${port}/openai/${encodeURIComponent(segment)}/v1`;
    const displayName = provider?.channelName ?? provider?.displayName ?? providerId;
    lines.push(`[model_providers.${tomlString(managedProviderId(providerId))}]`);
    lines.push(`name = ${tomlString(displayName)}`);
    lines.push(`base_url = ${tomlString(baseUrl)}`);
    lines.push(`wire_api = "responses"`);
    if (!dormant) {
      // Bearer channel: the same relay token as http_headers.Authorization —
      // old codex builds read the header, newer builds read the field, and
      // whichever wins, the credential points at the relay. Never
      // "deduplicate" one of the two away.
      lines.push(`experimental_bearer_token = ${tomlString(token)}`);
    }
    lines.push(dormant
      ? `http_headers = { "x-agent-id" = ${tomlString(CODEX_AGENT_ID)} }`
      : `http_headers = { "Authorization" = ${tomlString(`Bearer ${token}`)}, "x-agent-id" = ${tomlString(CODEX_AGENT_ID)} }`);
    // env var NAME, not a value: the launcher exports ANYSWITCH_INSTANCE_ID per
    // CLI launch; the GUI has no env and codex then just skips the header.
    lines.push(`env_http_headers = { "x-agent-instance" = "ANYSWITCH_INSTANCE_ID" }`);
    lines.push("");
    managed.push(providerId);
  }

  lines.push(MANAGED_END);
  return { text: lines.join("\n") + "\n", managed };
}

// Self-heal for the desktop-app rewrite that drops comment markers: the
// `anyswitch-` prefix is reserved for managed ids, so any model_providers table
// under it outside the managed block — including serializer-expanded
// sub-tables like [model_providers.anyswitch-x.http_headers] — is a stale
// leftover and must go before the fresh block is appended.
export function stripManagedTables(text) {
  if (!text) return text ?? "";
  const lines = text.split(/\r?\n/);
  const out = [];
  let inManagedTable = false;
  for (const line of lines) {
    const header = line.match(/^\s*\[([^\]]*)\]/);
    if (header) {
      const name = header[1];
      inManagedTable = /^model_providers\.["']?anyswitch-/.test(name);
      if (inManagedTable) continue;
    }
    if (!inManagedTable) out.push(line);
  }
  return out.join("\n").replace(/\s+$/, "") + (text.length ? "\n" : "");
}

export function stripManagedBlock(text) {
  const begin = text.indexOf(MANAGED_BEGIN);
  if (begin === -1) return text.replace(/\s+$/, "") + (text.length ? "\n" : "");
  const end = text.indexOf(MANAGED_END, begin);
  if (end === -1) {
    const err = new Error("refusing to overwrite codex config.toml with a truncated Anyswitch managed block");
    err.code = "UNPARSEABLE_CODEX_CONFIG";
    throw err;
  }
  const before = text.slice(0, begin).replace(/\s+$/, "");
  const after = text.slice(end + MANAGED_END.length).replace(/^\s+/, "");
  const parts = [];
  if (before) parts.push(before);
  if (after) parts.push(after);
  return parts.length ? parts.join("\n\n") + "\n" : "";
}

// Legacy migration: the pre-integration manual config pairs a top-level
// `openai_base_url` pointing at the relay root (where /responses 404s) with
// `model_provider = "openai"`. The stray key is dropped wholesale; the
// selector is re-anchored onto a managed entry by protectModelProvider below.
export function dropLegacyKeys(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let inTopLevel = true;
  for (const line of lines) {
    if (/^\s*\[/.test(line)) inTopLevel = false;
    if (inTopLevel && LEGACY_RELAY_URL.test(line)) continue;
    out.push(line);
  }
  return out.length === lines.length ? text : out.join(text.includes("\r\n") ? "\r\n" : "\n");
}

// Selector protection, run on the fully merged text (so current managed tables
// count as defined). The top-level `model_provider` is the user's own choice
// and is only re-pointed when it can no longer resolve: the legacy "openai"
// selector, a stale `anyswitch-*` id from a previous managed set, or a
// dangling id with no table anywhere. Anything else — a current managed id, a
// user-defined provider, another built-in — is left untouched, as is an absent
// selector (the fresh-install default anchor is anchorDefaultModelProvider's
// business, run earlier on the head). When the managed set emptied out
// entirely, our own stale selector is dropped instead of left dangling: a
// dangling id fails codex's config load outright, and falling back to
// codex's default provider is the removal semantics.
//
// aggregateKey is the aggregate placeholder's providers-map key (null when the
// sync has no placeholder): the re-point target prefers it, so a real channel
// that happens to be named "auto" never inherits the placeholder's preferred
// slot under a collision.
export function protectModelProvider(text, managed, aggregateKey = AUTO_CHANNEL_KEY) {
  const managedIds = managed.map(managedProviderId);
  const target = managedIds.length === 0
    ? null
    : (managed.includes(aggregateKey) ? managedProviderId(aggregateKey) : managedIds[0]);

  const defined = new Set(managedIds);
  for (const match of text.matchAll(/^\s*\[model_providers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))(?:\.[^\]]*)?\]\s*$/gm)) {
    defined.add(match[1] ?? match[2]);
  }

  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (/^\s*\[/.test(lines[index])) break; // top-level keys end at the first table
    const kv = lines[index].match(/^(\s*model_provider\s*=\s*)(["'])([^"']*)\2(\s*(?:#.*)?)$/);
    if (!kv) continue;
    const value = kv[3];
    const staleManaged = value.startsWith(MANAGED_ID_PREFIX) && !defined.has(value);
    if (managedIds.length === 0) {
      // Every channel was removed: our stale selector can never resolve
      // again — drop it. A value outside our prefix stays, ours or not.
      if (!staleManaged) return text;
      lines.splice(index, 1);
      return lines.join("\n");
    }
    const dangling = !value.startsWith(MANAGED_ID_PREFIX) && value !== "openai"
      && !defined.has(value) && !BUILTIN_PROVIDER_IDS.has(value);
    if (value === "openai" || staleManaged || dangling) {
      lines[index] = `${kv[1]}${tomlString(target)}${kv[4]}`;
      return lines.join("\n");
    }
    return text;
  }
  return text;
}

// model 键保护，与 protectModelProvider 同语义：只在值无法解析时改指。渠道
// 限定 slug（本轮起目录的形态）不在现役目录里 = 悬空（渠道删除/改名、模型
// 下架、桌面 App 重写后配置漂移），改指目录首条。裸模型
// id（无 "~"）一律不动——它可能是用户手写、经 URL 段回落路由的合法选择，
// 托管块无权替用户收回。指针指向用户自己的 catalog 或目录为空时不插手。
export function protectModelKey(text, catalogModels, catalogPointer) {
  if (catalogPointer !== "ours" || catalogModels.size === 0) return text;
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index++) {
    if (/^\s*\[/.test(lines[index])) break; // top-level keys end at the first table
    const kv = lines[index].match(/^(\s*model\s*=\s*)(["'])([^"']*)\2(\s*(?:#.*)?)$/);
    if (!kv) continue;
    const value = kv[3];
    if (!value.includes(CHANNEL_MODEL_SEPARATOR)) return text;
    if (catalogModels.has(value)) return text;
    const fallback = catalogModels.keys().next().value;
    lines[index] = `${kv[1]}${tomlString(fallback)}${kv[4]}`;
    return lines.join("\n");
  }
  return text;
}

// Official mode's model-name withdrawal: a top-level bare `model = "<value>"`
// whose value carries the channel separator is our channel-qualified slug
// vocabulary (the catalog's picker rows) — with the catalog pointer withdrawn
// the slug can no longer resolve, so the whole line goes. Bare model ids (no
// separator) may be the user's own hand-written choice and stay; quoted key
// forms and lines inside tables are not ours to touch. Same boundary and
// regex family as protectModelKey, run on the final merged text.
function dropChannelSlugModelKey(text) {
  const lines = text.split("\n");
  const firstTable = lines.findIndex((line) => /^\s*\[/.test(line));
  const headEnd = firstTable === -1 ? lines.length : firstTable;
  const out = [];
  for (let index = 0; index < headEnd; index += 1) {
    const kv = lines[index].match(/^(\s*model\s*=\s*)(["'])([^"']*)\2(\s*(?:#.*)?)$/);
    if (kv && kv[3].includes(CHANNEL_MODEL_SEPARATOR)) continue;
    out.push(lines[index]);
  }
  return firstTable === -1 ? out.join("\n") : [...out, ...lines.slice(firstTable)].join("\n");
}

// 收敛本模块自己制造的残留：顶层键区与首表之间紧贴表头的那个空行连续段折叠
// 至至多一个空行（旧 insertTopLevelKey 把「首个表头」匹配点落在空行带上，每
// 轮同步净增一空行，生产 config.toml 积了 ~900 个空行）。范围严格限于此区域：
// 表内空行与用户键与键之间的空行一律不动。
function collapseTopLevelBlankRun(text) {
  const lines = text.split(/\r?\n/);
  const firstTable = lines.findIndex((line) => /^\s*\[/.test(line));
  if (firstTable <= 0) return text;
  let runStart = firstTable;
  while (runStart > 0 && /^\s*$/.test(lines[runStart - 1])) runStart -= 1;
  if (firstTable - runStart <= 1) return text;
  return [...lines.slice(0, runStart), "", ...lines.slice(firstTable)].join("\n");
}

export function mergeCodexConfigToml(existingText, managedProviders, port, token, autoChannel = null, catalogTemplate = null, effortCatalog = null, { enableCodex = false } = {}) {
  // Official (direct) mode is judged on the raw text, before any strip — the
  // legacy openai_base_url residue must stay visible to the detector.
  const official = !enableCodex && detectCodexOfficialMode(existingText ?? "");
  const preserved = dropLegacyKeys(stripManagedTables(stripManagedBlock(existingText ?? "")));
  // Rebuilding the block drops the shared provider after the last active mapping is removed.
  const providers = withAggregateChannel(managedProviders, autoChannel);
  // The placeholder's providers-map key (null when absent): under a collision
  // it does not sit on "auto", and the anchor/protect passes below locate its
  // table by this key instead of assuming AUTO_CHANNEL_KEY.
  const aggregateKey = Object.keys(providers).find((key) => isAggregatePlaceholder(providers[key])) ?? null;
  const { text: managedText, managed } = buildCodexManagedToml(providers, port, token, { dormant: official });
  // The catalog pointer is regenerated from the same channel view as the
  // provider tables. A null catalogTemplate (asset unreadable) keeps the
  // feature off: our stale pointer is stripped and no fresh one is written.
  const catalogModels = catalogTemplate ? collectCodexCatalogModels(providers) : new Map();
  const pointer = extractCatalogPointer(preserved);
  let head = collapseTopLevelBlankRun(pointer.text);
  let catalogPointer = "none";
  if (!official) {
    if (enableCodex && managed.length) {
      const selection = providerSelection(head);
      if (selection.value && !managed.map(managedProviderId).includes(selection.value)) {
        head = selection.replace(managedProviderId(aggregateKey ?? managed[0]));
      }
    }
    head = anchorDefaultModelProvider(head, managed, aggregateKey);
    if (pointer.userPointer !== null) {
      catalogPointer = "user";
    } else if (catalogModels.size > 0) {
      head = insertTopLevelKey(head, `model_catalog_json = ${tomlString(CATALOG_POINTER_VALUE)}`);
      catalogPointer = "ours";
    }
  }
  // Official mode skips the default anchor and the pointer re-insertion: the
  // live selector is a built-in id (or absent by the user's own hand) and
  // stays byte-untouched, while our stripped pointer stays gone so the
  // on-disk catalog turns inert. The user's own pointer line survives
  // verbatim but is deliberately not reported as "user" — no selector of ours
  // is active, so there is no catalog downgrade story to tell; catalogPointer
  // stays "none".
  const trimmedHead = head.replace(/\s+$/, "");
  const merged = trimmedHead ? `${trimmedHead}\n\n${managedText}` : managedText;
  if (official) {
    // Withdraw the channel-slug model name from the top-level region and
    // leave every other key byte-untouched. The protect passes are skipped:
    // their re-point/removal business only exists for a selector of ours, and
    // the mode's entry condition guarantees the selector is a built-in id or
    // absent.
    return { text: dropChannelSlugModelKey(merged), managed, catalogModels, catalogPointer, effortCatalog, official };
  }
  const protectedText = protectModelKey(protectModelProvider(merged, managed, aggregateKey), catalogModels, catalogPointer);
  return { text: protectedText, managed, catalogModels, catalogPointer, effortCatalog, official };
}

// Check the selected table, not just the presence of managed tables. Never return
// parsed client data or parser diagnostics to the panel or sync log.
export function inspectCodexMode(configPath, port, token, store) {
  try {
    const tree = parseTOML(readCodexConfigToml(configPath));
    traverseNodes(tree, {
      enterNode(node) {
        if (node.type === "TOMLKey" && getStaticTOMLValue(node).some(key =>
          ["__proto__", "constructor", "prototype"].includes(key))) throw new Error("Unsupported key");
      },
      leaveNode() {},
    });
    const config = getStaticTOMLValue(tree);
    const id = config.model_provider;
    if (id === undefined) return "conflict";
    if (!id.startsWith(MANAGED_ID_PREFIX)) return "direct";
    const channels = withAggregateChannel(extractManagedProviders(store), deriveCodexAggregateChannel(store));
    const key = id.slice(MANAGED_ID_PREFIX.length);
    if (!Object.hasOwn(channels, key)) return "conflict";
    const segment = channels[key].baseUrlSegment ?? key;
    const selected = config.model_providers?.[id];
    if (!token || selected?.base_url !== `http://127.0.0.1:${port}/openai/${encodeURIComponent(segment)}/v1` ||
        selected.wire_api !== "responses" || (selected.requires_openai_auth ?? false) !== false ||
        selected.experimental_bearer_token !== token || selected.http_headers?.Authorization !== `Bearer ${token}` ||
        selected.env_key !== undefined) return "conflict";
    if (typeof config.model_catalog_json !== "string" || !config.model_catalog_json.trim()) return "conflict";
    if (config.model_catalog_json === CATALOG_POINTER_VALUE) {
      const { models } = JSON.parse(readFileSync(catalogFilePath(dirname(configPath)), "utf8"));
      if (!Array.isArray(models) || !models.length || models.some(m => !m?.slug)) return "conflict";
    }
    return "managed";
  } catch {
    return "conflict";
  }
}

export function readCodexConfigToml(filePath) {
  if (!existsSync(filePath)) return "";
  return readFileSync(filePath, "utf8");
}

export function writeCodexConfigToml(filePath, text) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const hash = contentHash(text);
  if (existsSync(filePath)) {
    const existing = readFileSync(filePath, "utf8");
    if (contentHash(existing) === hash) return { ok: true, unchanged: true };
  }
  atomicWriteFile(filePath, text);
  return { ok: true, unchanged: false };
}

// Catalog file sync, called around the config write. The file is synced even
// when config.toml itself was unchanged: the model set is not part of the
// config text, so a model-only edit would otherwise never reach the picker.
function catalogFilePath(codexDir) {
  return join(codexDir, "model-catalogs", "anyswitch-models.json");
}

// User-facing copy for the three states in which the model list did not reach
// the picker. This text goes straight into the sync log and the panel's result
// banner, so it talks about the model list in the user's Codex — never about
// assets, pointers, files or why the code decided so.
const CATALOG_REASON_SKIPPED = "模型列表这次没能生成，Codex 暂时只用自带的内置模型。";
const CATALOG_REASON_USER_POINTER = "你的 Codex 已指定了自己的模型列表来源，我们不再更新它。";
const CATALOG_REASON_REMOVED = "当前没有可同步的模型，Codex 的模型列表已恢复为自带的内置模型。";

// Reported on the paths that never reach the catalog at all (no channels to
// sync, unreadable or unparseable config). Always present, so a caller can
// read result.catalog.state without guarding for undefined.
function untouchedCatalog() {
  return { state: "unchanged", entries: 0 };
}

// Returns what happened to the generated file: "written" when the bytes just
// landed, "unchanged" when the file already carried exactly this catalog (no
// rewrite, no needless churn on a file codex may be reading), "removed" when
// there is nothing to write at all.
function writeCatalogFile(codexDir, catalogModels, template, effortCatalog, imageHeuristic) {
  const catalog = buildCodexModelCatalog(catalogModels, template, effortCatalog, imageHeuristic);
  // Unreachable in practice (the "ours" pointer implies a non-empty model
  // set); treated as "removed" so the caller strips the now-dangling pointer
  // rather than leaving one behind.
  if (!catalog) return { state: "removed", entries: 0 };
  const filePath = catalogFilePath(codexDir);
  const text = JSON.stringify(catalog, null, 2) + "\n";
  if (existsSync(filePath) && contentHash(readFileSync(filePath, "utf8")) === contentHash(text)) {
    return { state: "unchanged", entries: catalog.models.length };
  }
  mkdirSync(dirname(filePath), { recursive: true });
  atomicWriteFile(filePath, text);
  return { state: "written", entries: catalog.models.length };
}

function removeCatalogFile(codexDir) {
  try {
    rmSync(catalogFilePath(codexDir), { force: true });
  } catch {
    // best-effort: the pointer is already gone from the config just written,
    // so a leftover file is inert and the next sync retries the removal
  }
}

// High-level write: read existing config, merge managed providers, write back
// unchanged. Returns { ok, unchanged, reason?, catalog } where
// catalog is { state, entries, reason? } describing what happened to the
// generated model list — see the header. catalogTemplateOverride is a seam for
// tests and simulations: passing null reproduces an unreadable template asset,
// leaving it out (the only production form) reads the shipped asset.
// Fail-closed: a config whose managed block cannot be parsed is reported,
// never overwritten.
export function writeCodexConfig(store, port, token, sidecarRoot, configPath = codexConfigPath(), catalog = null, effortsEnabled = null, catalogTemplateOverride = undefined, { enableCodex = false } = {}) {
  const managedProviders = extractManagedProviders(store);
  const autoChannel = deriveCodexAggregateChannel(store);
  const previous = readSidecar(sidecarRoot);
  const previousManaged = previous.providers;
  const conflict = { ok: false, unchanged: true, mode: "conflict", reason: "Codex 配置无法接管，请检查配置和可用模型", catalog: untouchedCatalog() };
  if (enableCodex && !autoChannel && !Object.keys(managedProviders).length) return conflict;
  if (Object.keys(managedProviders).length === 0 && !autoChannel && previousManaged.length === 0) {
    return { ok: true, unchanged: true, mode: "conflict", reason: "no Anyswitch providers with models", catalog: untouchedCatalog() };
  }
  let existing;
  try {
    existing = readCodexConfigToml(configPath);
  } catch (error) {
    return { ok: false, unchanged: true, reason: error.message, catalog: untouchedCatalog() };
  }
  const catalogTemplate = catalogTemplateOverride === undefined ? loadCodexCatalogTemplate() : catalogTemplateOverride;
  // Switch off → the catalog keeps the template's frozen levels rather than
  // gaining per-model ones from the library. The catalog file is rewritten
  // wholesale on every sync, so a previous sync's levels do not survive.
  const effectiveCatalog = (effortsEnabled ?? effortSupplementEnabled(sidecarRoot))
    ? (catalog ?? catalogForRoot(sidecarRoot))
    : null;
  let merged;
  let original;
  try {
    original = providerSelection(existing).value;
    if (original && original === previous.resume && (autoChannel || Object.keys(managedProviders).length)) enableCodex = true;
    const input = !Object.keys(managedProviders).length && !autoChannel ? restoreCodexProvider(existing, previous) : existing;
    merged = mergeCodexConfigToml(input, managedProviders, port, token, autoChannel, catalogTemplate, effectiveCatalog, { enableCodex });
    parseTOML(merged.text);
  } catch {
    return conflict;
  }
  if (enableCodex && merged.catalogPointer === "none") return conflict;
  // The catalog file lands before the config that points at it, so a codex
  // launch racing the sync can never meet a dangling model_catalog_json
  // pointer.
  let catalogStatus;
  if (merged.official) {
    // Official (direct) mode: our pointer is withdrawn, so the catalog file on
    // disk is inert state — kept (never deleted or rewritten) so the
    // switch-back adopts it as-is; the uninstall sweep owns the file's final
    // removal. No reason: this is not a downgrade, and no user-facing copy
    // exists for it.
    catalogStatus = { state: "unchanged", entries: 0 };
  } else if (merged.catalogPointer === "user") {
    // The user's own source wins: we write no catalog of ours and never touch
    // theirs. Our previously generated file is kept (see the removal below) —
    // deleting it was the silent half of this downgrade.
    catalogStatus = { state: "user-pointer", entries: 0, reason: CATALOG_REASON_USER_POINTER };
  } else if (!catalogTemplate) {
    // No template asset: the pointer stays off for this sync, but the already
    // generated file is kept — without our pointer it is inert, and the next
    // sync regenerates it as soon as the asset is readable again.
    catalogStatus = { state: "skipped", entries: 0, reason: CATALOG_REASON_SKIPPED };
  } else if (merged.catalogPointer === "ours") {
    const written = writeCatalogFile(dirname(configPath), merged.catalogModels, catalogTemplate, merged.effortCatalog, imageHeuristicEnabled());
    catalogStatus = written.state === "removed"
      ? { state: "removed", entries: 0, reason: CATALOG_REASON_REMOVED }
      : { state: written.state, entries: written.entries };
  } else {
    // Empty model set: no pointer was written and nothing will ever
    // regenerate the file, so it is cleaned up.
    catalogStatus = { state: "removed", entries: 0, reason: CATALOG_REASON_REMOVED };
  }
  const state = merged.managed.length ? nativeModelState("codex", existing, previous, merged) : {};
  if (merged.managed.length) {
    if (original && !original.startsWith(MANAGED_ID_PREFIX)) state.nativeProvider = original;
    else if (previous.nativeProvider) state.nativeProvider = previous.nativeProvider;
  }
  if (!merged.managed.length) merged.text = restoreNativeModel("codex", merged.text, previous);
  const writeResult = writeCodexConfigToml(configPath, merged.text);
  if (writeResult.ok) {
    writeSidecar(sidecarRoot, merged.managed, state);
    // Only the empty model set still removes the file, and it runs after the
    // config write: an outdated-but-present catalog still loads, a missing one
    // fails config load outright. The two downgrades above keep it — a stale
    // file without our pointer is inert, and both reasons can disappear on the
    // next sync.
    if (catalogStatus.state === "removed") removeCatalogFile(dirname(configPath));
  }
  const mode = inspectCodexMode(configPath, port, token, store);
  if (enableCodex && mode !== "managed") {
    return { ...writeResult, ok: false, mode, catalog: catalogStatus, reason: "Codex 接管配置未生效" };
  }
  return { ...writeResult, mode, catalog: catalogStatus };
}
