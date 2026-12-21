import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, cp, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const stage = join(root, '.stage-desktop');
export const nodeRelease = 'node-v22.23.5-win-x64';
const nodeSha256 = '4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3';
// electron-builder.yml 的 files 清单决定 app.asar 的内容：壳代码、随装文本与
// 图标资源。dev-sync 按同一份清单暂存并重打 asar，壳侧改动因此也能同步。
const shellDesktopFiles = /^[\w-]+[.]cjs$|^update-recovery[.]mjs$|^splash[.]html$/;
const shellRootFiles = ['LICENSE', 'NOTICE', 'anyswitch.ico', 'docs/assets/logo.png'];
const serviceFiles = [
  'LICENSE', 'NOTICE', 'anyswitch.ico', 'dpapi.ps1', 'codex-model-catalog-template.json',
  'thinking-efforts-baseline.json', 'docs/assets/logo.png', 'skills/anyswitch-preset/SKILL.md',
  'desktop/runtime-host.mjs', 'desktop/desktop-dispatch.mjs', 'desktop/update-channel.cjs', 'panel-ui/panel.html', 'panel-ui/panel.css', 'panel-ui/panel.js',
  'panel-ui/board.js', 'panel-ui/mcp.js', 'panel-ui/wallpaper-theme.js', 'panel-ui/style-lab/default.css', 'panel-ui/style-lab/cyan.css',
  'panel-ui/style-lab/aurora.css', 'panel-ui/style-lab/sepia.css',
];
const xterm = {
  '@xterm/xterm': ['lib/xterm.js', 'css/xterm.css'],
  '@xterm/addon-fit': ['lib/addon-fit.js'],
  '@xterm/addon-unicode11': ['lib/addon-unicode11.js'],
  '@xterm/addon-webgl': ['lib/addon-webgl.js'],
};
const ptyArch = 'prebuilds/win32-x64';
const ptyFiles = [
  'pty.node', 'conpty.node', 'conpty_console_list.node', 'conpty/OpenConsole.exe', 'conpty/conpty.dll',
  'winpty-agent.exe', 'winpty.dll',
];

async function json(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function writeJson(file, value) {
  await writeFile(file, JSON.stringify(value, null, 2) + '\n');
}

async function copy(from, to) {
  assert((await lstat(from)).isFile(), 'Not a regular file: ' + from);
  await mkdir(dirname(to), { recursive: true });
  await copyFile(from, to);
}

export function buildMetadata(version, env) {
  const buildId = env.ANYSWITCH_DESKTOP_BUILD_ID ?? randomUUID();
  assert(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(buildId), 'Invalid desktop build ID');
  return { version, buildId };
}

// 内置 Node 运行时：随安装包交付，但开发期改它不必重建整个安装包——dev 同步
// 需要能单独投递它。workDir 决定下载与解包的落点：dev 同步把它指向自己的临时
// 目录，整棵树随同步结束一起消失。
export async function stageNode(env, nodeDir, workDir = stage) {
  let zip;
  if (env.ANYSWITCH_DESKTOP_NODE_ZIP !== undefined) {
    assert(env.ANYSWITCH_DESKTOP_NODE_ZIP, 'Empty ANYSWITCH_DESKTOP_NODE_ZIP');
    zip = resolve(env.ANYSWITCH_DESKTOP_NODE_ZIP);
  } else {
    zip = join(workDir, nodeRelease + '.zip');
    const response = await fetch('https://nodejs.org/dist/v22.23.5/' + nodeRelease + '.zip', {
      signal: AbortSignal.timeout(180_000),
    });
    if (!response.ok) throw new Error('Cannot download official Node: HTTP ' + response.status);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(zip, { flags: 'wx' }));
  }
  assert((await lstat(zip)).isFile(), 'Node ZIP must be a regular file');
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(zip)) digest.update(chunk);
  assert.equal(digest.digest('hex'), nodeSha256, 'Unexpected hash for the official Node x64 ZIP');
  const unpack = join(workDir, 'node-extract');
  await mkdir(unpack);
  try {
    execFileSync(join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), [
      '-xf', zip, '-C', unpack, nodeRelease + '/node.exe', nodeRelease + '/LICENSE',
    ], { stdio: 'inherit', windowsHide: true });
    for (const name of ['node.exe', 'LICENSE']) await copy(join(unpack, nodeRelease, name), join(nodeDir, name));
  } finally {
    await rm(unpack, { recursive: true, force: true });
  }
  if (!env.ANYSWITCH_DESKTOP_NODE_ZIP) await rm(zip);
}

// 依赖目录：默认取本检出。dev-sync 可把它指向另一份锁文件相同的检出，
// 让尚未安装依赖的 worktree 也能暂存。
export function modulesRoot(env = process.env) {
  const override = env.ANYSWITCH_DESKTOP_NODE_MODULES;
  if (override === undefined) return join(root, 'node_modules');
  assert(override && isAbsolute(override), 'ANYSWITCH_DESKTOP_NODE_MODULES must be an absolute path');
  return override;
}

