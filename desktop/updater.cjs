'use strict';

const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { copyFile, link, mkdir, readFile, rm, writeFile } = require('node:fs/promises');
const { constants } = require('node:fs');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const {
  INSTALLED_SETUP, assertLocalPath, atomicJson, compareVersions, digestInstaller, installerName,
  parseVersion, readDirectoryIdentity, readSetupRecord, samePath, validateIdentity, validateInstallerSnapshot,
  validateReleaseRecord, validateRestartArgs,
} = require('./update-manifest.cjs');

const BASE = '/panel/api/self-update';
const CACHE = 'desktop-update-cache';
const CHECK_TTL = 10 * 60_000;
const CLIENT = { clientId: 'anyswitch', action: 'update' };
const FAILED = '更新失败，请重新检查更新';
const RUN_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const NEXT = 'update-setup.exe';
const PREVIOUS = 'previous-setup.exe';
const RETAINED_SETUPS = [NEXT, PREVIOUS].map(name => [name, name.replace('.exe', '-retained.exe')]);
const APP_EXE = 'AnyswitchDesktop.exe';
const NODE = 'node.exe';
// dev 同步写入的构建编号都以它开头。
const DEV_BUILD_PREFIX = 'dev-';
// 开发版本不参与更新安装：这是一条状态，不是故障。
const DEV_BUILD_MESSAGE = '当前为开发版本，不支持应用更新。请先还原官方版本后再更新。';
const RUNNER = 'update-recovery.mjs';
const MANIFEST = 'update-manifest.cjs';

const reply = (status, body) => ({ status, body });
const fail = (status, error, message) => reply(status, { ok: false, error, ...(message && { message }) });
const stamp = () => new Date().toISOString();

function outcome(run, result, phase = run.phase) {
  return { ...run, state: 'done', phase, finishedAt: stamp(), ...result };
}

async function readJson(path) {
  try {
    const info = await assertLocalPath(path);
    if (info.size > 64 * 1024) return null;
    return JSON.parse(await readFile(path, 'utf8'));
  } catch { return null; }
}

async function makeDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await assertLocalPath(path, true);
}

function startInfo(run) {
  const { runId, step, channel, targetVersion } = run;
  return { ok: true, ...CLIENT, runId, step, channel, targetVersion };
}

function newRun(release) {
  return {
    ok: true, ...CLIENT, runId: randomUUID(), state: 'running', phase: 'staging', step: 'download',
    startedAt: stamp(), channel: release.channel, targetVersion: release.version, targetTag: release.tag,
  };
}

function publicRun(run) {
  if (!run) return null;
  const { workerPid: _worker, transactionId: _transaction, installerState, ...display } = run;
  return installerState === 'unconfirmed' ? { ...display, installerState } : display;
}

function newer(release, build) {
  return compareVersions(release.version, build.version) > 0;
}

function packedTrust(app, build) {
  if (!app.isPackaged || process.platform !== 'win32' || process.arch !== 'x64') return null;
  try {
    validateIdentity(build);
    if (app.getVersion() !== build.version) return null;
    return Object.freeze({ version: build.version, buildId: build.buildId });
  } catch { return null; }
}

// dev 同步写入的构建编号带 dev- 前缀：这类构建不参与更新安装。
function isDevBuild(build) {
  return typeof build?.buildId === 'string' && build.buildId.startsWith(DEV_BUILD_PREFIX);
}

function releaseView(release) {
  if (!release) return null;
  return {
    version: release.version, tag: release.tag,
    prerelease: release.prerelease === true || parseVersion(release.version).prerelease.length > 0,
    url: release.url ?? null, publishedAt: release.publishedAt ?? null,
  };
}

function runtimeReleaseSource(runtime) {
  const service = async () => {
    if (typeof runtime.getUpdateReleaseService !== 'function') throw new Error('desktop update service unavailable');
    return runtime.getUpdateReleaseService();
  };
  return {
    getAppRelease: async options => (await service()).getAppRelease(options),
    getAppReleaseTag: async (tag, options) => (await service()).getAppReleaseTag(tag, options),
  };
}

