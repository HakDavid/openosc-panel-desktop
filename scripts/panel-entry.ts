export function addReadinessMarker(entry: string): string {
  const app = /<App(?: key=\{language\})? \/>/g;
  if ([...entry.matchAll(app)].length !== 1) {
    throw new Error('Upstream panel entry changed; review the desktop readiness marker.');
  }
  return entry.replace(app, '$&\n      <span id="openosc-desktop-ready" hidden />');
}
