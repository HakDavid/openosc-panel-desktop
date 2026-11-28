import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { app, BrowserWindow, dialog, Menu, protocol, session, shell } from 'electron';
import { decodePanel, type Panel } from './bundle.ts';
import { downloadDesktopUpdate, fetchDesktopUpdate, verifyDesktopFile, type DesktopAsset } from './desktop-updates.ts';
import { isLanguage, languageForLocale, languageNames, translate, type Language, type Translate } from './i18n.ts';
import { DESKTOP_TITLE, panelBrandingScript } from './panel-branding.ts';
import { DESKTOP_URL, isPanelUrl, PANEL_URL, SCHEME, servePanel, statusPage } from './panel-origin.ts';
import { isMissing, panelCacheRoot, PanelStore } from './panel-store.ts';
import { PanelUpdater } from './panel-updater.ts';
import { configureSerial } from './serial.ts';
import { configuredCacheRoot, defaultSettings, prepareStorage, readSettings, saveSettings, settingsPath, type Settings } from './settings.ts';

const dev = !app.isPackaged && process.argv.includes('--dev-panel');
const embeddedPanel = join(app.getAppPath(), 'local-panel', 'panel.json.gz');
const local = app.isPackaged && existsSync(embeddedPanel);
const localPanelPath = local ? embeddedPanel : dev ? join(app.getAppPath(), '.panel-dev', 'panel.json.gz') : null;
const portableDirectory = app.isPackaged && process.platform === 'win32' ? process.env.PORTABLE_EXECUTABLE_DIR : undefined;
const desktopUpdates = app.isPackaged && !local && process.platform === 'win32' && process.arch === 'x64';
const PARTITION = 'persist:openosc-panel';
const UPDATE_INTERVAL = 4 * 60 * 60 * 1000;
let window: BrowserWindow | null = null;
let panel: Panel | null = null;
let updater: PanelUpdater | null = null;
let booted = false;
let updateBusy = false;
let settingsBusy = false;
let storagePending = false;
let desktopLaunch: { path: string; asset: DesktopAsset } | null = null;
let settings = defaultSettings();
let systemLanguage: Language = 'en';
const activeLanguage = () => settings.language ?? systemLanguage;
const t: Translate = (key, values) => translate(activeLanguage(), key, values);
const preferencesPath = () => settingsPath(app.getPath('userData'), portableDirectory);
const cacheRoot = (preferences = settings) => configuredCacheRoot(app.getPath('userData'), preferences, portableDirectory);

protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const report = (title: string, error: unknown) => {
  console.error(title, error);
  dialog.showErrorBox(title, errorText(error));
};

function readSigningKey() {
  return readFile(join(app.getAppPath(), 'panel-public-key.pem'), 'utf8').catch((error: unknown) => {
    if (isMissing(error)) throw new Error(t('noSigningKey'));
    throw error;
  });
}

async function createUpdater() {
  const key = await readSigningKey();
  const userData = app.getPath('userData');
  const root = cacheRoot();
  if (portableDirectory !== undefined && settings.storageParent === null) {
    await new PanelStore(root, key).importLegacy(new PanelStore(panelCacheRoot(userData), key));
  }
  return new PanelUpdater(root, key);
}

async function tell(current: BrowserWindow, message: string, detail?: string) {
  if (!current.isDestroyed()) await dialog.showMessageBox(current, { type: 'info', message, detail, buttons: [t('ok')], noLink: true });
}

async function ask(current: BrowserWindow, message: string, detail: string, accept: string, cancel = t('later')) {
  if (current.isDestroyed()) return false;
  return (await dialog.showMessageBox(current, {
    type: 'question', message, detail, buttons: [cancel, accept], defaultId: 0, cancelId: 0, noLink: true,
  })).response === 1 && !current.isDestroyed();
}

async function commitSettings(next: Settings) {
  try {
    await saveSettings(preferencesPath(), next);
    settings = next;
    return true;
  } catch (error) {
    report(t('settingsWriteFailed'), error);
    return false;
  }
}

async function changeLanguage(language: Settings['language']) {
  if (settingsBusy || language === settings.language) return;
  settingsBusy = true;
  try {
    await commitSettings({ ...settings, language });
  } finally {
    settingsBusy = false;
    setMenu();
  }
}

