import spawn from "cross-spawn";
import { runProbeJob } from "./probe-job.mjs";
import { StringDecoder } from "node:string_decoder";

const clientInfo = { name: "anyswitch", version: "1" };
const version = "2026-07-28";
const discover = { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: {
  "io.modelcontextprotocol/protocolVersion": version,
  "io.modelcontextprotocol/clientInfo": clientInfo,
  "io.modelcontextprotocol/clientCapabilities": {},
} } };
const initialize = { jsonrpc: "2.0", id: 2, method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo } };
const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };
const maxBytes = 1024 * 1024;
const ok = msg => msg?.jsonrpc === "2.0" && msg.result?.serverInfo?.name && !msg.error;
const legacyOk = msg => ok(msg) && msg.id === 2 && typeof msg.result.protocolVersion === "string";
const failure = code => Object.assign(new Error("MCP probe"), { reason: code });
function substitute(str, env) {
  return str.replace(/\$\{([A-Za-z_]\w*)\}|\{env:([A-Za-z_]\w*)\}/g, (_, a, b) => {
    if (!env[a || b]) throw failure("auth");
    return env[a || b];
  });
}
function httpHeaders(spec, base) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(spec.headers ?? {})) headers.set(key, substitute(value, base));
  for (const [key, name] of Object.entries(spec.env_http_headers ?? {})) {
    if (!base[name]) throw failure("auth");
    headers.set(key, base[name]);
  }
  if (spec.bearer_token_env_var) {
    const token = base[spec.bearer_token_env_var];
    if (!token) throw failure("auth");
    headers.set("authorization", "Bearer " + token);
  }
  headers.set("Accept", "application/json, text/event-stream");
  return headers;
}

async function* events(stream) {
  let total = 0, text = "";
  const decoder = new TextDecoder();
  for await (const buf of stream) {
    if ((total += buf.byteLength) > maxBytes) throw failure("invalid");
    text += decoder.decode(buf, { stream: true });
    let end;
    while ((end = /\r?\n\r?\n/.exec(text))) {
      const block = text.slice(0, end.index);
      text = text.slice(end.index + end[0].length);
      const data = block.split(/\r?\n/).filter(s => s.startsWith("data:")).map(s => s.slice(5).trimStart()).join("\n");
      if (data) yield { type: /^event:\s*(\S+)/m.exec(block)?.[1], data };
    }
  }
}
async function responseMessage(res, id) {
  if (res.headers.get("content-type")?.includes("text/event-stream")) {
    for await (const event of events(res.body)) {
      const msg = JSON.parse(event.data);
      if (msg.id === id) return msg;
    }
    return null;
  }
  let text = "";
  const decoder = new TextDecoder();
  for await (const buf of res.body) {
    text += decoder.decode(buf, { stream: true });
    if (text.length > maxBytes) throw failure("invalid");
  }
  return JSON.parse(text);
}

async function http(spec, { signal, base, fetchFn }) {
  const url = new URL(substitute(spec.url, base));
  const headers = httpHeaders(spec, base);
  const send = async (to, message) => {
    const h = new Headers(headers);
    if (message) h.set("Content-Type", "application/json");
    else h.set("Accept", "text/event-stream");
    if (message === discover) {
      h.set("MCP-Protocol-Version", version);
      h.set("Mcp-Method", discover.method);
    }
    const res = await fetchFn(to, { method: message ? "POST" : "GET", signal, redirect: "error",
      headers: h, body: message ? JSON.stringify(message) : undefined });
    if ([401, 403].includes(res.status)) throw failure("auth");
    if (!res.ok && message !== discover) throw failure("failed");
    return res;
  };
  if (spec.type === "sse") {
    const stream = await send(url);
    let remote;
    for await (const event of events(stream.body)) {
      if (!remote && event.type === "endpoint") {
        remote = new URL(event.data, url);
        if (remote.origin !== url.origin) throw failure("failed");
        await send(remote, initialize);
      } else if (remote && legacyOk(JSON.parse(event.data))) {
        await send(remote, initialized);
        return;
      }
    }
    throw failure("invalid");
  }
  const first = await send(url, discover);
  if (first.ok) {
    const message = await responseMessage(first, discover.id);
    if (ok(message) && message.id === discover.id) return;
  } else {
    await first.body?.cancel();
    if (first.status < 400 || first.status >= 500) throw failure("failed");
  }
  const res = await send(url, initialize);
  const msg = await responseMessage(res, initialize.id);
  if (!legacyOk(msg)) throw failure("invalid");
  const session = res.headers.get("mcp-session-id");
  if (session) headers.set("Mcp-Session-Id", session);
  headers.set("MCP-Protocol-Version", msg.result.protocolVersion);
  await send(url, initialized);
  if (session) {
    await fetchFn(url, { method: "DELETE", signal, headers, redirect: "error" }).catch(() => {});
  }
}

