import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { languageForLocale } from '../dist/i18n.js';
import { configuredCacheRoot, readSettings, saveSettings, settingsPath } from '../dist/settings.js';
import { statusPage } from '../dist/panel-origin.js';

test('the system language resolves Czech and German variants and falls back to English', () => {
  assert.equal(languageForLocale('cs-CZ'), 'cs');
  assert.equal(languageForLocale('de-AT'), 'de');
  assert.equal(languageForLocale('en-GB'), 'en');
  assert.equal(languageForLocale('sk-SK'), 'en');
  assert.equal(languageForLocale(undefined), 'en');
});

test('installed and portable preferences are separate and retain automatic or explicit language choices', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'openosc-desktop-settings-test-'));
  t.after(() => rm(root, { recursive: true }));
  const profile = join(root, 'profile');
  await mkdir(profile);
  const installed = settingsPath(profile);
  const portableDir = join(root, 'Portable');
  const portable = settingsPath(profile, portableDir);
  const defaults = await readSettings(installed);
  assert.deepEqual(defaults, { language: null, storageParent: null });
  assert.equal(configuredCacheRoot(profile, defaults), join(profile, 'panel-cache'));
  assert.equal(configuredCacheRoot(profile, defaults, portableDir), join(portableDir, 'OpenOsc_PanelRepositories'));

  const storageParent = join(root, 'Custom Storage');
  await saveSettings(installed, { language: 'cs', storageParent });
  await saveSettings(portable, { language: 'de', storageParent: null });
  const configured = await readSettings(installed);
  assert.deepEqual(configured, { language: 'cs', storageParent });
  assert.equal(configuredCacheRoot(profile, configured), join(storageParent, 'OpenOsc_PanelRepositories'));
  assert.deepEqual(await readSettings(portable), { language: 'de', storageParent: null });
  assert.deepEqual(await readSettings(settingsPath(profile, join(root, 'Other Portable'))), defaults);

  await saveSettings(installed, { ...configured, language: null });
  assert.deepEqual(await readSettings(installed), { language: null, storageParent });

  await writeFile(installed, '{"language":"en","storageParent":"relative"}');
  await assert.rejects(readSettings(installed), /Invalid desktop settings/);
});

test('the desktop loading screen uses the selected language', async () => {
  for (const [language, phrase] of [
    ['en', 'Preparing the local panel'], ['cs', 'Připravuje se lokální panel'], ['de', 'Das lokale Panel wird vorbereitet'],
  ]) {
    const body = await statusPage(language).text();
    assert.ok(body.includes(`lang="${language}"`));
    assert.ok(body.includes(phrase));
  }
});
