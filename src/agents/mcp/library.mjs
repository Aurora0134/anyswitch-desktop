import { randomUUID } from "node:crypto";
import { readFileSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { casWriteFile, contentHash } from "../../store/atomic-write.mjs";
import { protect, unprotect } from "../../ops/dpapi.mjs";
import { withModelSyncLock } from "../model-sync-lock.mjs";
import { check, object, safeKey } from "./formats.mjs";
import { normalize, summary, validateName } from "./adapters.mjs";

export function fingerprint(data) {
  return contentHash(JSON.stringify(data, (_, value) => object(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value));
}

// The synchronous, redacted discovery view cannot decrypt definitions.
// Compare each native entry with only the options that apply on that client.
export function definitionDigests({ overrides, ...connection }) {
  const agents = Object.entries(overrides ?? {}).filter(([, ext]) => Object.keys(ext).length);
  return { connectionDigest: fingerprint(connection),
    agentDigests: Object.fromEntries(agents.map(([id, ext]) =>
      [id, fingerprint({ ...connection, overrides: { [id]: ext } })])) };
}

export function readText(path) {
  try { return readFileSync(path, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

export function loadLibrary(root) {
  const path = join(root, "mcp.json");
  const text = readText(path);
  let db;
  try {
    db = text === null ? { version: 1, servers: [] } : JSON.parse(text);
    check(db.version === 1 && Array.isArray(db.servers));
    const names = new Set(), ids = new Set();
    for (const s of db.servers) {
      check(object(s) && safeKey(s.id) && validateName(s.name) && object(s.links) && object(s.info) &&
        typeof s.sealed === "string" && s.sealed && typeof s.enabled === "boolean" && !ids.has(s.id) && !names.has(s.name));
      for (const [ep, link] of Object.entries(s.links)) {
        check(safeKey(ep) && object(link) && safeKey(link.key) && typeof link.enabled === "boolean");
      }
      names.add(s.name);
      ids.add(s.id);
    }
  } catch {
    check(false, "MCP 服务器库损坏，已停止写入");
  }
  return { path, text, revision: contentHash(text ?? ""), db };
}

async function crypt(value, id, encode, codec) {
  const input = encode ? Buffer.from(JSON.stringify(value)) : Buffer.from(value, "base64");
  let result;
  try {
    check(!encode || input.length <= 76000, "配置过大，无法封存");
    result = await (encode ? codec.protect : codec.unprotect)(input, "mcp." + id);
    return encode ? result.toString("base64") : JSON.parse(result.toString("utf8"));
  } finally {
    input.fill(0);
    result?.fill(0);
  }
}
export const systemCodec = { protect, unprotect };
export const seal = (value, id, codec) => crypt(value, id, true, codec);
export const open = (cipher, id, codec) => crypt(cipher, id, false, codec);

export async function saveDefinition(db, body, codec, existing) {
  const name = validateName(body.name);
  check(!db.servers.some(s => s !== existing && s.name === name), "服务器名称已存在，请使用其他名称");
  const spec = normalize(body.spec);
  const server = existing ?? { id: randomUUID(), links: {}, enabled: true };
  const description = body.description ?? "", tags = body.tags ?? "";
  check(typeof description === "string" && description.length <= 1000 && typeof tags === "string" && tags.length <= 200);
  Object.assign(server, { name, description, tags, info: summary(spec),
    digest: fingerprint(spec), ...definitionDigests(spec), sealed: await seal(spec, server.id, codec) });
  if (!existing) db.servers.push(server);
  return server;
}

// Prepare and encrypt outside the shared model lock. Recheck each original on commit.
// Roll back only bytes we just wrote, never replace a later edit from another writer.
export async function commit(root, source, files = []) {
  const changes = files.filter(f => f.next !== f.text);
  const next = JSON.stringify(source.db, null, 2) + "\n";
  await withModelSyncLock(root, () => {
    check(readText(source.path) === source.text, "服务器库已更改，请刷新后重试");
    const applied = [];
    try {
      for (const f of changes) {
        mkdirSync(dirname(f.path), { recursive: true });
        casWriteFile(f.path, f.next, { expectedHash: f.text === null ? null : contentHash(f.text) });
        applied.push(f);
      }
      casWriteFile(source.path, next, { expectedHash: source.text === null ? null : source.revision });
    } catch {
      let partial = false;
      for (const f of applied.reverse()) {
        try {
          if (f.text !== null) casWriteFile(f.path, f.text, { expectedHash: contentHash(f.next) });
          else if (readText(f.path) === f.next) unlinkSync(f.path);
          else partial = true;
        } catch { partial = true; }
      }
      check(false, partial ? "部分配置已在外部修改，请刷新并核对各端" : "配置已改变或无法写入，请刷新后重试");
    }
  });
}

// Only transfer definitions through the user's explicit data export. Native file paths,
// ownership digests and links are never accepted from another installation.
export async function exportLibrary(root, codec = systemCodec) {
  const { db } = loadLibrary(root);
  const servers = [];
  for (const s of db.servers) {
    servers.push({ name: s.name, tags: s.tags, description: s.description, spec: await open(s.sealed, s.id, codec) });
  }
  return servers;
}
export function parseLibraryBundle(text) {
  if (text === null) return [];
  const { servers } = JSON.parse(text);
  check(Array.isArray(servers) && servers.length <= 512, "MCP 配置包无效");
  for (const row of servers) {
    validateName(row.name);
    check(typeof (row.description ?? "") === "string" && (row.description ?? "").length <= 1000);
    check(typeof (row.tags ?? "") === "string" && (row.tags ?? "").length <= 200);
    normalize(row.spec);
  }
  return servers;
}
export async function importLibrary(root, servers, codec = systemCodec) {
  const source = loadLibrary(root);
  let added = 0;
  for (const row of servers) {
    const same = source.db.servers.find(s => s.name === row.name);
    if (same?.digest === fingerprint(normalize(row.spec))) continue;
    let name = row.name;
    for (let n = 2; source.db.servers.some(s => s.name === name); n++) name = row.name.slice(0, 116) + "-" + n;
    await saveDefinition(source.db, { ...row, name }, codec);
    added++;
  }
  if (added) await commit(root, source);
  return added;
}
