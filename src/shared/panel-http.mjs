import { desktopPorts } from "./desktop-runtime.mjs";

const MAX_BODY_BYTES = 1024 * 1024;

export class BodyTooLargeError extends Error {
  constructor() {
    super("request body too large");
    this.name = "BodyTooLargeError";
    this.statusCode = 413;
  }
}

// extraHeaders：需要与直通代理保持同一响应头时用（终端读路由的 cache-control）。
export function sendJson(res, status, body, extraHeaders = null) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    ...(extraHeaders ?? {}),
  });
  res.end(text);
}

function loopbackHttpOrigin(origin) {
  if (!origin || typeof origin !== "string") return null;
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:") return null;
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return null;
    return url;
  } catch {
    return null;
  }
}

// 面板与 Relay 兼容入口共用环回 Host 检查，拒绝来自非本机域名的请求。
export function isTrustedPanelHostHeader(hostHeader) {
  if (typeof hostHeader !== "string" || hostHeader === "") return false;
  let url;
  try {
    url = new URL(`http://${hostHeader.toLowerCase()}`);
  } catch {
    return false;
  }
  return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
}

export function isTrustedPanelOrigin(origin, hostHeader) {
  const url = loopbackHttpOrigin(origin);
  if (!url) return false;
  const host = typeof hostHeader === "string" ? hostHeader.toLowerCase() : "";
  if (host) {
    const hostUrl = loopbackHttpOrigin(`http://${host}`);
    if (hostUrl && hostUrl.host === url.host) return true;
  }
  return url.port === String(desktopPorts.panel) || url.port === String(desktopPorts.relay);
}

export function isTrustedPanelMutation(req) {
  const header = req?.headers?.["x-anyswitch-panel"];
  if (header !== "1") return false;
  const host = req.headers.host;
  const origin = req.headers.origin;
  if (origin) return isTrustedPanelOrigin(origin, host);
  const referer = req.headers.referer;
  if (!referer) return false;
  try {
    const url = new URL(referer);
    return isTrustedPanelOrigin(`${url.protocol}//${url.host}`, host);
  } catch {
    return false;
  }
}

export function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let tooLarge = false;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        if (!tooLarge) {
          tooLarge = true;
          reject(new BodyTooLargeError());
        }
        // Keep draining (and zero) further chunks so the socket does not
        // hang on unread request data; panel bodies can carry API keys.
        if (Buffer.isBuffer(c)) c.fill(0);
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (tooLarge) return;
      try {
        const str = Buffer.concat(chunks).toString("utf8");
        resolve(str ? JSON.parse(str) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}
