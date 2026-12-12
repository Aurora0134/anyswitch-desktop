#!/usr/bin/env node
// 开发实测开关（快照语义）：把当前检出的 service 侧内容按安装器同口径写入
// 已安装的桌面版。开启后所有启动路径（含登录自启计划任务）都运行 dev 内容，
// 直到 --restore 用安装目录保留的官方安装器静默重装还原。
// 用法：node tools/dev-sync-service.mjs [--dry-run] [--no-launch] [--restore] [--status]
//   默认（无参数）：前置检查 → 同步 → 写 dev 标记 → 启动（幂等，即「开启或刷新」）
//   --dry-run   只报告将写入的内容，不改动安装目录，不启动
//   --no-launch 同步后不自动启动
//   --restore   校验并静默重装保留的官方安装器，关闭 dev，然后重新启动
//   --status    只读报告 dev 状态（与其他参数互斥）
// 环境变量：ANYSWITCH_DESKTOP_INSTALL_ROOT 覆盖安装目录，默认
//   %LOCALAPPDATA%\Programs\Anyswitch Desktop。
// 前置：检出内已 npm install；桌面版已通过安装器安装；除 --status/--dry-run
//   外要求应用未在运行（运行中的实例持有文件锁，且不会加载新代码）。
// 边界：壳侧（asar 内 desktop 文件）、版本号或安装器脚本与安装版不一致时
//   拒绝执行，提示改走完整构建加静默重装。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { root, stageService } from './stage-desktop.mjs';

const EXE = 'AnyswitchDesktop.exe';
const BUILD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BACKSLASH = '\\';
const sourceRoot = root.replace(/[\\/]$/, '');

// electron-builder 的 files 清单决定 asar 侧 desktop 文件集：desktop/*.cjs、
// update-recovery.mjs 与 splash.html。desktop-dispatch.mjs 与 runtime-host.mjs
// 不进 asar，只随 service 同步（见 stage-desktop.mjs 的 serviceFiles）。
const isAsarDesktopFile = name => /^[\w-]+[.]cjs$/.test(name) || name === 'update-recovery.mjs' || name === 'splash.html';

// 参数合法性在 main 内校验，使非法参数也经统一的「dev-sync：…」出口报告。
const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');
const restore = argv.includes('--restore');
const status = argv.includes('--status');
const noLaunch = argv.includes('--no-launch');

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

