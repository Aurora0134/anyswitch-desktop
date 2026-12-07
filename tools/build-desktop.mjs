import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import builder from 'electron-builder';
import { root, stage, stageDesktop } from './stage-desktop.mjs';

const { Arch, build: packageApp, Platform } = builder;
const args = process.argv.slice(2);
assert(args.length <= 1 && args.every(arg => ['--stage-only', '--dir'].includes(arg)), 'Expected --stage-only or --dir');
const metadata = await stageDesktop(process.env, { requireUpdateKey: !args.includes('--stage-only') });
console.log('Anyswitch Desktop ' + metadata.version + ' build ' + metadata.buildId);
if (args.includes('--stage-only')) process.exit(0);

const dist = process.env.ANYSWITCH_DESKTOP_ELECTRON_DIST;
if (dist !== undefined) {
  assert(dist && (await lstat(resolve(dist))).isDirectory(), 'Electron dist must be a prefetched ZIP directory or extracted distribution');
  const electron = join(root, 'node_modules', 'electron');
  const { version } = JSON.parse(await readFile(join(electron, 'package.json'), 'utf8'));
  const filename = 'electron-v' + version + '-win32-x64.zip';
  const archive = join(resolve(dist), filename);
  const archived = await lstat(archive).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (archived) {
    assert(archived.isFile(), 'Expected a regular Electron ZIP');
    const checksums = JSON.parse(await readFile(join(electron, 'checksums.json'), 'utf8'));
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(archive)) digest.update(chunk);
    assert.equal(digest.digest('hex'), checksums[filename], 'Unexpected hash for the official Electron x64 ZIP');
  } else {
    assert.equal((await readFile(join(resolve(dist), 'version'), 'utf8')).trim(), version, 'Prefetched Electron version does not match the lockfile');
  }
}
const unpacked = args.includes('--dir');
process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
const configPath = join(root, 'electron-builder.yml');
const artifacts = await packageApp({
  projectDir: root,
  config: dist === undefined ? configPath : { extends: configPath, electronDist: resolve(dist) },
  targets: Platform.WINDOWS.createTarget([unpacked ? 'dir' : 'nsis'], Arch.x64),
  publish: 'never',
});
if (unpacked) {
  console.log('Unpacked Desktop: ' + join(stage, 'out', 'win-unpacked'));
} else {
  const filename = 'anyswitch-desktop-v' + metadata.version + '-win-x64-setup.exe';
  const setup = artifacts.find(path => basename(path) === filename);
  assert(setup, 'Missing full x64 NSIS setup');
  const output = join(root, 'dist', 'desktop');
  await mkdir(output, { recursive: true });
  await copyFile(setup, join(output, filename));
  console.log('Setup: ' + join(output, filename));
}
