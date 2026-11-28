import { activatePanel } from './activate-panel.ts';
import type { Panel } from './bundle.ts';
import { fetchBundle, fetchManifest, isNewer } from './panel-feed.ts';
import { emptyState, PanelStore, type PanelVersion } from './panel-store.ts';

export class PanelUpdater {
  private readonly store: PanelStore;
  private readonly key: string;
  private readonly transport: typeof fetch;
  private state = emptyState();
  private cached: PanelVersion[] = [];
  private offeredVersion: string | null = null;

  constructor(root: string, publicKey: string, transport = fetch) {
    this.store = new PanelStore(root, publicKey);
    this.key = publicKey;
    this.transport = transport;
  }

  get versions() {
    const failed = new Set(this.state.failed);
    return this.cached.filter(({ id }) => !failed.has(id));
  }

  get selected() {
    return this.state.selected;
  }

  get previousVersion() {
    if (this.state.pending === null) return this.versions.find(({ id }) => id === this.state.previous);
  }

  async boot(mount: (panel: Panel) => Promise<void>, signal: AbortSignal) {
    this.state = await this.store.readState();
    this.cached = await this.store.listVersions();
    const versions = this.versions.map(({ id }) => id);
    const { selected, current, previous, pending } = this.state;
    const candidates = selected ? [selected, current, previous, ...versions] : [...versions, pending, current, previous];
    let restored = false;
    const failed = new Set(this.state.failed);
    const report = (error: unknown, id: string) => {
      signal.throwIfAborted();
      failed.add(id);
      restored = true;
      console.error('Could not open a saved panel version:', error);
    };
    let activated = await activatePanel(this.store, this.state, mount, report, candidates);
    if (!activated) {
      signal.throwIfAborted();
      const manifest = await fetchManifest(this.key, this.transport);
      signal.throwIfAborted();
      const bytes = await fetchBundle(manifest.release, this.transport);
      signal.throwIfAborted();
      this.state = await this.store.stage({ ...emptyState(), failed: [...failed] }, manifest, bytes);
      this.cached = await this.store.listVersions();
      activated = await activatePanel(this.store, this.state, mount, (error) => { throw error; }, [this.state.pending]);
      if (!activated) throw new Error('The downloaded panel did not start.');
      restored = false;
    }
    signal.throwIfAborted();
    if (JSON.stringify(activated) !== JSON.stringify(this.state)) {
      await this.store.writeState(activated);
      this.state = activated;
    }
    return restored;
  }

  async check(manual: boolean, confirm: (version: string) => Promise<boolean>) {
    if (this.state.pending) return 'pending';
    const manifest = await fetchManifest(this.key, this.transport);
    const candidate = manifest.release.version;
    const newest = this.versions[0];
    if (newest && !isNewer(candidate, newest.version)) return 'latest';
    if (!manual && (candidate === this.offeredVersion || this.state.failed.includes(manifest.release.sha256))) return 'skipped';
    this.offeredVersion = candidate;
    if (!(await confirm(candidate))) return 'declined';
    this.state = await this.store.stage(this.state, manifest, await fetchBundle(manifest.release, this.transport));
    this.cached = await this.store.listVersions();
    return this.state.selected === null ? 'staged' : 'saved';
  }

  async select(id: string | null, confirm: (version: string | null) => Promise<boolean>) {
    if (id === this.state.selected) return false;
    const choice = id === null ? null : this.versions.find((entry) => entry.id === id);
    if (id !== null && !choice) throw new Error('The saved panel version is unavailable.');
    if (!(await confirm(choice?.version ?? null))) return false;
    const staged = { ...this.state, selected: id };
    await this.store.writeState(staged);
    this.state = staged;
    return true;
  }
}
