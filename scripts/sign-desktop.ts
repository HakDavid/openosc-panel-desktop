import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DESKTOP_MANIFEST, desktopFileName, fingerprintDesktopFile, signDesktopRelease, verifyDesktopManifest,
} from '../src/desktop-updates.ts';

const [directory, version] = process.argv.slice(2);
const privateKey = process.env.DESKTOP_SIGNING_PRIVATE_KEY;
if (!directory || !version || !privateKey) {
  throw new Error('Provide the executable directory, version, and DESKTOP_SIGNING_PRIVATE_KEY.');
}
const [setup, portable, publicKey] = await Promise.all([
  fingerprintDesktopFile(join(directory, desktopFileName(version, 'setup'))),
  fingerprintDesktopFile(join(directory, desktopFileName(version, 'portable'))),
  readFile('desktop-public-key.pem', 'utf8'),
]);
const manifest = signDesktopRelease(version, setup, portable, privateKey);
verifyDesktopManifest(Buffer.from(manifest), publicKey);
await writeFile(join(directory, DESKTOP_MANIFEST), manifest, { flag: 'wx' });
console.log(`Signed the Windows desktop update manifest for ${version}.`);
