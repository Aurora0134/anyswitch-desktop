// 出口代理解析与 CONNECT 隧道：让检查腿用上用户已配置的代理。
//
// 背景：Node 的全局 fetch 不读系统代理、也不读代理环境变量，而更新通道的
// 下载腿（git fetch）天然认环境变量与 git 的 http.proxy 配置——同一台机器上
// 「git 能通、fetch 必断」的分裂由此而来。本模块把检查腿补齐到同一口径：
// 只尊重用户显式配置过的两个来源（代理环境变量、git http.proxy），不读系统
// 代理设置以外的任何私有状态，未配置即如实 null，调用方维持直连结论。
//
// 隧道只做 CONNECT + 标准 TLS 校验：代理全程只转发密文，证书校验仍是端到端
// 的，走代理不扩大信任面。只支持 http:// 代理（本地代理工具的普遍形态），
// 其余协议视为未配置。
import { execFile as execFileDefault } from "node:child_process";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { join } from "node:path";

// git config 是本地读盘，询问预算可以短。
const GIT_CONFIG_TIMEOUT_MS = 3000;
// 隧道内响应体的硬上限：调用方有自己的按字节判错，这里只防内存被无界写爆
// （端点清单全是固定常量，正常响应远在 1MB 之内）。
const HARD_BODY_CAP_BYTES = 8 * 1024 * 1024;

// 代理 URL 形态钉住：http 协议 + 有主机名。返回 null 表示「不可用、当未配置」。
export function normalizeProxyUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  let url;
  try { url = new URL(value.trim()); } catch { return null; }
  if (url.protocol !== "http:" || !url.hostname) return null;
  return url.href;
}

// 解析用户已配置的出口代理：环境变量（大写优先，与 git 的读取序一致）在先，
// 缺席再问 git 的 http.proxy——与下载腿认的是同两个来源。git 缺失换候选路径，
// git 在但没配（退出码 1）即定论 null。
export async function resolveHttpProxy({ env = process.env, spawnFn = execFileDefault } = {}) {
  for (const key of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
    const found = normalizeProxyUrl(env?.[key]);
    if (found) return found;
  }
  const candidates = ["git", join(env?.ProgramFiles ?? "C:\\Program Files", "Git", "cmd", "git.exe")];
  const askGit = (file) => new Promise((done) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; done(value); } };
    try {
      spawnFn(file, ["config", "--get", "http.proxy"], { timeout: GIT_CONFIG_TIMEOUT_MS, windowsHide: true, encoding: "utf8" }, (error, stdout) => {
        if (error?.code === "ENOENT") return finish({ missing: true });
        if (error) return finish({ value: null });
        finish({ value: String(stdout ?? "").trim() });
      });
    } catch { finish({ missing: true }); }
  });
  for (const candidate of candidates) {
    const result = await askGit(candidate);
    if (result.missing) continue;
    return normalizeProxyUrl(result.value) ?? null;
  }
  return null;
}

