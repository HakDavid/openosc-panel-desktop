import { activatePanel } from './activate-panel.ts';
import type { Panel } from './bundle.ts';
import { fetchBundle, fetchManifest, isNewer } from './panel-feed.ts';
import { emptyState, PanelStore } from './panel-store.ts';

export class PanelUpdater {
  private readonly store: PanelStore;
  private readonly key: string;
  private readonly transport: typeof fetch;
  private state = emptyState();
  private offeredVersion: string | null = null;

  constructor(root: string, publicKey: string, transport = fetch) {
    this.store = new PanelStore(root, publicKey);
    this.key = publicKey;
    this.transport = transport;
  }

  get canRollback() {
    return this.state.previous !== null && this.state.pending === null;
  }

  async boot(mount: (panel: Panel) => Promise<void>, signal: AbortSignal) {
    this.state = await this.store.readState();
    let restored = false;
    const report = (error: unknown) => {
      signal.throwIfAborted();
      restored = true;
      console.error('Could not open a saved panel version:', error);
    };
    let activated = await activatePanel(this.store, this.state, mount, report);
    if (!activated) {
      signal.throwIfAborted();
      const manifest = await fetchManifest(this.key, this.transport);
      signal.throwIfAborted();
      const bytes = await fetchBundle(manifest.release, this.transport);
      signal.throwIfAborted();
      this.state = await this.store.stage(emptyState(), manifest, bytes);
      activated = await activatePanel(this.store, this.state, mount, (error) => { throw error; });
      if (!activated) throw new Error('The downloaded panel did not start.');
      restored = false;
    }
    signal.throwIfAborted();
    if (activated.current !== this.state.current || activated.pending !== this.state.pending || activated.previous !== this.state.previous) {
      // Do not immediately offer a version that just failed to start (or that the user rolled back).
      if (this.state.pending && this.state.current && this.state.pending !== this.state.current) {
        this.offeredVersion = (await this.store.load(this.state.pending).catch((error: unknown) => {
          console.warn('Could not read the previous activation attempt:', error);
          return null;
        }))?.version ?? null;
        if (activated.current === this.state.previous && this.state.previous !== this.state.current) {
          this.offeredVersion = (await this.store.load(this.state.current).catch((error: unknown) => {
            console.warn('Could not read the outgoing panel version:', error);
            return null;
          }))?.version ?? this.offeredVersion;
        }
      }
      await this.store.writeState(activated);
      this.state = activated;
      await this.store.prune(activated).catch((error: unknown) => console.warn('Could not clean up unused panel files:', error));
    }
    return restored;
  }

  async check(version: string, manual: boolean, confirm: (version: string) => Promise<boolean>) {
    if (this.state.pending) return 'pending';
    const manifest = await fetchManifest(this.key, this.transport);
    const candidate = manifest.release.version;
    if (!isNewer(candidate, version)) return 'latest';
    if (!manual && candidate === this.offeredVersion) return 'skipped';
    this.offeredVersion = candidate;
    if (!(await confirm(candidate))) return 'declined';
    this.state = await this.store.stage(this.state, manifest, await fetchBundle(manifest.release, this.transport));
    return 'staged';
  }

  async rollback(confirm: (version: string) => Promise<boolean>) {
    const { previous, pending } = this.state;
    if (!previous || pending) return false;
    const panel = await this.store.load(previous);
    if (!(await confirm(panel.version))) return false;
    const staged = { ...this.state, pending: previous };
    await this.store.writeState(staged);
    this.state = staged;
    return true;
  }
}
