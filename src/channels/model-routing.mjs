// A public model selects an ordered list of (source, model) pairs. A pool
// occupies one slot irrespective of how many accounts it expands into.
import { chainNodeKey, expandChainNode, uniqueMemberId } from "./chain-routing.mjs";

export function activeMappings(store) {
  return (Array.isArray(store?.modelMappings) ? store.modelMappings : []).filter(
    (m) => m?.enabled !== false && typeof m?.name === "string" && m.name && m.name !== "auto"
      && Array.isArray(m.chain) && m.chain[0]?.node,
  );
}

export function resolveModelMapping(store, model) {
  if (typeof model !== "string") return null;
  const bare = model.startsWith("anthropic/") ? model.slice("anthropic/".length) : model;
  if (!bare || bare.includes("/")) return null;
  return activeMappings(store).find((m) => m.name === bare) ?? null;
}

export function mappingProviders(store, mapping) {
  return mapping.chain.flatMap((entry) => {
    const node = expandChainNode(store, entry);
    if (!node) return [];
    return node.kind === "pool" ? node.memberIds : [node.providerId];
  });
}

// Run only after checking the catalog generation. The fallback planner
// consumes its retry window even when a probe ultimately fails.
export function planMapping({ store, mapping, sessionKey, chainState, balancer, poolRouting, attempt }) {
  const { name } = mapping;
  // Exclude unavailable nodes before applying session affinity or fallback backoff.
  const chain = mapping.chain.map((entry) => ({ ...entry, expanded: expandChainNode(store, entry) }))
    .filter((entry) => entry.expanded);
  const balance = mapping.rule === "balance";
  // The load balancer already scopes affinities by session and pool. Use the
  // mapping ID in that slot and the pair key for load, quality and failures.
  const ordered = balance
    ? balancer.order(name, "", chain.map((entry) => ({
        ...entry, memberId: chainNodeKey(entry.node, entry.model),
      })), sessionKey)
    : chainState.plan(store, name, chain, Date.now());
  const members = [];
  const records = new Map();
  let trackLoad = balance;
  for (const entry of ordered) {
    const { node, model, expanded } = entry;
    const key = chainNodeKey(node, model);
    const pool = expanded.kind === "pool";
    const candidates = (pool ? expanded.memberIds : [node]).map((memberId) => ({
      memberId, provider: store.providers[memberId],
    }));
    if (!candidates.length) continue;
    const routing = pool ? poolRouting(node, model, candidates, sessionKey) : null;
    if (routing?.useLb) trackLoad = true;
    const group = { remaining: candidates.length, counted: false };
    for (const { memberId: id, provider } of routing?.ordered ?? candidates) {
      const memberId = uniqueMemberId(records, pool ? node + "/" + id : id, model);
      records.set(memberId, { node, model, key, id, routing, group, failed: false });
      members.push({
        memberId, nodeId: node, providerId: node, model,
        memberNoun: pool ? "pool member" : "mapping node",
        call: (options = {}) => attempt(id, provider, model, options),
      });
    }
  }

  const track = (memberId, action) => {
    const record = records.get(memberId);
    if (!record) return;
    if (balance) balancer[action](record.key);
    record.routing?.[action]?.(record.id);
  };
  return {
    mappingName: name,
    members,
    attributeOf(memberId) {
      const r = records.get(memberId);
      return r ? { providerId: r.node, model: r.model, chainKey: name } : null;
    },
    beginMember: trackLoad ? (id) => track(id, "begin") : undefined,
    endMember: trackLoad ? (id) => track(id, "end") : undefined,
    noteSuccess(memberId, ttftMs) {
      const r = records.get(memberId);
      if (!r) {
        // A node-only completion has no account metadata. Only a unique
        // binding can be attributed without guessing which model answered.
        const matches = chain.filter((entry) => entry.node === memberId);
        if (!balance && matches.length === 1) chainState.noteSuccess(name, memberId, matches[0].model, Date.now());
        return;
      }
      r.routing?.noteSuccess(r.id, ttftMs);
      if (balance) balancer.noteSuccess(name, "", r.key, ttftMs, sessionKey);
      else chainState.noteSuccess(name, r.node, r.model, Date.now());
    },
    noteFailure(memberId) {
      const r = records.get(memberId);
      if (!r || r.failed) return;
      r.failed = true;
      r.routing?.noteFailure(r.id);
      // A later account may still answer for the very same mapping node.
      if (balance && --r.group.remaining > 0) return;
      // Preserve fallback's one request-level failure per node. A successful
      // retry inside the pool resets that count as before.
      if (r.group.counted) return;
      r.group.counted = true;
      if (balance) balancer.noteFailure(name, "", r.key, sessionKey);
      else chainState.noteFailure(name, r.node, r.model);
    },
  };
}
