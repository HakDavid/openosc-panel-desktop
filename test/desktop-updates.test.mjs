import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { downloadDesktopUpdate, fetchDesktopUpdate, signDesktopRelease, verifyDesktopFile } from '../dist/desktop-updates.js';

const keys = () => generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const { privateKey, publicKey } = keys();
const setup = Buffer.from('installer fixture');
const portable = Buffer.from('portable fixture');
const describe = (file) => ({ size: file.length, sha256: createHash('sha256').update(file).digest('hex') });
const manifest = signDesktopRelease('0.4.0', describe(setup), describe(portable), privateKey);
const respond = (body) => async () => new Response(body);

test('only newer desktop releases signed by the desktop key are offered', async () => {
  assert.equal((await fetchDesktopUpdate('0.3.0', publicKey, respond(manifest)))?.version, '0.4.0');
  assert.equal(await fetchDesktopUpdate('0.4.0', publicKey, respond(manifest)), null);
  assert.equal(await fetchDesktopUpdate('0.5.0', publicKey, respond(manifest)), null);
  assert.equal(await fetchDesktopUpdate('0.3.0', publicKey, async () => new Response(null, { status: 404 })), null);
  await assert.rejects(fetchDesktopUpdate('0.3.0', keys().publicKey, respond(manifest)), /signature is invalid/);
  await assert.rejects(fetchDesktopUpdate('0.3.0', publicKey, respond(manifest.replace('0.4.0', '99.0.0'))), /signature is invalid/);
});

test('the portable and installed downloads select the signed variant without overwriting existing files', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'openosc-desktop-update-'));
  t.after(() => rm(directory, { recursive: true }));
  const release = await fetchDesktopUpdate('0.3.0', publicKey, respond(manifest));
  const signal = new AbortController().signal;
  for (const [variant, file] of [['setup', setup], ['portable', portable]]) {
    const name = `OpenOSC-Panel-Desktop-0.4.0-x64-${variant}.exe`;
    const path = await downloadDesktopUpdate(release, variant, directory, signal, async (url) => {
      assert.equal(new URL(url).pathname, `/HakDavid/openosc-panel-desktop/releases/download/desktop-v0.4.0/${encodeURIComponent(name)}`);
      return new Response(file);
    });
    assert.equal(basename(path), name);
    assert.deepEqual(await readFile(path), file);
    assert.equal(await downloadDesktopUpdate(release, variant, directory, signal, () => assert.fail('Unexpected redownload')), path);
    await writeFile(path, 'tampered existing file');
    await assert.rejects(verifyDesktopFile(path, release[variant]), /integrity check/);
    await assert.rejects(downloadDesktopUpdate(release, variant, directory, signal, () => assert.fail('Unexpected overwrite')), /integrity check/);
    assert.equal(await readFile(path, 'utf8'), 'tampered existing file');
  }
});

test('invalid length or digest never leaves a runnable or partial file', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'openosc-desktop-update-'));
  t.after(() => rm(directory, { recursive: true }));
  const release = await fetchDesktopUpdate('0.3.0', publicKey, respond(manifest));
  const signal = new AbortController().signal;
  for (const candidate of [Buffer.alloc(setup.length + 1), Buffer.alloc(setup.length), setup.subarray(1)]) {
    await assert.rejects(downloadDesktopUpdate(release, 'setup', directory, signal, respond(candidate)), /signed size|integrity check/);
    assert.deepEqual(await readdir(directory), []);
  }
});
