import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { app, BrowserWindow, dialog, Menu, protocol, session, shell } from 'electron';
import { decodePanel, type Panel } from './bundle.ts';
import { DESKTOP_URL, isPanelUrl, PANEL_URL, SCHEME, servePanel, statusPage } from './panel-origin.ts';
import { isMissing, panelCacheRoot, PanelStore } from './panel-store.ts';
import { PanelUpdater } from './panel-updater.ts';
import { configureSerial } from './serial.ts';

const dev = !app.isPackaged && process.argv.includes('--dev-panel');
const embeddedPanel = join(app.getAppPath(), 'local-panel', 'panel.json.gz');
const local = app.isPackaged && existsSync(embeddedPanel);
const localPanelPath = local ? embeddedPanel : dev ? join(app.getAppPath(), '.panel-dev', 'panel.json.gz') : null;
const portableDirectory = app.isPackaged && process.platform === 'win32' ? process.env.PORTABLE_EXECUTABLE_DIR : undefined;
const PARTITION = 'persist:openosc-panel';
const UPDATE_INTERVAL = 4 * 60 * 60 * 1000;
let window: BrowserWindow | null = null;
let panel: Panel | null = null;
let updater: PanelUpdater | null = null;
let booted = false;
let updateBusy = false;

protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const report = (title: string, error: unknown) => {
  console.error(title, error);
  dialog.showErrorBox(title, errorText(error));
};

async function createUpdater() {
  const key = await readFile(join(app.getAppPath(), 'panel-public-key.pem'), 'utf8').catch((error: unknown) => {
    if (isMissing(error)) throw new Error('This build has no panel signing key. Install a release with a configured update feed, or use the local development build.');
    throw error;
  });
  const userData = app.getPath('userData');
  const root = panelCacheRoot(userData, portableDirectory);
  if (portableDirectory !== undefined) {
    await new PanelStore(root, key).importLegacy(new PanelStore(panelCacheRoot(userData), key));
  }
  return new PanelUpdater(root, key);
}

async function tell(current: BrowserWindow, message: string, detail?: string) {
  if (!current.isDestroyed()) await dialog.showMessageBox(current, { type: 'info', message, detail, noLink: true });
}

async function ask(current: BrowserWindow, message: string, detail: string, accept: string) {
  if (current.isDestroyed()) return false;
  return (await dialog.showMessageBox(current, {
    type: 'question', message, detail, buttons: ['Later', accept], defaultId: 0, cancelId: 0, noLink: true,
  })).response === 1 && !current.isDestroyed();
}

async function panelAction(current: BrowserWindow, action: () => Promise<void>, shouldNotify: () => boolean) {
  if (updateBusy || !booted || current.isDestroyed()) return;
  updateBusy = true;
  try {
    await action();
  } catch (error) {
    console.error('Panel update action failed:', error);
    if (shouldNotify()) await tell(current, 'The panel update could not be completed. Your current version is still active.', errorText(error));
  } finally {
    updateBusy = false;
    setMenu();
  }
}

function checkUpdates(manual: boolean) {
  const current = window;
  if (!current || !updater || !panel) return;
  const version = panel.version;
  const feed = updater;
  let approved = false;
  void panelAction(current, async () => {
    const result = await feed.check(version, manual, async (candidate) => {
      approved = await ask(current, `OpenOSC Panel ${candidate} is available.`,
        'Download and verify the update now. It will be used the next time you quit and reopen the application.', 'Download');
      return approved;
    });
    if (result === 'staged' || (manual && result === 'pending')) {
      await tell(current, 'A panel version is ready.', 'Quit and reopen OpenOSC Panel Desktop when you are ready to switch.');
    } else if (manual && result === 'latest') {
      await tell(current, 'No newer panel version is available.', `Current version: ${version}.`);
    }
  }, () => manual || approved).catch((error: unknown) => report('Could not show panel update status', error));
}

function rollback() {
  const current = window;
  const feed = updater;
  if (!current || !feed) return;
  void panelAction(current, async () => {
    if (await feed.rollback((previous) => ask(current, `Use OpenOSC Panel ${previous} on the next launch?`,
      'Saved data will not be deleted. Export any important measurements before switching to an older version.', 'Use Previous Version'))) {
      await tell(current, 'The previous panel version is ready.', 'Quit and reopen OpenOSC Panel Desktop to switch.');
    }
  }, () => true).catch((error: unknown) => report('Could not show panel rollback status', error));
}

function setMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
    { role: 'fileMenu' }, { role: 'editMenu' },
    { label: 'Panel', submenu: [
      { label: panel ? `OpenOSC Panel ${panel.version}${local ? ' (Local Build)' : dev ? ' (Development)' : ''}` : 'No panel loaded', enabled: false },
      { label: 'Check for Panel Updates', enabled: booted && !!updater, click: () => checkUpdates(true) },
      { label: 'Use Previous Panel Version', enabled: booted && updater?.canRollback === true, click: rollback },
    ] },
  ]));
}

function openExternal(url: string) {
  const target = URL.parse(url);
  if (target?.protocol !== 'https:' || target.username || target.password) return;
  void shell.openExternal(target.href).catch((error: unknown) => report('Could not open link', error));
}

async function mountPanel(current: BrowserWindow, candidate: Panel, signal: AbortSignal) {
  signal.throwIfAborted();
  panel = candidate;
  const timer = new AbortController();
  const deadline = AbortSignal.any([signal, timer.signal]);
  const probing = async () => {
    await current.loadURL(PANEL_URL);
    for (;;) {
      deadline.throwIfAborted();
      if (await current.webContents.executeJavaScript("document.getElementById('openosc-desktop-ready') !== null")) return true;
      await delay(50, undefined, { signal: deadline });
    }
  };
  try {
    if (await Promise.race([probing(), delay(10_000, false, { signal: deadline })])) return;
    throw new Error(`OpenOSC Panel ${candidate.version} did not finish starting.`);
  } finally {
    timer.abort();
  }
}

async function startPanel(current: BrowserWindow, signal: AbortSignal) {
  await current.loadURL(DESKTOP_URL);
  const mount = (candidate: Panel) => mountPanel(current, candidate, signal);
  if (booted && panel) {
    await mount(panel);
    return;
  }
  while (!signal.aborted) {
    let restored = false;
    try {
      if (localPanelPath) {
        await mount(decodePanel(await readFile(localPanelPath)));
      } else {
        updater ??= await createUpdater();
        restored = await updater.boot(mount, signal);
      }
    } catch (error) {
      if (signal.aborted) return;
      panel = null;
      console.error('Could not start OpenOSC Panel:', error);
      await current.loadURL(DESKTOP_URL);
      const { response } = await dialog.showMessageBox(current, {
        type: 'error', title: 'OpenOSC Panel Desktop', message: 'The local panel is unavailable.',
        detail: `${errorText(error)}\n\n${local ? 'Rebuild the local Windows package.' : dev ? 'Build the local development panel first.' : 'The first launch needs an internet connection and a published panel release.'}${!local && portableDirectory !== undefined ? ' The folder next to the portable executable must be writable.' : ''}`,
        buttons: ['Quit', 'Try Again'], defaultId: 1, cancelId: 0, noLink: true,
      });
      if (response !== 1) {
        app.quit();
        return;
      }
      continue;
    }
    booted = true;
    setMenu();
    if (restored) await tell(current, 'A panel version failed to start. Your last working version is active.');
    if (updater) setImmediate(() => checkUpdates(false));
    return;
  }
}

async function showWindow() {
  if (window) return;
  const current = new BrowserWindow({
    width: 1200, height: 800, minWidth: 700, minHeight: 500,
    backgroundColor: '#0d1117',
    webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  window = current;
  const lifetime = new AbortController();
  current.on('closed', () => {
    lifetime.abort();
    window = null;
  });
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
    const error = new Error(`Renderer exited (${details.reason}). Reopen the panel to reconnect.`);
    if (booted) report('The panel stopped unexpectedly', error);
    else console.error('Could not start panel renderer:', error);
  });
  try {
    await startPanel(current, lifetime.signal);
  } catch (error) {
    if (!lifetime.signal.aborted) throw error;
  }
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
    setMenu();
    setInterval(() => checkUpdates(false), UPDATE_INTERVAL).unref();
    app.on('activate', () => void showWindow().catch((error: unknown) => report('Could not open panel', error)));
    await showWindow();
  }).catch((error: unknown) => report('Could not open panel', error));
}
