import { relayDataRoot } from "../../relay/relay-settings.mjs";
import { parseConfig, check, object, safeKey } from "./formats.mjs";
import { endpoints, nativeSpec, isActive, isClientManaged, project, normalize, summary, validateName } from "./adapters.mjs";
import { loadLibrary, fingerprint, readText, open, seal, systemCodec, saveDefinition, commit } from "./library.mjs";
import { probe } from "./probe.mjs";

const own = (obj, k) => Object.hasOwn(obj, k) ? obj[k] : undefined;
const lookup = (db, id) => {
  const s = db.servers.find(row => row.id === id);
  check(s, "找不到服务器，请刷新");
  return s;
};
const keyFor = (server, ep) => server.links[ep]?.key ?? server.name;
const signature = (id, key) => id + "\0" + key;

// All paths and identities come from local discovery. No caller-supplied paths.
function scan(base, visible) {
  const result = new Map();
  for (const ep of endpoints(base, visible)) {
    result.set(ep.id, ep);
    if (!ep.ready) { ep.error = "未找到已初始化的配置目录"; continue; }
    try {
      ep.docs = ep.files.map(path => {
        const text = readText(path);
        return { path, text, next: text, doc: parseConfig(ep.id, text ?? "") };
      });
    } catch {
      ep.error = "配置读取失败，请检查文件格式或权限";
    }
  }
  return result;
}

function entry(ep, key) {
  const copies = ep.docs.flatMap(f => {
    const raw = own(f.doc.entries, key);
    return raw === undefined ? [] : [{ path: f.path, raw }];
  });
  if (!copies.length) return null;
  const raw = copies[0].raw;
  const hash = fingerprint(copies);
  try {
    validateName(key);
    const spec = nativeSpec(ep.id, raw);
    const digest = fingerprint(spec);
    check(copies.every(row => fingerprint(nativeSpec(ep.id, row.raw)) === digest &&
      isActive(row.raw) === isActive(raw)), "多个配置中的同名服务器设置不同");
    check(ep.id !== "opencode" || copies.length === 1, "JSON 和 JSONC 中存在同名条目");
    return { hash, spec, digest, info: summary(spec), active: isActive(raw), copies };
  } catch (error) {
    return { hash, error: error.mcp ? error.message : "不支持此条目", copies };
  }
}

function state(source, agents) {
  const local = [], owned = new Set(), failures = [];
  const servers = source.db.servers.map(s => {
    const links = {};
    for (const [id, link] of Object.entries(s.links)) {
      owned.add(signature(id, link.key));
      const ep = agents.get(id);
      const current = ep?.ready && !ep.error ? entry(ep, link.key) : null;
      const error = !ep ? "Agent 不可用" : ep.error ?? current?.error;
      const conflict = !error && (current?.hash ?? null) !== link.hash;
      links[id] = { key: link.key, enabled: link.enabled, error, conflict,
        hash: current?.hash ?? null, info: current?.info, active: current?.active ?? false };
    }
    return { id: s.id, name: s.name, description: s.description, tags: s.tags, enabled: s.enabled, info: s.info, links };
  });
  for (const ep of agents.values()) {
    if (!ep.ready) continue;
    if (ep.error) { failures.push({ agent: ep.id, error: ep.error }); continue; }
    const names = new Set(ep.docs.flatMap(f => Object.keys(f.doc.entries)));
    ep.clientManaged = [];
    for (const name of names) {
      if (ep.docs.some(f => isClientManaged(ep.id, own(f.doc.entries, name)))) {
        ep.clientManaged.push(name);
        continue;
      }
      if (owned.has(signature(ep.id, name))) continue;
      const cur = entry(ep, name);
      if (cur.error) { failures.push({ agent: ep.id, name, error: cur.error }); continue; }
      const match = source.db.servers.find(s => s.name === name);
      local.push({ agent: ep.id, name, info: cur.info, hash: cur.hash, active: cur.active, digest: cur.digest,
        match: !match ? "new" : match.digest === cur.digest ? "same" : "different" });
    }
  }
  return {
    servers, local, failures, revision: source.revision,
    endpoints: [...agents.values()].map(({ id, label, path, ready, error, clientManaged }) =>
      ({ id, label, path, ready, error, clientManaged })),
  };
}

