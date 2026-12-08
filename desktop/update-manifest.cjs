'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { lstat, open, readFile, realpath, rename, unlink } = require('node:fs/promises');
const { join, resolve } = require('node:path');

const MAX_INSTALLER_SIZE = 1024 ** 3;
const INSTALLED_SETUP = 'desktop-installed-setup.exe';
const RELEASE_FIELDS = ['assetName', 'channel', 'schema', 'sha256', 'size', 'tag', 'url', 'version'];
const RELEASE_FIELD_LIST = RELEASE_FIELDS.slice().sort().join(',');
const INSTALLER_FIELDS = ['sha256', 'sha512', 'size'];
const INSTALLER_FIELD_LIST = INSTALLER_FIELDS.join(',');
const REPOSITORY = 'Aurora0134/anyswitch-desktop';
const VERSION = /^(0|[1-9]\d{0,14})\.(0|[1-9]\d{0,14})\.(0|[1-9]\d{0,14})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const BUILD_ID = /^[0-9A-Za-z][0-9A-Za-z._-]{0,127}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const NUMERIC = /^\d+$/;

function parseVersion(value) {
  const match = typeof value === 'string' && value.length <= 128 && VERSION.exec(value);
  if (!match || match[0] !== value) throw new Error('invalid desktop version');
  const prerelease = match[4]?.split('.') ?? [];
  if (prerelease.some(part => NUMERIC.test(part) && part.length > 1 && part.startsWith('0'))) {
    throw new Error('invalid desktop prerelease');
  }
  return { release: match.slice(1, 4).map(Number), prerelease };
}

function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (left.release[i] !== right.release[i]) return left.release[i] > right.release[i] ? 1 : -1;
  }
  if (!left.prerelease.length || !right.prerelease.length) {
    return Math.sign(right.prerelease.length - left.prerelease.length);
  }
  for (let i = 0; i < Math.min(left.prerelease.length, right.prerelease.length); i++) {
    const x = left.prerelease[i];
    const y = right.prerelease[i];
    if (x === y) continue;
    const xNumeric = NUMERIC.test(x);
    const yNumeric = NUMERIC.test(y);
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    if (xNumeric && x.length !== y.length) return Math.sign(x.length - y.length);
    return x > y ? 1 : -1;
  }
  return Math.sign(left.prerelease.length - right.prerelease.length);
}

function validateIdentity({ version, buildId } = {}) {
  parseVersion(version);
  if (typeof buildId !== 'string' || !BUILD_ID.test(buildId) || buildId.trim() !== buildId) {
    throw new Error('invalid desktop build ID');
  }
}

function installerName(version) {
  parseVersion(version);
  return 'anyswitch-desktop-v' + version + '-win-x64-setup.exe';
}

function decodeBase64(value, size) {
  if (typeof value !== 'string' || value.length !== 4 * Math.ceil(size / 3)) throw new Error('invalid base64 length');
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length !== size || decoded.toString('base64') !== value) throw new Error('invalid base64');
  return decoded;
}

function validateInstallerDigest({ size, sha512 }) {
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_INSTALLER_SIZE) throw new Error('invalid desktop installer size');
  decodeBase64(sha512, 64);
}

function validateRestartArgs(args) {
  if (!Array.isArray(args) || args.length > 2 || new Set(args).size !== args.length ||
      args.some(arg => arg !== '--tray' && arg !== '--start-relay')) throw new Error('invalid desktop restart arguments');
  return [...args];
}

function validateSetupRecord(record, identity) {
  if (!record || typeof record !== 'object' || Array.isArray(record) || record.schema !== 1 ||
      Object.keys(record).sort().join(',') !== 'buildId,schema,sha512,size,version' ||
      record.version !== identity.version || record.buildId !== identity.buildId) {
    throw new Error('desktop installer record does not match the installed build');
  }
  validateInstallerDigest(record);
  return record;
}

async function readSetupRecord(installDir, identity) {
  const path = join(installDir, 'desktop-installed-setup.json');
  const info = await assertLocalPath(path);
  if (info.size === 0 || info.size > 1024) throw new Error('invalid desktop installer record size');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path));
  return validateSetupRecord(JSON.parse(text), identity);
}

