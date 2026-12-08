import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, cp, lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const stage = join(root, '.stage-desktop');
const nodeRelease = 'node-v22.23.5-win-x64';
const nodeSha256 = '4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3';
const serviceFiles = [
  'LICENSE', 'NOTICE', 'anyswitch.ico', 'dpapi.ps1', 'codex-model-catalog-template.json',
  'thinking-efforts-baseline.json', 'docs/assets/logo.png', 'skills/anyswitch-preset/SKILL.md',
  'desktop/runtime-host.mjs', 'desktop/desktop-dispatch.mjs', 'panel-ui/panel.html', 'panel-ui/panel.css', 'panel-ui/panel.js',
  'panel-ui/wallpaper-theme.js', 'panel-ui/style-lab/default.css', 'panel-ui/style-lab/cyan.css',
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

async function buildMetadata(version, env) {
  const buildId = env.ANYSWITCH_DESKTOP_BUILD_ID ?? randomUUID();
  assert(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(buildId), 'Invalid desktop build ID');
  const feed = env.ANYSWITCH_DESKTOP_FEED_URL;
  const key = env.ANYSWITCH_DESKTOP_PUBLIC_KEY_FILE;
  if (feed === undefined && key === undefined) return { version, buildId, feedUrl: null, publicKey: null };
  assert(feed && key, 'Desktop update feed and public key must be configured together');
  const url = new URL(feed);
  assert(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash,
    'Desktop update feed must be an HTTPS directory URL');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  const pem = (await readFile(resolve(key), 'utf8')).trim();
  assert(/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----$/.test(pem),
    'Only a public SPKI PEM can be used for Desktop updates');
  const publicKey = createPublicKey(pem);
  assert.equal(publicKey.asymmetricKeyType, 'ed25519');
  return { version, buildId, feedUrl: url.href, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) };
}

async function stageNode(env, nodeDir) {
  let zip;
  if (env.ANYSWITCH_DESKTOP_NODE_ZIP !== undefined) {
    assert(env.ANYSWITCH_DESKTOP_NODE_ZIP, 'Empty ANYSWITCH_DESKTOP_NODE_ZIP');
    zip = resolve(env.ANYSWITCH_DESKTOP_NODE_ZIP);
  } else {
    zip = join(stage, nodeRelease + '.zip');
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
  const unpack = join(stage, 'node-extract');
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

async function stageService(service, version) {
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
      await copy(join(root, 'node_modules', name, path), join(service, 'node_modules', name, path));
    }
  }
  const ptySrc = join(root, 'node_modules', 'node-pty');
  const ptyDst = join(service, 'node_modules', 'node-pty');
  for (const path of ['package.json', 'LICENSE', ...ptyFiles.map(path => join(ptyArch, path))]) {
    await copy(join(ptySrc, path), join(ptyDst, path));
  }
  await cp(join(ptySrc, 'lib'), join(ptyDst, 'lib'), { recursive: true, filter: async (path) => {
    const stat = await lstat(path);
    return stat.isDirectory() || (stat.isFile() && path.endsWith('.js'));
  } });
}

// Keep the updater dependency tree in app.asar and the separate Node service's
// native dependencies out of electron-builder's dependency/rebuild scan.
async function stageUpdater(appDir) {
  const modules = await realpath(join(root, 'node_modules'));
  const seen = new Set();
  async function visit(name, importer) {
    let directory = importer;
    let pkg;
    let installed;
    while (true) {
      installed = join(directory, 'node_modules', name);
      try {
        pkg = await json(join(installed, 'package.json'));
        break;
      } catch (error) {
        if (error.code !== 'ENOENT' || directory === resolve(root)) throw error;
        directory = dirname(directory);
      }
    }
    installed = await realpath(installed);
    const path = relative(modules, installed);
    assert(path && path !== '..' && !path.startsWith('..' + sep), 'Unexpected installed dependency: ' + installed);
    if (seen.has(installed)) return;
    seen.add(installed);
    await cp(installed, join(appDir, 'node_modules', path), { recursive: true, filter: async (source) => {
      if (source !== installed && basename(source) === 'node_modules') return false;
      const stat = await lstat(source);
      return stat.isDirectory() || stat.isFile();
    } });
    for (const dependency of Object.keys(pkg.dependencies ?? {})) await visit(dependency, installed);
  }
  await visit('electron-updater', resolve(root));
}

export async function stageDesktop(env = process.env) {
  assert.equal(process.platform, 'win32', 'Desktop packaging runs on Windows');
  assert.equal(process.arch, 'x64', 'Desktop packaging requires Windows x64 Node');
  const manifest = await json(join(root, 'package.json'));
  assert.equal(manifest.name, 'anyswitch');
  const build = await buildMetadata(manifest.version, env);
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
  for (const dir of ['desktop', 'docs/assets']) await mkdir(join(app, dir), { recursive: true });
  await cp(join(root, 'desktop'), join(app, 'desktop'), { recursive: true, filter: async source => {
    if (source === join(root, 'desktop')) return true;
    return /^(?:[\w-]+[.]cjs|(?:update-recovery|desktop-dispatch)[.]mjs|splash[.]html)$/.test(basename(source)) && (await lstat(source)).isFile();
  } });
  for (const path of ['LICENSE', 'NOTICE', 'anyswitch.ico', 'docs/assets/logo.png']) await copy(join(root, path), join(app, path));
  await writeJson(join(app, 'package.json'), {
    name: manifest.name, version: manifest.version, description: manifest.description, license: manifest.license,
    main: manifest.main, dependencies: { 'electron-updater': manifest.dependencies['electron-updater'] },
  });
  await stageUpdater(app);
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