function runtimeInstallerDownloader(runtime) {
  const { createDownloader } = require('./update-provider.cjs');
  return createDownloader({
    loadNetwork: () => (typeof runtime.loadUpdateNetwork === 'function' ? runtime.loadUpdateNetwork() : null),
  });
}

function installerPath(paths, release) {
  return join(paths.cache, installerName(release.version));
}

function outsideInstall(path, installDir) {
  const child = relative(installDir, path);
  return child === '..' || child.startsWith('..' + sep) || isAbsolute(child);
}

function strictlyWithin(root, path) {
  return !samePath(root, path) && !outsideInstall(path, root);
}

async function checkIsolation(runtime, installDir, dataDir) {
  const sandbox = process.env.ANYSWITCH_DESKTOP_SANDBOX_ROOT;
  if (!runtime.isolated && !sandbox) return;
  if (!runtime.isolated || !sandbox || !isAbsolute(sandbox)) throw new Error('desktop update sandbox unavailable');
  const root = resolve(sandbox);
  if (dirname(root) === root || !strictlyWithin(root, installDir) || !strictlyWithin(root, dataDir) ||
      !outsideInstall(installDir, dataDir)) throw new Error('desktop update paths leave the sandbox');
  await assertLocalPath(root, true);
}

async function prepareRecovery({ paths, run, release, installer, build, runtime }) {
  const appExe = resolve(process.execPath);
  const installDir = dirname(appExe);
  if (basename(appExe).toLowerCase() !== APP_EXE.toLowerCase() ||
      !samePath(process.resourcesPath, join(installDir, 'resources')) || !outsideInstall(paths.root, installDir)) {
    throw new Error('unexpected desktop install layout');
  }
  await checkIsolation(runtime, installDir, resolve(runtime.dataRoot));
  const installIdentity = await readDirectoryIdentity(installDir);
  await assertLocalPath(appExe);
  const backup = await readSetupRecord(installDir, build);
  const node = resolve(runtime.nodePath);
  if (!samePath(node, join(process.resourcesPath, 'node', NODE))) throw new Error('unexpected desktop Node runtime');
  await assertLocalPath(node);

  const dir = join(paths.transactions, run.transactionId);
  await mkdir(dir, { mode: 0o700 });
  let worker;
  try {
    await assertLocalPath(dir, true);
    const verifiedRelease = validateReleaseRecord(release, { channel: run.channel });
    const verifiedInstaller = validateInstallerSnapshot(installer, verifiedRelease);
    if (!newer(verifiedRelease, build) || verifiedRelease.version !== run.targetVersion ||
        verifiedRelease.tag !== run.targetTag) throw new Error('desktop update no longer newer');
    await digestInstaller(installerPath(paths, verifiedRelease), { destination: join(dir, NEXT), expected: verifiedInstaller });
    await digestInstaller(join(installDir, INSTALLED_SETUP), { destination: join(dir, PREVIOUS), expected: backup });
    // Keep the verified bytes when the runner removes its execution paths before writing the result.
    for (const [name, retained] of RETAINED_SETUPS) await link(join(dir, name), join(dir, retained));
    for (const name of [RUNNER, MANIFEST]) {
      // Electron reads these from app.asar; the bundled Node process has no ASAR support.
      await writeFile(join(dir, name), await readFile(join(__dirname, name)), { flag: 'wx', mode: 0o600 });
    }
    await copyFile(node, join(dir, NODE), constants.COPYFILE_EXCL);
    const transaction = {
      schema: 1, run, installDir, installIdentity,
      appExe, parentPid: process.pid, backup, panelUrl: runtime.panelUrl,
      before: { version: build.version, buildId: build.buildId },
      release: verifiedRelease, installer: verifiedInstaller,
    };
    const transactionFile = join(dir, 'transaction.json');
    const bytes = await atomicJson(transactionFile, transaction);
    const transactionHash = createHash('sha512').update(bytes).digest('base64');
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      !['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE'].includes(name.toUpperCase())));
    worker = spawn(join(dir, NODE), [join(dir, RUNNER), transactionHash], {
      cwd: dir, env, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    });
    // Keep the spawn error event handled after the readiness await.
    worker.on('error', error => { console.warn('Desktop update worker:', error.message); });
    await waitForWorker(worker, 'ready', transactionHash, 15_000);
    worker.channel.unref();
    worker.unref();
    return { worker, transactionHash, authorized: false };
  } catch (error) {
    if (worker?.connected) {
      worker.disconnect();
    } else {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }
}

