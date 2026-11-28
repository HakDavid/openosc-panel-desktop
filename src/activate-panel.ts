import type { Panel } from './bundle.ts';
import type { PanelState, PanelStore } from './panel-store.ts';

export async function activatePanel(
  store: Pick<PanelStore, 'load'>,
  state: PanelState,
  mount: (panel: Panel) => Promise<void>,
  report: (error: unknown) => void,
): Promise<PanelState | null> {
  const { current, previous, pending } = state;
  for (const id of new Set([pending, current, previous])) {
    if (!id) continue;
    try {
      await mount(await store.load(id));
    } catch (error) {
      report(error);
      continue;
    }
    return {
      current: id,
      pending: null,
      previous: id === current ? previous : id === pending ? current : null,
    };
  }
  return null;
}
