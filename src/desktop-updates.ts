import { createHash, createPublicKey, randomUUID, sign, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isVersion } from './bundle.ts';
import { FEED_REPOSITORY, isDigest, isNewer, readDownload } from './panel-feed.ts';
import { isMissing } from './panel-store.ts';

const RELEASES = `https://github.com/${FEED_REPOSITORY}/releases`;
export const DESKTOP_MANIFEST = 'desktop-manifest.json';
const FORMAT = 'openosc-desktop-windows-x64-v1';
const MAX_MANIFEST_BYTES = 4096;
const MAX_EXE_BYTES = 256 * 1024 * 1024;
export type DesktopVariant = 'setup' | 'portable';
export type DesktopAsset = { size: number; sha256: string };
export type DesktopRelease = { format: typeof FORMAT; version: string; setup: DesktopAsset; portable: DesktopAsset };

export function desktopFileName(version: string, variant: DesktopVariant) {
  if (!isVersion(version)) throw new Error('Invalid desktop release version.');
  return `OpenOSC-Panel-Desktop-${version}-x64-${variant}.exe`;
}

function readAsset(asset: unknown): DesktopAsset {
  if (!asset || typeof asset !== 'object' ||
      !('size' in asset) || typeof asset.size !== 'number' ||
      !Number.isInteger(asset.size) || asset.size < 1 || asset.size > MAX_EXE_BYTES ||
      !('sha256' in asset) || !isDigest(asset.sha256)) {
    throw new Error('Invalid desktop release asset.');
  }
  return { size: asset.size, sha256: asset.sha256 };
}

function releasePayload(version: string, setup: DesktopAsset, portable: DesktopAsset) {
  return Buffer.from(JSON.stringify({ format: FORMAT, version, setup, portable }));
}

export function signDesktopRelease(version: string, setup: DesktopAsset, portable: DesktopAsset, privateKey: string) {
  if (!isVersion(version)) throw new Error('Invalid desktop release version.');
  const release: DesktopRelease = { format: FORMAT, version, setup: readAsset(setup), portable: readAsset(portable) };
  const signature = sign(null, releasePayload(version, release.setup, release.portable), privateKey).toString('base64');
  return JSON.stringify({ release, signature });
}

export function verifyDesktopManifest(bytes: Buffer, publicKey: string): DesktopRelease {
  if (bytes.length > MAX_MANIFEST_BYTES) throw new Error('Desktop manifest is too large.');
  const manifest: unknown = JSON.parse(bytes.toString('utf8'));
  if (!manifest || typeof manifest !== 'object' || !('release' in manifest) ||
      !('signature' in manifest) || typeof manifest.signature !== 'string') throw new Error('Invalid desktop manifest.');
  const { release, signature } = manifest;
  if (!release || typeof release !== 'object' || !('format' in release) || release.format !== FORMAT ||
      !('version' in release) || !isVersion(release.version) || !('setup' in release) || !('portable' in release)) {
    throw new Error('Invalid desktop release metadata.');
  }
  const { version } = release;
  const setup = readAsset(release.setup);
  const portable = readAsset(release.portable);
  const key = createPublicKey(publicKey);
  const raw = Buffer.from(signature, 'base64');
  if (key.asymmetricKeyType !== 'ed25519' || raw.length !== 64 || raw.toString('base64') !== signature ||
      !verify(null, releasePayload(version, setup, portable), key, raw)) {
    throw new Error('The desktop manifest signature is invalid.');
  }
  return { format: FORMAT, version, setup, portable };
}

export async function fetchDesktopUpdate(current: string, publicKey: string, transport = fetch) {
  if (!isVersion(current)) throw new Error('Invalid installed desktop version.');
  const response = await transport(`${RELEASES}/latest/download/${DESKTOP_MANIFEST}`, {
    signal: AbortSignal.timeout(15_000), cache: 'no-store',
  });
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  const release = verifyDesktopManifest(await readDownload(response, DESKTOP_MANIFEST, MAX_MANIFEST_BYTES), publicKey);
  return isNewer(release.version, current) ? release : null;
}

export async function fingerprintDesktopFile(path: string): Promise<DesktopAsset> {
  if (!(await lstat(path)).isFile()) throw new Error('The desktop update is not a regular file.');
  let size = 0;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) {
    size += chunk.length;
    if (size > MAX_EXE_BYTES) throw new Error('The desktop executable is too large.');
    hash.update(chunk);
  }
  return { size, sha256: hash.digest('hex') };
}

export async function verifyDesktopFile(path: string, asset: DesktopAsset) {
  const { size, sha256 } = await fingerprintDesktopFile(path);
  if (size !== asset.size || sha256 !== asset.sha256) throw new Error('The desktop executable failed its integrity check.');
}

export async function downloadDesktopUpdate(
  release: DesktopRelease, variant: DesktopVariant, directory: string, signal: AbortSignal, transport = fetch,
) {
  const name = desktopFileName(release.version, variant);
  const path = join(directory, name);
  const asset = release[variant];
  if (await lstat(path).then(() => true, (error: unknown) => {
    if (isMissing(error)) return false;
    throw error;
  })) {
    await verifyDesktopFile(path, asset);
    return path;
  }

  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `desktop-update-${randomUUID()}.part`);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]);
  try {
    const output = await open(temporary, 'wx');
    try {
      const response = await transport(`${RELEASES}/download/desktop-v${release.version}/${encodeURIComponent(name)}`, {
        signal: deadline, cache: 'no-store',
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`Could not download the desktop executable (HTTP ${response.status}).`);
      }
      let size = 0;
      const hash = createHash('sha256');
      for await (const chunk of response.body) {
        deadline.throwIfAborted();
        size += chunk.byteLength;
        if (size > asset.size) throw new Error('The desktop download exceeds its signed size.');
        hash.update(chunk);
        await output.writeFile(chunk);
      }
      if (size !== asset.size || hash.digest('hex') !== asset.sha256) {
        throw new Error('The desktop download failed its integrity check.');
      }
      await output.sync();
    } finally {
      await output.close();
    }
    await rename(temporary, path);
    return path;
  } catch (error) {
    await rm(temporary, { force: true }).catch((cleanup: unknown) => console.error('Could not remove incomplete desktop download:', cleanup));
    throw error;
  }
}