async function changeStorage(current: BrowserWindow, reset = false) {
  if (localPanelPath || updateBusy || settingsBusy || storagePending || current.isDestroyed()) return;
  settingsBusy = true;
  try {
    setMenu();
    const previous = cacheRoot();
    let storageParent: string | null = null;
    if (!reset) {
      const { canceled, filePaths } = await dialog.showOpenDialog(current, {
        title: t('storagePickerTitle'), buttonLabel: t('storagePickerButton'),
        defaultPath: dirname(previous), properties: ['openDirectory', 'createDirectory'],
      });
      if (canceled || current.isDestroyed()) return;
      if (!filePaths[0]) throw new Error('The folder picker returned no path.');
      storageParent = filePaths[0];
    }

    const next = { ...settings, storageParent };
    const destination = cacheRoot(next);
    if (next.storageParent === settings.storageParent) return;
    if (!await ask(current, t('storageQuestion'), `${destination}\n\n${t('storageCopy')}`, t('confirmStorage'), t('cancel'))) return;
    if (relative(previous, destination) !== '') await prepareStorage(destination, previous, await readSigningKey());
    if (!await commitSettings(next)) return;
    if (booted) {
      storagePending = true;
      await tell(current, t('storageChanged'), t('reopen'));
    } else updater = null;
  } catch (error) {
    report(t('storageFailed'), error);
  } finally {
    settingsBusy = false;
    setMenu();
  }
}

async function panelAction(current: BrowserWindow, action: () => Promise<void>, shouldNotify: () => boolean,
  failure: Parameters<Translate>[0] = 'updateFailed') {
  if (updateBusy || settingsBusy || storagePending || !booted || current.isDestroyed()) return;
  updateBusy = true;
  try {
    setMenu();
    await action();
  } catch (error) {
    console.error(t(failure), error);
    if (shouldNotify()) await tell(current, t(failure), errorText(error));
  } finally {
    updateBusy = false;
    setMenu();
  }
}

async function checkUpdates(manual: boolean) {
  const current = window;
  if (!current || !updater || !panel) return;
  const version = panel.version;
  const feed = updater;
  let approved = false;
  await panelAction(current, async () => {
    const result = await feed.check(manual, async (candidate) => {
      approved = await ask(current, t('updateAvailable', { version: candidate }),
        t(feed.selected === null ? 'updateAfterRestart' : 'saveWhilePinned'), t('download'));
      return approved;
    });
    if (result === 'saved' || (manual && result === 'pending' && feed.selected !== null)) {
      await tell(current, t('cachedUpdateReady'));
    } else if (result === 'staged' || (manual && result === 'pending')) {
      await tell(current, t('versionReady'), t('reopen'));
    } else if (manual && result === 'latest') {
      const newest = feed.versions[0]?.version ?? version;
      await tell(current, t('noUpdate'), t(newest !== version ? 'latestCached' : 'currentVersion', { version: newest }));
    }
  }, () => manual || approved).catch((error: unknown) => report(t('updateStatusFailed'), error));
}

async function checkDesktopUpdates(manual: boolean) {
  const current = window;
  if (!desktopUpdates || !current || current.isDestroyed() || !booted || settingsBusy || updateBusy || desktopLaunch) return;
  const lifetime = new AbortController();
  const onClose = () => lifetime.abort();
  current.once('closed', onClose);
  const version = app.getVersion();
  let approved = false;
  updateBusy = true;
  setMenu();
  try {
    const key = await readFile(join(app.getAppPath(), 'desktop-public-key.pem'), 'utf8');
    const release = await fetchDesktopUpdate(version, key);
    if (!release) {
      if (manual) await tell(current, t('desktopNoUpdate'), t('currentVersion', { version }));
      return;
    }
    approved = await ask(current, t('desktopUpdateAvailable', { version: release.version }), t('desktopDownloadDetail'), t('download'));
    if (!approved) return;
    const variant = portableDirectory === undefined ? 'setup' : 'portable';
    const destination = portableDirectory ?? join(app.getPath('userData'), 'desktop-updates');
    current.setProgressBar(2);
    const path = await downloadDesktopUpdate(release, variant, destination, lifetime.signal);
    if (!current.isDestroyed()) current.setProgressBar(-1);
    if (await ask(current, t('desktopUpdateReady'), `${path}\n\n${t('desktopLaunchDetail')}`, t('desktopLaunch'))) {
      desktopLaunch = { path, asset: release[variant] };
      app.quit();
    }
  } catch (error) {
    if (!lifetime.signal.aborted) {
      console.error('Desktop update failed:', error);
      if (manual || approved) report(t('desktopUpdateFailed'), error);
    }
  } finally {
    current.removeListener('closed', onClose);
    if (!current.isDestroyed()) current.setProgressBar(-1);
    updateBusy = false;
    setMenu();
  }
}

