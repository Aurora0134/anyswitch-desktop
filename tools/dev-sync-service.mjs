#!/usr/bin/env node
// 开发实测开关（快照语义）：把当前检出的代码面按安装器同口径写入已安装的
// 桌面版——service 目录、app.asar 内的壳文件与随装脚本。开启后所有启动路径
// （含登录自启计划任务）都运行 dev 内容，直到 --restore 用安装目录保留的官方
// 安装器静默重装还原。
// 用法：node tools/dev-sync-service.mjs [--dry-run] [--no-launch] [--restore] [--status] [--yes]
//   默认（无参数）：前置检查 → 同步 → 启动 → 核对运行中的检查点（幂等）
//   --dry-run   只报告将写入的内容，不改动安装目录，不启动
//   --no-launch 同步后不启动
//   --restore   静默重装保留的官方安装器，关闭 dev，然后重新启动
//   --status    只读报告 dev 状态（与其他参数互斥）
//   --yes       应用在运行时不再确认，直接请求它自行退出后继续
// 应用在运行时：交互执行先确认一次，再经 --desktop-dev-exit 请应用走自身的退出
// 流程（停止 Relay 并结束内置终端）；应用没有退出就停下报告，不强制结束进程。
// 安装内容与检查点都已是当前检出时，运行中的应用原地不动。
// 非交互调用（管道、agent）不确认也不打扰，照旧拒绝。
// 环境变量：ANYSWITCH_DESKTOP_INSTALL_ROOT 覆盖安装目录，默认
//   %LOCALAPPDATA%\Programs\Anyswitch Desktop。
// 边界：Electron 版本与安装版不一致时拒绝执行（它随安装包交付，同步换不了它），
//   提示改走完整构建加静默重装；内置 Node 版本不一致时随本次同步投递。版本号
//   不再阻断同步：dev 身份由源码版本与 dev- 前缀的构建编号组成，壳内版本、服务
//   版本与构建编号同一次改写。electron-builder.yml 的打包结构与 NSIS 安装脚本
//   的变更不在检测范围内，同样需要完整构建。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, realpathSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { modulesRoot, nodeRelease, root, stageNode, stageService, stageShell } from './stage-desktop.mjs';

const EXE = 'AnyswitchDesktop.exe';
const EXIT_FLAG = '--desktop-dev-exit';
const DEV_PREFIX = 'dev-';
const BUILD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const EXIT_WAIT_MS = 60_000;
const READY_WAIT_MS = 30_000;
const POLL_MS = 300;
const BACKSLASH = '\\';
const sourceRoot = root.replace(/[\\/]$/, '');
const electronConfig = join(root, 'electron-builder.yml');
// 随安装目录落盘、不进 asar 的两个脚本：更新恢复脚本与命令行入口。
const looseScripts = [
  ['installer/desktop/restore.ps1', ['resources', 'installer', 'restore.ps1']],
  ['installer/desktop/anyswitch.cmd', ['anyswitch.cmd']],
];

export function parseArgs(argv) {
  const flags = ['--status', '--dry-run', '--no-launch', '--restore', '--yes'];
  for (const arg of argv) assert(flags.includes(arg), 'Unknown dev-sync argument: ' + arg);
  assert.equal(new Set(argv).size, argv.length, 'Repeated dev-sync argument');
  const [status, dryRun, noLaunch, restore, yes] = flags.map(flag => argv.includes(flag));
  assert(!status || argv.length === 1, '--status 不与其他参数组合');
  assert(!restore || !dryRun, '--restore 不支持 --dry-run');
  assert(!yes || !dryRun, '--yes 只用于真实同步或还原');
  return { status, dryRun, noLaunch, restore, yes };
}

function refuse(message) { throw new Error(message); }

async function exists(path) {
  try { await lstat(path); return true; } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

async function collectFiles(dir, base = dir, acc = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) await collectFiles(join(dir, entry.name), base, acc);
    else if (entry.isFile()) acc.push(relative(base, join(dir, entry.name)).replaceAll(BACKSLASH, '/'));
  }
  return acc;
}

function preview(list, limit = 20) {
  return list.length <= limit ? list : [...list.slice(0, limit), '…等 ' + list.length + ' 项'];
}