function validateReleaseRecord(document, { channel } = {}) {
  if (!document || typeof document !== 'object' || Array.isArray(document) ||
      Object.keys(document).sort().join(',') !== RELEASE_FIELD_LIST) throw new Error('invalid desktop release fields');
  const { schema, channel: recordChannel, version, tag, assetName, url, size, sha256 } = document;
  if (schema !== 1 || !['stable', 'preview'].includes(recordChannel) ||
      (channel !== undefined && channel !== recordChannel) ||
      (recordChannel === 'stable' && parseVersion(version).prerelease.length > 0)) {
    throw new Error('invalid desktop release identity');
  }
  if (tag !== 'v' + version || assetName !== installerName(version)) throw new Error('invalid desktop release asset');
  const expected = new URL('https://github.com/' + REPOSITORY + '/releases/download/' + tag + '/' + assetName).href;
  if (url !== expected) throw new Error('invalid desktop release URL');
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_INSTALLER_SIZE) throw new Error('invalid desktop installer size');
  if (typeof sha256 !== 'string' || !SHA256.test(sha256)) throw new Error('invalid desktop installer SHA-256');
  return Object.freeze(document);
}

function validateInstallerSnapshot(snapshot, release) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) ||
      Object.keys(snapshot).sort().join(',') !== INSTALLER_FIELD_LIST) throw new Error('invalid desktop installer snapshot');
  if (snapshot.size !== release.size || snapshot.sha256 !== release.sha256) {
    throw new Error('desktop installer snapshot differs from its release');
  }
  decodeBase64(snapshot.sha512, 64);
  return Object.freeze(snapshot);
}

function samePath(left, right) {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function assertLocalPath(path, directory = false, options) {
  const info = await lstat(path, options);
  if (info.isSymbolicLink() || !(directory ? info.isDirectory() : info.isFile()) ||
      !samePath(path, await realpath(path))) throw new Error('unexpected desktop update path');
  return info;
}

async function readDirectoryIdentity(directory) {
  const { dev, ino } = await assertLocalPath(directory, true, { bigint: true });
  if (ino <= 0n) throw new Error('desktop install directory identity unavailable');
  return { volume: String(dev), fileId: String(ino) };
}

async function assertDirectoryIdentity(directory, expected) {
  const actual = await readDirectoryIdentity(directory);
  if (actual.volume !== expected.volume || actual.fileId !== expected.fileId) {
    throw new Error('desktop install directory instance changed');
  }
}

// A snapshot is hashed from the same stream that writes its exclusive destination.
async function digestInstaller(path, { destination, expected } = {}) {
  await assertLocalPath(path);
  const source = await open(path, 'r');
  let output;
  let created = false;
  let complete = false;
  try {
    const info = await source.stat();
    if (!info.isFile() || info.size <= 0 || info.size > MAX_INSTALLER_SIZE ||
        (expected && info.size !== expected.size)) throw new Error('desktop installer size mismatch');
    if (destination) {
      output = await open(destination, 'wx', 0o600);
      created = true;
    }
    const hash512 = createHash('sha512');
    const hash256 = createHash('sha256');
    let size = 0;
    for await (const chunk of source.createReadStream({ autoClose: false })) {
      size += chunk.length;
      if (size > info.size) throw new Error('desktop installer grew during verification');
      hash512.update(chunk);
      hash256.update(chunk);
      if (output) {
        for (let offset = 0; offset < chunk.length;) {
          const { bytesWritten } = await output.write(chunk, offset, chunk.length - offset);
          if (!bytesWritten) throw new Error('desktop installer snapshot write failed');
          offset += bytesWritten;
        }
      }
    }
    const sha512 = hash512.digest('base64');
    const sha256 = hash256.digest('hex');
    if (size !== info.size || (expected && (sha512 !== expected.sha512 ||
        (expected.sha256 !== undefined && sha256 !== expected.sha256)))) {
      throw new Error('desktop installer digest mismatch');
    }
    if (output) await output.sync();
    complete = true;
    return { size, sha256, sha512 };
  } finally {
    await source.close();
    if (output) await output.close();
    if (created && !complete) await unlink(destination).catch(() => {});
  }
}

async function atomicJson(path, value) {
  const bytes = Buffer.from(JSON.stringify(value) + '\n');
  const temporary = path + '.' + randomUUID() + '.tmp';
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally { await file.close(); }
    await rename(temporary, path);
    return bytes;
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

module.exports = {
  INSTALLED_SETUP, assertDirectoryIdentity, assertLocalPath, atomicJson, compareVersions, digestInstaller,
  installerName, parseVersion, readDirectoryIdentity, readSetupRecord, samePath, validateIdentity, validateInstallerSnapshot,
  validateReleaseRecord, validateRestartArgs, validateSetupRecord,
};