async function launchDesktopUpdate(pending: NonNullable<typeof desktopLaunch>) {
  try {
    await verifyDesktopFile(pending.path, pending.asset);
    app.releaseSingleInstanceLock();
    const error = await shell.openPath(pending.path);
    if (error) throw new Error(error);
  } catch (error) {
    report(t('desktopLaunchFailed'), error);
  } finally {
    app.exit();
  }
}

function selectPanelVersion(id: string | null) {
  const current = window;
  const feed = updater;
  if (!current || !feed) return;
  void panelAction(current, async () => {
    if (await feed.select(id, (version) => ask(current, version === null ? t('latestQuestion') : t('versionQuestion', { version }),
      version === null ? t('latestDetail') : t('versionDetail'), t('usePanelVersion')))) {
      await tell(current, t('versionReady'), t('reopen'));
    }
  }, () => true, 'versionStatusFailed').catch((error: unknown) => report(t('versionStatusFailed'), error));
}

const nativeLabels = new Map<string, Parameters<Translate>[0]>([
  ['about', 'about'], ['services', 'services'], ['hide', 'hide'], ['hideothers', 'hideOthers'],
  ['unhide', 'unhide'], ['close', 'close'], ['quit', 'quit'], ['undo', 'undo'], ['redo', 'redo'],
  ['cut', 'cut'], ['copy', 'copy'], ['paste', 'paste'], ['pasteandmatchstyle', 'pasteAndMatchStyle'],
  ['delete', 'delete'], ['selectall', 'selectAll'], ['speech', 'speech'],
  ['startspeaking', 'startSpeaking'], ['stopspeaking', 'stopSpeaking'],
]);

function localizeNativeMenu(menu: Menu) {
  for (const item of menu.items) {
    const label = nativeLabels.get(item.role?.toLowerCase() ?? '');
    if (label) item.label = t(label);
    if (item.submenu) localizeNativeMenu(item.submenu);
  }
}

function setMenu() {
  const ready = booted && !storagePending && !updateBusy && !settingsBusy;
  const savedVersions = updater?.versions ?? [];
  const previous = updater?.previousVersion;
  const menu = Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
    { role: 'fileMenu', label: t('file') }, { role: 'editMenu', label: t('edit') },
    { label: t('panel'), submenu: [
      { label: panel ? `OpenOSC Panel ${panel.version}${local ? ` (${t('localBuild')})` : dev ? ` (${t('development')})` : ''}` : t('noPanel'), enabled: false },
      { label: t('checkUpdates'), enabled: ready && !!updater, click: () => checkUpdates(true) },
      { label: t('panelVersions'), enabled: ready && savedVersions.length > 0, submenu: [
        { label: t('latestPanelVersion'), type: 'radio', checked: updater?.selected === null, click: () => selectPanelVersion(null) },
        ...savedVersions.map(({ id, version }) => ({
          label: version, type: 'radio' as const, checked: updater?.selected === id, click: () => selectPanelVersion(id),
        })),
      ] },
      { label: t('usePrevious'), enabled: ready && previous !== undefined, click: () => { if (previous) selectPanelVersion(previous.id); } },
    ] },
    { label: t('settings'), submenu: [
      ...(desktopUpdates ? [{ label: t('checkDesktopUpdates'), enabled: ready, click: () => { void checkDesktopUpdates(true); } }] : []),
      { label: t('language'), submenu: [
        { label: t('systemLanguage'), type: 'radio', checked: settings.language === null, click: () => void changeLanguage(null) },
        ...Object.entries(languageNames).map(([language, label]) => ({
          label, type: 'radio' as const, checked: language === settings.language,
          click: () => { if (isLanguage(language)) void changeLanguage(language); },
        })),
      ] },
      { label: t('storageFolder'), enabled: booted && !localPanelPath, submenu: [
        { label: t('selectedStorage'), click: () => {
          if (window) void tell(window, t('storageHere'), cacheRoot()).catch((error: unknown) => report(t('storageFailed'), error));
        } },
        { label: t('chooseStorage'), enabled: ready, click: () => { if (window) void changeStorage(window); } },
        { label: t('resetStorage'), enabled: ready && settings.storageParent !== null, click: () => { if (window) void changeStorage(window, true); } },
      ] },
    ] },
  ]);
  localizeNativeMenu(menu);
  Menu.setApplicationMenu(menu);
}