// Keep the separate Node service's native dependencies out of
// electron-builder's dependency/rebuild scan.
export async function stageService(service, version, modules = modulesRoot()) {
  for (const path of serviceFiles) await copy(join(root, path), join(service, path));
  await cp(join(root, 'src'), join(service, 'src'), { recursive: true, filter: async (src) => {
    const name = basename(src);
    if (/^(?:fixtures|__tests__|testdata)$/.test(name) || /[.](?:test|spec)[.]/.test(name)) return false;
    const stat = await lstat(src);
    return stat.isDirectory() || (stat.isFile() && /^(?:LICENSE|.+[.](?:mjs|js|json))$/.test(name));
  } });
  await writeJson(join(service, 'package.json'), { name: 'anyswitch', version, license: 'Apache-2.0' });
  for (const [name, assets] of Object.entries(xterm)) {
    for (const path of ['package.json', 'LICENSE', ...assets]) {
      await copy(join(modules, name, path), join(service, 'node_modules', name, path));
    }
  }
  const ptySrc = join(modules, 'node-pty');
  await cp(join(modules, 'semver'), join(service, 'node_modules', 'semver'), {
    recursive: true,
    filter: async (src) => (await lstat(src)).isDirectory() || /^(?:LICENSE|package\.json|.+\.js)$/.test(basename(src)),
  });
  // Runtime parsers and the Windows stdio launcher, including nested which/isexe.
  for (const name of ['toml-eslint-parser', 'eslint-visitor-keys', 'jsonc-parser', 'yaml',
    'cross-spawn', 'path-key', 'shebang-command', 'shebang-regex']) {
    await cp(join(modules, name), join(service, 'node_modules', name), {
      recursive: true,
      filter: async path => (await lstat(path)).isDirectory() ||
        /^(?:license(?:[.]\w+)?|notice|package[.]json|.+[.](?:js|mjs|cjs))$/i.test(basename(path)),
    });
  }
  const ptyDst = join(service, 'node_modules', 'node-pty');
  for (const path of ['package.json', 'LICENSE', ...ptyFiles.map(path => join(ptyArch, path))]) {
    await copy(join(ptySrc, path), join(ptyDst, path));
  }
  await cp(join(ptySrc, 'lib'), join(ptyDst, 'lib'), { recursive: true, filter: async (path) => {
    const stat = await lstat(path);
    return stat.isDirectory() || (stat.isFile() && path.endsWith('.js'));
  } });
}

// 暂存进入 app.asar 的文件集，返回暂存文件的相对路径（正斜杠）。
export async function stageShell(app, manifest) {
  const staged = [];
  await mkdir(join(app, 'desktop'), { recursive: true });
  for (const name of (await readdir(join(root, 'desktop'))).sort()) {
    if (shellDesktopFiles.test(name) && (await lstat(join(root, 'desktop', name))).isFile()) {
      await copy(join(root, 'desktop', name), join(app, 'desktop', name));
      staged.push('desktop/' + name);
    }
  }
  for (const path of shellRootFiles) {
    await copy(join(root, path), join(app, path));
    staged.push(path);
  }
  await writeJson(join(app, 'package.json'), {
    name: manifest.name, version: manifest.version, description: manifest.description, license: manifest.license,
    main: manifest.main,
  });
  return [...staged, 'package.json'].sort();
}

export async function stageDesktop(env = process.env) {
  assert.equal(process.platform, 'win32', 'Desktop packaging runs on Windows');
  assert.equal(process.arch, 'x64', 'Desktop packaging requires Windows x64 Node');
  const manifest = await json(join(root, 'package.json'));
  assert.equal(manifest.name, 'anyswitch');
  const build = buildMetadata(manifest.version, env);
  const app = join(stage, 'app');
  const resources = join(stage, 'resources');
  const service = join(resources, 'service');
  const node = join(resources, 'node');
  for (const path of ['main.cjs', 'preload.cjs', 'runtime.cjs', 'updater.cjs', 'update-manifest.cjs', 'update-provider.cjs', 'update-recovery.mjs', 'splash.html']) {
    assert((await lstat(join(root, 'desktop', path))).isFile(), 'Missing desktop/' + path);
  }
  const oldStage = await lstat(stage).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (oldStage) assert(oldStage.isDirectory() && !oldStage.isSymbolicLink(), 'Unexpected Desktop staging path');
  await rm(stage, { recursive: true, force: true });
  await mkdir(app, { recursive: true });
  await stageShell(app, manifest);
  // The dispatcher is staged beside the shell, but electron-builder's files list
  // keeps it out of app.asar; the service copy is the one that runs.
  await copy(join(root, 'desktop', 'desktop-dispatch.mjs'), join(app, 'desktop', 'desktop-dispatch.mjs'));
  await stageService(service, manifest.version);
  for (const file of ['restore.ps1']) {
    await copy(join(root, 'installer/desktop', file), join(resources, 'installer', file));
  }
  await copy(join(root, 'installer/desktop/anyswitch.cmd'), join(stage, 'root-files', 'anyswitch.cmd'));
  await writeJson(join(resources, 'desktop-build.json'), build);
  await stageNode(env, node);
  execFileSync(join(node, 'node.exe'), ['-e', [
    'const a=require("node:assert/strict");', 'a.equal(process.version,"v22.23.5");',
    'a.equal(process.arch,"x64");', 'a.equal(typeof require("node-pty").spawn,"function");',
    'require("node-pty/prebuilds/win32-x64/conpty.node");',
    'require("node-pty/prebuilds/win32-x64/conpty_console_list.node");',
  ].join('')], { cwd: service, stdio: 'inherit', windowsHide: true, env: { ...env, NODE_OPTIONS: '', NODE_PATH: '' } });
  return build;
}
