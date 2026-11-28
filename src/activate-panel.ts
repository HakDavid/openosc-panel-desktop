import type { Panel } from './bundle.ts';
import type { PanelState, PanelStore } from './panel-store.ts';

export async function activatePanel(
  store: Pick<PanelStore, 'load'>,
  state: PanelState,
  mount: (panel: Panel) => Promise<void>,
  report: (error: unknown, id: string) => void,
  candidates: Iterable<string | null>,
): Promise<PanelState | null> {
  const { current, previous, selected } = state;
  const failed = new Set(state.failed);
  for (const id of new Set(candidates)) {
    if (!id || failed.has(id)) continue;
    try {
      await mount(await store.load(id));
    } catch (error) {
      failed.add(id);
      report(error, id);
      continue;
    }
    const lastWorking = id === current ? previous : current;
    return {
      current: id,
      previous: lastWorking && !failed.has(lastWorking) ? lastWorking : null,
      pending: null,
      selected: selected && !failed.has(selected) ? selected : null,
      failed: [...failed],
    };
  }
  return null;
}