// Only run an explicitly confirmed, saved command. Never forward output or error text.
async function stdio(spec, { signal, base, spawnFn }) {
  const inherited = new Set(["path", "pathext", "systemroot", "windir", "comspec", "temp", "tmp",
    "userprofile", "home", "appdata", "localappdata", "programfiles", "programfiles(x86)", "programdata",
    "username", "homedrive", "homepath", "lang", "systemdrive", "processor_architecture",
    ...(spec.env_vars ?? []).map(k => k.toLowerCase())]);
  const env = Object.fromEntries(Object.entries(base).filter(([key]) => inherited.has(key.toLowerCase())));
  for (const [key, value] of Object.entries(spec.env ?? {})) env[key] = substitute(value, base);
  const launch = { command: spec.command, args: spec.args ?? [], env, cwd: spec.cwd || base.USERPROFILE };
  if (!spawnFn && process.platform === "win32") return runProbeJob(launch, signal);
  return runStdio(launch, signal, spawnFn);
}

export async function runStdio({ command, args, env, cwd }, signal, spawnFn = spawn) {
  const child = spawnFn(command, args, { env, cwd,
    windowsHide: true, shell: false, stdio: ["pipe", "pipe", "ignore"] });
  let timer;
  try {
    await new Promise((resolve, reject) => {
      const fail = () => reject(failure("start"));
      child.once("error", fail);
      child.once("exit", fail);
      child.stdin.on("error", fail);
      child.stdout.on("error", fail);
      signal.addEventListener("abort", fail, { once: true });
      const send = msg => child.stdin.write(JSON.stringify(msg) + "\n");
      let sentInit = false, buffer = "", total = 0;
      const fallback = () => {
        if (!sentInit) { sentInit = true; send(initialize); }
      };
      const decoder = new StringDecoder();
      child.stdout.on("data", chunk => {
        total += chunk.length;
        if (total > maxBytes) return reject(failure("invalid"));
        buffer += decoder.write(chunk);
        let i;
        while ((i = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, i);
          buffer = buffer.slice(i + 1);
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg?.id === discover.id) {
            if (ok(msg)) return resolve();
            fallback();
          } else if (msg?.id === initialize.id && sentInit) {
            if (!legacyOk(msg)) return reject(failure("invalid"));
            send(initialized);
            return resolve();
          }
        }
      });
      timer = setTimeout(fallback, 1500);
      send(discover);
    });
  } finally {
    clearTimeout(timer);
    child.stdin?.destroy();
    child.stdout?.destroy();
    if (child.exitCode === null) child.kill();
  }
}

let available = 3;
const waiting = new Set();
function acquire(signal) {
  signal.throwIfAborted();
  if (available) { available--; return; }
  return new Promise((resolve, reject) => {
    const grant = () => {
      signal.removeEventListener("abort", abort);
      resolve();
    };
    const abort = () => {
      waiting.delete(grant);
      reject(signal.reason);
    };
    waiting.add(grant);
    signal.addEventListener("abort", abort, { once: true });
  });
}
function release() {
  const next = waiting.values().next().value;
  if (!next) { available++; return; }
  waiting.delete(next);
  next();
}

export async function probe(spec, { signal, base = process.env, fetchFn = fetch, spawnFn, timeout = 30000 } = {}) {
  const cancel = new AbortController();
  const timeoutSignal = AbortSignal.timeout(timeout);
  const combined = AbortSignal.any([timeoutSignal, cancel.signal, ...(signal ? [signal] : [])]);
  try {
    await acquire(combined);
    try {
      combined.throwIfAborted();
      const test = spec.type === "stdio" ? stdio : http;
      await test(spec, { base, signal: combined, fetchFn, spawnFn });
      combined.throwIfAborted();
      return "connected";
    } finally { release(); }
  } catch (err) {
    return timeoutSignal.aborted ? "timeout" : signal?.aborted ? "cancelled" : err.reason ?? "failed";
  } finally { cancel.abort(); }
}
