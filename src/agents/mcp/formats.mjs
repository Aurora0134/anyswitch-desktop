import jsonc from "jsonc-parser";
import { getStaticTOMLValue, parseTOML, traverseNodes } from "toml-eslint-parser";
import { isSeq, parseDocument } from "yaml";
import { isDeepStrictEqual } from "node:util";

export const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
export function check(ok, message = "配置格式不正确，已停止写入") {
  if (!ok) throw Object.assign(new Error(message), { statusCode: 400, mcp: true });
}
export const safeKey = key => typeof key === "string" && key.length > 0 &&
  !Object.hasOwn(Object.prototype, key) && !/[\x00-\x1f\x7f]/.test(key);

function jsonFile(source, path, comments) {
  const text = source.trim() ? source : "{}";
  const errors = [];
  const tree = jsonc.parseTree(text, errors, { allowTrailingComma: comments, disallowComments: !comments });
  check(!errors.length && tree?.type === "object");
  function verify(node) {
    if (node.type === "object") {
      const keys = node.children.map(c => c.children[0].value);
      check(keys.length === new Set(keys).size, "配置中有重复键");
    }
    node.children?.forEach(verify);
  }
  verify(tree);
  let entries = jsonc.getNodeValue(tree);
  for (const field of path) {
    entries = Object.hasOwn(entries, field) ? entries[field] : {};
    check(object(entries));
  }
  return {
    entries,
    write(key, entry) {
      const edits = jsonc.modify(text, [...path, key], entry ?? undefined, {
        formattingOptions: { insertSpaces: true, tabSize: 2, eol: text.includes("\r\n") ? "\r\n" : "\n" },
      });
      return jsonc.applyEdits(text, edits);
    },
  };
}

const tomlKey = key => /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
function literal(v) {
  if (Array.isArray(v)) return "[" + v.map(literal).join(", ") + "]";
  if (object(v) && !(v instanceof Date)) {
    return "{ " + Object.entries(v).map(([k, value]) => tomlKey(k) + " = " + literal(value)).join(", ") + " }";
  }
  check(typeof v === "string" || typeof v === "boolean" || Number.isFinite(v));
  return JSON.stringify(v).replaceAll("\x7f", "\\u007f");
}

// Inline tables are closed to later [mcp_servers.name] declarations. Edit the
// direct members (including dotted keys) without serializing unrelated values.
function writeInline(text, table, key, entry) {
  const members = table.body.map(kv => ({
    range: kv.range, selected: getStaticTOMLValue(kv.key)[0] === key,
  }));
  const replacement = entry && tomlKey(key) + " = " + literal(entry);
  const first = members.find(m => m.selected);
  if (replacement && !first) {
    const at = members[0]?.range[0] ?? table.range[0] + 1;
    return text.slice(0, at) + replacement + (members.length ? ", " : "") + text.slice(at);
  }
  let out = "", cursor = 0, kept = false;
  for (const member of members) {
    const [start, end] = member.range;
    const keep = !member.selected || (member === first && replacement);
    const gap = text.slice(cursor, start);
    out += keep && kept ? gap : gap.replace(/^([ \t]*),/, "$1");
    if (keep) {
      out += member.selected ? replacement : text.slice(start, end);
      kept = true;
    }
    cursor = end;
  }
  const tail = text.slice(cursor);
  return out + (kept ? tail : tail.replace(/^([ \t]*),/, "$1"));
}

// Use AST ranges to leave other tables (including the model sync markers) byte-for-byte intact.
function tomlFile(text) {
  const tree = parseTOML(text);
  traverseNodes(tree, {
    enterNode(node) {
      if (node.type === "TOMLKey") check(getStaticTOMLValue(node).every(safeKey));
    },
    leaveNode() {},
  });
  const entries = getStaticTOMLValue(tree).mcp_servers ?? {};
  check(object(entries));
  return {
    entries,
    write(key, entry) {
      const ranges = [];
      for (const n of tree.body[0].body) {
        const keys = getStaticTOMLValue(n.key);
        if (keys[0] !== "mcp_servers") continue;
        if (keys[1] === key) ranges.push(n.range);
        else if (keys.length === 1) {
          if (n.value?.type === "TOMLInlineTable") return writeInline(text, n.value, key, entry);
          check(n.type === "TOMLTable");
          for (const kv of n.body) if (getStaticTOMLValue(kv.key)[0] === key) ranges.push(kv.range);
        }
      }
      let out = text;
      for (const [start, end] of ranges.reverse()) {
        const rest = out.slice(end).replace(/^[ \t]*\r?\n/, "");
        out = out.slice(0, start) + rest;
      }
      if (entry) {
        const nl = text.includes("\r\n") ? "\r\n" : "\n";
        const fields = Object.entries(entry).map(([k, v]) => tomlKey(k) + " = " + literal(v));
        out += (out && !out.endsWith("\n") ? nl : "") +
          "[mcp_servers." + tomlKey(key) + "]" + nl + fields.join(nl) + nl;
      }
      return out;
    },
  };
}

const plugin = "@deepseek-ai/dsh-mcp-client";
function dshFile(text) {
  const doc = parseDocument(text.trim() ? text : "[]", { uniqueKeys: true });
  check(!doc.errors.length && isSeq(doc.contents));
  const rows = doc.toJS({ maxAliasCount: 50 });
  const entries = Object.create(null);
  const positions = new Map();
  const ids = new Set();
  function visit(row, path) {
    if (row?.id) ids.add(row.id);
    if (row?.name !== plugin) return;
    const key = row.config?.serverName;
    check(safeKey(key) && !positions.has(key));
    entries[key] = row;
    positions.set(key, path);
  }
  rows.forEach((row, index) => {
    visit(row, [index]);
    if (Array.isArray(row?.insert)) row.insert.forEach((child, at) => visit(child, [index, "insert", at]));
  });
  return {
    entries,
    write(key, entry) {
      const path = positions.get(key);
      if (!path) {
        check(entry && !ids.has(entry.id), "插件 ID 冲突");
        doc.contents.flow = false;
        doc.add({ insert: [entry] });
      } else if (entry) doc.setIn(path, entry);
      else if (path.length === 3 && rows[path[0]].insert.length === 1 && Object.keys(rows[path[0]]).length === 1) {
        doc.deleteIn([path[0]]);
      } else doc.deleteIn(path);
      return doc.toString({ lineWidth: 0 });
    },
  };
}

export function parseConfig(id, raw) {
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = raw.slice(bom.length);
  let doc;
  if (id === "codex" || id === "grok") doc = tomlFile(text);
  else if (id === "dsh") doc = dshFile(text);
  else {
    const path = id === "opencode" ? ["mcp"] : id === "zcode" ? ["mcp", "servers"] : ["mcpServers"];
    doc = jsonFile(text, path, id === "opencode" || id === "qoder");
  }
  return {
    entries: doc.entries,
    write(name, value) {
      check(safeKey(name));
      const next = bom + doc.write(name, value);
      const expected = { ...doc.entries };
      if (value) expected[name] = value;
      else delete expected[name];
      const readback = parseConfig(id, next).entries;
      check(isDeepStrictEqual(JSON.parse(JSON.stringify(expected)), JSON.parse(JSON.stringify(readback))),
        "写入校验失败，已保留原配置");
      return next;
    },
  };
}
