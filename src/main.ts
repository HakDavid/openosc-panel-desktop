import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { app, BrowserWindow, dialog, Menu, protocol, session, shell } from 'electron';
import { decodePanel, type Panel } from './bundle.ts';
import { DESKTOP_URL, isPanelUrl, PANEL_URL, SCHEME, servePanel, statusPage } from './panel-origin.ts';
import { configureSerial } from './serial.ts';

const dev = !app.isPackaged && process.argv.includes('--dev-panel');
const PARTITION = 'persist:openosc-panel';
let window: BrowserWindow | null = null;
let panel: Panel | null = null;

protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

const report = (title: string, error: unknown) => {
  console.error(title, error);
  dialog.showErrorBox(title, error instanceof Error ? error.message : String(error));
};

function openExternal(url: string) {
  const target = URL.parse(url);
  if (target?.protocol !== 'https:' || target.username || target.password) return;
  void shell.openExternal(target.href).catch((error: unknown) => report('Could not open link', error));
}

async function showWindow() {
  if (window) return;
  const current = new BrowserWindow({
    width: 1200, height: 800, minWidth: 700, minHeight: 500,
    backgroundColor: '#0d1117',
    webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  window = current;
  current.on('closed', () => { window = null; });
  const contents = current.webContents;
  contents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame && isPanelUrl(event.url)) return;
    event.preventDefault();
    if (event.isMainFrame) openExternal(event.url);
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (isPanelUrl(contents.getURL())) openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(current, {
      type: 'warning', title: 'Unsaved panel data',
      message: 'The panel has unsaved data. Leave this page anyway?',
      buttons: ['Stay', 'Leave'], defaultId: 0, cancelId: 0,
    });
    if (choice === 1) event.preventDefault();
  });
  contents.on('render-process-gone', (_event, details) => {
    report('The panel stopped unexpectedly', new Error(`Renderer exited (${details.reason}). Reopen the panel to reconnect.`));
  });
  await current.loadURL(DESKTOP_URL);
  if (dev && !panel) {
    panel = decodePanel(await readFile(join(app.getAppPath(), '.panel-dev', 'panel.json.gz')));
  }
  if (!current.isDestroyed() && panel) await current.loadURL(PANEL_URL);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.whenReady().then(async () => {
    const panelSession = session.fromPartition(PARTITION);
    panelSession.protocol.handle(SCHEME, (request) =>
      request.method === 'GET' && request.url === DESKTOP_URL ? statusPage() : servePanel(request, panel));
    configureSerial(panelSession, () => window?.webContents);
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
      { role: 'fileMenu' }, { role: 'editMenu' },
    ]));
    app.on('activate', () => void showWindow().catch((error: unknown) => report('Could not open panel', error)));
    await showWindow();
  }).catch((error: unknown) => report('Could not open panel', error));
}
