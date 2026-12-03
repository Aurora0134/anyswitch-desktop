import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import manifest from '../desktop/update-manifest.cjs';

const { assertLocalPath, digestInstaller, installerName, parseFeedUrl, verifyManifest } = manifest;

async function main() {
  const { values } = parseArgs({ options: {
    installer: { type: 'string' }, 'feed-url': { type: 'string' }, channel: { type: 'string' },
    version: { type: 'string' }, 'build-id': { type: 'string' }, 'key-file': { type: 'string' },
    'out-dir': { type: 'string' },
  } });
  const { installer, channel, version, 'feed-url': feedUrl, 'build-id': buildId,
    'key-file': keyFile, 'out-dir': outDir } = values;
  if (!installer || !feedUrl || !channel || !version || !buildId || !keyFile || !outDir) {
    throw new Error('expected --installer, --feed-url, --channel, --version, --build-id, --key-file, --out-dir');
  }
  const name = installerName(version);
  if (basename(installer) !== name) throw new Error('installer filename must be ' + name);
  const url = new URL(name, parseFeedUrl(feedUrl)).href;
  const key = createPrivateKey(await readFile(keyFile));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('expected an Ed25519 private key');
  const { size, sha512 } = await digestInstaller(resolve(installer));
  const bytes = Buffer.from(JSON.stringify({ schema: 1, channel, platform: 'win-x64', version, buildId, url, size, sha512 }) + '\n');
  const signature = sign(null, bytes, key).toString('base64') + '\n';
  const publicKey = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64');
  verifyManifest(bytes, signature, { feedUrl, publicKey, channel });
  await assertLocalPath(resolve(outDir), true);
  const manifestPath = join(outDir, channel + '.json');
  await writeFile(manifestPath, bytes, { flag: 'wx' });
  await writeFile(manifestPath + '.sig', signature, { flag: 'wx' });
  console.log('Desktop signing public key: ' + publicKey);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
