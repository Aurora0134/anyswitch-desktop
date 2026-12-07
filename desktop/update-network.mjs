import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { resolveHttpProxy } from '../src/ops/net-proxy.mjs';

let input = '';
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 64 * 1024) throw new Error('desktop update request too large');
}

const request = JSON.parse(input);
if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 600_000 ||
    !request.headers || typeof request.headers !== 'object' || Array.isArray(request.headers)) {
  throw new Error('invalid desktop update request');
}
const url = new URL(request.url);
if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
    !['api.github.com', 'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(url.hostname) ||
    (url.hostname === 'api.github.com' && (url.pathname !== '/repos/Aurora0134/anyswitch-desktop/releases' || !/^\?per_page=100&page=[1-9]\d*$/.test(url.search))) ||
    (url.hostname === 'github.com' && !/^\/Aurora0134\/anyswitch-desktop\/releases\/download\/v[^/]+\/[^/]+$/.test(url.pathname))) {
  throw new Error('untrusted desktop update request URL');
}
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), request.timeoutMs);

function proxyRequest(target, proxyUrl) {
  return new Promise((resolve, reject) => {
    const proxy = new URL(proxyUrl);
    const auth = proxy.username || proxy.password
      ? { 'Proxy-Authorization': `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}` }
      : {};
    const connect = http.request({ hostname: proxy.hostname, port: Number(proxy.port || 80), method: 'CONNECT',
      path: `${target.hostname}:${target.port || 443}`, headers: auth, agent: false });
    const fail = error => { connect.destroy(); reject(error); };
    const abort = () => fail(new Error('desktop update request aborted'));
    if (controller.signal.aborted) return abort();
    controller.signal.addEventListener('abort', abort, { once: true });
    connect.once('error', error => {
      controller.signal.removeEventListener('abort', abort);
      reject(error);
    });
    connect.once('connect', (response, socket) => {
      controller.signal.removeEventListener('abort', abort);
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error('desktop update proxy CONNECT HTTP ' + response.statusCode));
        return;
      }
      const tunneled = tls.connect({ socket, servername: target.hostname });
      const inner = https.request({ hostname: target.hostname, port: target.port || 443,
        path: target.pathname + target.search, method: 'GET', headers: request.headers,
        createConnection: () => tunneled }, response => resolve(response));
      inner.once('error', reject);
      controller.signal.addEventListener('abort', () => inner.destroy(new Error('desktop update request aborted')), { once: true });
      inner.end();
    });
    connect.end();
  });
}

async function requestResponse() {
  try {
    return await fetch(url, { method: 'GET', redirect: 'manual', signal: controller.signal, headers: request.headers });
  } catch (directError) {
    if (controller.signal.aborted) throw directError;
    const proxy = await resolveHttpProxy();
    if (!proxy) throw directError;
    return proxyRequest(url, proxy);
  }
}

try {
  const response = await requestResponse();
  const headers = {};
  for (const name of ['content-length', 'content-type', 'location', 'link', 'etag', 'x-ratelimit-remaining']) {
    const value = response.headers.get ? response.headers.get(name) : response.headers[name];
    if (value !== null && value !== undefined) headers[name] = value;
  }
  const status = response.status ?? response.statusCode;
  process.stdout.write(JSON.stringify({ status, headers }) + '\n');
  const body = response.body;
  if (body) {
    if (typeof body.getReader === 'function') await pipeline(Readable.fromWeb(body), process.stdout);
    else await pipeline(body, process.stdout);
  }
} finally {
  clearTimeout(timer);
}
