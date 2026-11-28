import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import { decodePanel, isCommit, isVersion, MAX_BUNDLE_BYTES, type Panel } from './bundle.ts';

export const FEED_REPOSITORY = 'HakDavid/openosc-panel-desktop';
export const FEED_TAG = 'panel-feed';
export const FEED_URL = `https://github.com/${FEED_REPOSITORY}/releases/download/${FEED_TAG}/`;
export const MANIFEST_NAME = 'manifest.json';
export const MAX_MANIFEST_BYTES = 4096;

export type Release = { format: 1; version: string; commit: string; sha256: string; size: number };
export type SignedRelease = { release: Release; signature: string };
export const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const bundleName = (sha256: string) => `panel-${sha256}.json.gz`;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const payload = ({ format, version, commit, sha256, size }: Release) =>
  Buffer.from(JSON.stringify({ format, version, commit, sha256, size }));

export function signBundle(bytes: Buffer, privateKey: string): SignedRelease {
  const { version, commit } = decodePanel(bytes);
  const release: Release = { format: 1, version, commit, sha256: digest(bytes), size: bytes.length };
  return { release, signature: sign(null, payload(release), privateKey).toString('base64') };
}

export function verifyManifest(bytes: Buffer, publicKey: string): SignedRelease {
  if (bytes.length > MAX_MANIFEST_BYTES) throw new Error('Panel manifest is too large.');
  const parsed: unknown = JSON.parse(bytes.toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || !('release' in parsed) ||
      !('signature' in parsed) || typeof parsed.signature !== 'string') throw new Error('Invalid panel manifest.');
  const { release, signature } = parsed;
  if (!release || typeof release !== 'object' || !('format' in release) || release.format !== 1 ||
      !('version' in release) || !isVersion(release.version) || !('commit' in release) || !isCommit(release.commit) ||
      !('sha256' in release) || !isDigest(release.sha256) || !('size' in release) ||
      typeof release.size !== 'number' || !Number.isInteger(release.size) || release.size < 1 || release.size > MAX_BUNDLE_BYTES) {
    throw new Error('Invalid panel release metadata.');
  }
  const key = createPublicKey(publicKey);
  const rawSignature = Buffer.from(signature, 'base64');
  const checked: Release = { format: 1, version: release.version, commit: release.commit, sha256: release.sha256, size: release.size };
  if (key.asymmetricKeyType !== 'ed25519' || rawSignature.length !== 64 || rawSignature.toString('base64') !== signature ||
      !verify(null, payload(checked), key, rawSignature)) {
    throw new Error('The panel manifest signature is invalid.');
  }
  return { release: checked, signature };
}

export function verifyBundle(bytes: Buffer, release: Release): Panel {
  if (bytes.length !== release.size || digest(bytes) !== release.sha256) {
    throw new Error('The panel download failed its integrity check.');
  }
  const panel = decodePanel(bytes);
  if (panel.version !== release.version || panel.commit !== release.commit) throw new Error('The panel does not match the signed release.');
  return panel;
}

export const isNewer = (candidate: string, current: string) => {
  const a = candidate.split('.').map(Number);
  const b = current.split('.').map(Number);
  return (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) > 0;
};

export async function readDownload(response: Response, name: string, limit: number) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Could not download ${name} (HTTP ${response.status}).`);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.byteLength;
      if (length > limit) throw new Error(`The download of ${name} exceeds its allowed size.`);
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
  }
}

async function download(name: string, limit: number, transport: typeof fetch) {
  return readDownload(await transport(new URL(name, FEED_URL), {
    signal: AbortSignal.timeout(30_000), cache: 'no-store',
  }), name, limit);
}

export async function fetchManifest(publicKey: string, transport = fetch) {
  return verifyManifest(await download(MANIFEST_NAME, MAX_MANIFEST_BYTES, transport), publicKey);
}

export async function fetchBundle(release: Release, transport = fetch) {
  return download(bundleName(release.sha256), release.size, transport);
}