function waitForWorker(worker, type, transactionHash, timeout, send = false) {
  return new Promise((done, reject) => {
    const timer = setTimeout(() => finish(new Error('desktop update runner did not acknowledge ' + type)), timeout);
    const gone = () => finish(new Error('desktop update runner disconnected'));
    const message = value => { if (value?.type === type && value.transactionHash === transactionHash) finish(); };
    function finish(error) {
      clearTimeout(timer);
      worker.off('message', message);
      worker.off('disconnect', gone);
      worker.off('error', finish);
      if (error) reject(error);
      else done();
    }
    worker.on('message', message);
    worker.once('disconnect', gone);
    worker.once('error', finish);
    if (send) worker.send({ type: 'prepare-exit', transactionHash }, error => { if (error) finish(error); });
  });
}

function workerGone(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

function createDesktopUpdater({
  app, build, runtime, onInstall, argv = process.argv, verifyInstalled = false, migrationCommitted = false,
  releaseSource, installerDownloader,
}) {
  // A first-migration retained instance carries the health-file startup
  // argument, so its updater starts out disabled exactly like the update
  // runner's own health probe: until the migration accepts its proof the
  // instance must not speak for the installed product. The shell rebuilds
  // the updater with migrationCommitted once the same PID is promoted,
  // which grants the production trust without a restart. The update
  // runner's own probe restarts stay untrusted for their whole lifetime.
  const isHealthProbe = verifyInstalled !== true && !migrationCommitted
    && argv.some(arg => arg.startsWith('--desktop-health-file='));
  const trust = isHealthProbe ? null : packedTrust(app, build);
  // 开发构建不参与更新安装：安装记账描述的是官方安装包，dev 身份与它没有对应
  // 关系，继续走到准备阶段只会报一条看不懂的失败。检查更新照常可用。
  const devBuild = isDevBuild(build);
  const source = releaseSource ?? runtimeReleaseSource(runtime);
  const downloader = installerDownloader ?? runtimeInstallerDownloader(runtime);
  const cache = new Map();
  const checking = new Map();
  let storage;
  let disposed = false;
  let operation = null;
  let downloadAbort = null;
  let latestDownload = null;
  let readingStaged = null;
  let readingApply = null;
  let prepared = null;

  function getPaths() {
    if (!storage) storage = (async () => {
      if (typeof runtime.dataRoot !== 'string' || !isAbsolute(runtime.dataRoot)) throw new Error('desktop data root unavailable');
      await makeDirectory(resolve(runtime.dataRoot));
      const root = join(runtime.dataRoot, 'desktop-updates');
      const paths = {
        root, cache: join(root, CACHE, 'pending'), transactions: join(root, 'transactions'),
        staged: join(root, 'staged.json'), apply: join(root, 'apply.json'), download: join(root, 'download.json'),
      };
      await makeDirectory(paths.root);
      await makeDirectory(paths.cache);
      await makeDirectory(paths.transactions);
      return paths;
    })().catch(error => { storage = null; throw error; });
    return storage;
  }

  async function settings() {
    try {
      const config = await runtime.readUpdateSettings();
      return { channel: config.updateChannel === 'preview' ? 'preview' : 'stable',
        auto: (config.autoDownloadUpdate ?? config.autoDownloadUpdates) === true };
    } catch { return { channel: 'stable', auto: false }; }
  }

  async function check(channel, force) {
    const base = { currentVersion: build?.version ?? null, edition: 'desktop', channel, track: channel, drift: null, dev: devBuild };
    const unavailable = (errorCode = 'update_unavailable') => ({
      status: { ...base, state: 'error', checkedAt: stamp(), release: null, errorCode },
    });
    if (!trust || disposed) return unavailable();
    while (checking.has(channel)) {
      if (!force) return checking.get(channel);
      await checking.get(channel);
    }
    const prior = cache.get(channel);
    if (!force && prior && Date.now() - prior.at < CHECK_TTL) return prior.value;
    const pending = Promise.resolve().then(async () => {
      try {
        const result = await source.getAppRelease({ channel, force });
        if (result?.state === 'update_available') {
          const { releaseRecord } = require('./update-provider.cjs');
          const record = releaseRecord(result, channel);
          if (!newer(record, trust)) throw Object.assign(new Error('desktop update no longer newer'), { code: 'invalid_release' });
          const value = { status: { ...base, state: 'update_available', checkedAt: stamp(), release: releaseView(result.release), errorCode: null }, record };
          cache.set(channel, { at: Date.now(), value });
          return value;
        }
        if (['current', 'ahead', 'no_releases'].includes(result?.state)) {
          const value = { status: { ...base, state: result.state, checkedAt: stamp(), release: releaseView(result.release), errorCode: null } };
          cache.set(channel, { at: Date.now(), value });
          return value;
        }
        cache.delete(channel);
        return unavailable(result?.errorCode || 'update_unavailable');
      } catch (error) {
        cache.delete(channel);
        console.warn('Desktop update check:', error.message);
        const code = ['invalid_release', 'asset_changed', 'release_missing', 'release_ineligible',
          'rate_limited', 'network_error', 'timeout', 'http_error', 'invalid_response', 'response_too_large'].includes(error?.code)
          ? error.code : 'update_unavailable';
        return unavailable(code);
      } finally { checking.delete(channel); }
    });
    checking.set(channel, pending);
    return pending;
  }

  async function discardCachedInstaller(paths, release) {
    // Only remove this fixed filename and any leftover downloader index.
    await assertLocalPath(paths.cache, true);
    await Promise.all([installerPath(paths, release), join(paths.cache, 'update-info.json')]
      .map(file => rm(file, { force: true })));
  }

  async function discardStaged(paths, selected) {
    await rm(paths.staged, { force: true });
    await discardCachedInstaller(paths, selected.release).catch(cleanup => console.warn('Desktop update cache:', cleanup.message));
    const previous = latestDownload ?? await readJson(paths.download);
    if (previous?.runId === selected.run.runId) {
      latestDownload = null;
      await rm(paths.download, { force: true });
    }
  }

  async function inspectStaged(paths) {
    const saved = await readJson(paths.staged);
    const run = saved?.run;
    if (!RUN_ID.test(run?.runId) || run.state !== 'done' || run.outcome !== 'downloaded') return null;
    let release;
    try {
      release = validateReleaseRecord(saved.release, { channel: run.channel });
      if (!newer(release, trust) || run.targetVersion !== release.version || run.targetTag !== release.tag) return null;
    } catch { return null; }
    try {
      const installer = validateInstallerSnapshot(saved.installer, release);
      await digestInstaller(installerPath(paths, release), { expected: installer });
      return { run, release, installer };
    } catch (error) {
      console.warn('Desktop staged download:', error.message);
      await rm(paths.staged, { force: true });
      await discardCachedInstaller(paths, release).catch(cleanup => console.warn('Desktop update cache:', cleanup.message));
      const previous = latestDownload ?? await readJson(paths.download);
      if (previous?.runId === run.runId) await persistDownload(paths, outcome(run, { outcome: 'failed', message: FAILED }));
      return null;
    }
  }

  async function staged(paths, channel) {
    if (!trust) return null;
    if (!readingStaged) readingStaged = inspectStaged(paths).finally(() => { readingStaged = null; });
    const selected = await readingStaged;
    return channel === undefined || selected?.run.channel === channel ? selected : null;
  }

  function applyStatus(paths) {
    if (!readingApply) readingApply = inspectApplyStatus(paths).finally(() => { readingApply = null; });
    return readingApply;
  }

  async function inspectApplyStatus(paths) {
    let apply = await readJson(paths.apply);
    if (!RUN_ID.test(apply?.runId)) return null;
    if (apply.installerState === 'unconfirmed') return apply;
    if (apply.state === 'running' && workerGone(apply.workerPid)) {
      const final = await readJson(paths.apply);
      if (final?.state !== 'running' || final.transactionId !== apply.transactionId || final.workerPid !== apply.workerPid) return final;
      if (final.installerState === 'unconfirmed') return final;
      const { installerState, ...run } = final;
      // The installer can outlive the runner. Only an explicitly prepared run is safe to retry.
      const failed = outcome(run, { outcome: 'failed', message: FAILED,
        ...(installerState !== 'prepared' && { installerState: 'unconfirmed' }) });
      await atomicJson(paths.apply, failed);
      apply = failed;
    }
    if (apply.state === 'done' && apply.installerState !== 'unconfirmed' && RUN_ID.test(apply.transactionId) && workerGone(apply.workerPid)) {
      // Node cannot delete its running executable on Windows.
      const dir = join(paths.transactions, apply.transactionId);
      const files = [NODE, ...RETAINED_SETUPS.map(([, retained]) => retained)];
      void assertLocalPath(dir, true).then(() => Promise.all(files.map(name => rm(join(dir, name), { force: true })))).catch(() => {});
    }
    return apply;
  }

  async function last(paths, install) {
    const download = latestDownload ?? await readJson(paths.download);
    return [install?.state === 'done' ? install : null, download].filter(Boolean)
      .sort((a, b) => String(b.finishedAt).localeCompare(String(a.finishedAt)))[0] ?? null;
  }

  async function persistDownload(paths, run) {
    latestDownload = run;
    await atomicJson(paths.download, run);
  }

  async function download(paths, run, release, previous) {
    let expected;
    try {
      const verified = validateReleaseRecord(release, { channel: run.channel });
      if (!newer(verified, trust)) throw new Error('desktop update no longer newer');
      await assertLocalPath(paths.cache, true);
      expected = installerPath(paths, verified);
      await rm(expected, { force: true });
      const controller = new AbortController();
      downloadAbort = controller;
      const snapshot = await downloader.download(verified, expected, { signal: controller.signal });
      if (!snapshot || snapshot.size !== verified.size || snapshot.sha256 !== verified.sha256) {
        throw new Error('desktop download does not match the GitHub release');
      }
      const installer = validateInstallerSnapshot({ size: snapshot.size, sha256: snapshot.sha256, sha512: snapshot.sha512 }, verified);
      await digestInstaller(expected, { expected: installer });
      if (disposed) {
        await rm(expected, { force: true }).catch(() => {});
        return;
      }
      const done = outcome(run, { outcome: 'downloaded', message: '已下载 ' + verified.version + '，应用后生效',
        beforeVersion: trust.version, latestVersion: verified.version }, 'staged');
      await atomicJson(paths.staged, { run: done, release: verified, installer });
      await persistDownload(paths, done);
      if (previous) await discardCachedInstaller(paths, previous.release).catch(() => {});
    } catch (error) {
      if (expected) await rm(expected, { force: true }).catch(() => {});
      if (!disposed) {
        console.warn('Desktop update download:', error.message);
        await persistDownload(paths, outcome(run, { outcome: 'failed', message: FAILED })).catch(() => {});
      }
    } finally {
      downloadAbort = null;
      operation = null;
    }
  }

  async function startDownload(paths, channel, automatic) {
    if (devBuild) return fail(409, 'dev_build', DEV_BUILD_MESSAGE);
    if (!trust || disposed) return fail(409, 'no_update', '当前没有可安装的更新，请先检查更新');
    if (operation || (await applyStatus(paths))?.state === 'running') return fail(409, 'busy', '已有更新任务在进行中，请等待完成');
    if (operation || disposed) return fail(409, 'busy', '已有更新任务在进行中，请等待完成');
    operation = { kind: 'check', run: null };
    let started = false;
    try {
      const saved = await staged(paths);
      const existing = saved?.run.channel === channel ? saved : null;
      const result = await check(channel, !automatic);
      if (existing && (!result.record || !newer(result.record, existing.release))) {
        return reply(202, startInfo(existing.run));
      }
      if (disposed || result.status.state !== 'update_available') return fail(409, 'no_update', '当前没有可安装的更新，请先检查更新');
      const run = newRun(result.record);
      // A stable release may be selected on either channel. Its installer
      // has one filename, so don't unlink it and fetch the same bytes again.
      if (saved?.release.version === result.record.version &&
          saved.release.sha256 === result.record.sha256 && saved.release.size === result.record.size) {
        const done = { ...saved.run, runId: run.runId, channel };
        await atomicJson(paths.staged, { run: done, release: result.record, installer: saved.installer });
        await persistDownload(paths, done);
        return reply(202, startInfo(done));
      }
      operation = { kind: 'download', run };
      started = true;
      void download(paths, run, result.record, existing);
      return reply(202, startInfo(run));
    } finally { if (!started) operation = null; }
  }

  async function apply(paths, channel, runId) {
    if (devBuild) return fail(409, 'dev_build', DEV_BUILD_MESSAGE);
    if (runtime.isolated || process.env.ANYSWITCH_DESKTOP_SANDBOX_ROOT) return fail(409, 'update_unavailable', FAILED);
    if (operation) return fail(409, 'busy', '已有更新任务在进行中，请等待完成');
    const install = await applyStatus(paths);
    if (install?.installerState === 'unconfirmed') return fail(409, 'update_unavailable', FAILED);
    if (operation || install?.state === 'running' || disposed || typeof onInstall !== 'function') {
      return fail(409, 'busy', '已有更新任务在进行中，请等待完成');
    }
    operation = { kind: 'apply', run: null };
    let run;
    try {
      const selected = await staged(paths, channel);
      if (!selected || selected.run.runId !== runId) return fail(409, 'no_staged', '没有已下载待应用的更新，请先检查更新');
      const { tagRecord } = require('./update-provider.cjs');
      let release;
      try {
        release = tagRecord(await source.getAppReleaseTag(selected.release.tag, { force: true }), selected.release, channel);
      } catch (error) {
        if (['asset_changed', 'release_missing', 'release_ineligible'].includes(error?.code)) {
          await discardStaged(paths, selected);
          return fail(409, 'no_staged', '没有已下载待应用的更新，请先检查更新');
        }
        throw error;
      }
      run = { ...startInfo(selected.run), step: 'apply', state: 'running', phase: 'installing',
        targetTag: release.tag, startedAt: stamp(), transactionId: randomUUID() };
      operation.run = run;
      prepared = await prepareRecovery({ paths, run, release, installer: selected.installer, build: trust, runtime });
      if (disposed) throw new Error('desktop updater is disposed');
      run.workerPid = prepared.worker.pid;
      await atomicJson(paths.apply, { ...run, installerState: 'prepared' });
      const handoff = prepared;
      let acknowledged = false;
      const afterResponse = async () => {
        if (disposed || acknowledged || operation || !handoff.worker.connected) return;
        acknowledged = true;
        operation = { kind: 'apply', run };
        let committed = false;
        try {
          await onInstall({ exitForInstall: async (restartArgs) => {
            if (committed) return;
            if (disposed) throw new Error('desktop updater is disposed');
            const args = validateRestartArgs(restartArgs);
            await waitForWorker(handoff.worker, 'accepted', handoff.transactionHash, 5_000, true);
            const current = await readJson(paths.apply);
            if (current?.runId !== run.runId || current.transactionId !== run.transactionId ||
                current.workerPid !== run.workerPid || current.state !== 'running' || current.installerState !== 'prepared') {
              throw new Error('desktop update preparation record changed');
            }
            if (disposed || !handoff.worker.connected) throw new Error('desktop update runner disconnected');
            // Leave an authorization record before any commit bytes can reach the runner.
            await atomicJson(paths.apply, { ...current, installerState: 'authorized' });
            handoff.authorized = true;
            if (disposed || !handoff.worker.connected) throw new Error('desktop update runner disconnected');
            await new Promise((done, reject) => {
              handoff.worker.send({ type: 'commit', transactionHash: handoff.transactionHash, restartArgs: args }, error => {
                if (error) reject(error);
                else done();
              });
            });
            committed = true;
          } });
          if (!committed) throw new Error('desktop update exit was not confirmed');
        } catch (error) {
          console.warn('Desktop update shutdown:', error.message);
          if (!handoff.authorized) {
            if (handoff.worker.connected) handoff.worker.send({ type: 'cancel' }, () => {});
            const current = await readJson(paths.apply);
            if (current?.transactionId === run.transactionId && current.state === 'running' && current.installerState === 'prepared') {
              await atomicJson(paths.apply, outcome(run, { outcome: 'failed', message: FAILED })).catch(() => {});
            }
          }
        } finally { operation = null; }
      };
      return { ...reply(202, startInfo(run)), afterResponse };
    } catch (error) {
      console.warn('Desktop update staging:', error.message);
      if (prepared?.worker.connected) prepared.worker.disconnect();
      if (run) {
        // A preparation failure can come from the installed setup record. Keep a valid download for retry.
        await staged(paths, channel).catch(() => {});
        await atomicJson(paths.apply, outcome(run, { outcome: 'failed', message: FAILED })).catch(() => {});
      }
      return fail(409, 'update_unavailable', FAILED);
    } finally { operation = null; }
  }

  async function handleRequest({ method, path, body, query } = {}) {
    const { channel } = await settings();
    if (method === 'GET' && path === '/panel/api/updates') {
      const { status, record } = await check(channel, query?.refresh === '1');
      if (record) {
        // A hint for presentation only. Applying still requires the complete
        // staged record, its digest and an independent release lookup.
        const saved = await readJson((await getPaths()).staged).catch(() => null);
        const run = saved?.run;
        if (run?.channel === channel && RUN_ID.test(run.runId)) {
          try {
            if (compareVersions(record.version, run.targetVersion) > 0) {
              return reply(200, { ...status, supersedesRunId: run.runId });
            }
          } catch { /* An invalid staged version cannot supersede a successful check. */ }
        }
      }
      return reply(200, status);
    }
    if (typeof path !== 'string' || !(path === BASE || path.startsWith(BASE + '/'))) return fail(404, 'unknown_run');
    try {
      const paths = await getPaths();
      if (method === 'POST' && path === BASE) return await startDownload(paths, channel, false);
      if (method === 'POST' && path === BASE + '/apply') return await apply(paths, channel, body?.runId);
      if (method !== 'GET') return fail(404, 'unknown_run');
      const install = await applyStatus(paths);
      const running = operation?.run ?? (install?.state === 'running' ? install : null);
      if (path === BASE + '/last') {
        const found = await last(paths, install);
        return found ? reply(200, publicRun(found)) : fail(404, 'no_runs');
      }
      if (path === BASE + '/frame') {
        const recent = running ?? await last(paths, install);
        return reply(200, publicRun(recent && (recent.state === 'running' || Date.now() - Date.parse(recent.finishedAt) <= 15 * 60_000) ? recent : null));
      }
      const pending = running || operation ? null : await staged(paths, channel);
      if (path === BASE + '/active') return reply(200, { ok: true,
        runs: running ? [publicRun(running)] : [], staged: pending ? publicRun(pending.run) : null });
      const id = path.slice(BASE.length + 1);
      const found = [running, install, pending?.run, await last(paths, install)].find(run => run?.runId === id);
      return found ? reply(200, publicRun(found)) : fail(404, 'unknown_run', '没有找到这个更新任务');
    } catch (error) {
      console.warn('Desktop update request:', error.message);
      return fail(500, 'update_unavailable', FAILED);
    }
  }

  let timer;
  async function autoDownload() {
    try {
      const { auto, channel } = await settings();
      if (auto && !disposed) await startDownload(await getPaths(), channel, true);
    } catch (error) { console.warn('Desktop automatic update:', error.message); }
    finally { if (!disposed) timer = setTimeout(autoDownload, CHECK_TTL).unref(); }
  }
  if (trust) timer = setTimeout(autoDownload, 30_000).unref();

  return {
    handleRequest,
    dispose() {
      disposed = true;
      clearTimeout(timer);
      downloadAbort?.abort();
      if (prepared?.worker.connected && !prepared.authorized) prepared.worker.send({ type: 'cancel' }, () => {});
    },
  };
}

module.exports = { createDesktopUpdater };