function openExternal(url: string) {
  const target = URL.parse(url);
  if (target?.protocol !== 'https:' || target.username || target.password) return;
  void shell.openExternal(target.href).catch((error: unknown) => report(t('linkFailed'), error));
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
    throw new Error(t('didNotStart', { version: candidate.version }));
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
      const detail = localPanelPath
        ? t(local ? 'rebuildLocal' : 'buildDev')
        : `${t('needsFeed')}\n${t('writableStorage', { path: settings.storageParent ?? portableDirectory ?? app.getPath('userData') })}`;
      const { response } = await dialog.showMessageBox(current, {
        type: 'error', title: DESKTOP_TITLE, message: t('panelUnavailable'),
        detail: `${errorText(error)}\n\n${detail}`,
        buttons: [t('quit'), t('retry'), ...(!localPanelPath ? [t('chooseStorage')] : [])], defaultId: 1, cancelId: 0, noLink: true,
      });
      if (response === 2) {
        await changeStorage(current);
        continue;
      }
      if (response !== 1) {
        app.quit();
        return;
      }
      continue;
    }
    booted = true;
    setMenu();
    if (restored) await tell(current, t('restored'));
    setImmediate(() => { void checkUpdates(false).then(() => checkDesktopUpdates(false)); });
    return;
  }
}

async function showWindow() {
  if (window) return;
  const current = new BrowserWindow({
    width: 1200, height: 800, minWidth: 700, minHeight: 500,
    title: DESKTOP_TITLE, backgroundColor: '#0d1117',
    webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  window = current;
  const lifetime = new AbortController();
  current.on('closed', () => {
    lifetime.abort();
    window = null;
  });
  current.on('page-title-updated', (event) => event.preventDefault());
  const contents = current.webContents;
  contents.on('dom-ready', () => {
    if (isPanelUrl(contents.getURL())) {
      void contents.executeJavaScriptInIsolatedWorld(1001, [{ code: panelBrandingScript }]).catch((error: unknown) => {
        if (!lifetime.signal.aborted) console.warn('Could not apply desktop panel branding:', error);
      });
    }
  });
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
      type: 'warning', title: t('unsavedTitle'), message: t('unsavedMessage'),
      buttons: [t('stay'), t('leave')], defaultId: 0, cancelId: 0,
    });
    if (choice === 1) event.preventDefault();
    else desktopLaunch = null;
  });
  contents.on('render-process-gone', (_event, details) => {
    const error = new Error(t('rendererDetail', { reason: details.reason }));
    if (booted) report(t('rendererStopped'), error);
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
  app.on('will-quit', (event) => {
    if (!desktopLaunch) return;
    event.preventDefault();
    const pending = desktopLaunch;
    desktopLaunch = null;
    void launchDesktopUpdate(pending);
  });
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.whenReady().then(async () => {
    systemLanguage = languageForLocale(app.getPreferredSystemLanguages()[0]);
    settings = await readSettings(preferencesPath()).catch((error: unknown) => {
      report(t('settingsReadFailed'), error);
      return defaultSettings();
    });
    const panelSession = session.fromPartition(PARTITION);
    panelSession.protocol.handle(SCHEME, (request) =>
      request.method === 'GET' && request.url === DESKTOP_URL ? statusPage(activeLanguage()) : servePanel(request, panel));
    configureSerial(panelSession, () => window?.webContents, t);
    setMenu();
    setInterval(() => checkUpdates(false), UPDATE_INTERVAL).unref();
    app.on('activate', () => void showWindow().catch((error: unknown) => report(t('openPanelFailed'), error)));
    await showWindow();
  }).catch((error: unknown) => report(t('openPanelFailed'), error));
}
