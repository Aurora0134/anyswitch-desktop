'use strict';

const { createHash } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { unlink } = require('node:fs/promises');
const { get } = require('node:https');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { NsisUpdater, Provider } = require('electron-updater');
const { MAX_MANIFEST_SIZE, parseFeedUrl, verifyManifest } = require('./update-manifest.cjs');

const CACHE_DIRECTORY = 'desktop-update-cache';
const REQUEST_TIMEOUT_MS = 20_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

function request(url, signal) {
  return new Promise((resolve, reject) => {
    const req = get(url, { signal, rejectUnauthorized: true, headers: { 'Cache-Control': 'no-cache' } }, response => {
      // No redirects, cookies or unsigned alternate sources.
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error('desktop feed HTTP ' + response.statusCode));
        return;
      }
      resolve(response);
    });
    req.once('error', reject);
  });
}

async function readResponse(url, maxSize, signal) {
  const response = await request(url, signal);
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > maxSize) throw new Error('desktop feed response too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function readSignedRelease(trust) {
  const base = parseFeedUrl(trust.feedUrl);
  if (!['stable', 'preview'].includes(trust.channel)) throw new Error('invalid desktop update channel');
  const name = trust.channel + '.json';
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const [bytes, signature] = await Promise.all([
    readResponse(new URL(name, base), MAX_MANIFEST_SIZE, signal),
    readResponse(new URL(name + '.sig', base), 90, signal),
  ]);
  const detached = signature.toString('utf8');
  const manifest = verifyManifest(bytes, detached, trust);
  return { manifest, bytes, signature: detached };
}

class SignedDesktopProvider extends Provider {
  constructor(options, _updater, runtimeOptions) {
    super({ ...runtimeOptions, isUseMultipleRangeRequest: false });
    this.info = options.signedInfo;
  }

  async getLatestVersion() {
    return this.info;
  }

  resolveFiles(info) {
    if (info !== this.info) throw new Error('unverified desktop update info');
    const file = this.info.files[0];
    return [{ url: new URL(file.url), info: file }];
  }
}

async function downloadInstaller(manifest, url, file, options) {
  if (!(url instanceof URL) || url.href !== manifest.url || options.sha512 !== manifest.sha512) {
    throw new Error('desktop download differs from signed manifest');
  }
  const abort = new AbortController();
  options.cancellationToken?.onCancel(() => abort.abort());
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
  const response = await request(url, signal);
  const length = response.headers['content-length'];
  if (length !== undefined && length !== String(manifest.size)) {
    response.destroy();
    throw new Error('desktop download size mismatch');
  }
  const hash = createHash('sha512');
  let size = 0;
  const check = new Transform({
    transform(chunk, _encoding, next) {
      size += chunk.length;
      if (size > manifest.size) return next(new Error('desktop download size mismatch'));
      hash.update(chunk);
      next(null, chunk);
    },
    flush(next) {
      if (size !== manifest.size || hash.digest('base64') !== manifest.sha512) {
        return next(new Error('desktop download digest or size mismatch'));
      }
      next();
    },
  });
  const output = createWriteStream(file, { flags: 'wx', mode: 0o600 });
  let created = false;
  output.once('open', () => { created = true; });
  try {
    await pipeline(response, check, output, { signal });
  } catch (error) {
    if (created) await unlink(file).catch(() => {});
    throw error;
  }
}

class DesktopNsisDownload extends NsisUpdater {
  // Keep upstream download/cache mechanics and no disk-supplied provider or cache settings.
  async loadUpdateConfig() {
    return { updaterCacheDirName: CACHE_DIRECTORY };
  }
}

function createDownload({ app, build, paths, manifest }) {
  const adapter = {
    whenReady: () => app.whenReady(),
    isPackaged: app.isPackaged,
    version: build.version,
    name: 'Anyswitch Desktop',
    baseCachePath: paths.root,
    userDataPath: paths.root,
  };
  const updater = new DesktopNsisDownload(null, adapter);
  updater.logger = null;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.autoRunAppAfterInstall = false;
  updater.allowDowngrade = false;
  updater.disableWebInstaller = true;
  updater.disableDifferentialDownload = true;
  updater.httpExecutor = { download: (...args) => downloadInstaller(manifest, ...args) };
  const file = Object.freeze({ url: manifest.url, size: manifest.size, sha512: manifest.sha512 });
  const signedInfo = Object.freeze({ version: manifest.version, files: Object.freeze([file]) });
  updater.setFeedURL({ provider: 'custom', updateProvider: SignedDesktopProvider, signedInfo });
  return updater;
}

module.exports = { CACHE_DIRECTORY, createDownload, readSignedRelease };
