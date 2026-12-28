// Panel store-management service: the panel's write-side store flows (enroll /
// discover / refresh and the delete transaction) on this repo's store-io /
// dpapi / atomic-write primitives, with store-core.mjs supplying the pure
// planning functions both layers share.
//
// Rules this service enforces:
//   - Every store write is schema-validated and CAS-guarded against the hash
//     that was read. A precondition failure is surfaced as the recognizable
//     error string "cas-conflict".
//   - add is fail-closed: credential file first, then the CAS store write; if
//     the store write fails and the provider is NEW, the orphaned credential
//     file is removed (early CLI enroll semantics).
//   - delete is journal-driven and forward-only: journal pending → CAS store
//     removal → verify → credential file last (the only irreversible step).
//     A broken/unavailable store aborts the whole deletion and retains the
//     credential.
//   - Plaintext keys and ciphertext never appear in any return value.

import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import {
  loadStore as defaultLoadStore,
  writeStore as defaultWriteStore,
  readCiphertext as defaultReadCiphertext,
  resolveCredentialPath as defaultResolveCredentialPath,
  ensureLayout as defaultEnsureLayout,
  storePaths as defaultStorePaths,
} from "./store-io.mjs";
import { protect as defaultProtect, unprotect as defaultUnprotect } from "../ops/dpapi.mjs";
import { atomicWriteFile as defaultAtomicWriteFile } from "./atomic-write.mjs";
import { MAX_CHAIN_NODES, RESERVED_MAPPING_NAMES, MAPPING_RULES, MAPPING_ID, MAPPING_NAME_MAX } from "./store-schema.mjs";
import { chainNodeExists, chainNodeKey } from "../channels/chain-routing.mjs";
import { deriveVisibleChannels } from "../channels/pool-providers.mjs";
import {
  buildV2AddEntry,
  effectiveSetChanged,
  isModelId,
  materializeModels,
  mergeV2RotateEntry,
  parseBaseURLs,
  planAddModels,
  planRemoveModels,
  planStoreRefresh,
  providerModelsURL,
  sanitizeModelIds,
  validateBaseURL,
  validateFilterSave,
  validateProviderId,
} from "./store-core.mjs";

const CAS_CONFLICT = "cas-conflict";

function isCasReason(reason) {
  return typeof reason === "string" && /changed since it was read/.test(reason);
}

function storeWriteError(written, fallback) {
  return isCasReason(written?.reason) ? CAS_CONFLICT : (written?.reason ?? fallback);
}

function safeSanitizeModelIds(values) {
  try {
    return sanitizeModelIds(values);
  } catch {
    return [];
  }
}

// ─────────────────────────────────────────────────────────────
// Delete journal (ported from the early CLI delete transaction)
// ─────────────────────────────────────────────────────────────

function atomicWrite(path, content) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { flag: "wx" });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function readJournal(journalPath) {
  if (!existsSync(journalPath)) return { pending: [], completed: [] };
  const parsed = JSON.parse(readFileSync(journalPath, "utf8"));
  return {
    pending: Array.isArray(parsed?.pending) ? parsed.pending : [],
    completed: Array.isArray(parsed?.completed) ? parsed.completed : [],
  };
}