function git(args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
  return result.status === 0 ? result.stdout.trim() : null;
}

// 暂存树与安装目录的逐字节差异；安装目录里暂存树没有的文件删除。
async function diffTree(staged, installed) {
  const stagedFiles = (await collectFiles(staged)).sort();
  const installedFiles = (await collectFiles(installed)).sort();
  const stagedSet = new Set(stagedFiles);
  const toCopy = [];
  for (const file of stagedFiles) {
    const current = await readFile(join(staged, file));
    const present = await readFile(join(installed, file)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (present === null || !present.equals(current)) toCopy.push({ file, current });
  }
  return { toCopy, toDelete: installedFiles.filter(file => !stagedSet.has(file)) };
}

// 进程侧的唯一出口：应用是否在运行、请应用自行退出、启动、重装保留安装器。
// 测试注入替身，真实实现只按可执行文件路径识别本安装目录的进程。
export function windowsProcesses(env = process.env) {
  const system32 = join(env.SystemRoot ?? env.WINDIR ?? 'C:\\Windows', 'System32');
  return {
    running(installRoot) {
      const result = spawnSync(join(system32, 'tasklist.exe'),
        ['/FI', 'IMAGENAME eq ' + EXE, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
      // 个别 tasklist 变体在过滤无匹配时以非零退出码结束，因此以输出内容为准，
      // 只把进程启动失败当作查询错误。
      if (result.error) throw new Error('Cannot query running processes: ' + result.error.message);
      const named = (result.stdout ?? '').split(/\r?\n/).filter(line => line.includes(EXE));
      if (!named.length) return [];
      // tasklist 只给镜像名。再按可执行文件路径收窄到本安装目录：同名的其他
      // 安装与测试副本互不干扰，随应用启动的内置 node 进程也一并计入。
      const script = "Get-Process -Name AnyswitchDesktop,node -ErrorAction SilentlyContinue | ForEach-Object { $_.Path }"
        + " | Where-Object { $_ -and $_.StartsWith('" + installRoot.replaceAll("'", "''")
        + "', [StringComparison]::OrdinalIgnoreCase) }";
      const narrow = spawnSync(join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
      // PowerShell 不可用时退回按镜像名判断：宁可多等一次退出，也不在实例仍在时写文件。
      return narrow.status === 0
        ? narrow.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : named;
    },
    requestExit(exePath) {
      spawn(exePath, [EXIT_FLAG], { detached: true, stdio: 'ignore' }).unref();
    },
    launch(exePath, installRoot) {
      spawn(exePath, [], { detached: true, stdio: 'ignore', cwd: installRoot }).unref();
    },
    nodeVersion(nodeExe) {
      const result = spawnSync(nodeExe, ['-p', 'process.version'], { encoding: 'utf8', windowsHide: true });
      return result.status === 0 ? result.stdout.trim() : null;
    },
    async reinstall(setupExe, installRoot, version) {
      // 保留安装器不能在安装目录内就地运行：就地运行时更新在旧卸载器一步失败，
      // 安装器以退出码 2 结束，而安装末尾还要用新字节替换这个正在运行的映像。与
      // 内置更新器一致，先复制到安装目录之外，从那里运行，用后删除。
      const staging = await mkdtemp(join(tmpdir(), 'anyswitch-dev-restore-'));
      try {
        const setupCopy = join(staging, 'anyswitch-desktop-v' + version + '-win-x64-setup.exe');
        await copyFile(setupExe, setupCopy);
        // 整条命令行自建引号（与 update-recovery 的 C# 调用同构）：路径含空格，
        // 而 node 的 verbatim 参数模式不会给 exe 路径加引号，故经 shell 传递；
        // NSIS 对 /D= 取其后整行，路径不加引号。
        const child = spawnSync('"' + setupCopy + '" /S /currentuser /D=' + installRoot,
          { shell: true, stdio: 'ignore', timeout: 600_000 });
        assert(child.status === 0, '官方安装器静默重装失败（退出码 ' + child.status
          + '）：安装目录可能处于更新中断状态，退出应用后重新执行 --restore 即可恢复。');
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    },
  };
}

function consoleIo(input = process.stdin, output = process.stdout) {
  return {
    interactive: Boolean(input.isTTY && output.isTTY),
    log: line => output.write(line + '\n'),
    async prompt(question) {
      const lines = createInterface({ input, output, terminal: false });
      try { return await new Promise(resolve => lines.question(question, resolve)); } finally { lines.close(); }
    },
  };
}

function loadAsar(env) {
  try { return createRequire(join(modulesRoot(env), 'package.json'))('@electron/asar'); }
  catch { return refuse('检出依赖不可用（@electron/asar）：先在检出内执行 npm install。'); }
}

async function writeJsonAtomic(path, value) {
  const temporary = path + '.dev-sync-tmp';
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n');
  await rename(temporary, path);
}

async function readJsonIfExists(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; }
}

async function digestFile(path, algorithm = 'sha512') {
  const digest = createHash(algorithm);
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('base64');
}

// 启动后等面板以预期检查点应答：应用起来了而检查点不对，同样算失败。
async function waitPanelReady(fetchImpl, port, expected, timeoutMs, wait) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetchImpl('http://127.0.0.1:' + port + '/panel/api/app-info',
        { redirect: 'error', signal: AbortSignal.timeout(1500) });
      if (response.ok) {
        const info = await response.json();
        if (info?.edition === 'desktop' && info.buildId === expected) return info;
      }
    } catch { /* 还没监听：下一轮再探 */ }
    if (Date.now() >= deadline) return null;
    await wait(POLL_MS);
  }
}

export async function runDevSync({
  argv = [], env = process.env, io, processes = windowsProcesses(env), fetchImpl = fetch,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)), exitWaitMs = EXIT_WAIT_MS, readyWaitMs = READY_WAIT_MS,
} = {}) {
  io ??= consoleIo();
  const { status, dryRun, noLaunch, restore, yes } = parseArgs(argv);
  assert.equal(process.platform, 'win32', 'Desktop dev-sync runs on Windows');
  const localAppData = env.LOCALAPPDATA
    ?? (env.USERPROFILE ? join(env.USERPROFILE, 'AppData', 'Local') : '');
  assert(localAppData, 'LOCALAPPDATA is not set; cannot locate the desktop install');
  const installRoot = (env.ANYSWITCH_DESKTOP_INSTALL_ROOT ?? join(localAppData, 'Programs', 'Anyswitch Desktop'))
    .replace(/[\\/]$/, '');
  const exePath = join(installRoot, EXE);
  const resources = join(installRoot, 'resources');
  const asarPath = join(resources, 'app.asar');
  const buildPath = join(resources, 'desktop-build.json');
  const markerPath = join(resources, 'dev-sync.json');
  const serviceRoot = join(resources, 'service');
  const panelPort = Number(env.ANYSWITCH_DESKTOP_PANEL_PORT ?? 47920);
  for (const required of [exePath, asarPath, join(installRoot, 'version'), buildPath, serviceRoot]) {
    if (!await exists(required)) {
      refuse('桌面版安装不完整（缺少 ' + required + '）：先用安装器完成安装。');
    }
  }
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const installedBuild = JSON.parse(await readFile(buildPath, 'utf8'));
  const running = processes.running(installRoot);
  const marker = await readJsonIfExists(markerPath);
  const head = git(['rev-parse', 'HEAD']);
  const dirty = Boolean(git(['status', '--porcelain']));
  let asar = null;
  const shellFile = file => {
    asar ??= loadAsar(env);
    try { return asar.extractFile(asarPath, file.replaceAll('/', BACKSLASH)); } catch { return null; }
  };

  async function launchAndConfirm(expected, label) {
    processes.launch(exePath, installRoot);
    io.log('已启动 ' + EXE + '，等待面板就绪…');
    const ready = await waitPanelReady(fetchImpl, panelPort, expected, readyWaitMs, wait);
    if (!ready) {
      refuse('应用已启动，但面板没有在 ' + Math.round(readyWaitMs / 1000) + ' 秒内以预期检查点就绪：'
        + '请查看应用窗口，--status 可查看当前状态。');
    }
    io.log('实机运行中：' + label + '（面板 http://127.0.0.1:' + panelPort + '/panel）。');
  }

  // 应用在运行时先让它自行退出；返回 false 表示用户取消了本次操作。
  async function ensureStopped(action) {
    if (!running.length) return true;
    // 只有 dev 构建响应退出参数，正式构建忽略它；旧基线的 dev 壳也不认识该参数，
    // 请求只会把窗口打开。这两种情形都要从托盘手动退出，发出请求只会白等。
    const devBuild = typeof installedBuild.buildId === 'string' && installedBuild.buildId.startsWith(DEV_PREFIX);
    if (!devBuild) {
      refuse('Anyswitch Desktop 正在运行正式构建，它不响应自动退出：请从托盘退出应用后再次' + action
        + '；dev 开启后即可自动退出。');
    }
    if (!shellFile('desktop/main.cjs')?.includes(EXIT_FLAG)) {
      refuse('当前安装的 dev 壳来自旧基线，不支持自动退出：请从托盘退出应用后再次' + action + '，此后即可自动退出。');
    }
    if (!yes) {
      if (!io.interactive) {
        refuse('Anyswitch Desktop 正在运行：从托盘完全退出（右键 → 退出）后再' + action
          + '；运行中的实例持有文件锁，且不会加载新代码。');
      }
      io.log('Anyswitch Desktop 正在运行。继续将退出应用：停止 Relay，并结束正在运行的内置终端。');
      if (!/^y(es)?$/i.test((await io.prompt('退出并继续？[Y/N] ')).trim())) {
        io.log('已取消，未改动安装目录。');
        return false;
      }
    }
    io.log('等待应用退出…');
    processes.requestExit(exePath);
    const deadline = Date.now() + exitWaitMs;
    while (processes.running(installRoot).length) {
      if (Date.now() >= deadline) {
        refuse('应用没有在 ' + Math.round(exitWaitMs / 1000) + ' 秒内退出，已停止且未改动安装目录：'
          + '请从托盘退出后重试（不会强制结束进程）。');
      }
      await wait(POLL_MS);
    }
    running.length = 0;
    return true;
  }

  if (status) {
    io.log('安装：' + installRoot + '（v' + installedBuild.version + '，buildId ' + installedBuild.buildId + '）');
    io.log('应用：' + (running.length ? '运行中' : '未运行'));
    if (head) io.log('检出：' + sourceRoot + '（HEAD ' + head.slice(0, 8) + (dirty ? '，有未提交改动' : '') + '）');
    if (manifest.version !== installedBuild.version) {
      io.log('源码版本：v' + manifest.version + '（与安装版本不同，同步后以源码版本为准）');
    }
    const devOn = typeof installedBuild.buildId === 'string' && installedBuild.buildId.startsWith(DEV_PREFIX);
    if (!devOn && !marker) {
      io.log('dev：关闭。');
    } else if (devOn && marker) {
      io.log('dev：开启（' + installedBuild.buildId + '）。');
      io.log('来源：检出 ' + marker.checkout + '，commit ' + String(marker.commit ?? '').slice(0, 8)
        + (marker.dirty ? '（含未提交改动）' : '') + '，同步于 ' + marker.syncedAt);
      if (head && marker.commit && head !== marker.commit) {
        const ahead = git(['rev-list', '--count', marker.commit + '..HEAD']);
        io.log('检出已前移：' + String(marker.commit).slice(0, 8) + ' → ' + head.slice(0, 8)
          + (ahead === '0' ? '' : '（领先 ' + ahead + ' 个提交）') + '；再次同步即可切换到当前检查点。');
      }
    } else if (devOn) {
      io.log('dev：开启（' + installedBuild.buildId + '），但标记文件缺失；再次同步可修复。');
    } else {
      io.log('dev：关闭，但标记残留（官方安装已覆盖 dev 状态）；--restore 可清理，或直接再次同步重新开启。');
    }
    return;
  }

  if (restore) {
    const setupExe = join(installRoot, 'desktop-installed-setup.exe');
    const setupJson = join(installRoot, 'desktop-installed-setup.json');
    if (!await exists(setupExe) || !await exists(setupJson)) {
      refuse('安装目录缺少保留的官方安装器（desktop-installed-setup.exe/.json）：改用完整安装包重装。');
    }
    const record = JSON.parse(await readFile(setupJson, 'utf8'));
    // dev 同步把安装目录的版本改成了源码版本，保留的官方安装器仍是安装版版本：
    // 两者不同是正常状态，还原后以官方版本为准。安装器本身的完整性仍照常校验。
    if (record.version !== installedBuild.version) {
      io.log('提示：当前安装的是开发构建（v' + installedBuild.version + '），保留的官方安装器是 v'
        + record.version + '，还原后以官方版本为准。');
    }
    const stat = await lstat(setupExe);
    assert(stat.isFile(), 'Unexpected retained installer path');
    if (stat.size !== record.size) refuse('保留安装器大小校验失败（期望 ' + record.size + ' 字节，实际 ' + stat.size + '）。');
    if (await digestFile(setupExe) !== record.sha512) refuse('保留安装器 SHA-512 校验失败。');
    io.log('还原：静默重装保留的官方安装器（v' + record.version + '）…');
    if (!await ensureStopped('还原')) return;
    await processes.reinstall(setupExe, installRoot, record.version);
    const restored = JSON.parse(await readFile(buildPath, 'utf8'));
    assert.equal(restored.version, record.version, 'Restored version mismatch');
    assert.equal(restored.buildId, record.buildId, 'Restored build ID mismatch');
    await rm(markerPath, { force: true });
    io.log('已还原官方版本（v' + record.version + '，buildId ' + record.buildId + '），dev 已关闭。');
    if (!noLaunch) await launchAndConfirm(record.buildId, '官方构建 ' + record.buildId);
    return;
  }

  // ── 同步：版本与运行时门禁 ─────────────────────────────────────────────
  // dev 构建有自己的版本身份：源码版本、壳内版本与构建编号由同一次同步一起改写，
  // 三者始终自洽。因此源码版本与安装版本不同不再阻断同步——阻断它会让「发版与
  // 迭代并行」无法进行，那正是快速更新运行时最需要的状态。
  const versionDrift = manifest.version !== installedBuild.version;
  const asarVersion = JSON.parse(shellFile('package.json') ?? '{}').version;
  // 壳版本只用来判断安装目录是否处于更新中断状态。同步会重打壳，壳内版本落后
  // 于源码不再是问题；只有壳内版本与安装构建编号、源码版本互相矛盾才说明装坏了。
  if (asarVersion && asarVersion !== installedBuild.version && asarVersion !== manifest.version) {
    refuse('安装目录的壳版本（' + asarVersion + '）与构建编号（' + installedBuild.version
      + '）和源码版本（' + manifest.version + '）都不一致：安装可能处于更新中断状态，请用安装包修复。');
  }
  const installedElectron = (await readFile(join(installRoot, 'version'), 'utf8')).trim();
  const sourceElectron = (await readFile(electronConfig, 'utf8')).match(/^electronVersion:[ \t]*(\S+)[ \t]*$/m)?.[1];
  assert(sourceElectron, 'electron-builder.yml has no electronVersion');
  if (installedElectron !== sourceElectron) {
    // Electron 烤在可执行文件里，随安装包交付，同步通道换不了它。
    refuse('Electron 版本不一致（安装 ' + installedElectron + ' / 源码 ' + sourceElectron
      + '）：Electron 随安装包交付，无法通过同步更新，请完整构建并重装。');
  }
  // 内置 Node 是可独立替换的文件，版本不同不是阻断，只是要随本次同步投递。
  const sourceNode = nodeRelease.replace(/^node-(v[^-]+)-.*$/, '$1');
  const installedNode = processes.nodeVersion(join(resources, 'node', 'node.exe'));
  const nodeDrift = installedNode !== sourceNode;

  // 构建编号带版本与检查点：版本区分「哪个版本的 dev」，短哈希区分同一版本里的
  // 具体检查点。构建编号的字符集不含 '+'，语义化版本的构建元数据先去掉。
  const versionTag = manifest.version.replace(/\+.*$/, '').replace(/[^0-9A-Za-z._-]/g, '-');
  let buildId = head ? DEV_PREFIX + versionTag + '-' + head.slice(0, 8) + (dirty ? '-dirty' : '') : null;
  if (!buildId || !BUILD_ID_PATTERN.test(buildId)) buildId = DEV_PREFIX + randomUUID().slice(0, 8);
  const markerCommit = marker?.commit;
  const ahead = head && markerCommit && head !== markerCommit ? git(['rev-list', '--count', markerCommit + '..HEAD']) : null;

  const staging = await mkdtemp(join(tmpdir(), 'anyswitch-dev-sync-'));
  try {
    const stagedApp = join(staging, 'app');
    const stagedService = join(staging, 'service');
    const shellFiles = await stageShell(stagedApp, manifest);
    await stageService(stagedService, manifest.version, modulesRoot(env));
    // 内置 Node 与安装版不同才投递：它是可独立替换的文件，随同步换掉即可，
    // 不必为它重建整个安装包。干跑只报告计划，不去下载运行时。
    const stagedNode = nodeDrift && !dryRun ? join(staging, 'node') : null;
    if (stagedNode) await stageNode(env, stagedNode, staging);
    const { toCopy, toDelete } = await diffTree(stagedService, serviceRoot);
    const shellChanged = [];
    for (const file of shellFiles) {
      const present = shellFile(file);
      if (present === null || !present.equals(await readFile(join(stagedApp, file)))) shellChanged.push(file);
    }
    const scriptChanges = [];
    for (const [source, target] of looseScripts) {
      const current = await readFile(join(root, source));
      const targetPath = join(installRoot, ...target);
      const present = await readFile(targetPath).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (present === null || !present.equals(current)) scriptChanges.push({ source, targetPath, current });
    }

    io.log('检出：' + sourceRoot + (head ? '（HEAD ' + head.slice(0, 8) + (dirty ? '，有未提交改动' : '') + '）' : ''));
    io.log('安装：' + installRoot + '（v' + installedBuild.version + '，buildId ' + installedBuild.buildId + '）');
    if (versionDrift) {
      io.log('版本：' + installedBuild.version + ' → ' + manifest.version + '（随本次同步改写为源码版本）');
    }
    io.log('检查点：' + installedBuild.buildId + ' → ' + buildId
      + (installedBuild.buildId === buildId ? '（已是当前检出）' : ahead === null ? '' : '（领先 ' + ahead + ' 个提交）'));
    io.log('service 同步：更新 ' + toCopy.length + ' 个文件，删除 ' + toDelete.length + ' 个文件。');
    if (toCopy.length) io.log('  更新：' + preview(toCopy.map(entry => entry.file)).join('\n  '));
    if (toDelete.length) io.log('  删除：' + preview(toDelete).join('\n  '));
    if (shellChanged.length) io.log('壳侧同步（app.asar）：' + preview(shellChanged).join(', '));
    else io.log('壳侧一致（' + shellFiles.length + ' 个文件）。');
    if (scriptChanges.length) io.log('随装脚本：' + preview(scriptChanges.map(entry => entry.source)).join(', '));
    if (nodeDrift) io.log('内置 Node：' + (installedNode ?? '未安装') + ' → ' + sourceNode + '（随本次同步投递）');
    // 安装内容与检查点都已是当前检出时，运行中的实例加载的正是这份内容：让它
    // 退出再启动不会带来任何变化，只会结束正在运行的内置终端。
    const current = !toCopy.length && !toDelete.length && !shellChanged.length && !scriptChanges.length
      && !nodeDrift && installedBuild.buildId === buildId && installedBuild.version === manifest.version;
    const markerState = { schema: 1, checkout: sourceRoot, commit: head, dirty };
    const markerFresh = () => ({ ...markerState, syncedAt: new Date().toISOString() });
    if (dryRun) {
      if (running.length) {
        io.log(current ? '安装内容已是当前检出：同步不会退出或重启应用。' : '注意：应用正在运行，干跑不受影响。');
      }
      io.log('干跑完成：未写入任何文件。');
      return;
    }
    // 运行实例报告的正是预期检查点才原地不动；面板不可达或报着别的检查点时照常退出重启。
    if (current && running.length && await waitPanelReady(fetchImpl, panelPort, buildId, readyWaitMs, wait)) {
      // 标记只供本工具读取，应用不持有它：来源检出变了或标记缺失时就地补写。
      if (!marker || marker.checkout !== sourceRoot || marker.commit !== head || Boolean(marker.dirty) !== dirty) {
        await writeJsonAtomic(markerPath, markerFresh());
      }
      io.log('已是当前检出，应用保持运行：dev ' + buildId + '（面板 http://127.0.0.1:' + panelPort + '/panel）。');
      return;
    }
    if (!await ensureStopped('同步')) return;

    // 只清理因删除而腾空的目录：取被删文件的各级祖先，自深向浅；非空与已不存在
    // 都无需处理。原本就空的目录不在此列。（rm 不带 recursive 在目录上恒报
    // EISDIR，不能用来试探目录是否为空。）
    const emptied = new Set();
    for (const file of toDelete) {
      for (let dir = dirname(file); dir !== '.'; dir = dirname(dir)) emptied.add(dir);
    }
    let changed = 0;
    const locked = file => '文件被占用（' + file + '）：请确认应用与内置终端已全部退出后重试。'
      + (changed > 0 ? '已有 ' + changed + ' 个文件变动，安装目录处于新旧混合状态；确认退出后再次同步即可修复。' : '');
    for (const file of toDelete) {
      try {
        await rm(join(serviceRoot, file), { force: true });
        changed++;
      } catch (error) {
        if (error.code === 'EBUSY' || error.code === 'EPERM') refuse(locked(file));
        throw error;
      }
    }
    for (const { file, current } of toCopy) {
      const destination = join(serviceRoot, file);
      try {
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, current);
        changed++;
      } catch (error) {
        if (error.code === 'EBUSY' || error.code === 'EPERM') refuse(locked(file));
        throw error;
      }
    }
    for (const dir of [...emptied].sort().reverse()) {
      await rmdir(join(serviceRoot, dir)).catch(error => {
        if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error;
      });
    }
    if (shellChanged.length) {
      // asar 写在安装目录内再改名顶替：跨卷改名会失败，改名则要么整份换新要么不动。
      const stagedAsar = join(resources, 'app.asar.dev-sync-tmp');
      await rm(stagedAsar, { force: true });
      try {
        // createPackage 在流写完之前就返回：必须等流结束再改名顶替。
        await finished(await asar.createPackage(stagedApp, stagedAsar));
        await rename(stagedAsar, asarPath);
        // asar 库按归档路径缓存文件头：顶替之后旧头的偏移全部失效。
        asar.uncache(asarPath);
      } finally {
        await rm(stagedAsar, { force: true });
      }
    }
    for (const { targetPath, current } of scriptChanges) await writeFile(targetPath, current);
    if (stagedNode) {
      // Node 运行时在服务子进程退出后才写：dev 同步已经请应用退出，文件不再被
      // 占用。先写临时文件再改名顶替，避免中途失败留下半个可执行文件。
      await mkdir(join(resources, 'node'), { recursive: true });
      for (const name of ['node.exe', 'LICENSE']) {
        const destination = join(resources, 'node', name);
        const temporary = destination + '.dev-sync-tmp';
        await copyFile(join(stagedNode, name), temporary);
        await rename(temporary, destination);
      }
    }
    if (installedBuild.buildId !== buildId || installedBuild.version !== manifest.version) {
      // dev 构建的身份跟着源码走：版本与构建编号同一次改写，壳、服务与构建
      // 编号始终自洽。
      await writeJsonAtomic(buildPath, { version: manifest.version, buildId });
      io.log('构建身份：' + installedBuild.version + '/' + installedBuild.buildId
        + ' → ' + manifest.version + '/' + buildId);
    }
    await writeJsonAtomic(markerPath, markerFresh());
    io.log('同步完成（dev ' + buildId + '）。');
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  if (!noLaunch) await launchAndConfirm(buildId, 'dev ' + buildId);
}

function isEntryModule(argv1, metaUrl) {
  if (typeof argv1 !== 'string' || argv1.length === 0) return false;
  const norm = path => { try { return realpathSync(path); } catch { return path; } };
  try { return norm(fileURLToPath(metaUrl)) === norm(argv1); } catch { return false; }
}

if (isEntryModule(process.argv[1], import.meta.url)) {
  runDevSync({ argv: process.argv.slice(2) }).catch(error => {
    console.error('dev-sync：' + (error instanceof Error ? error.message : error));
    process.exitCode = 1;
  });
}
