'use strict';

const { createHash } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { rm } = require('node:fs/promises');
const { get } = require('node:https');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { installerName, validateReleaseRecord } = require('./update-manifest.cjs');

const REPOSITORY = 'Aurora0134/anyswitch-desktop';
const RELEASE_HOST = 'github.com';
const ASSET_HOSTS = new Set([RELEASE_HOST, 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const MAX_REDIRECTS = 5;
const DOWNLOAD_HEADERS = Object.freeze({
  Accept: 'application/octet-stream',
  'Accept-Encoding': 'identity',
  'Cache-Control': 'no-cache',
  'User-Agent': 'Anyswitch-Desktop',
});

class DesktopUpdateError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function installerAsset(release, channel) {
  const version = release?.version;
  const tag = release?.tag;
  if (typeof version !== 'string' || typeof tag !== 'string') {
    throw new DesktopUpdateError('invalid_release', 'desktop release identity unavailable');
  }
  const name = installerName(version);
  const matches = (Array.isArray(release.assets) ? release.assets : []).filter(asset => asset?.name === name);
  if (matches.length !== 1) throw new DesktopUpdateError('invalid_release', 'desktop release installer asset is missing or duplicated');
  const asset = matches[0];
  if (asset.state !== 'uploaded' || !Number.isSafeInteger(asset.size) || asset.size <= 0 ||
      typeof asset.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/i.test(asset.digest) ||
      typeof asset.browser_download_url !== 'string') {
    throw new DesktopUpdateError('invalid_release', 'desktop release installer asset is incomplete');
  }
  let url;
  try { url = new URL(asset.browser_download_url); }
  catch { throw new DesktopUpdateError('invalid_release', 'desktop release installer URL is invalid'); }
  const expectedPath = '/' + REPOSITORY + '/releases/download/' + tag + '/' + name;
  if (url.href !== asset.browser_download_url || url.protocol !== 'https:' || url.username || url.password ||
      url.port || url.search || url.hash || url.hostname !== RELEASE_HOST ||
      decodeURIComponent(url.pathname) !== expectedPath) {
    throw new DesktopUpdateError('invalid_release', 'desktop release installer URL is not official');
  }
  const record = {
    schema: 1, channel, version, tag, assetName: name, url: url.href,
    size: asset.size, sha256: asset.digest.slice(7).toLowerCase(),
  };
  return validateReleaseRecord(record, { channel });
}

function releaseRecord(result, channel) {
  if (result?.state !== 'update_available' || !result.release) {
    throw new DesktopUpdateError('unavailable', 'desktop update unavailable');
  }
  return installerAsset({ ...result.release, assets: result.assets }, channel);
}

function tagRecord(result, expected, channel) {
  if (result?.state !== 'ok' || !result.release) {
    throw new DesktopUpdateError(result?.errorCode || 'update_unavailable', 'desktop release recheck failed');
  }
  if (result.release.tag !== expected.tag) {
    throw new DesktopUpdateError('invalid_release', 'desktop release tag changed');
  }
  const record = installerAsset({ ...result.release, assets: result.assets }, channel);
  if (record.version !== expected.version || record.tag !== expected.tag || record.channel !== expected.channel ||
      record.assetName !== expected.assetName || record.url !== expected.url ||
      record.size !== expected.size || record.sha256 !== expected.sha256) {
    throw new DesktopUpdateError('asset_changed', 'desktop release installer asset changed');
  }
  return record;
}

function headerBag(headers) {
  return {
    get(name) {
      const value = headers[String(name).toLowerCase()];
      return Array.isArray(value) ? value.join(', ') : value ?? null;
    },
  };
}

function openHttps(url, { signal, headers } = {}) {
  return new Promise((resolve, reject) => {
    const request = get(url, { signal, headers, rejectUnauthorized: true }, response => {
      resolve({
        status: response.statusCode,
        headers: headerBag(response.headers),
        stream: response,
        close() { response.destroy(); },
      });
    });
    request.once('error', reject);
  });
}

function redirectTarget(current, location, record) {
  if (typeof location !== 'string' || !location) {
    throw new DesktopUpdateError('unsafe_redirect', 'desktop download redirect is missing');
  }
  let next;
  try { next = new URL(location, current); }
  catch { throw new DesktopUpdateError('unsafe_redirect', 'desktop download redirect is invalid'); }
  if (next.protocol !== 'https:' || next.username || next.password || next.hash || (next.port && next.port !== '443')) {
    throw new DesktopUpdateError('unsafe_redirect', 'desktop download redirect is unsafe');
  }
  if (next.hostname === RELEASE_HOST) {
    if (next.search || decodeURIComponent(next.pathname) !== new URL(record.url).pathname) {
      throw new DesktopUpdateError('unsafe_redirect', 'desktop download redirect leaves the official asset');
    }
  } else if (!ASSET_HOSTS.has(next.hostname)) {
    throw new DesktopUpdateError('unsafe_redirect', 'desktop download redirect leaves GitHub');
  }
  return next;
}

function createDownloader({ openDirect = openHttps, loadNetwork = null } = {}) {
  let networkPromise = null;
  let proxyPromise = null;

  function network() {
    if (!loadNetwork) return Promise.resolve(null);
    networkPromise ??= Promise.resolve().then(() => loadNetwork()).catch(error => {
      networkPromise = null;
      throw error;
    });
    return networkPromise;
  }

  function resolveProxy() {
    if (!loadNetwork) return Promise.resolve(null);
    proxyPromise ??= network()
      .then(module => module?.resolveHttpProxy?.() ?? null)
      .catch(() => null);
    return proxyPromise;
  }

  async function openUrl(url, options) {
    try {
      return await openDirect(url, options);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const proxyUrl = await resolveProxy();
      if (!proxyUrl) throw error;
      const module = await network();
      if (typeof module?.openViaProxy !== 'function') throw error;
      return module.openViaProxy({ url: url.href, proxyUrl, headers: options.headers, signal: options.signal });
    }
  }

  async function openAsset(record, options) {
    let current = new URL(record.url);
    for (let redirects = 0; ; redirects++) {
      const response = await openUrl(current, { ...options, headers: DOWNLOAD_HEADERS });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get('location');
      response.close?.();
      if (!location) throw new DesktopUpdateError('unsafe_redirect', 'desktop download redirect is missing');
      if (redirects >= MAX_REDIRECTS) throw new DesktopUpdateError('unsafe_redirect', 'desktop download redirect limit exceeded');
      current = redirectTarget(current, location, record);
    }
  }

  async function download(record, destination, { signal } = {}) {
    validateReleaseRecord(record, { channel: record.channel });
    const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await openAsset(record, { signal: requestSignal });
    if (response.status !== 200) {
      response.close?.();
      throw new DesktopUpdateError('http_error', 'desktop download HTTP ' + response.status);
    }
    const length = response.headers.get('content-length');
    if (length !== null && length !== undefined && length !== String(record.size)) {
      response.close?.();
      throw new DesktopUpdateError('invalid_size', 'desktop download size mismatch');
    }
    const hash256 = createHash('sha256');
    const hash512 = createHash('sha512');
    let size = 0;
    let snapshot = null;
    const check = new Transform({
      transform(chunk, _encoding, next) {
        size += chunk.length;
        if (size > record.size) {
          next(new DesktopUpdateError('invalid_size', 'desktop download size mismatch'));
          return;
        }
        hash256.update(chunk);
        hash512.update(chunk);
        next(null, chunk);
      },
      flush(next) {
        const actual256 = hash256.digest('hex');
        const actual512 = hash512.digest('base64');
        if (size !== record.size || actual256 !== record.sha256) {
          next(new DesktopUpdateError('invalid_digest', 'desktop download digest or size mismatch'));
          return;
        }
        snapshot = { size, sha256: actual256, sha512: actual512 };
        next();
      },
    });
    const output = createWriteStream(destination, { flags: 'wx', mode: 0o600 });
    let created = false;
    output.once('open', () => { created = true; });
    try {
      await pipeline(response.stream, check, output, { signal: requestSignal });
    } catch (error) {
      if (created) await rm(destination, { force: true }).catch(() => {});
      throw error;
    } finally {
      response.close?.();
    }
    if (!snapshot) {
      if (created) await rm(destination, { force: true }).catch(() => {});
      throw new DesktopUpdateError('invalid_digest', 'desktop download did not verify');
    }
    return snapshot;
  }

  return { download };
}

module.exports = { createDownloader, releaseRecord, tagRecord };
