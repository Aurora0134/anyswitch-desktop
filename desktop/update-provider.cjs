'use strict';

const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { unlink } = require('node:fs/promises');
const { PassThrough, Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { MAX_MANIFEST_SIZE, compareVersions, installerName, parseVersion, releaseAssetUrl, verifyManifest } = require('./update-manifest.cjs');

const CACHE_DIRECTORY = 'desktop-update-cache';
const API_URL = 'https://api.github.com/repos/Aurora0134/anyswitch-desktop/releases?per_page=100&page=1';
const API_MAX_SIZE = 4 * 1024 * 1024;
const API_MAX_TOTAL_SIZE = 16 * 1024 * 1024;
const MAX_RELEASE_PAGES = 10;
const releasePageCache = new Map();
const REQUEST_TIMEOUT_MS = 20_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const MAX_REDIRECTS = 5;
const RELEASE_HOST = 'github.com';
const RELEASE_ASSET_HOSTS = new Set([RELEASE_HOST, 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const RELEASE_PATH = /^\/Aurora0134\/anyswitch-desktop\/releases\/download\/v[^/]+\/[^/]+$/;
const MAX_RESPONSE_HEADER_SIZE = 64 * 1024;

class UpdateSourceError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function validUrl(value) {
  let url;
  try { url = value instanceof URL ? new URL(value.href) : new URL(value); }
  catch { throw new Error('invalid GitHub release URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
      !(url.hostname === 'api.github.com'
        ? url.pathname === '/repos/Aurora0134/anyswitch-desktop/releases' && /^\?per_page=100&page=[1-9]\d*$/.test(url.search)
        : RELEASE_ASSET_HOSTS.has(url.hostname) &&
          (url.hostname !== RELEASE_HOST || (!url.search && RELEASE_PATH.test(url.pathname))))) {
    throw new Error('untrusted GitHub release URL');
  }
  return url;
}

function createNodeFetch(nodePath, scriptPath) {
  if (typeof nodePath !== 'string' || typeof scriptPath !== 'string') throw new Error('desktop update Node runtime unavailable');
  return (input, options = {}) => new Promise((resolve, reject) => {
    const url = validUrl(input);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      !['NODE_OPTIONS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'ELECTRON_RUN_AS_NODE'].includes(name.toUpperCase())));
    const child = spawn(nodePath, ['--use-system-ca', scriptPath], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env,
    });
    const body = new PassThrough();
    body.once('close', () => { if (!body.readableEnded) child.kill(); });
    let header = Buffer.alloc(0);
    let responseStarted = false;
    let settled = false;
    let errorText = '';

    const fail = error => {
      if (responseStarted) body.destroy(error);
      else if (!settled) {
        settled = true;
        reject(error);
      }
    };
    const abort = () => child.kill();
    const writeBody = chunk => {
      if (!body.write(chunk)) {
        child.stdout.pause();
        body.once('drain', () => child.stdout.resume());
      }
    };
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener('abort', abort, { once: true });

    child.stdout.on('data', chunk => {
      if (responseStarted) {
        writeBody(chunk);
        return;
      }
      header = Buffer.concat([header, chunk]);
      if (header.length > MAX_RESPONSE_HEADER_SIZE) return fail(new Error('desktop update response headers too large'));
      const end = header.indexOf(10);
      if (end < 0) return;
      let meta;
      try {
        meta = JSON.parse(header.subarray(0, end).toString('utf8'));
        if (!Number.isInteger(meta.status) || meta.status < 100 || meta.status > 599 ||
            !meta.headers || typeof meta.headers !== 'object' || Array.isArray(meta.headers)) throw new Error();
      } catch { return fail(new Error('invalid desktop update network response')); }
      responseStarted = true;
      settled = true;
      if ([204, 205, 304].includes(meta.status)) {
        resolve(new Response(null, { status: meta.status, headers: meta.headers }));
        return;
      }
      resolve(new Response(Readable.toWeb(body), { status: meta.status, headers: meta.headers }));
      const remainder = header.subarray(end + 1);
      if (remainder.length) writeBody(remainder);
      header = Buffer.alloc(0);
    });
    child.stderr.setEncoding('utf8').on('data', chunk => { errorText = (errorText + chunk).slice(-4096); });
    child.once('error', error => fail(error));
    child.once('close', code => {
      options.signal?.removeEventListener('abort', abort);
      if (!responseStarted) return fail(new Error(errorText.trim() || 'desktop update network request failed'));
      if (code === 0) body.end();
      else body.destroy(new Error(errorText.trim() || 'desktop update network request failed'));
    });
    child.stdin.once('error', error => fail(error));
    child.stdin.end(JSON.stringify({ url: url.href, headers: options.headers ?? {}, timeoutMs: options.timeoutMs ?? REQUEST_TIMEOUT_MS }));
  });
}

function assetDigest(asset) {
  if (asset.digest === undefined || asset.digest === null) return null;
  if (typeof asset.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/i.test(asset.digest)) {
    throw new Error('invalid GitHub release asset digest');
  }
  return asset.digest.slice(7).toLowerCase();
}

function checkedAsset(release, name, tag) {
  if (!Array.isArray(release.assets)) throw new Error('invalid GitHub release assets');
  const matches = release.assets.filter(asset => asset?.name === name);
  if (matches.length !== 1) throw new Error('missing or duplicate GitHub release asset: ' + name);
  const asset = matches[0];
  if (asset.state !== 'uploaded' || !Number.isSafeInteger(asset.size) || asset.size <= 0 ||
      typeof asset.browser_download_url !== 'string') throw new Error('invalid GitHub release asset metadata');
  const url = validUrl(asset.browser_download_url);
  if (url.hostname !== RELEASE_HOST || url.href !== releaseAssetUrl(tag, name)) {
    throw new Error('unexpected GitHub release asset URL');
  }
  assetDigest(asset);
  return { asset, url };
}

async function fetchGithubAsset(url, { fetchFn, signal, maxRedirects = MAX_REDIRECTS }) {
  let current = validUrl(url);
  for (let redirects = 0; ; redirects++) {
    const response = await fetchFn(current, {
      method: 'GET', redirect: 'manual', signal,
      headers: { Accept: 'application/octet-stream', 'Accept-Encoding': 'identity', 'Cache-Control': 'no-cache', 'User-Agent': 'Anyswitch-Desktop' },
      timeoutMs: signal === undefined ? REQUEST_TIMEOUT_MS : DOWNLOAD_TIMEOUT_MS,
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, url: current };
    const location = response.headers.get('location');
    response.body?.cancel().catch(() => {});
    if (!location || redirects >= maxRedirects) throw new Error('GitHub release redirect limit exceeded');
    const next = validUrl(new URL(location, current));
    if (!RELEASE_ASSET_HOSTS.has(next.hostname) || (next.hostname === RELEASE_HOST && !RELEASE_PATH.test(next.pathname))) {
      throw new Error('untrusted GitHub release redirect');
    }
    current = next;
  }
}

async function readResponseBody(body, maxSize) {
  if (!body) throw new Error('empty GitHub response');
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > maxSize) throw new Error('GitHub response too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function readAsset(assetInfo, { fetchFn, maxSize, signal }) {
  const { asset, url } = assetInfo;
  if (asset.size > maxSize) throw new Error('GitHub release asset too large');
  const { response } = await fetchGithubAsset(url, { fetchFn, signal });
  if (response.status !== 200) {
    response.body?.cancel().catch(() => {});
    throw new Error('GitHub release asset HTTP ' + response.status);
  }
  const length = response.headers.get('content-length');
  if (length !== null && length !== String(asset.size)) {
    await response.body?.cancel().catch(() => {});
    throw new Error('GitHub release asset size mismatch');
  }
  const chunks = [];
  const sha256 = createHash('sha256');
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxSize || size > asset.size) throw new Error('GitHub release asset too large');
    sha256.update(chunk);
    chunks.push(chunk);
  }
  if (size !== asset.size || (assetDigest(asset) && sha256.digest('hex') !== assetDigest(asset))) {
    throw new Error('GitHub release asset digest or size mismatch');
  }
  return Buffer.concat(chunks, size);
}

function candidateRelease(release, channel) {
  if (!release || typeof release !== 'object' || release.draft !== false ||
      typeof release.tag_name !== 'string' || typeof release.prerelease !== 'boolean') return null;
  const match = /^v(.+)$/.exec(release.tag_name);
  if (!match) return null;
  let parsed;
  try { parsed = parseVersion(match[1]); } catch { return null; }
  if (release.tag_name !== 'v' + match[1] || release.prerelease !== (parsed.prerelease.length > 0) ||
      (channel === 'stable' ? release.prerelease : !release.prerelease)) return null;
  return { release, version: match[1], tag: release.tag_name };
}

function nextPage(link, page) {
  if (!link) return null;
  const entries = link.split(',').map(part => /^\s*<([^>]+)>\s*;\s*rel="([a-z ]+)"\s*$/.exec(part));
  if (entries.some(entry => !entry)) throw new Error('invalid GitHub release pagination');
  const next = entries.filter(entry => entry[2].split(' ').includes('next'));
  if (!next.length) return null;
  const expected = API_URL.replace('page=1', 'page=' + (page + 1));
  if (next.length !== 1 || next[0][1] !== expected) throw new Error('invalid GitHub release pagination');
  return expected;
}

async function readReleasePage(url, page, fetchFn, signal) {
  const cached = releasePageCache.get(url);
  const headers = { Accept: 'application/vnd.github+json', 'Accept-Encoding': 'identity',
    'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'Anyswitch-Desktop',
    ...(cached?.etag ? { 'If-None-Match': cached.etag } : {}) };
  let response;
  try {
    response = await fetchFn(url, { method: 'GET', redirect: 'error', signal, headers });
  } catch (error) {
    throw new UpdateSourceError(error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'network_error', error?.message || 'GitHub Releases API request failed');
  }
  if (response.status === 304) {
    response.body?.cancel().catch(() => {});
    if (!cached) throw new Error('GitHub Releases API returned an uncached 304');
    return cached;
  }
  if (response.status !== 200) {
    response.body?.cancel().catch(() => {});
    const limited = response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0');
    throw new UpdateSourceError(limited ? 'rate_limited' : 'http_error', 'GitHub Releases API HTTP ' + response.status);
  }
  const length = response.headers.get('content-length');
  if (length !== null && Number(length) > API_MAX_SIZE) {
    response.body?.cancel().catch(() => {});
    throw new Error('GitHub Releases API response too large');
  }
  const bytes = await readResponseBody(response.body, API_MAX_SIZE);
  const releases = JSON.parse(bytes.toString('utf8'));
  if (!Array.isArray(releases) || releases.length > 100) throw new Error('invalid GitHub Releases API response');
  const result = { releases, link: response.headers.get('link'), etag: response.headers.get('etag') };
  if (result.etag) releasePageCache.set(url, result);
  else releasePageCache.delete(url);
  return result;
}

async function readGithubRelease({ currentVersion, channel, publicKey, fetchFn = globalThis.fetch }) {
  parseVersion(currentVersion);
  if (!['stable', 'preview'].includes(channel) || typeof fetchFn !== 'function') throw new Error('invalid GitHub release request');
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const releases = [];
  let endpoint = API_URL;
  let page = 0;
  let totalSize = 0;
  while (endpoint) {
    if (++page > MAX_RELEASE_PAGES) throw new Error('GitHub release pagination limit exceeded');
    const result = await readReleasePage(endpoint, page, fetchFn, signal);
    totalSize += Buffer.byteLength(JSON.stringify(result.releases));
    if (totalSize > API_MAX_TOTAL_SIZE) throw new Error('GitHub Releases API response too large');
    releases.push(...result.releases);
    endpoint = nextPage(result.link, page);
  }
  const candidates = releases.map(release => candidateRelease(release, channel)).filter(Boolean)
    .sort((a, b) => compareVersions(b.version, a.version));
  const selected = candidates[0];
  if (!selected) throw new UpdateSourceError('no_releases', 'no GitHub release for the requested channel');

  const { release, version, tag } = selected;
  const manifestInfo = checkedAsset(release, channel + '.json', tag);
  const signatureInfo = checkedAsset(release, channel + '.json.sig', tag);
  const installerInfo = checkedAsset(release, installerName(version), tag);
  const [bytes, signatureBytes] = await Promise.all([
    readAsset(manifestInfo, { fetchFn, maxSize: MAX_MANIFEST_SIZE, signal }),
    readAsset(signatureInfo, { fetchFn, maxSize: 90, signal }),
  ]);
  const signature = signatureBytes.toString('utf8');
  const manifest = verifyManifest(bytes, signature, { publicKey, channel, releaseTag: tag });
  if (manifest.version !== version || manifest.channel !== channel || manifest.url !== installerInfo.url.href ||
      manifest.size !== installerInfo.asset.size) throw new Error('GitHub release manifest does not match its assets');
  return { manifest, bytes, signature, releaseTag: tag, assetDigest: assetDigest(installerInfo.asset) };
}

async function downloadInstaller(manifest, expectedSha256, fetchFn, url, file, options) {
  if (!(url instanceof URL) || url.href !== manifest.url || options.sha512 !== manifest.sha512) {
    throw new Error('desktop download differs from signed manifest');
  }
  const abort = new AbortController();
  options.cancellationToken?.onCancel(() => abort.abort());
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
  const { response } = await fetchGithubAsset(url, { fetchFn, signal });
  if (response.status !== 200) {
    response.body?.cancel().catch(() => {});
    throw new Error('desktop download HTTP ' + response.status);
  }
  const length = response.headers.get('content-length');
  if (length !== null && length !== String(manifest.size)) {
    await response.body?.cancel().catch(() => {});
    throw new Error('desktop download size mismatch');
  }
  const sha512 = createHash('sha512');
  const sha256 = createHash('sha256');
  let size = 0;
  const check = new Transform({
    transform(chunk, _encoding, next) {
      size += chunk.length;
      if (size > manifest.size) return next(new Error('desktop download size mismatch'));
      sha512.update(chunk);
      sha256.update(chunk);
      next(null, chunk);
    },
    flush(next) {
      if (size !== manifest.size || sha512.digest('base64') !== manifest.sha512 ||
          (expectedSha256 && sha256.digest('hex') !== expectedSha256)) {
        return next(new Error('desktop download digest or size mismatch'));
      }
      next();
    },
  });
  const output = createWriteStream(file, { flags: 'wx', mode: 0o600 });
  let created = false;
  output.once('open', () => { created = true; });
  try {
    await pipeline(Readable.fromWeb(response.body), check, output, { signal });
  } catch (error) {
    if (created) await unlink(file).catch(() => {});
    throw error;
  }
}

function createDownload({ app, build, paths, manifest, assetDigest: expectedSha256, fetchFn, nodePath, networkScript }) {
  const { NsisUpdater, Provider } = require('electron-updater');
  class DesktopProvider extends Provider {
    constructor(options, _updater, runtimeOptions) {
      super({ ...runtimeOptions, isUseMultipleRangeRequest: false });
      this.info = options.signedInfo;
    }

    async getLatestVersion() { return this.info; }

    resolveFiles(info) {
      if (info !== this.info) throw new Error('unverified desktop update info');
      const file = this.info.files[0];
      return [{ url: new URL(file.url), info: file }];
    }
  }
  if (!fetchFn) fetchFn = createNodeFetch(nodePath, networkScript);
  const adapter = {
    whenReady: () => app.whenReady(), isPackaged: app.isPackaged, version: build.version,
    name: 'Anyswitch Desktop', baseCachePath: paths.root, userDataPath: paths.root,
  };
  class DesktopNsisDownload extends NsisUpdater {
    async loadUpdateConfig() { return { updaterCacheDirName: CACHE_DIRECTORY }; }
  }
  const updater = new DesktopNsisDownload(null, adapter);
  updater.logger = null;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.autoRunAppAfterInstall = false;
  updater.allowDowngrade = false;
  updater.disableWebInstaller = true;
  updater.disableDifferentialDownload = true;
  updater.httpExecutor = { download: (...args) => downloadInstaller(manifest, expectedSha256, fetchFn, ...args) };
  const file = Object.freeze({ url: manifest.url, size: manifest.size, sha512: manifest.sha512 });
  const signedInfo = Object.freeze({ version: manifest.version, files: Object.freeze([file]) });
  updater.setFeedURL({ provider: 'custom', updateProvider: DesktopProvider, signedInfo });
  return updater;
}

module.exports = { CACHE_DIRECTORY, createDownload, createNodeFetch, readGithubRelease, downloadInstaller };
