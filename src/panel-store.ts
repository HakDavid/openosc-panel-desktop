import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_BUNDLE_BYTES } from './bundle.ts';
import { bundleName, isDigest, MAX_MANIFEST_BYTES, verifyBundle, verifyManifest, type SignedRelease } from './panel-feed.ts';

export type PanelState = { current: string | null; previous: string | null; pending: string | null };
export const emptyState = (): PanelState => ({ current: null, previous: null, pending: null });
export const isMissing = (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

async function atomicWrite(path: string, content: string | Buffer) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: 'wx', flush: true });
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch((cleanup: unknown) => {
      if (!isMissing(cleanup)) console.error('Could not remove incomplete panel file:', cleanup);
    });
    throw error;
  }
}

async function readBounded(path: string, maxBytes: number) {
  if ((await stat(path)).size > maxBytes) throw new Error('Stored panel file is too large.');
  return readFile(path);
}

export class PanelStore {
  private readonly root: string;
  private readonly bundles: string;
  private readonly publicKey: string;

  constructor(root: string, publicKey: string) {
    this.root = root;
    this.bundles = join(root, 'bundles');
    this.publicKey = publicKey;
  }

  async readState(): Promise<PanelState> {
    try {
      const state: unknown = JSON.parse((await readBounded(join(this.root, 'state.json'), 1024)).toString('utf8'));
      if (!state || typeof state !== 'object' ||
          !('current' in state) || !(state.current === null || isDigest(state.current)) ||
          !('previous' in state) || !(state.previous === null || isDigest(state.previous)) ||
          !('pending' in state) || !(state.pending === null || isDigest(state.pending))) {
        throw new Error('Invalid local panel state.');
      }
      return { current: state.current, previous: state.previous, pending: state.pending };
    } catch (error) {
      if (isMissing(error)) return emptyState();
      throw error;
    }
  }

  async writeState(state: PanelState) {
    await mkdir(this.root, { recursive: true });
    await atomicWrite(join(this.root, 'state.json'), JSON.stringify(state));
  }

  async stage(state: PanelState, manifest: SignedRelease, bytes: Buffer) {
    const data = Buffer.from(JSON.stringify(manifest));
    const { release } = verifyManifest(data, this.publicKey);
    verifyBundle(bytes, release);
    await mkdir(this.bundles, { recursive: true });
    await atomicWrite(join(this.bundles, bundleName(release.sha256)), bytes);
    await atomicWrite(join(this.bundles, `${release.sha256}.json`), data);
    const staged = { ...state, pending: release.sha256 };
    await this.writeState(staged);
    return staged;
  }

  async load(id: string) {
    if (!isDigest(id)) throw new Error('Invalid local panel identifier.');
    const { release } = verifyManifest(await readBounded(join(this.bundles, `${id}.json`), MAX_MANIFEST_BYTES), this.publicKey);
    if (release.sha256 !== id) throw new Error('Saved panel does not match its identifier.');
    return verifyBundle(await readBounded(join(this.bundles, bundleName(id)), MAX_BUNDLE_BYTES), release);
  }

  async prune(state: PanelState) {
    const keep = new Set([state.current, state.previous, state.pending]);
    for (const name of await readdir(this.bundles)) {
      const match = /^(?:panel-([a-f0-9]{64})\.json\.gz|([a-f0-9]{64})\.json)(?:\.[a-f0-9-]+\.tmp)?$/.exec(name);
      if (match && (name.endsWith('.tmp') || !keep.has(match[1] ?? match[2]))) {
        await unlink(join(this.bundles, name));
      }
    }
  }
}
