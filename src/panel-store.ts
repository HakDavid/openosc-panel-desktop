import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { MAX_BUNDLE_BYTES } from './bundle.ts';
import { bundleName, isDigest, isNewer, MAX_MANIFEST_BYTES, verifyBundle, verifyManifest, type SignedRelease } from './panel-feed.ts';

export type PanelVersion = { id: string; version: string };
export type PanelState = {
  current: string | null; previous: string | null; pending: string | null;
  selected: string | null; failed: string[];
};
export const emptyState = (): PanelState => ({ current: null, previous: null, pending: null, selected: null, failed: [] });
export const isMissing = (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

export function panelCacheRoot(userData: string, portableDirectory?: string) {
  if (portableDirectory === undefined) return join(userData, 'panel-cache');
  if (!isAbsolute(portableDirectory)) throw new Error('The portable executable directory is not an absolute path.');
  return join(portableDirectory, PANEL_CACHE_DIRECTORY);
}

const PANEL_CACHE_DIRECTORY = 'OpenOsc_PanelRepositories';

export function customPanelCacheRoot(parentDirectory: string) {
  if (!isAbsolute(parentDirectory)) throw new Error('The selected storage directory is not an absolute path.');
  return join(parentDirectory, PANEL_CACHE_DIRECTORY);
}

export async function atomicWrite(path: string, content: string | Buffer) {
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
      const state: unknown = JSON.parse((await readBounded(join(this.root, 'state.json'), 1024 * 1024)).toString('utf8'));
      if (!state || typeof state !== 'object' ||
          !('current' in state) || !(state.current === null || isDigest(state.current)) ||
          !('previous' in state) || !(state.previous === null || isDigest(state.previous)) ||
          !('pending' in state) || !(state.pending === null || isDigest(state.pending))) {
        throw new Error('Invalid local panel state.');
      }
      const selected = 'selected' in state ? state.selected : null;
      const failed = 'failed' in state ? state.failed : [];
      if (!(selected === null || isDigest(selected)) || !Array.isArray(failed) || !failed.every(isDigest)) {
        throw new Error('Invalid local panel selection.');
      }
      return { current: state.current, previous: state.previous, pending: state.pending, selected, failed };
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
    const checked = verifyManifest(Buffer.from(JSON.stringify(manifest)), this.publicKey);
    const { release } = checked;
    verifyBundle(bytes, release);
    await this.saveBundle(checked, bytes);
    const staged = {
      ...state, pending: state.selected === null ? release.sha256 : null,
      failed: state.failed.filter((id) => id !== release.sha256),
    };
    await this.writeState(staged);
    return staged;
  }

  async load(id: string) {
    return (await this.readBundle(id)).panel;
  }

  async listVersions(): Promise<PanelVersion[]> {
    const entries = await readdir(this.bundles).catch((error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    });
    const versions: PanelVersion[] = [];
    for (const name of entries) {
      const id = name.slice(0, -5);
      if (!name.endsWith('.json') || !isDigest(id)) continue;
      try {
        const { release } = await this.readManifest(id);
        const file = await stat(join(this.bundles, bundleName(id)));
        if (!file.isFile() || file.size !== release.size) throw new Error('Saved panel size does not match its signed manifest.');
        versions.push({ id, version: release.version });
      } catch (error) {
        console.warn('Ignoring an invalid saved panel version:', error);
      }
    }
    return versions.sort((a, b) => a.version === b.version ? a.id.localeCompare(b.id) : isNewer(a.version, b.version) ? -1 : 1);
  }

  async importLegacy(source: PanelStore) {
    try {
      await stat(join(this.root, 'state.json'));
      return;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }

    const legacy = await source.readState().catch((error: unknown) => {
      console.warn('Could not read the previous panel cache:', error);
      return null;
    });
    if (!legacy) return;

    const imported = emptyState();
    const copied = new Set<string>();
    for (const { id } of await source.listVersions()) {
      const bundle = await source.readBundle(id).catch((error: unknown) => {
        console.warn('Could not import a previously cached panel version:', error);
        return null;
      });
      if (!bundle) continue;
      await this.saveBundle(bundle.manifest, bundle.bytes);
      copied.add(id);
    }
    for (const slot of ['current', 'previous', 'pending', 'selected'] as const) {
      const id = legacy[slot];
      if (id && copied.has(id)) imported[slot] = id;
    }
    imported.failed = legacy.failed.filter((id) => copied.has(id));
    if (copied.size) await this.writeState(imported);
  }

  private async readManifest(id: string) {
    if (!isDigest(id)) throw new Error('Invalid local panel identifier.');
    const manifest = verifyManifest(await readBounded(join(this.bundles, `${id}.json`), MAX_MANIFEST_BYTES), this.publicKey);
    if (manifest.release.sha256 !== id) throw new Error('Saved panel does not match its identifier.');
    return manifest;
  }

  private async readBundle(id: string) {
    const manifest = await this.readManifest(id);
    const { release } = manifest;
    const bytes = await readBounded(join(this.bundles, bundleName(id)), MAX_BUNDLE_BYTES);
    return { manifest, bytes, panel: verifyBundle(bytes, release) };
  }

  private async saveBundle(manifest: SignedRelease, bytes: Buffer) {
    const { sha256 } = manifest.release;
    await mkdir(this.bundles, { recursive: true });
    await atomicWrite(join(this.bundles, bundleName(sha256)), bytes);
    await atomicWrite(join(this.bundles, `${sha256}.json`), JSON.stringify(manifest));
  }
}