function appRunning() {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows';
  const result = spawnSync(join(systemRoot, 'System32', 'tasklist.exe'),
    ['/FI', 'IMAGENAME eq ' + EXE, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
  // 个别 tasklist 变体在过滤无匹配时以非零退出码结束，因此以输出内容为准，
  // 只把进程启动失败当作查询错误；误判为未运行时，后续文件占用报错兜底。
  if (result.error) throw new Error('Cannot query running processes: ' + result.error.message);
  return (result.stdout ?? '').includes(EXE);
}

function launchApp(installRoot) {
  const child = spawn(join(installRoot, EXE), [], { detached: true, stdio: 'ignore', cwd: installRoot });
  child.unref();
  console.log('已启动 ' + EXE + '。');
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

async function main() {
  for (const arg of argv) {
    assert(['--dry-run', '--no-launch', '--restore', '--status'].includes(arg), 'Unknown dev-sync argument: ' + arg);
  }
  assert(new Set(argv).size === argv.length, 'Repeated dev-sync argument');
  assert(!status || argv.length === 1, '--status 不与其他参数组合');
  assert(!restore || !dryRun, '--restore 不支持 --dry-run');
  assert.equal(process.platform, 'win32', 'Desktop dev-sync runs on Windows');
  const localAppData = process.env.LOCALAPPDATA
    ?? (process.env.USERPROFILE ? join(process.env.USERPROFILE, 'AppData', 'Local') : '');
  assert(localAppData, 'LOCALAPPDATA is not set; cannot locate the desktop install');
  const installRoot = (process.env.ANYSWITCH_DESKTOP_INSTALL_ROOT ?? join(localAppData, 'Programs', 'Anyswitch Desktop'))
    .replace(/[\\/]$/, '');
  const exePath = join(installRoot, EXE);
  const asarPath = join(installRoot, 'resources', 'app.asar');
  const buildPath = join(installRoot, 'resources', 'desktop-build.json');
  const markerPath = join(installRoot, 'resources', 'dev-sync.json');
  const serviceRoot = join(installRoot, 'resources', 'service');
  if (!await exists(exePath) || !await exists(asarPath) || !await exists(buildPath) || !await exists(serviceRoot)) {
    refuse('桌面版安装不完整（缺少 ' + installRoot + ' 下的关键文件）：先用安装器完成安装。');
  }
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const installedBuild = JSON.parse(await readFile(buildPath, 'utf8'));
  const running = appRunning();
  const marker = await readJsonIfExists(markerPath);

  if (status) {
    console.log('安装：' + installRoot + '（v' + installedBuild.version + '，buildId ' + installedBuild.buildId + '）');
    console.log('应用：' + (running ? '运行中' : '未运行'));
    const head = git(['rev-parse', 'HEAD']);
    const dirty = Boolean(git(['status', '--porcelain']));
    if (head) console.log('检出：' + sourceRoot + '（HEAD ' + head.slice(0, 8) + (dirty ? '，有未提交改动' : '') + '）');
    const devOn = typeof installedBuild.buildId === 'string' && installedBuild.buildId.startsWith('dev-');
    if (!devOn && !marker) {
      console.log('dev：关闭。');
    } else if (devOn && marker) {
      console.log('dev：开启（' + installedBuild.buildId + '）。');
      console.log('来源：检出 ' + marker.checkout + '，commit ' + String(marker.commit ?? '').slice(0, 8)
        + (marker.dirty ? '（含未提交改动）' : '') + '，同步于 ' + marker.syncedAt);
      if (head && marker.commit && head !== marker.commit) {
        console.log('检出已前移：' + String(marker.commit).slice(0, 8) + ' → ' + head.slice(0, 8)
          + '；再次同步即可刷新到当前检查点。');
      }
    } else if (devOn) {
      console.log('dev：开启（' + installedBuild.buildId + '），但标记文件缺失；再次同步可修复。');
    } else {
      console.log('dev：关闭，但标记残留（官方安装已覆盖 dev 状态）；--restore 可清理，或直接再次同步重新开启。');
    }
    return;
  }

  if (running) {
    if (restore || !dryRun) {
      refuse('Anyswitch Desktop 正在运行：请先从托盘完全退出（右键 → 退出）后'
        + (restore ? '再还原。' : '再同步；运行中的实例持有文件锁，且不会加载新代码。'));
    }
    console.log('注意：应用正在运行；干跑不受影响，真实同步会被拒绝。');
  }

  if (restore) {
    const setupExe = join(installRoot, 'desktop-installed-setup.exe');
    const setupJson = join(installRoot, 'desktop-installed-setup.json');
    if (!await exists(setupExe) || !await exists(setupJson)) {
      refuse('安装目录缺少保留的官方安装器（desktop-installed-setup.exe/.json）：改用完整安装包重装。');
    }
    const record = JSON.parse(await readFile(setupJson, 'utf8'));
    if (record.version !== installedBuild.version) {
      refuse('保留安装器版本（' + record.version + '）与当前安装（' + installedBuild.version + '）不一致，拒绝还原。');
    }
    const stat = await lstat(setupExe);
    assert(stat.isFile(), 'Unexpected retained installer path');
    if (stat.size !== record.size) refuse('保留安装器大小校验失败（期望 ' + record.size + ' 字节，实际 ' + stat.size + '）。');
    if (await digestFile(setupExe) !== record.sha512) refuse('保留安装器 SHA-512 校验失败。');
    console.log('还原：静默重装保留的官方安装器（v' + record.version + '）…');
    // 保留安装器不能在安装目录内就地运行：就地运行时更新在旧卸载器一步失败，
    // 安装器以退出码 2 结束，而安装末尾还要用新字节替换这个正在运行的映像。与
    // 内置更新器一致，先复制到安装目录之外，从那里运行，用后删除。
    const staging = await mkdtemp(join(tmpdir(), 'anyswitch-dev-restore-'));
    try {
      const setupCopy = join(staging, 'anyswitch-desktop-v' + record.version + '-win-x64-setup.exe');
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
    const restored = JSON.parse(await readFile(buildPath, 'utf8'));
    assert.equal(restored.version, record.version, 'Restored version mismatch');
    assert.equal(restored.buildId, record.buildId, 'Restored build ID mismatch');
    await rm(markerPath, { force: true });
    console.log('已还原官方版本（v' + record.version + '，buildId ' + record.buildId + '），dev 已关闭。');
    if (!noLaunch) launchApp(installRoot);
    return;
  }

  // ── 同步模式：版本与壳侧门禁 ─────────────────────────────────────────────
  let asar;
  try { asar = createRequire(import.meta.url)('@electron/asar'); }
  catch { refuse('本检出缺少依赖（@electron/asar）：先在检出内执行 npm install。'); }
  const asarManifest = JSON.parse(asar.extractFile(asarPath, 'package.json').toString('utf8'));
  if (manifest.version !== installedBuild.version || manifest.version !== asarManifest.version) {
    refuse('版本不一致（源码 ' + manifest.version + ' / 安装 ' + installedBuild.version + ' / 安装包 '
      + asarManifest.version + '）：版本变更需完整构建并重装。');
  }
  if (dryRun) console.log('检出：' + sourceRoot);
  console.log('安装：' + installRoot + '（v' + installedBuild.version + '，buildId ' + installedBuild.buildId + '）');

  const desktopEntries = (await readdir(join(root, 'desktop'), { withFileTypes: true }))
    .filter(entry => entry.isFile() && isAsarDesktopFile(entry.name))
    .map(entry => 'desktop/' + entry.name);
  const shellFiles = [...desktopEntries, 'LICENSE', 'NOTICE', 'anyswitch.ico', 'docs/assets/logo.png'];
  const entries = asar.listPackage(asarPath)
    .map(file => file.replaceAll(BACKSLASH, '/').replace(/^\//, ''));
  // listPackage 同时列出目录条目：把是其他条目前缀的视为目录剔除；node_modules
  // 是 electron-builder 依赖打包产物，不属于壳门禁范围。
  const directories = new Set(entries.filter(a => entries.some(b => b !== a && b.startsWith(a + '/'))));
  const asarFiles = entries.filter(file => !directories.has(file) && file !== 'package.json'
    && !file.startsWith('node_modules/'));
  const asarSet = new Set(asarFiles);
  const shellChanged = [];
  for (const file of shellFiles) {
    if (!asarSet.has(file)) { shellChanged.push(file + '（安装包缺失）'); continue; }
    const installed = asar.extractFile(asarPath, file.replaceAll('/', BACKSLASH));
    const current = await readFile(join(root, file));
    if (!installed.equals(current)) shellChanged.push(file);
  }
  for (const file of asarFiles) {
    if (!shellFiles.includes(file)) shellChanged.push(file + '（源码缺失）');
  }
  const installerPairs = [
    ['installer/desktop/restore.ps1', join(installRoot, 'resources', 'installer', 'restore.ps1')],
    ['installer/desktop/anyswitch.cmd', join(installRoot, 'anyswitch.cmd')],
  ];
  for (const [sourceFile, installedFile] of installerPairs) {
    const current = await readFile(join(root, sourceFile)).catch(error => null);
    const installed = await readFile(installedFile).catch(error => null);
    if (current === null || installed === null || !current.equals(installed)) shellChanged.push(sourceFile);
  }
  if (shellChanged.length) {
    refuse('壳侧与安装版不一致，service 同步无法交付：\n  ' + preview(shellChanged).join('\n  ')
      + '\n请完整构建并重装：npm run build:desktop，然后静默安装：\n  '
      + join(root, 'dist', 'desktop', 'anyswitch-desktop-v' + manifest.version + '-win-x64-setup.exe')
      + ' /S /currentuser /D=' + installRoot);
  }
  console.log('壳侧一致（' + shellFiles.length + ' 个文件，v' + manifest.version + '）。');

  if (marker && !(typeof installedBuild.buildId === 'string' && installedBuild.buildId.startsWith('dev-'))) {
    console.log('提示：dev 状态已被官方安装覆盖，本次重新建立。');
  }

  const head = git(['rev-parse', 'HEAD']);
  const dirty = Boolean(git(['status', '--porcelain']));
  let buildId = head ? 'dev-' + head.slice(0, 8) + (dirty ? '-dirty' : '') : null;
  if (!buildId || !BUILD_ID_PATTERN.test(buildId)) buildId = 'dev-' + randomUUID().slice(0, 8);

  const staging = await mkdtemp(join(tmpdir(), 'anyswitch-dev-sync-'));
  try {
    const stagedService = join(staging, 'service');
    await stageService(stagedService, manifest.version);
    const stagedFiles = (await collectFiles(stagedService)).sort();
    const installedFiles = (await collectFiles(serviceRoot)).sort();
    const stagedSet = new Set(stagedFiles);
    const toDelete = installedFiles.filter(file => !stagedSet.has(file));
    const toCopy = [];
    for (const file of stagedFiles) {
      const current = await readFile(join(stagedService, file));
      const installed = await readFile(join(serviceRoot, file)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (installed === null || !installed.equals(current)) toCopy.push({ file, current });
    }
    console.log('service 同步：更新 ' + toCopy.length + ' 个文件，删除 ' + toDelete.length + ' 个文件。');
    if (toCopy.length) console.log('  ' + preview(toCopy.map(entry => entry.file)).join('\n  '));
    if (toDelete.length) console.log('  删除：' + preview(toDelete).join('\n  '));
    if (dryRun) {
      console.log('干跑完成：未写入任何文件，buildId 将改为 ' + buildId + '。');
      return;
    }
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
    if (installedBuild.buildId !== buildId) {
      await writeJsonAtomic(buildPath, { version: installedBuild.version, buildId });
      console.log('buildId：' + installedBuild.buildId + ' → ' + buildId);
    }
    await writeJsonAtomic(markerPath, {
      schema: 1, checkout: sourceRoot, commit: head, dirty, syncedAt: new Date().toISOString(),
    });
    console.log('同步完成（dev ' + buildId + '）。');
    if (!noLaunch) launchApp(installRoot);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

await main().catch(error => {
  console.error('dev-sync：' + (error instanceof Error ? error.message : error));
  process.exitCode = 1;
});