// Report changed field names only. Two URLs or tokens can differ even when
// their redacted summaries are identical.
function difference(previous, live, link, enabled) {
  if (!live) return ["本机条目已移除"];
  if (link?.hash === null) return ["本机新增同名条目"];
  const names = {
    type: "传输方式", url: "服务地址", command: "启动命令", args: "参数", cwd: "工作目录",
    headers: "请求头", env: "环境变量", env_vars: "环境变量引用", env_http_headers: "请求头引用",
    bearer_token_env_var: "令牌引用",
  };
  const changed = Object.entries(names).filter(([key]) =>
    fingerprint(previous[key] ?? null) !== fingerprint(live.spec[key] ?? null)).map(([, label]) => label);
  if (link && live.active !== (enabled && link.enabled)) changed.push("启停状态");
  if (!link && fingerprint(previous.overrides ?? {}) !== fingerprint(live.spec.overrides ?? {})) changed.push("客户端扩展项");
  return changed.length ? changed : ["客户端扩展项或配置位置"];
}

function target(agents, id) {
  const ep = agents.get(id);
  check(ep && !ep.error, ep?.error ?? "目标 Agent 不可用");
  return ep;
}

async function take(db, agents, selections, codec) {
  check(Array.isArray(selections) && selections.length);
  let last;
  for (const item of selections) {
    const ep = target(agents, item.agent);
    const key = validateName(item.name);
    const live = entry(ep, key);
    check(live && live.hash === item.hash && !live.error, "本机条目已更改，请刷新");
    check(!db.servers.some(s => s.links[ep.id]?.key === key), "此条目已被其他服务器托管");
    const name = validateName(item.alias || key);
    const server = db.servers.find(s => s.name === name) ?? await saveDefinition(db, { name, spec: live.spec }, codec);
    check(server.digest === live.digest && !server.links[ep.id] && server.enabled,
      "同名服务器配置或启用状态不同，请指定其他库内名称");
    server.links[ep.id] = { key, enabled: live.active, hash: live.hash };
    last = server.id;
  }
  return last;
}

function updateFile(ep, file, name, value) {
  if (value === null && !Object.hasOwn(file.doc.entries, name)) return;
  file.next = file.doc.write(name, value);
  file.doc = parseConfig(ep.id, file.next);
}

function checkUnique(ep, server, db, name) {
  const norm = ep.id === "pi" ? k => k.replaceAll("-", "_") : k => k;
  const clash = db.servers.some(s => s !== server && s.links[ep.id] && norm(s.links[ep.id].key) === norm(name));
  check(!clash, "该名称已由另一条服务器配置管理");
  if (ep.id === "pi") {
    check(!ep.docs.some(f => Object.keys(f.doc.entries).some(k => k !== name && norm(k) === norm(name))),
      "Pi 将连字符和下划线视为同名，请更换名称");
  }
}

// Bind the confirmation to the exact set of agents and configuration locations reviewed.
// Planning never changes a document or adopts a local entry, even if its definition matches.
function planAll(db, agents, server, spec, enabled) {
  check(server.enabled && typeof enabled === "boolean", "请先恢复服务器");
  const targets = [], skipped = [];
  for (const ep of agents.values()) {
    const link = server.links[ep.id];
    const name = keyFor(server, ep.id);
    try {
      check(!ep.error, ep.error);
      checkUnique(ep, server, db, name);
      const live = entry(ep, name);
      check(!live?.error, live?.error);
      check(link || !live, "保留本地同名配置");
      check((live?.hash ?? null) === (link?.hash ?? null), "本地配置已变化");
      check(Boolean(link?.enabled) !== enabled, enabled ? "已部署" : "未部署");
      if (enabled) project(ep.id, name, spec, live?.copies[0].raw);
      targets.push(ep.id);
    } catch (error) {
      if (!error.mcp) throw error;
      skipped.push({ agent: ep.id, reason: error.message });
    }
  }
  for (const id of Object.keys(server.links)) {
    if (!agents.has(id)) skipped.push({ agent: id, reason: "Agent 不可用" });
  }
  const token = fingerprint([server.id, enabled, targets.map(id => [id, agents.get(id).files])]);
  return { targets, skipped, token };
}

