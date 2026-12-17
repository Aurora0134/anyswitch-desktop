import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { dshProfilePatchPaths } from "../../launchers/dsh-merge-config.mjs";
import { resolveKimiCodeHome } from "../../launchers/kimi-server-registry.mjs";
import { mcodeDataRoot } from "../../launchers/mcode-merge-config.mjs";
import { workbuddyConfigRoot } from "../../launchers/workbuddy-merge-models.mjs";
import { qoderSettingsPath } from "../../launchers/qoder-merge-config.mjs";
import { check, object, safeKey } from "./formats.mjs";

export function endpoints(base, visible) {
  const home = base.USERPROFILE || homedir();
  check(isAbsolute(home));
  const op = base.OPENCODE_CONFIG_DIR || join(base.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
  const qoder = ["intl", "cn"].map(edition => qoderSettingsPath(home, edition)).filter(p => existsSync(dirname(p)));
  const dsh = base.DSH_HOME || join(home, ".dsh");
  const all = [
    ["codex", "Codex", join(base.CODEX_HOME || join(home, ".codex"), "config.toml")],
    ["claude", "Claude Code", base.CLAUDE_CONFIG_DIR ? join(base.CLAUDE_CONFIG_DIR, ".claude.json") : join(home, ".claude.json")],
    ["opencode", "OpenCode", [join(op, "opencode.json"), join(op, "opencode.jsonc")]],
    ["kimi", "Kimi Code", join(resolveKimiCodeHome(base, () => home), "mcp.json")],
    ["pi", "Pi", join(base.PI_CODING_AGENT_DIR || join(home, ".pi", "agent"), "mcp.json")],
    ["grok", "Grok Build", join(home, ".grok", "config.toml")],
    ["workbuddy", "WorkBuddy", join(workbuddyConfigRoot(base, home), "mcp.json")],
    ["mcode", "MiniMax Code", join(mcodeDataRoot(base, home), "mcp.json")],
    ["zcode", "ZCode", join(home, ".zcode", "cli", "config.json")],
    ["qoder", "Qoder", qoder],
    ["dsh", "DeepSeek Harness", isAbsolute(dsh) ? dshProfilePatchPaths(dsh) : []],
  ];
  return all.filter(([id]) => visible(id)).map(([id, label, paths]) => {
    const files = Array.isArray(paths) ? paths : [paths];
    const root = id === "zcode" ? join(home, ".zcode") : files[0] && dirname(files[0]);
    const ready = files.length > 0 && files.every(p => isAbsolute(p)) && existsSync(root) &&
      (id !== "claude" || existsSync(files[0]) || existsSync(base.CLAUDE_CONFIG_DIR || join(home, ".claude")));
    const path = files.map(file => file.startsWith(home + "\\") ? "~" + file.slice(home.length) : file).join(" · ");
    return { id, label, files, ready, path };
  });
}

export function validateName(name) {
  check(safeKey(name) && name === name.trim() && name.length <= 128, "服务器名称无效或过长");
  return name;
}

function stringMap(input, headers = false) {
  check(object(input) && Object.entries(input).every(([k, v]) =>
    safeKey(k) && typeof v === "string" && !v.includes("\0") &&
    (headers ? /^[!#$%&'*+.^_a-z|~0-9-]+$/i.test(k) && !/[\r\n]/.test(v) : !k.includes("="))),
  "环境变量或请求头需要使用有效的键和字符串值");
  return input;
}

const fields = ["type", "transport", "command", "args", "env", "environment", "cwd", "url", "headers", "http_headers",
  "bearer_token_env_var", "env_http_headers", "env_vars"];
const reserved = new Set([...fields, "enabled", "disabled", "managedBy", "serverName", "overrides"]);
function validateTree(v, depth = 0) {
  check(depth < 30);
  if (v && typeof v === "object") {
    for (const [key, item] of Object.entries(v)) {
      check(safeKey(key));
      validateTree(item, depth + 1);
    }
  } else check(v !== null && (typeof v !== "number" || Number.isFinite(v)));
}

export function normalize(input, { native = false } = {}) {
  check(object(input), "请输入 MCP 配置对象");
  validateTree(input);
  if (!native) {
    check(Object.keys(input).every(k => fields.includes(k) || ["overrides", "enabled", "disabled"].includes(k)),
      "存在非通用字段，请将客户端专用设置放入 overrides 下对应的 Agent 中");
  }
  const kind = input.type ?? input.transport ?? (input.url ? "http" : "stdio");
  const type = kind === "streamable-http" || kind === "remote" ? "http" : kind === "local" ? "stdio" : kind;
  check(["stdio", "http", "sse"].includes(type), "不支持的传输方式");
  const spec = { type };
  if (!native) {
    const incompatible = type === "stdio"
      ? ["url", "headers", "http_headers", "bearer_token_env_var", "env_http_headers"]
      : ["command", "args", "cwd", "env", "environment", "env_vars"];
    check(!incompatible.some(key => Object.hasOwn(input, key)), "请移除与传输方式不匹配的字段");
  }
  if (type === "stdio") {
    const cmd = Array.isArray(input.command) ? input.command : [input.command];
    const args = input.args ?? cmd.slice(1);
    check(!input.url && typeof cmd[0] === "string" && cmd[0].trim() && !/[\r\n\0]/.test(cmd[0]), "请填写有效的启动命令");
    check(Array.isArray(args) && args.every(x => typeof x === "string" && !x.includes("\0")), "参数须为字符串数组");
    check(cmd.length === 1 || !input.args, "命令数组和参数请勿重复填写");
    spec.command = cmd[0];
    if (args.length) spec.args = args;
    if (input.cwd) {
      check(typeof input.cwd === "string" && !input.cwd.includes("\0"));
      spec.cwd = input.cwd;
    }
    const env = input.env ?? input.environment;
    if (env && Object.keys(stringMap(env)).length) spec.env = env;
    if (input.env_vars) {
      check(Array.isArray(input.env_vars) && input.env_vars.every(safeKey));
      spec.env_vars = input.env_vars;
    }
  } else {
    check(!input.command && typeof input.url === "string" && URL.canParse(input.url) && /^https?:\/\//i.test(input.url),
      "请填写有效的 HTTP 或 HTTPS 地址");
    spec.url = input.url;
    const headers = input.http_headers ?? input.headers;
    if (headers && Object.keys(stringMap(headers, true)).length) spec.headers = headers;
    if (input.bearer_token_env_var) {
      check(safeKey(input.bearer_token_env_var));
      spec.bearer_token_env_var = input.bearer_token_env_var;
    }
    if (input.env_http_headers) spec.env_http_headers = stringMap(input.env_http_headers, true);
  }
  if (input.overrides) {
    check(object(input.overrides));
    for (const [agent, ext] of Object.entries(input.overrides)) {
      check(["codex", "claude", "opencode", "kimi", "pi", "grok", "workbuddy", "mcode", "zcode", "qoder", "dsh"].includes(agent),
        "扩展配置中的 Agent 名称无效");
      check(object(ext) && Object.keys(ext).every(k => !reserved.has(k)), "客户端扩展项不可覆盖连接或启停字段");
    }
    spec.overrides = input.overrides;
  }
  check(Buffer.byteLength(JSON.stringify(spec)) <= 48000, "单台服务器配置不能超过 48 KB");
  return spec;
}

export function summary(s) {
  return { type: s.type, address: s.type === "stdio" ? basename(s.command) : new URL(s.url).origin,
    args: s.args?.length ?? 0, fields: Object.keys(s.env || s.headers || {}),
    auth: Boolean(s.env_http_headers || s.bearer_token_env_var || s.headers || s.env || s.args?.length ||
      s.overrides || (s.url && (new URL(s.url).search || new URL(s.url).username))) };
}

export const isClientManaged = (id, raw) => id === "workbuddy" && raw?.managedBy === "connector";
// Codex can remove and recreate these entries when it updates its runtime.
export const reservedNames = id => id === "codex" ? ["node_repl", "computer-use"] : [];

// Only carry portable settings. Runtime IDs, paths, ownership and enablement
// belong to the native entry and must never be cloned into another installation.
const portableOptions = {
  codex: ["enabled_tools", "disabled_tools", "startup_timeout_sec", "startup_timeout_ms", "tool_timeout_sec", "required", "tools", "default_tools_approval_mode"],
  grok: ["enabled_tools", "disabled_tools", "startup_timeout_sec", "tool_timeout_sec", "timeout"],
  opencode: ["timeout", "oauth"],
  pi: ["timeout", "exposure", "toolExposure"],
  kimi: ["deferred", "toolTimeoutMs", "startupTimeoutMs"],
  claude: ["timeout", "alwaysAllow", "disabledTools"],
  mcode: ["timeout", "toolTimeoutMs", "deferred"],
  workbuddy: ["timeout", "autoApprove", "disabledTools"],
  qoder: ["timeout", "autoApprove", "disabledTools"],
  zcode: ["timeout", "autoApprove", "disabledTools"],
  dsh: ["timeout", "enabledTools", "disabledTools"],
};

export function nativeSpec(id, raw) {
  check(object(raw));
  check(!isClientManaged(id, raw), "WorkBuddy 连接器管理的条目不可接管");
  const native = id === "dsh" ? raw.config : raw;
  check(object(native));
  const ext = Object.fromEntries(portableOptions[id].filter(k => Object.hasOwn(native, k)).map(k => [k, native[k]]));
  return normalize({ ...native, overrides: Object.keys(ext).length ? { [id]: ext } : undefined }, { native: true });
}
export const isActive = raw => raw.enabled !== false && raw.disabled !== true;

export function project(id, name, spec, old, previous = {}) {
  check(!reservedNames(id).includes(name), "Codex 自管条目不可接管或修改");
  const { type, overrides, ...data } = spec;
  check(type !== "sse" || !["codex", "grok", "pi", "dsh", "opencode"].includes(id),
    "该 Agent 不支持旧版 SSE，请使用 Streamable HTTP");
  check(id === "codex" || !(data.bearer_token_env_var || data.env_http_headers || data.env_vars),
    "此配置含 Codex 专用的凭据引用，请先为目标端单独配置");
  if (id === "pi" || id === "dsh") check(/^[\w-]+$/.test(name) && (id !== "dsh" || name.length <= 32), "名称不符合目标 Agent 的要求");
  if (old) nativeSpec(id, old);
  const extras = { ...(id === "dsh" ? old?.config : old) };
  for (const key of [...fields, ...Object.keys(previous)]) delete extras[key];
  Object.assign(extras, overrides?.[id]);
  if (id === "dsh") {
    const row = old ? { ...old } : { id: "anyswitch-mcp-" + name, name: "@deepseek-ai/dsh-mcp-client" };
    delete row.disabled;
    row.config = { ...extras, ...data, serverName: name, transport: type === "http" ? "streamable-http" : type };
    return row;
  }
  if (id === "opencode") {
    check(!data.cwd, "OpenCode 无法保留此工作目录");
    if (type === "stdio") {
      data.command = [data.command, ...(data.args ?? [])];
      delete data.args;
      if (data.env) data.environment = data.env;
      delete data.env;
    }
    data.type = type === "stdio" ? "local" : "remote";
  } else if (id === "codex" || id === "grok") {
    if (id === "codex" && data.headers) {
      data.http_headers = data.headers;
      delete data.headers;
    }
  } else if (id === "kimi") {
    if (type === "sse") data.transport = "sse";
  } else data.type = type;
  if (["kimi", "mcode", "pi", "zcode", "opencode"].includes(id) || "enabled" in extras) extras.enabled = true;
  if ("disabled" in extras) extras.disabled = false;
  return { ...extras, ...data };
}