// 经 http:// 代理的 HTTPS GET：CONNECT 建隧道，隧道里跑标准 TLS（证书对目标
// 主机名校验，代理无法旁观或篡改内容）。resolve 出流式响应面（status/headers/
// stream/close），下载腿按字节校验时不需要先把整个资产读进内存。
// signal 只约束建连与响应头；bodySignal（缺省与 signal 相同）约束响应体。
// 这样下载腿的短打开预算不会中止已经接到的响应体。
export function openViaProxy({ url, proxyUrl, headers = {}, signal, bodySignal = signal }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeSocket = null;
    let response = null;
    const onBodyAbort = () => {
      try { response?.destroy?.(new Error("aborted")); } catch { /* 收尾尽力而为 */ }
      try { activeSocket?.destroy(); } catch { /* 同上 */ }
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onOpenAbort);
      bodySignal?.removeEventListener("abort", onBodyAbort);
      response?.off?.("close", cleanup);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (fn === reject) {
        cleanup();
        fn(value);
        return;
      }
      if (bodySignal === signal) {
        // 同一个 signal 同时约束打开与正文：响应头到达后仍要保留打开监听，
        // abort 时由 onOpenAbort 立即拆掉响应与隧道，直到响应 close 才摘除。
      } else {
        signal?.removeEventListener("abort", onOpenAbort);
        if (bodySignal?.aborted) onBodyAbort();
        else bodySignal?.addEventListener("abort", onBodyAbort, { once: true });
      }
      fn(value);
    };
    const onOpenAbort = () => {
      try { activeSocket?.destroy(); } catch { /* 收尾尽力而为 */ }
      try { response?.destroy?.(new Error("aborted")); } catch { /* 同上 */ }
      finish(reject, new Error("aborted"));
    };
    if (signal?.aborted) return onOpenAbort();
    signal?.addEventListener("abort", onOpenAbort, { once: true });

    let target;
    let proxy;
    try {
      target = new URL(url);
      proxy = new URL(proxyUrl);
    } catch { return finish(reject, new TypeError("invalid_url")); }
    if (target.protocol !== "https:") return finish(reject, new TypeError("proxied_fetch_requires_https"));

    const auth = proxy.username || proxy.password
      ? { "Proxy-Authorization": `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}` }
      : {};
    // 全局 fetch 会自带 User-Agent，隧道腿必须对齐：GitHub API 对不带 UA 的
    // 请求一律 403，缺了这一头代理腿会把可通的通道打成「服务端拒绝」。调用方
    // 明确带 UA（下载腿）时以调用方为准，不叠加两个大小写不同的头。
    const requestHeaders = { ...headers };
    if (!Object.keys(requestHeaders).some((name) => name.toLowerCase() === "user-agent")) {
      requestHeaders["user-agent"] = "anyswitch-self-update";
    }
    const connectReq = http.request({
      host: proxy.hostname,
      port: proxy.port || 80,
      method: "CONNECT",
      path: `${target.hostname}:${target.port || 443}`,
      headers: auth,
      agent: false,
    });
    connectReq.on("error", (error) => finish(reject, error));
    connectReq.on("connect", (res, socket) => {
      activeSocket = socket;
      if (res.statusCode !== 200) {
        socket.destroy();
        return finish(reject, new Error(`proxy_connect_failed_${res.statusCode}`));
      }
      const request = https.request({
        hostname: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method: "GET",
        headers: requestHeaders,
        // 不能写 agent:false：该取值会让 Node 起一次性 Agent、忽略请求级
        // createConnection，隧道 socket 被闲置、内层请求直连出站。保持
        // agent 未设置时 Node 直接采用下方 createConnection，TLS 才真正
        // 跑在 CONNECT 隧道之上。
        createConnection: () => {
          const tunneled = tls.connect({ socket, servername: target.hostname });
          activeSocket = tunneled;
          return tunneled;
        },
      }, (incoming) => {
        response = incoming;
        const rawHeaders = incoming.headers;
        incoming.once("close", cleanup);
        finish(resolve, {
          ok: incoming.statusCode >= 200 && incoming.statusCode < 300,
          status: incoming.statusCode,
          headers: {
            get: (name) => {
              const value = rawHeaders[String(name).toLowerCase()];
              return Array.isArray(value) ? value.join(", ") : value ?? null;
            },
          },
          stream: incoming,
          close: () => {
            try { incoming.destroy(); } catch { /* 收尾尽力而为 */ }
            try { activeSocket?.destroy(); } catch { /* 同上 */ }
          },
        });
      });
      request.on("error", (error) => finish(reject, error));
      request.end();
    });
    connectReq.end();
  });
}

// 经代理的缓冲响应：保留既有调用方看到的 fetch 形（ok/status/headers.get/text）。
export async function fetchViaProxy({ bodyCapBytes = HARD_BODY_CAP_BYTES, ...options }) {
  const response = await openViaProxy(options);
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.stream) {
      size += chunk.length;
      if (size > bodyCapBytes) {
        response.close();
        throw new Error("response_too_large");
      }
      chunks.push(chunk);
    }
  } catch (error) {
    response.close();
    throw error;
  }
  return { ok: response.ok, status: response.status, headers: response.headers, text: async () => Buffer.concat(chunks).toString("utf8") };
}
