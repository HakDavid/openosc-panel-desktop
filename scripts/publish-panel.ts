import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bundleName, FEED_REPOSITORY, FEED_TAG, fetchManifest, isNewer, MANIFEST_NAME, signBundle, verifyManifest,
} from '../src/panel-feed.ts';

const [file] = process.argv.slice(2);
const { PANEL_SIGNING_PRIVATE_KEY: privateKey, GH_TOKEN: token, ...cliEnvironment } = process.env;
if (!file || !privateKey || !token) throw new Error('Provide a bundle, PANEL_SIGNING_PRIVATE_KEY, and GH_TOKEN.');

const publicKey = await readFile('panel-public-key.pem', 'utf8');
const bytes = await readFile(file);
const manifest = signBundle(bytes, privateKey);
const signed = Buffer.from(JSON.stringify(manifest));
verifyManifest(signed, publicKey);
const { release } = manifest;

class FeedMissing extends Error {}

async function publish() {
  const existing = await fetchManifest(publicKey, async (...args) => {
    const response = await fetch(...args);
    if (response.status === 404) {
      await response.body?.cancel();
      throw new FeedMissing('The panel feed manifest has not been published.');
    }
    return response;
  }).catch((error: unknown) => {
    if (error instanceof FeedMissing) return null;
    throw error;
  });
  if (existing && !isNewer(release.version, existing.release.version)) {
    if (release.version === existing.release.version && release.commit !== existing.release.commit) {
      throw new Error(`Upstream moved the already published tag v${release.version}.`);
    }
    console.log(`Panel ${existing.release.version} is already published.`);
    return;
  }

  const gh = (...args: string[]) => execFileSync('gh', [...args, '--repo', FEED_REPOSITORY], {
    stdio: 'inherit',
    env: { ...cliEnvironment, GH_TOKEN: token },
  });
  if (!existing) {
    const response = await fetch(`https://api.github.com/repos/${FEED_REPOSITORY}/releases/tags/${FEED_TAG}`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    await response.body?.cancel();
    if (response.status === 404) {
      gh('release', 'create', FEED_TAG, '--prerelease', '--title', 'OpenOSC Panel update feed',
        '--notes', 'Machine-readable web panel updates; not an Electron installer.');
    } else if (!response.ok) {
      throw new Error(`Panel feed lookup failed (HTTP ${response.status}).`);
    }
  }

  const directory = await mkdtemp(join(tmpdir(), 'openosc-panel-publish-'));
  try {
    const bundlePath = join(directory, bundleName(release.sha256));
    const manifestPath = join(directory, MANIFEST_NAME);
    await writeFile(bundlePath, bytes);
    await writeFile(manifestPath, signed);
    gh('release', 'upload', FEED_TAG, bundlePath, '--clobber');
    gh('release', 'upload', FEED_TAG, manifestPath, '--clobber');
    console.log(`Published OpenOSC Panel ${release.version} (${release.commit}).`);
  } finally {
    await rm(directory, { recursive: true });
  }
}

await publish();