async function applyLink({ ep, db, server, spec, previous, enabled, codec, force }) {
  const id = ep.id;
  const name = keyFor(server, id);
  const link = server.links[id] ?? { key: name, hash: null };
  const live = entry(ep, name);
  checkUnique(ep, server, db, name);
  check(!live?.error, live?.error);
  const currentHash = live?.hash ?? null;
  if (force) check(force.hash === currentHash, "本机配置再次发生变化，请刷新");
  else check(currentHash === link.hash, ep.label + " 已有同名或外部修改的配置，请先处理差异");
  const active = server.enabled && enabled;
  if (!active) {
    if (live) {
      if (enabled || link.enabled) {
        link.stash = await seal(live.copies.map(c => c.raw), server.id + "." + id, codec);
        link.extensionKeys = Object.keys(previous?.overrides?.[id] ?? {});
      }
      link.locations = live.copies.map(c => fingerprint(c.path));
      for (const f of ep.docs) updateFile(ep, f, name, null);
    }
  } else {
    const stash = link.stash ? await open(link.stash, server.id + "." + id, codec) : [];
    let files = ep.docs;
    if (id === "opencode") {
      // Preserve a previously adopted JSONC entry in its original file.
      const file = ep.docs.find(f => own(f.doc.entries, name)) ??
        ep.docs.find(f => link.locations?.includes(fingerprint(f.path))) ?? ep.docs[0];
      files = [file];
    }
    for (const f of files) {
      const idx = link.locations?.indexOf(fingerprint(f.path)) ?? -1;
      const old = own(f.doc.entries, name) ?? stash[idx] ?? live?.copies[0].raw ?? stash[0];
      const prior = link.extensionKeys ? Object.fromEntries(link.extensionKeys.map(k => [k, true])) : previous?.overrides?.[id];
      const native = project(id, name, spec, old, prior);
      updateFile(ep, f, name, native);
    }
    delete link.stash;
    delete link.extensionKeys;
    delete link.locations;
  }
  server.links[id] = { ...link, enabled, hash: entry(ep, name)?.hash ?? null };
}

