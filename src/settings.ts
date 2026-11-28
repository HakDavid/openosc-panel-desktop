import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rmdir } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { isLanguage, type Language } from './i18n.ts';
import { atomicWrite, customPanelCacheRoot, isMissing, panelCacheRoot, PanelStore } from './panel-store.ts';

export type Settings = { language: Language | null; storageParent: string | null };
export const defaultSettings = (): Settings => ({ language: null, storageParent: null });

export function settingsPath(userData: string, portableDirectory?: string) {
  if (portableDirectory === undefined) return join(userData, 'settings.json');
  const hash = createHash('sha256').update(resolve(portableDirectory).toLowerCase()).digest('hex');
  return join(userData, `settings-portable-${hash}.json`);
}

export async function readSettings(path: string): Promise<Settings> {
  const data = await readFile(path, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (data === null) return defaultSettings();
  const settings: unknown = JSON.parse(data);
  if (!settings || typeof settings !== 'object' ||
      !('language' in settings) || !(settings.language === null || isLanguage(settings.language)) ||
      !('storageParent' in settings) ||
      !(settings.storageParent === null || (typeof settings.storageParent === 'string' && isAbsolute(settings.storageParent)))) {
    throw new Error('Invalid desktop settings.');
  }
  return { language: settings.language, storageParent: settings.storageParent };
}

export async function saveSettings(path: string, settings: Settings) {
  await atomicWrite(path, JSON.stringify(settings));
}

export function configuredCacheRoot(userData: string, settings: Settings, portableDirectory?: string) {
  return settings.storageParent === null
    ? panelCacheRoot(userData, portableDirectory)
    : customPanelCacheRoot(settings.storageParent);
}

export async function prepareStorage(destination: string, previous: string, key: string) {
  await mkdir(destination, { recursive: true });
  const probe = await mkdtemp(join(destination, '.write-'));
  await rmdir(probe);
  const storage = new PanelStore(destination, key);
  await storage.importLegacy(new PanelStore(previous, key));
  await storage.readState();
}