function writeJournal(journalPath, journal) {
  if (!existsSync(dirname(journalPath))) throw new Error("delete journal directory is not initialized");
  atomicWrite(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
}

function markPending(journalPath, providerId, credentialFile) {
  const journal = readJournal(journalPath);
  journal.completed = journal.completed.filter((entry) => entry.providerId !== providerId);
  if (journal.pending.some((entry) => entry.providerId === providerId)) {
    writeJournal(journalPath, journal);
    return;
  }
  journal.pending.push({ providerId, credentialFile, recordedAt: new Date().toISOString() });
  writeJournal(journalPath, journal);
}

function clearPending(journalPath, providerId, credentialFile) {
  const journal = readJournal(journalPath);
  const next = {
    pending: journal.pending.filter((entry) => entry.providerId !== providerId),
    completed: journal.completed.some((entry) => entry.providerId === providerId)
      ? journal.completed
      : [...journal.completed, { providerId, credentialFile, completedAt: new Date().toISOString() }],
  };
  writeJournal(journalPath, next);
}

function findPending(journalPath, providerId) {
  return readJournal(journalPath).pending.find((entry) => entry.providerId === providerId);
}

function findCompleted(journalPath, providerId) {
  return readJournal(journalPath).completed.find((entry) => entry.providerId === providerId);
}

function mappingState(store) {
  return (store.modelMappings ?? []).map(({ name, chain, rule, enabled }) => ({
    name, chain, rule, enabled: enabled !== false,
  }));
}

// A mapping loses only the removed nodes. Drop it when the last node goes.
function pruneRouteChainNodes(store, shouldGo) {
  const pruned = [];
  const mappings = store.modelMappings;
  if (Array.isArray(mappings)) {
    const kept = [];
    for (const mapping of mappings) {
      if (!mapping || typeof mapping !== "object" || !Array.isArray(mapping.chain)) {
        kept.push(mapping);
        continue;
      }
      const remaining = mapping.chain.filter((item) => !shouldGo(item?.node));
      if (remaining.length === mapping.chain.length) {
        kept.push(mapping);
        continue;
      }
      pruned.push({ mapping: mapping.name, remaining: remaining.length });
      if (remaining.length === 0) continue;
      kept.push({ ...mapping, chain: remaining });
    }
    if (kept.length === 0) delete store.modelMappings;
    else store.modelMappings = kept;
  }
  return pruned;
}

// 入池迁移（absorb-migration）：把映射上指向 `poolId` 成员的
// 节点改写为指向池本身。号池语义（pool-providers.mjs）规定成员在渠道清单面
// 被吸收、绝不单独露面；链是同一语义下的第三张消费面——不迁移的话，入池前
// 配好的链会永远直连成员渠道，静默绕过池扇出（改组号池想给的成员容灾从未
// 生效，面板还照旧显示成员渠道名）。node+model 是链的去重键：改写后与既有
// 池节点撞车时弃掉撞车的那一项（两条语义相同，留一条即可），链至少剩一跳，
// 不会剪空。成员移出池不在此反向改（成员恢复独立可解析，链指它语义仍成立）。
// 返回 [{ mapping, migrated }]，只列真正改写过的链，
// migrated = 被改写的节点数（含撞车被弃的那条——引用同样并进了池）。
function migrateChainNodesToPool(store, poolId, memberIds) {
  const memberSet = new Set(memberIds);
  memberSet.delete(poolId);
  if (memberSet.size === 0) return [];
  const migrated = [];
  const rewrite = (chain) => {
    let count = 0;
    const seen = new Set();
    const next = [];
    for (const item of chain) {
      const rewritten = memberSet.has(item?.node);
      if (rewritten) count++;
      const node = rewritten ? poolId : item?.node;
      const key = `${node}\n${item?.model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      next.push(rewritten ? { node: poolId, model: item.model } : item);
    }
    return count === 0 ? null : { next, count };
  };
  const mappings = store.modelMappings;
  if (Array.isArray(mappings)) {
    for (const mapping of mappings) {
      if (!mapping || typeof mapping !== "object" || !Array.isArray(mapping.chain)) continue;
      const result = rewrite(mapping.chain);
      if (!result) continue;
      mapping.chain = result.next;
      migrated.push({ mapping: mapping.name, migrated: result.count });
    }
  }
  return migrated;
}

// 链条目逐项校验（saveModelMapping）：返回错误文案或
// null，逐条短路——第一条错即返回。与 store-schema 一致按 node+model 复合键
// 去重：同节点不同模型可多次入链。
function validateChainEntries(chain) {
  const seenPairs = new Set();
  for (const item of chain) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return "route chain entries must be objects { node, model }";
    }
    const { node, model } = item;
    if (typeof node !== "string" || node.length === 0) {
      return "route chain entry node must be a non-empty string";
    }
    try {
      validateProviderId(node);
    } catch (error) {
      return `route chain node "${node}": ${error.message}`;
    }
    if (typeof model !== "string" || model.trim().length === 0) {
      return `route chain entry for node "${node}": model must be a non-empty string`;
    }
    const pairKey = chainNodeKey(node, model);
    if (seenPairs.has(pairKey)) {
      return `route chain contains duplicate node "${node}" with model "${model}"`;
    }
    seenPairs.add(pairKey);
  }
  return null;
}

/**
 * Store-management service for the panel router. All IO is injectable so the
 * service is unit-testable against a mkdtemp store root with fake fetch/dpapi;
 * the defaults hit the real store-io/dpapi modules.
 */
export function createStoreService({
  paths = defaultStorePaths(),
  loadStore = (p) => defaultLoadStore(p),
  writeStore = (store, options) => defaultWriteStore(store, options),
  readCiphertext = (credentialFile, p) => defaultReadCiphertext(credentialFile, p),
  resolveCredentialPath = (credentialFile, p) => defaultResolveCredentialPath(credentialFile, p),
  ensureLayout = (p) => defaultEnsureLayout(p),
  atomicWriteFile = defaultAtomicWriteFile,
  protect = defaultProtect,
  unprotect = defaultUnprotect,
  fetchImpl = fetch,
  journalPath = join(paths.root, "delete-journal.json"),
  fsOps = { exists: existsSync, lstat: lstatSync, remove: (path) => rmSync(path, { force: true }) },
  // getBoardState 触发 delete-journal 重放的调度缝：默认同步直调（重放链路全是
  // 同步 fs，行为与副作用顺序和直呼 resumeDeletions 逐位一致）；测试注入可挡的
  // 调度器才能把「响应不等重放」与「重放随后落地」分开钉住。
  scheduleResume = (task) => task(),
} = {}) {
  const load = () => loadStore(paths);
  const write = (store, options) => writeStore(store, { paths, ...options });

  // Ported from the early CLI model discovery: GET <baseURL>/models with a 30s
  // timeout, capturing the verified upstream field names (context_length /
  // max_completion_tokens). Reasoning fields are deliberately NOT collected:
  // no upstream in the field returns supports_reasoning / reasoning_effort_levels
  // at all, so extraction only ever produced empty metadata; the effort selector is fed from store annotations
  // and the pi-ai knowledge base instead (reasoning-fallback.mjs).
  async function discoverModels(baseURL, plaintext) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      let response;
      try {
        response = await fetchImpl(providerModelsURL(baseURL), {
          headers: { Authorization: `Bearer ${plaintext.toString("utf8")}` },
          redirect: "error",
          signal: controller.signal,
        });
      } catch (error) {
        if (error?.name === "AbortError") throw new Error("model discovery timed out after 30 seconds");
        throw new Error("model discovery request failed; check the network, proxy, TLS, and API endpoint");
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`model discovery failed with HTTP ${response.status}`);
      }
      const payload = await response.json();
      const rawModels = Array.isArray(payload?.data)
        ? payload.data
            .filter((m) => m && typeof m.id === "string")
            .map((m) => {
              const entry = { id: m.id };
              const contextWindow = m.context_length ?? m.context_window ?? m.contextWindow;
              if (contextWindow !== undefined) entry.contextWindow = contextWindow;
              const maxOutputTokens = m.max_completion_tokens ?? m.max_output_tokens ?? m.maxOutputTokens;
              if (maxOutputTokens !== undefined) entry.maxOutputTokens = maxOutputTokens;
              return entry;
            })
        : [];
      const rawIds = rawModels.map((m) => m.id);
      return { rawIds, rawModels, sanitizedIds: safeSanitizeModelIds(rawIds) };
    } finally {
      clearTimeout(timer);
    }
  }

  // One idempotent forward-only provider deletion (ported from the early CLI
  // delete transaction). Throws on any failure; the
  // caller (deleteProvider / resumeDeletions) converts to a result object.
  async function deleteProviderOnce(providerId) {
    validateProviderId(providerId);
    // Report affected mappings so the panel can describe the removed nodes.
    let resultPrunedChains = [];

    // Membership comes from the store. A load failure is fail-closed.
    const loaded = load();
    if (!loaded.ok) {
      throw new Error(`the Anyswitch Desktop store is unavailable: ${loaded.reason}; deletion aborted, credential retained`);
    }
    const providers = loaded.store.providers ?? {};
    const managedEntry = Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;

    const credentialFile = `${providerId}.dpapi`;
    const modelCount = managedEntry ? Object.keys(managedEntry.models ?? {}).length : 0;

    if (!managedEntry) {
      const pending = findPending(journalPath, providerId);
      if (!pending) {
        if (findCompleted(journalPath, providerId)) return { deleted: true, alreadyDeleted: true };
        throw new Error(`Provider ${providerId} is not managed by Anyswitch`);
      }
    }

    // Pools keep ordered references to their members; a pooled provider must
    // not be deleted out from under its pool (the schema would reject the
    // dangling reference on the next load anyway). deleteProvider detaches
    // pool membership first (detachFromPool), so this gate is the backstop
    // for a concurrent re-pooling race only.
    // This gate MUST run before markPending: it is a business rejection, not
    // a transient failure — a pending journal entry left behind would be
    // replayed by resumeDeletions once the pool is gone, deleting the
    // provider out from under the user without any request to delete it.
    if (managedEntry) {
      const pools = loaded.store.pools ?? {};
      for (const [poolId, pool] of Object.entries(pools)) {
        if (Array.isArray(pool?.members) && pool.members.includes(providerId)) {
          throw new Error(`Provider ${providerId} belongs to pool "${poolId}"; dissolve the pool first`);
        }
      }
    }

    markPending(journalPath, providerId, credentialFile);

    // Step 1: remove the store entry with a CAS guard. Fail-closed: a write
    // failure throws before the credential is removed. The same write also
    // prunes every route-chain entry pointing at a node that no longer
    // resolves without this provider (including pool nodes left empty when
    // this provider was their last live member) — the chain schema demands
    // nodes exist, and leaving the reference behind would trap the deletion
    // in a retry loop (and, before this, made the whole store invalid). A
    // resume after a crash goes through this same path, so a journal left
    // behind by the old behavior self-heals on the next refresh.
    if (managedEntry) {
      const nextStore = structuredClone(loaded.store);
      delete nextStore.providers[providerId];
      const prunedChains = pruneRouteChainNodes(nextStore, (nodeId) => !chainNodeExists(nextStore, nodeId));
      const written = write(nextStore, { expectedHash: loaded.hash });
      if (!written.ok) {
        throw new Error(`the Anyswitch Desktop store was not updated for ${providerId}: ${written.reason}; deletion aborted, credential retained`);
      }
      resultPrunedChains = prunedChains;
    }

    // Step 2: verify the store no longer references the provider before the
    // irreversible credential removal.
    const reloaded = load();
    if (!reloaded.ok || Object.hasOwn(reloaded.store.providers ?? {}, providerId)) {
      throw new Error(`Provider ${providerId} deletion could not be verified; credential was retained`);
    }

    // Step 3 (irreversible, last): remove the DPAPI credential file, resolved
    // under the fixed credentials root, refusing a symlink / non-file.
    const resolved = resolveCredentialPath(credentialFile, paths);
    if (resolved.ok) {
      const credentialPath = resolved.path;
      if (fsOps.exists(credentialPath)) {
        let credentialStat;
        try {
          credentialStat = fsOps.lstat(credentialPath);
        } catch {
          throw new Error(`Credential path could not be inspected for ${providerId}; credential was retained`);
        }
        if (!credentialStat.isFile() || credentialStat.isSymbolicLink()) {
          throw new Error(`Credential path is unsafe for ${providerId}; credential was retained`);
        }
        fsOps.remove(credentialPath);
      }
    }

    clearPending(journalPath, providerId, credentialFile);

    return { deleted: true, modelCount, credentialFile, prunedChains: resultPrunedChains };
  }

  // Detach a provider from its pool in a standalone CAS write, BEFORE the
  // journal transaction starts. The pool gate inside deleteProviderOnce
  // exists precisely so nothing pending outlives a pool reference, so the
  // detach must happen first: a pool left with a single member is dissolved
  // outright (pools require >= 2 members). Returns { ok: true, prunedChains }
  // when the provider was not pooled or the detach write succeeded (the
  // profile's provider going away may also kill a pool node a chain named);
  // a failure returns the usual result object and leaves the journal
  // untouched — the worst benign outcome is a provider that survives, no
  // longer attached to its pool.
  async function detachFromPool(providerId) {
    const loaded = load();
    if (!loaded.ok) {
      return { ok: false, error: `the Anyswitch Desktop store is unavailable: ${loaded.reason}; deletion aborted, credential retained` };
    }
    const pools = loaded.store.pools ?? {};
    const poolId = Object.keys(pools).find((id) =>
      Array.isArray(pools[id]?.members) && pools[id].members.includes(providerId));
    if (poolId === undefined) return { ok: true, prunedChains: [] };
    const nextStore = structuredClone(loaded.store);
    const members = nextStore.pools[poolId].members.filter((memberId) => memberId !== providerId);
    const dissolved = members.length < 2;
    if (!dissolved) {
      nextStore.pools[poolId].members = members;
    } else {
      delete nextStore.pools[poolId];
      if (Object.keys(nextStore.pools).length === 0) delete nextStore.pools;
    }
    // The profile's provider is gone — either this very member or the pool
    // entry that absorbed it — so a chain entry naming it may be dead now.
    // Prune before the write, same rule as the delete transaction; a pool
    // dissolved here takes its named nodes with it too (same rule as
    // deletePool — the node is removed, never silently re-resolved to a
    // same-id member channel).
    const prunedChains = pruneRouteChainNodes(nextStore, (nodeId) =>
      (dissolved && nodeId === poolId) || !chainNodeExists(nextStore, nodeId));
    const written = write(nextStore, { expectedHash: loaded.hash });
    if (!written.ok) return { ok: false, error: storeWriteError(written, "store write failed") };
    return { ok: true, prunedChains };
  }

  // Re-runs the same idempotent deletion for every provider still pending in
  // the journal (ported from resumeIncompleteDeletions).
  async function resumeDeletions() {
    const journal = readJournal(journalPath);
    const resumed = [];
    const failed = [];
    for (const entry of journal.pending) {
      try {
        await deleteProviderOnce(entry.providerId);
        resumed.push(entry.providerId);
      } catch (error) {
        failed.push({ providerId: entry.providerId, reason: error instanceof Error ? error.message : "unknown error" });
      }
    }
    return { resumed, failed };
  }

  async function readPlaintextCredential(providerId, credentialFile) {
    const read = readCiphertext(credentialFile, paths);
    if (!read.ok) return { ok: false, error: `credential unavailable for ${providerId}: ${read.reason}` };
    const ciphertext = read.ciphertext;
    try {
      const plaintext = await unprotect(ciphertext, providerId);
      return { ok: true, plaintext };
    } catch {
      return { ok: false, error: `credential could not be decrypted for ${providerId}` };
    } finally {
      ciphertext?.fill?.(0);
    }
  }

  return {
    discoverModels,

    /**
     * Lightweight read for the board model badges: modelMappings
     * (same enabled 口径 as getState — absent means enabled) + provider/pool
     * id→displayName maps only; no models/discovered/modelFilter payloads.
     * Always ok:true, with a degraded shape when the store is unreadable.
     * resumeDeletions is triggered fire-and-forget — not awaited, never in the
     * response — so interrupted deletions still resume without this endpoint
     * paying delete-journal IO on the board's polling path.
     */
    async getBoardState() {
      void Promise.resolve(scheduleResume(() => resumeDeletions())).catch(() => {}); // fire-and-forget, 不进响应
      const loaded = load();
      if (!loaded.ok) {
        return { ok: true, storeOk: false, storeError: loaded.reason, modelMappings: [], providerNames: {}, poolNames: {} };
      }
      const modelMappings = mappingState(loaded.store);
      const providerNames = {};
      for (const [id, entry] of Object.entries(loaded.store.providers ?? {})) {
        providerNames[id] = entry.displayName ?? id;
      }
      const poolNames = {};
      for (const [id, pool] of Object.entries(loaded.store.pools ?? {})) {
        poolNames[id] = pool.displayName ?? id;
      }
      return { ok: true, storeOk: true, hash: loaded.hash, modelMappings, providerNames, poolNames };
    },

    /** Aggregate everything the store tab renders; resumes pending deletions. */
    async getState() {
      let resumeResult;
      try {
        resumeResult = await resumeDeletions();
      } catch {
        resumeResult = { resumed: [], failed: [], error: "could not inspect the delete journal" };
      }
      const loaded = load();
      if (!loaded.ok) {
        return { ok: true, storeOk: false, hash: null, storeError: loaded.reason, providers: [], pools: [], modelMappings: [], resumeResult };
      }
      const rawPools = loaded.store.pools ?? {};
      // providerId -> poolId, for the panel's pool tag / delete gate.
      const membership = new Map();
      for (const [poolId, pool] of Object.entries(rawPools)) {
        for (const memberId of pool.members ?? []) membership.set(memberId, poolId);
      }
      const providers = Object.entries(loaded.store.providers ?? {}).map(([id, entry]) => {
        const resolved = resolveCredentialPath(`${id}.dpapi`, paths);
        return {
          id,
          displayName: entry.displayName ?? id,
          disabled: entry.disabled === true,
          baseURL: entry.baseURL,
          fallbackURLs: Array.isArray(entry.fallbackURLs) ? entry.fallbackURLs : [],
          modelCount: Object.keys(entry.models ?? {}).length,
          discoveredCount: Object.keys(entry.discovered).length,
          filterCount: entry.modelFilter.length,
          hasCredential: resolved.ok ? existsSync(resolved.path) : false,
          poolId: membership.get(id) ?? null,
          // Full entry payloads for the filter editor. The store schema
          // forbids secret-bearing fields, so these objects carry no keys.
          models: entry.models ?? {},
          discovered: entry.discovered,
          modelFilter: entry.modelFilter,
        };
      });
      const pools = Object.entries(rawPools).map(([id, pool]) => ({
        id,
        displayName: pool.displayName ?? id,
        members: Array.isArray(pool.members) ? pool.members : [],
      }));
      const modelMappings = mappingState(loaded.store);
      return { ok: true, storeOk: true, hash: loaded.hash, providers, pools, modelMappings, resumeResult };
    },

    async setProviderDisabled(id, disabled) {
      if (typeof disabled !== "boolean") return { ok: false, error: "disabled must be a boolean" };
      const loaded = load();
      if (!loaded.ok) return { ok: false, error: `the Anyswitch Desktop store is unavailable: ${loaded.reason}` };
      const { providers } = loaded.store;
      if (!Object.hasOwn(providers, id)) return { ok: false, error: `Provider ${id} is not managed by Anyswitch` };
      if ((providers[id].disabled === true) !== disabled) {
        const nextStore = structuredClone(loaded.store);
        if (disabled) nextStore.providers[id].disabled = true;
        else delete nextStore.providers[id].disabled;
        const written = write(nextStore, { expectedHash: loaded.hash });
        if (!written.ok) return { ok: false, error: storeWriteError(written, "store write failed") };
      }
      return { ok: true, id, disabled };
    },

    /** Verify a managed provider's credential against its live /models. */
    async testProvider(id) {
      try {
        validateProviderId(id);
      } catch (error) {
        return { ok: false, error: error.message };
      }
      const loaded = load();
      if (!loaded.ok) return { ok: false, error: `the Anyswitch Desktop store is unavailable: ${loaded.reason}` };
      const entry = loaded.store.providers?.[id];
      if (!entry) return { ok: false, error: `Provider ${id} is not managed by Anyswitch` };
      const credential = await readPlaintextCredential(id, entry.credentialFile ?? `${id}.dpapi`);
      if (!credential.ok) return { ok: false, error: credential.error };
      const plaintext = credential.plaintext;
      try {
        const discovered = await discoverModels(entry.baseURL, plaintext);
        return { ok: true, modelCount: discovered.sanitizedIds.length };
      } catch (error) {
        return { ok: false, error: error.message };
      } finally {
        plaintext?.fill?.(0);
      }
    },

    /**
     * Verify one model end-to-end: POST a minimal chat/completions with the
     * requested model id and report the model field the upstream actually
     * returned — a mismatch means the upstream silently served a different
     * model than asked. Sends a real request (a handful of tokens); the panel
     * gates this behind an explicit confirm. Error strings keep the
     * testProvider conventions (HTTP <status> / timed out / request failed)
     * so the panel's existing error translation applies unchanged.
     */
    async testModel(id, modelId) {
      try {
        validateProviderId(id);
      } catch (error) {
        return { ok: false, error: error.message };
      }
      if (typeof modelId !== "string" || modelId.trim() === "") {
        return { ok: false, error: "model must be a non-empty string" };
      }
      const requested = modelId.trim();
      const loaded = load();
      if (!loaded.ok) return { ok: false, error: `the Anyswitch Desktop store is unavailable: ${loaded.reason}` };
      const entry = loaded.store.providers?.[id];
      if (!entry) return { ok: false, error: `Provider ${id} is not managed by Anyswitch` };
      const credential = await readPlaintextCredential(id, entry.credentialFile ?? `${id}.dpapi`);
      if (!credential.ok) return { ok: false, error: credential.error };
      const plaintext = credential.plaintext;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      const startedAt = Date.now();
      try {
        let response;
        try {
          response = await fetchImpl(`${validateBaseURL(entry.baseURL).replace(/\/$/, "")}/chat/completions`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${plaintext.toString("utf8")}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: requested,
              messages: [{ role: "user", content: "ping" }],
              max_tokens: 1,
              stream: false,
            }),
            redirect: "error",
            signal: controller.signal,
          });
        } catch (error) {
          if (error?.name === "AbortError") throw new Error("model test timed out after 30 seconds");
          throw new Error("model test request failed; check the network, proxy, TLS, and API endpoint");
        }
        const latencyMs = Date.now() - startedAt;
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`model test failed with HTTP ${response.status}`);
        }
        const payload = await response.json();
        const returned = typeof payload?.model === "string" && payload.model.trim() !== "" ? payload.model.trim() : null;
        return { ok: true, requested, returned, match: returned === requested, latencyMs };
      } catch (error) {
        return { ok: false, error: error.message };
      } finally {
        clearTimeout(timer);
        plaintext?.fill?.(0);
      }
    },

    /**
     * Add a new provider: validate → discover (manual modelIds as fallback) →
     * buildV2AddEntry → DPAPI credential write → CAS store write. Fail-closed:
     * if the store write fails for a NEW provider, the orphaned credential
     * file is removed (early CLI enroll semantics).
     */
    async addProvider({ id, displayName, baseURLs, apiKey, modelIds }) {
      try {
        validateProviderId(id);
      } catch (error) {
        return { ok: false, error: error.message };
      }
      let parsed;
      try {
        parsed = parseBaseURLs(baseURLs);
      } catch (error) {
        return { ok: false, error: error.message };
      }
      if (typeof apiKey !== "string" || apiKey.length === 0) {
        return { ok: false, error: "apiKey must be a non-empty string" };
      }
      const loaded = load();
      if (!loaded.ok && loaded.reason !== "store-absent") {
        return { ok: false, error: `the Anyswitch Desktop store is unavailable: ${loaded.reason}` };
      }
      const store = loaded.ok ? loaded.store : { version: 2, providers: {} };
      const expectedHash = loaded.ok ? loaded.hash : null;
      if (store.providers?.[id]) return { ok: false, error: `Provider ${id} already exists` };

      const plaintext = Buffer.from(apiKey, "utf8");
      let ciphertext;
      let credentialWritten = false;
      let credentialPath = null;
      try {
        let ids;
        try {
          const discovered = await discoverModels(parsed.baseURL, plaintext);
          ids = discovered.sanitizedIds;
          if (!ids.length) throw new Error("Provider returned no usable model IDs");
        } catch (discoveryError) {
          if (!Array.isArray(modelIds) || modelIds.length === 0) {
            return { ok: false, error: `${discoveryError.message}; provide modelIds to add without discovery` };
          }
          try {
            ids = sanitizeModelIds(modelIds);
          } catch (sanitizeError) {
            return { ok: false, error: sanitizeError.message };
          }
        }

        const entry = buildV2AddEntry({
          displayName: typeof displayName === "string" && displayName.trim() ? displayName.trim() : id,
          baseURL: parsed.baseURL,
          fallbackURLs: parsed.fallbackURLs,
          credentialFile: `${id}.dpapi`,
          modelIds: ids,
        });

        ciphertext = await protect(plaintext, id);
        ensureLayout(paths);
        const resolved = resolveCredentialPath(`${id}.dpapi`, paths);
        if (!resolved.ok) return { ok: false, error: `refusing to write the credential: ${resolved.reason}` };
        credentialPath = resolved.path;
        atomicWriteFile(credentialPath, ciphertext);
        credentialWritten = true;

        const nextStore = structuredClone(store);
        nextStore.providers[id] = entry;
        const written = write(nextStore, { expectedHash });
        if (!written.ok) {
          // Fail-closed cleanup only because this provider is NEW: the freshly
          // written credential is a true orphan and must be removed.
          if (credentialWritten && credentialPath) fsOps.remove(credentialPath);
          credentialWritten = false;
          return { ok: false, error: storeWriteError(written, "store write failed") };
        }
        return { ok: true, id, modelCount: ids.length };
      } catch (error) {
        if (credentialWritten && credentialPath) {
          try {
            fsOps.remove(credentialPath);
          } catch {
            /* best-effort orphan cleanup */
          }
        }
        return { ok: false, error: error.message };
      } finally {
        plaintext.fill(0);
        ciphertext?.fill?.(0);
      }
    },

    /**
     * Rotate an existing provider. baseURLs omitted/empty keeps the existing
     * URL group. Rotation preserves discovered/modelFilter/models.
     * The credential file is rewritten only when a new apiKey is given, and a
     * store-write failure never removes it (the provider already existed).
     */
    async rotateProvider({ id, apiKey, baseURLs }) {
      try {
        validateProviderId(id);
      } catch (error) {
        return { ok: false, error: error.message };
      }
      const loaded = load();
      if (!loaded.ok) return { ok: false, error: `the Anyswitch Desktop store is unavailable: ${loaded.reason}` };
      const existing = loaded.store.providers?.[id];
      if (!existing) return { ok: false, error: `Provider ${id} is not managed by Anyswitch` };

      let baseURL = existing.baseURL;
      let fallbackURLs; // undefined keeps the existing group
      if (typeof baseURLs === "string" && baseURLs.trim()) {
        try {
          const parsed = parseBaseURLs(baseURLs);
          baseURL = parsed.baseURL;
          if (parsed.fallbackURLs !== undefined) fallbackURLs = parsed.fallbackURLs;
        } catch (error) {
          return { ok: false, error: error.message };
        }
      }
      const hasNewKey = typeof apiKey === "string" && apiKey.length > 0;
      if (!hasNewKey && fallbackURLs === undefined && baseURL === existing.baseURL) {
        return { ok: false, error: "nothing to rotate: provide an apiKey and/or baseURLs" };
      }

      const entry = mergeV2RotateEntry({
        existing,
        baseURL,
        ...(fallbackURLs !== undefined ? { fallbackURLs } : {}),
        credentialFile: existing.credentialFile ?? `${id}.dpapi`,
      });

      let plaintext;
      let ciphertext;
      try {
        if (hasNewKey) {
          plaintext = Buffer.from(apiKey, "utf8");
          ciphertext = await protect(plaintext, id);
          ensureLayout(paths);
          const resolved = resolveCredentialPath(entry.credentialFile, paths);
          if (!resolved.ok) return { ok: false, error: `refusing to write the credential: ${resolved.reason}` };
          atomicWriteFile(resolved.path, ciphertext);
        }
        const nextStore = structuredClone(loaded.store);
        nextStore.providers[id] = entry;
        const written = write(nextStore, { expectedHash: loaded.hash });
        if (!written.ok) return { ok: false, error: storeWriteError(written, "store write failed") };
        return { ok: true, id };
      } catch (error) {
        return { ok: false, error: error.message };
      } finally {
        plaintext?.fill?.(0);
        ciphertext?.fill?.(0);
      }
    },

    /**
     * Re-discover models for one or all providers. A single provider's failure
     * never interrupts the batch.
     * The store is written only when something actually changed.
     */
    async refreshProviders(id, { batch = false } = {}) {
      const loaded = load();
      if (!loaded.ok) return { ok: false, error: `the Anyswitch Desktop store could not be loaded: ${loaded.reason}` };
      const store = loaded.store;
      const allProviderIds = Object.keys(store.providers ?? {});
      let targets;
      if (id) {
        try {
          validateProviderId(id);
        } catch (error) {
          return { ok: false, error: error.message };
        }
        if (!allProviderIds.includes(id)) {
          return { ok: false, error: `Provider ${id} is not present in the Anyswitch Desktop store` };
        }
        targets = [id];
      } else {
        targets = allProviderIds;
      }

      const discoveries = [];
      for (const providerId of targets) {
        const entry = store.providers[providerId];
        if ((!id || batch) && entry.disabled) continue;
        try {
          const credential = await readPlaintextCredential(providerId, entry.credentialFile ?? `${providerId}.dpapi`);
          if (!credential.ok) throw new Error(credential.error);
          const plaintext = credential.plaintext;
          try {
            const discovered = await discoverModels(entry.baseURL, plaintext);
            discoveries.push({
              providerId,
              rawIds: discovered.rawIds,
              sanitizedIds: discovered.sanitizedIds,
              rawModels: discovered.rawModels,
            });
          } finally {
            plaintext?.fill?.(0);
          }
        } catch (error) {
          discoveries.push({ providerId, error: error.message });
        }
      }

      const plan = planStoreRefresh({ store, discoveries });
      const storeChanged = JSON.stringify(plan.store) !== JSON.stringify(store);
      if (storeChanged) {
        const written = write(plan.store, { expectedHash: loaded.hash });
        if (!written.ok) {
          return { ok: false, error: storeWriteError(written, "store write failed"), reports: plan.reports };
        }
      }
      return {
        ok: true,
        reports: plan.reports,
        anyFailed: plan.reports.some((report) => report.status === "failed"),
      };
    },

    /**
     * Save the user-curated model allow-list. Uses the discovered cache only
     * (no network discovery); an empty cache means "refresh first". An
     * unchanged effective selection is a no-op with no store write.
     */
    async saveFilter({ id, modelFilter }) {
      try {
        validateProviderId(id);
      } catch (error) {
        return { ok: false, error: error.message };
      }
      if (!Array.isArray(modelFilter)) return { ok: false, error: "modelFilter must be an array of model IDs" };
      const loaded = load();
      if (!loaded.ok) return { ok: false, error: `the Anyswitch Desktop store is unavailable: ${loaded.reason}` };
      const entry = loaded.store.providers?.[id];
      if (!entry) return { ok: false, error: `Provider ${id} is not managed by Anyswitch` };

      const nextEntry = structuredClone(entry);
      const nextFilter = [...new Set(modelFilter.filter(isModelId))];
      const check = validateFilterSave({ discovered: nextEntry.discovered, modelFilter: nextFilter });
      if (!check.ok) {
        return {
          ok: false,
          error: check.reason === "no-discovered"
            ? `no discovered models for ${id}; run refresh first`
            : `the filter enables no discovered model for ${id}`,
        };
      }

      const before = materializeModels({
        discovered: nextEntry.discovered,
        modelFilter: nextEntry.modelFilter,
      });
      const after = materializeModels({
        discovered: nextEntry.discovered,
        modelFilter: nextFilter,
      });
      if (!effectiveSetChanged({ before: before.effective, after: after.effective })) {
        return { ok: true, noop: true, effective: after.effective };
      }

      nextEntry.modelFilter = nextFilter;
      nextEntry.models = after.storeModels;
      const nextStore = structuredClone(loaded.store);
      nextStore.providers[id] = nextEntry;
      const written = write(nextStore, { expectedHash: loaded.hash });
      if (!written.ok) return { ok: false, error: storeWriteError(written, "store write failed") };
      return { ok: true, effective: after.effective };
    },

    /**
     * Manually add model ids the upstream /models listing failed to report.
     * planAddModels does the pure work (duplicate rejection,
     * manual:true tagging so refresh never prunes them); this wrapper loads,
     * CAS-writes, and reports. Failures carry { ok:false, reason } so the
     * route can map them to messages; a lost CAS race is reason
     * "cas-conflict".
     */
    async addModels(providerId, modelIds) {
      const loaded = load();
      if (!loaded.ok) return { ok: false, reason: "store-unavailable", error: `the Anyswitch Desktop store is unavailable: ${loaded.reason}` };
      const entry = loaded.store.providers?.[providerId];
      if (!entry) return { ok: false, reason: "unknown-provider" };

      const plan = planAddModels(entry, modelIds);
      if (!plan.ok) return plan;

      const nextStore = structuredClone(loaded.store);
      nextStore.providers[providerId] = plan.nextEntry;
      const written = write(nextStore, { expectedHash: loaded.hash });
      if (!written.ok) return { ok: false, reason: storeWriteError(written, "store write failed") };
      return { ok: true, added: plan.added, models: Object.keys(plan.nextEntry.models) };
    },

    /**
     * Remove model ids (manual backfills and probe-discovered alike).
     * planRemoveModels does the pure work (wholesale
     * model-not-found rejection); this wrapper loads, CAS-writes, and
     * reports. Failures carry { ok:false, reason } so the route can map
     * them to messages; a lost CAS race is reason "cas-conflict".
     */
    async removeModels(providerId, modelIds) {
      const loaded = load();
      if (!loaded.ok) return { ok: false, reason: "store-unavailable", error: `the Anyswitch Desktop store is unavailable: ${loaded.reason}` };
      const entry = loaded.store.providers?.[providerId];
      if (!entry) return { ok: false, reason: "unknown-provider" };

      const plan = planRemoveModels(entry, modelIds);
      if (!plan.ok) return plan;

      const nextStore = structuredClone(loaded.store);
      nextStore.providers[providerId] = plan.nextEntry;
      const written = write(nextStore, { expectedHash: loaded.hash });
      if (!written.ok) return { ok: false, reason: storeWriteError(written, "store write failed") };
      return { ok: true, removed: plan.removed, models: Object.keys(plan.nextEntry.models) };
    },

    /**
     * Create a provider pool (号池). Pure membership bookkeeping —
     * no credential, no network: validate the id against the shared provider
     * id rules, require 2-5 existing un-pooled providers, then CAS-write the
     * top-level `pools` map.
     */
    async createPool({ poolId, displayName, members }) {
      try {
        validateProviderId(poolId);
      } catch (error) {
        return { ok: false, error: `pool id: ${error.message}` };
      }
      if (typeof displayName !== "string" || displayName.trim().length === 0) {
        return { ok: false, error: "pool displayName must be a non-empty string" };
      }
      if (!Array.isArray(members) || members.some((m) => typeof m !== "string" || m.length === 0)) {
        return { ok: false, error: "pool members must be an array of provider ids" };
      }
      if (members.length < 2 || members.length > 5) {
        return { ok: false, error: `一个号池最多联立 5 个渠道（至少 2 个）；当前 ${members.length} 个` };
      }
      if (new Set(members).size !== members.length) {
        return { ok: false, error: "pool members contain duplicates" };
      }
      const loaded = load();
      if (!loaded.ok) return { ok: false, error: `the Anyswitch Desktop store is unavailable: ${loaded.reason}` };
      const providers = loaded.store.providers ?? {};
      const memberIdSet = new Set(members);
      // A pool may reuse the id of one of its own members; colliding with a
      // non-member provider (even only by case) is an error.
      if (Object.hasOwn(providers, poolId) && !memberIdSet.has(poolId)) {
        return { ok: false, error: `pool id "${poolId}" collides with an existing provider id` };
      }
      for (const id of Object.keys(providers)) {
        if (id.toLowerCase() === poolId.toLowerCase() && id !== poolId && !memberIdSet.has(id)) {
          return { ok: false, error: `pool id "${poolId}" differs only by case from provider "${id}"` };
        }
      }
      const pools = loaded.store.pools ?? {};
      if (Object.hasOwn(pools, poolId)) {
        return { ok: false, error: `pool "${poolId}" already exists` };
      }
      for (const memberId of members) {
        if (!Object.hasOwn(providers, memberId)) {
          return { ok: false, error: `Provider ${memberId} is not managed by Anyswitch` };
        }
      }
      for (const [otherPoolId, pool] of Object.entries(pools)) {
        for (const memberId of members) {
          if (Array.isArray(pool?.members) && pool.members.includes(memberId)) {
            return { ok: false, error: `Provider ${memberId} already belongs to pool "${otherPoolId}"` };
          }
        }
      }
      const nextStore = structuredClone(loaded.store);
      nextStore.pools = { ...pools, [poolId]: { displayName: displayName.trim(), members: [...members] } };
      // 入池迁移（同一笔 CAS 写入）：链上仍指成员渠道的节点改指本池——成员在
      // 渠道清单面被吸收的语义对链同样成立，否则链直连成员、绕过池扇出。
      const migratedChains = migrateChainNodesToPool(nextStore, poolId, members);
      const written = write(nextStore, { expectedHash: loaded.hash });
      if (!written.ok) return { ok: false, error: storeWriteError(written, "store write failed") };
      return { ok: true, poolId, migratedChains };
    },

    /**
     * Replace a pool's member list wholesale — "add to existing pool" and
     * "reorder members" share this entry point; `members` is the full ordered
     * replacement. Same validation as createPool with one difference: members
     * already in THIS pool are allowed (other pools still reject). The
     * displayName is untouched; a lost CAS race reports error "cas-conflict".
     */
    async updatePoolMembers({ poolId, members }) {
      const loaded = load();
      if (!loaded.ok) return { ok: false, error: `the Anyswitch Desktop store is unavailable: ${loaded.reason}` };
      const pools = loaded.store.pools ?? {};
      const pool = pools[poolId];
      if (!pool) return { ok: false, error: `pool "${poolId}" does not exist` };
      if (!Array.isArray(members) || members.some((m) => typeof m !== "string" || m.length === 0)) {
        return { ok: false, error: "pool members must be an array of provider ids" };
      }
      if (members.length < 2 || members.length > 5) {
        return { ok: false, error: `一个号池最多联立 5 个渠道（至少 2 个）；当前 ${members.length} 个` };
      }
      if (new Set(members).size !== members.length) {
        return { ok: false, error: "pool members contain duplicates" };
      }
      const providers = loaded.store.providers ?? {};
      for (const memberId of members) {
        if (!Object.hasOwn(providers, memberId)) {
          return { ok: false, error: `Provider ${memberId} is not managed by Anyswitch` };
        }
      }
      for (const [otherPoolId, otherPool] of Object.entries(pools)) {
        if (otherPoolId === poolId) continue;
        for (const memberId of members) {
          if (Array.isArray(otherPool?.members) && otherPool.members.includes(memberId)) {
            return { ok: false, error: `Provider ${memberId} already belongs to pool "${otherPoolId}"` };
          }
        }
      }
      const nextStore = structuredClone(loaded.store);
      nextStore.pools[poolId].members = [...members];
      // 入池迁移同口径：终选成员的直接引用一并并到池（新加入如此，迁移上线前
      // 遗留的成员引用也顺势自愈）；移出成员不反向改（独立可解析，语义仍成立）。
      const migratedChains = migrateChainNodesToPool(nextStore, poolId, members);
      const written = write(nextStore, { expectedHash: loaded.hash });
      if (!written.ok) return { ok: false, error: storeWriteError(written, "store write failed") };
      return { ok: true, poolId, migratedChains };
    },

    /**
     * Dissolve a pool: drop the pools entry only; member providers and their
     * credentials are untouched (they return to independent-provider state).
     */
    async deletePool(poolId) {
      try {
        validateProviderId(poolId);
      } catch (error) {
        return { ok: false, error: `pool id: ${error.message}` };
      }
      const loaded = load();
      if (!loaded.ok) return { ok: false, error: `the Anyswitch Desktop store is unavailable: ${loaded.reason}` };
      const pools = loaded.store.pools ?? {};
      if (!Object.hasOwn(pools, poolId)) {
        return { ok: false, error: `pool "${poolId}" does not exist` };
      }
      const nextStore = structuredClone(loaded.store);
      delete nextStore.pools[poolId];
      if (Object.keys(nextStore.pools).length === 0) delete nextStore.pools;
      // 解散除节点：链上指名本池的节点一律剪掉，不留悬空、也不静默改义——池 id
      // 恰与某成员 id 同名时（成员仍存活可解析），旧逻辑会让该节点原地改指这条
      // 单渠道（池扇出悄悄变成单跳）；按用户定稿改为直接移除，用户想留哪条渠道
      // 由重配链显式表达。
      const prunedChains = pruneRouteChainNodes(
        nextStore,
        (nodeId) => nodeId === poolId || !chainNodeExists(nextStore, nodeId),
      );
      const written = write(nextStore, { expectedHash: loaded.hash });
      if (!written.ok) return { ok: false, error: storeWriteError(written, "store write failed") };
      return { ok: true, poolId, prunedChains };
    },

    // Rename, rule and member order are committed together. Keep an existing
    // mapping's enabled state, including disabled mappings created by import.
    async saveModelMapping(name, chain, previousName, rule = "fallback", expectedHash) {
      if (!MAPPING_RULES.includes(rule)) return { ok: false, error: "未知的映射规则" };
      if (typeof name !== "string" || !MAPPING_ID.test(name)) {
        return { ok: false, error: "映射模型名必须以字母开头，只能使用字母、数字与 . _ -" };
      }
      if (name.length > MAPPING_NAME_MAX) {
        return { ok: false, error: `映射模型名最多 ${MAPPING_NAME_MAX} 个字符` };
      }
      // 保留旧客户端入口与端点 ID，比较时忽略大小写。
      if (RESERVED_MAPPING_NAMES.has(name.toLowerCase())) {
        return { ok: false, error: `"${name}" 是保留名（auto 与端点 ID），映射模型不能用` };
      }
      if (previousName !== undefined && (typeof previousName !== "string" || previousName.length === 0)) {
        return { ok: false, error: "previousName must be a non-empty string when present" };
      }
      const renaming = typeof previousName === "string" && previousName !== name;
      if (!Array.isArray(chain) || chain.length === 0) {
        return { ok: false, error: "route chain must be a non-empty array of { node, model } entries" };
      }
      if (chain.length > MAX_CHAIN_NODES) {
        return { ok: false, error: `一个映射最多 ${MAX_CHAIN_NODES} 个节点；当前 ${chain.length} 个` };
      }
      const chainError = validateChainEntries(chain);
      if (chainError) return { ok: false, error: chainError };
      const loaded = load();
      if (!loaded.ok) return { ok: false, error: `the Anyswitch Desktop store is unavailable: ${loaded.reason}` };
      // Guard the time spent in the editor as well as the final disk write.
      if (expectedHash !== undefined && expectedHash !== loaded.hash) {
        return { ok: false, error: CAS_CONFLICT };
      }
      const providers = loaded.store.providers ?? {};
      const pools = loaded.store.pools ?? {};
      for (const item of chain) {
        if (!Object.hasOwn(providers, item.node) && !Object.hasOwn(pools, item.node)) {
          return { ok: false, error: `route chain node "${item.node}" is neither a managed provider nor a pool` };
        }
      }
      // 与可见渠道的真实模型同名一律拒：映射模型名就是端点可见的模型 id，撞名会把
      // 该模型的请求劫到这条链上。可见口径与目录下发同源（deriveVisibleChannels：
      // 号池吸收成员、按并集上屏）；精确匹配——线上模型 id 区分大小写，"M1" 不撞
      // "m1"。新建与改名同过这一拦（此处的 name 已是目标名）。
      for (const [channelId, channel] of Object.entries(deriveVisibleChannels(loaded.store))) {
        if (Object.hasOwn(channel?.models ?? {}, name)) {
          const label = channel?.channelName ?? channel?.displayName ?? channelId;
          return { ok: false, error: `"${name}" 已是渠道「${label}」的模型，映射模型不能用` };
        }
      }
      const nextStore = structuredClone(loaded.store);
      const list = Array.isArray(nextStore.modelMappings) ? nextStore.modelMappings : [];
      // 目标位次：同名条目（普通 upsert）或改名来源条目（原位换名，位次不变）。
      let target = list.findIndex((mapping) => mapping?.name === name);
      if (renaming) {
        const source = list.findIndex((mapping) => mapping?.name === previousName);
        if (source === -1) {
          return { ok: false, error: `映射模型 "${previousName}" 不存在` };
        }
        if (target >= 0) {
          return { ok: false, error: `映射模型名 "${name}" 已被占用` };
        }
        target = source;
      }
      // 仅大小写不同的名字一律视为占用（schema 的 case-dup 校验同口径）：新建或改名
      // 撞上都拦在写盘前，免得 writeStore 的整体校验以英文报错拒绝整次写入。精确
      // 同名不算冲突——upsert 是合法替换，改名的精确撞名已在上面单独拦过。
      const clash = list.findIndex((mapping) => {
        if (!mapping || typeof mapping.name !== "string") return false;
        if (mapping.name === name) return false;
        if (renaming && mapping.name === previousName) return false;
        return mapping.name.toLowerCase() === name.toLowerCase();
      });
      if (clash >= 0) {
        return { ok: false, error: `映射模型名 "${name}" 与已有的 "${list[clash].name}" 仅大小写不同` };
      }
      const prevEnabled = target >= 0 ? list[target].enabled : undefined;
      const entry = {
        name,
        rule,
        chain: chain.map((item) => ({ node: item.node, model: item.model })),
        ...(typeof prevEnabled === "boolean" ? { enabled: prevEnabled } : {}),
      };
      if (target >= 0) list[target] = entry;
      else list.push(entry);
      nextStore.modelMappings = list;
      const written = write(nextStore, { expectedHash: loaded.hash });
      if (!written.ok) return { ok: false, error: storeWriteError(written, "store write failed") };
      return { ok: true, name };
    },

    /**
     * Flip a model mapping's enabled switch. Off keeps the chain config but
     * stops exposing and serving the model everywhere (resolveModelMapping
     * short-circuits, the Anyswitch channel drops it from the synced agent
     * configs, and the catalogs no longer list it).
     */
    async setModelMappingEnabled(name, enabled) {
      if (typeof name !== "string" || name.length === 0) {
        return { ok: false, error: "name must be a non-empty string" };
      }
      if (typeof enabled !== "boolean") {
        return { ok: false, error: "enabled must be a boolean" };
      }
      const loaded = load();
      if (!loaded.ok) return { ok: false, error: `the Anyswitch Desktop store is unavailable: ${loaded.reason}` };
      const list = Array.isArray(loaded.store.modelMappings) ? loaded.store.modelMappings : [];
      const index = list.findIndex((mapping) => mapping?.name === name);
      if (index === -1) {
        return { ok: false, error: `model mapping "${name}" does not exist` };
      }
      const nextStore = structuredClone(loaded.store);
      nextStore.modelMappings[index] = { ...nextStore.modelMappings[index], enabled };
      const written = write(nextStore, { expectedHash: loaded.hash });
      if (!written.ok) return { ok: false, error: storeWriteError(written, "store write failed") };
      return { ok: true, name, enabled };
    },

    /**
     * Remove a model mapping: drop the modelMappings entry only; providers
     * and pools are untouched. No journal — there is no credential or other
     * irreversible step involved. Requests for the name start failing with
     * the ordinary "not registered" answer (the delete dialog says so).
     */
    async deleteModelMapping(name) {
      if (typeof name !== "string" || name.length === 0) {
        return { ok: false, error: "name must be a non-empty string" };
      }
      const loaded = load();
      if (!loaded.ok) return { ok: false, error: `the Anyswitch Desktop store is unavailable: ${loaded.reason}` };
      const list = Array.isArray(loaded.store.modelMappings) ? loaded.store.modelMappings : [];
      if (!list.some((mapping) => mapping?.name === name)) {
        return { ok: false, error: `model mapping "${name}" does not exist` };
      }
      const nextStore = structuredClone(loaded.store);
      nextStore.modelMappings = nextStore.modelMappings.filter((mapping) => mapping?.name !== name);
      if (nextStore.modelMappings.length === 0) delete nextStore.modelMappings;
      const written = write(nextStore, { expectedHash: loaded.hash });
      if (!written.ok) return { ok: false, error: storeWriteError(written, "store write failed") };
      return { ok: true, name };
    },

    /**
     * Rename a provider: update displayName only. The provider id is the wire
     * identity (relay routing, endpoint configs) and never changes here, so
     * this is pure metadata bookkeeping with the standard CAS write.
     */
    async renameProvider(id, displayName) {
      if (typeof displayName !== "string" || displayName.trim().length === 0) {
        return { ok: false, error: "displayName must be a non-empty string" };
      }
      const loaded = load();
      if (!loaded.ok) return { ok: false, error: `the Anyswitch Desktop store is unavailable: ${loaded.reason}` };
      const entry = loaded.store.providers?.[id];
      if (!entry) return { ok: false, error: `Provider ${id} is not managed by Anyswitch` };
      const nextStore = structuredClone(loaded.store);
      nextStore.providers[id] = { ...entry, displayName: displayName.trim() };
      const written = write(nextStore, { expectedHash: loaded.hash });
      if (!written.ok) return { ok: false, error: storeWriteError(written, "store write failed") };
      return { ok: true, id, displayName: displayName.trim() };
    },

    /**
     * Rename a pool: update displayName only (members untouched; the pool id
     * is reserved as a wire id and never changes here).
     */
    async renamePool(poolId, displayName) {
      if (typeof displayName !== "string" || displayName.trim().length === 0) {
        return { ok: false, error: "displayName must be a non-empty string" };
      }
      const loaded = load();
      if (!loaded.ok) return { ok: false, error: `the Anyswitch Desktop store is unavailable: ${loaded.reason}` };
      const pool = loaded.store.pools?.[poolId];
      if (!pool) return { ok: false, error: `pool "${poolId}" does not exist` };
      const nextStore = structuredClone(loaded.store);
      nextStore.pools = { ...nextStore.pools, [poolId]: { ...pool, displayName: displayName.trim() } };
      const written = write(nextStore, { expectedHash: loaded.hash });
      if (!written.ok) return { ok: false, error: storeWriteError(written, "store write failed") };
      return { ok: true, poolId, displayName: displayName.trim() };
    },

    /**
     * Reorder providers: 渠道顺序就是 providers map 的 JSON 插入序，排序通过
     * 同 key 同值重建对象实现，不引入 order 字段。order 必须是现有 provider
     * id 的排列（同集合、无重复、无缺失）；每个号池的 members 在 order 中
     * 必须连续成块——前端把池作为一个合并行拖拽已保证，这里是后端兜底。
     */
    async reorderProviders(order) {
      if (!Array.isArray(order) || order.some((id) => typeof id !== "string" || id.length === 0)) {
        return { ok: false, error: "order must be an array of provider ids" };
      }
      const loaded = load();
      if (!loaded.ok) return { ok: false, error: `the Anyswitch Desktop store is unavailable: ${loaded.reason}` };
      const providers = loaded.store.providers ?? {};
      if (order.length !== Object.keys(providers).length || new Set(order).size !== order.length) {
        return { ok: false, error: "order must be a permutation of the existing provider ids" };
      }
      for (const id of order) {
        if (!Object.hasOwn(providers, id)) {
          return { ok: false, error: `Provider ${id} is not managed by Anyswitch` };
        }
      }
      const position = new Map(order.map((id, index) => [id, index]));
      for (const [poolId, pool] of Object.entries(loaded.store.pools ?? {})) {
        const members = Array.isArray(pool?.members) ? pool.members : [];
        if (members.length === 0) continue;
        const positions = members.map((id) => position.get(id)).sort((a, b) => a - b);
        if (positions[positions.length - 1] - positions[0] !== members.length - 1) {
          return { ok: false, error: `pool "${poolId}" members must stay contiguous in the channel order` };
        }
      }
      const nextStore = structuredClone(loaded.store);
      const reordered = {};
      for (const id of order) reordered[id] = nextStore.providers[id];
      nextStore.providers = reordered;
      const written = write(nextStore, { expectedHash: loaded.hash });
      if (!written.ok) return { ok: false, error: storeWriteError(written, "store write failed") };
      return { ok: true, order: [...order] };
    },

    /**
     * Delete a provider with the journal-driven forward-only transaction.
     * A pooled provider is detached from its pool first (detachFromPool —
     * its own CAS write, dissolving the pool when it drops below 2 members),
     * then the transaction runs ungated. Route-chain entries left pointing at
     * a dead node (the provider, or a pool dissolved by the detach) are
     * pruned in the same write and reported back as prunedChains, so the
     * caller can say which mappings were adjusted. Business failures (store
     * unavailable, unmanaged provider, unsafe credential path) come back as
     * { ok:false, error }; the credential is retained in every failure path.
     */
    async deleteProvider(id) {
      try {
        const detach = await detachFromPool(id);
        if (!detach.ok) return detach;
        const result = await deleteProviderOnce(id);
        // The later write has the final size when both steps touch a mapping.
        const merged = new Map();
        for (const item of [...detach.prunedChains, ...(result.prunedChains ?? [])]) {
          merged.set(item.mapping, item);
        }
        return { ok: true, ...result, prunedChains: [...merged.values()] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // The journal-driven transaction surfaces the same recognizable conflict
        // string as every other CAS write; the credential was retained either way.
        return { ok: false, error: isCasReason(message) ? CAS_CONFLICT : message };
      }
    },

    /** Exposed for getState/tests: resume pending journal deletions. */
    resumeDeletions,
  };
}