export function createMcpService({ base = process.env, root = relayDataRoot(base),
  isEndpointVisible = () => true, codec = systemCodec, probeFn = probe } = {}) {
  const inspect = () => scan(base, isEndpointVisible);
  const getState = () => state(loadLibrary(root), inspect());

  async function run(action, body, signal) {
    const source = loadLibrary(root);
    const { db } = source;
    check(body?.revision === source.revision, "服务器库已更改，请刷新后重试");
    if (action === "spec" || action === "test") {
      const server = lookup(db, body.id);
      const spec = await open(server.sealed, server.id, codec);
      if (action === "spec") return { spec };
      check(body.confirmed === true, "请先确认连接检测");
      return { result: await probeFn(spec, { signal, base }) };
    }
    const agents = inspect();
    let focus;
    if (action === "diff" || action === "localDiff") {
      const server = lookup(db, body.id);
      const ep = target(agents, body.agent);
      const local = action === "localDiff";
      const link = local ? null : own(server.links, ep.id);
      if (!local) check(link);
      const key = local ? server.name : link.key;
      const live = entry(ep, key);
      if (local) check(live && !db.servers.some(s => s.links[ep.id]?.key === key), "本机条目已变化，请刷新");
      check(!live?.error && (live?.hash ?? null) === body.hash, "本机配置已变化，请刷新");
      const spec = await open(server.sealed, server.id, codec);
      return { changed: difference(spec, live, link, server.enabled) };
    }
    if (action === "planAll" || action === "toggleAll") {
      const server = lookup(db, body.id);
      const spec = await open(server.sealed, server.id, codec);
      const plan = planAll(db, agents, server, spec, body.enabled);
      if (action === "planAll") return plan;
      check(plan.targets.length && body.token === plan.token, "目标 Agent 已变化，请刷新后重新确认");
      for (const id of plan.targets) {
        await applyLink({ ep: agents.get(id), db, server, spec, previous: spec, enabled: body.enabled, codec });
      }
    } else if (action === "add") {
      check(Array.isArray(body.rows) && body.rows.length && body.rows.length <= 100, "请选择 1 至 100 条配置");
      for (const row of body.rows) {
        check(object(row));
        focus = (await saveDefinition(db, row, codec)).id;
      }
    } else if (action === "import") {
      focus = await take(db, agents, body.items, codec);
    } else if (action === "order") {
      check(Array.isArray(body.ids) && body.ids.length === db.servers.length && new Set(body.ids).size === body.ids.length);
      db.servers = body.ids.map(id => lookup(db, id));
    } else {
      check(["edit", "toggle", "enable", "delete", "resolve", "sync"].includes(action));
      const ids = body.ids ?? [body.id];
      check(Array.isArray(ids) && ids.length && new Set(ids).size === ids.length);
      if (["edit", "resolve"].includes(action)) check(ids.length === 1);
      for (const id of ids) {
        const server = lookup(db, id);
        if (action === "delete" && body.withdraw === false) {
          db.servers.splice(db.servers.indexOf(server), 1);
          continue;
        }
        if (action === "resolve" && body.mode === "detach") {
          check(safeKey(body.agent) && own(server.links, body.agent));
          delete server.links[body.agent];
          continue;
        }
        if (action === "enable" && server.enabled === body.enabled) continue;
        const previous = await open(server.sealed, id, codec);
        let spec = previous;
        let targets = Object.keys(server.links);
        if (action === "edit") {
          check(!targets.length || body.name === server.name, "已有 Agent 关联时请保留服务器名称");
          spec = normalize(body.spec);
          const changed = fingerprint(spec) !== server.digest;
          await saveDefinition(db, body, codec, server);
          targets = changed && server.enabled ? targets.filter(k => server.links[k].enabled) : [];
          focus = id;
        } else if (action === "toggle") {
          check(typeof body.enabled === "boolean" && server.enabled, "请先恢复服务器");
          targets = [body.agent];
        } else if (action === "enable") {
          check(typeof body.enabled === "boolean");
          server.enabled = body.enabled;
          targets = targets.filter(k => server.links[k].enabled);
        } else if (action === "resolve" || action === "sync") {
          check(safeKey(body.agent) && own(server.links, body.agent));
          if (action === "resolve") check(body.mode === "overwrite");
          targets = [body.agent];
        } else check(body.withdraw === true);
        for (const key of targets) {
          const link = server.links[key];
          if (action === "delete" && !link.hash) continue;
          if (action === "toggle" && link?.enabled === body.enabled) continue;
          const ep = target(agents, key);
          const enabled = action === "delete" ? false : action === "toggle" ? body.enabled : link.enabled;
          await applyLink({ ep, db, server, spec, previous, enabled, codec,
            force: action === "resolve" ? { hash: body.hash } : null });
        }
        if (action === "delete") db.servers.splice(db.servers.indexOf(server), 1);
      }
    }
    const files = [...agents.values()].flatMap(ep => ep.docs ?? []);
    await commit(root, source, files);
    return { ...getState(), focus };
  }
  return { getState, run };
}
