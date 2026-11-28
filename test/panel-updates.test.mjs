import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { activatePanel } from '../dist/activate-panel.js';
import { bundleName, fetchBundle, fetchManifest, isNewer, signBundle, verifyManifest } from '../dist/panel-feed.js';
import { panelCacheRoot, PanelStore } from '../dist/panel-store.js';
import { PanelUpdater } from '../dist/panel-updater.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const make = (version) => {
  const bytes = gzipSync(JSON.stringify({ version, commit: 'a'.repeat(40),
    files: { 'index.html': Buffer.from(`<h1>Panel ${version}</h1>`).toString('base64') } }));
  return { bytes, manifest: signBundle(bytes, privateKey) };
};
const id = ({ manifest }) => manifest.release.sha256;
const signed = ({ manifest }) => Buffer.from(JSON.stringify(manifest));

test('only signed manifests are accepted and network size limits are enforced', async () => {
  const panel = make('0.18.1');
  const manifest = await fetchManifest(publicKey, async () => new Response(signed(panel)));
  assert.deepEqual(manifest, panel.manifest);
  const tampered = JSON.parse(signed(panel));
  tampered.release.version = '0.18.2';
  assert.throws(() => verifyManifest(Buffer.from(JSON.stringify(tampered)), publicKey), /signature is invalid/);
  await assert.rejects(fetchManifest(publicKey, async () => new Response('x'.repeat(4097))), /exceeds its allowed size/);
  await assert.rejects(fetchBundle(manifest.release, async (url) => {
    assert.ok(url.pathname.endsWith(`/${bundleName(id(panel))}`));
    return new Response(new Uint8Array(panel.bytes.length + 1));
  }), /exceeds its allowed size/);
  assert.equal(isNewer('0.10.0', '0.9.9'), true);
  assert.equal(isNewer('0.9.9', '0.9.9'), false);
  assert.equal(isNewer('0.9.9', '0.10.0'), false);
});

test('activation preserves the working version on integrity and rendering failures, and supports rollback', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'openosc-panel-store-test-'));
  t.after(() => rm(root, { recursive: true }));
  const store = new PanelStore(root, publicKey);
  const first = make('0.18.1'), next = make('0.19.0'), failing = make('0.20.0');
  const mounted = [];
  const load = async (panel) => { mounted.push(panel.version); };
  const unexpected = (error) => { throw error; };

  await store.stage(await store.readState(), first.manifest, first.bytes);
  let state = await activatePanel(store, await store.readState(), load, unexpected);
  assert.deepEqual(state, { current: id(first), previous: null, pending: null });
  await store.writeState(state);

  const damaged = Buffer.from(next.bytes);
  damaged[0] ^= 1;
  await assert.rejects(store.stage(state, next.manifest, damaged), /integrity check/);
  assert.deepEqual(await store.readState(), state);
  await store.stage(state, next.manifest, next.bytes);
  const staged = await store.readState();
  assert.deepEqual(staged, { ...state, pending: id(next) });
  assert.deepEqual(mounted, ['0.18.1']);
  await writeFile(join(root, 'bundles', bundleName(id(next))), damaged);
  const errors = [];
  assert.deepEqual(await activatePanel(store, staged, load, (error) => errors.push(error.message)), state);
  assert.match(errors[0], /integrity check/);

  await store.stage(state, next.manifest, next.bytes);
  state = await activatePanel(store, await store.readState(), load, unexpected);
  assert.deepEqual(state, { current: id(next), previous: id(first), pending: null });
  await store.writeState(state);
  await store.stage(state, failing.manifest, failing.bytes);
  assert.deepEqual(await activatePanel(store, await store.readState(), async (panel) => {
    if (panel.version === '0.20.0') throw new Error('Renderer startup failed');
    await load(panel);
  }, (error) => errors.push(error.message)), state);
  assert.equal(errors.at(-1), 'Renderer startup failed');

  await store.writeState({ ...state, pending: state.previous });
  assert.deepEqual(await activatePanel(store, await store.readState(), load, unexpected),
    { current: id(first), previous: id(next), pending: null });
});

test('first launch downloads a signed panel, but later launches boot offline and updates require approval', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'openosc-panel-updater-test-'));
  t.after(() => rm(root, { recursive: true }));
  const first = make('0.18.1'), next = make('0.19.0');
  let published = first;
  const requests = [];
  const transport = async (url) => {
    requests.push(url.pathname.split('/').at(-1));
    return new Response(url.pathname.endsWith('/manifest.json') ? signed(published) : published.bytes);
  };
  const updater = new PanelUpdater(root, publicKey, transport);
  const signal = new AbortController().signal;
  const versions = [];
  const mount = async (panel) => { versions.push(panel.version); };
  assert.equal(await updater.boot(mount, signal), false);
  assert.deepEqual(requests, ['manifest.json', bundleName(id(first))]);
  assert.deepEqual(versions, ['0.18.1']);

  published = next;
  requests.length = 0;
  assert.equal(await updater.check('0.18.1', false, async () => false), 'declined');
  assert.deepEqual(requests, ['manifest.json']);
  assert.equal(await updater.check('0.18.1', true, async () => true), 'staged');
  assert.deepEqual(versions, ['0.18.1']);

  const offline = new PanelUpdater(root, publicKey, async () => assert.fail('cached startup must not access the network'));
  assert.equal(await offline.boot(mount, signal), false);
  assert.deepEqual(versions, ['0.18.1', '0.19.0']);
});

test('portable storage uses the executable directory and preserves offline startup from the legacy profile', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'openosc-panel-portable-test-'));
  t.after(() => rm(root, { recursive: true }));
  const userData = join(root, 'profile');
  const executableDir = join(root, 'portable app');
  const portablePath = panelCacheRoot(userData, executableDir);
  assert.equal(portablePath, join(executableDir, 'OpenOsc_PanelRepositories'));
  assert.throws(() => panelCacheRoot(userData, 'relative'), /not an absolute path/);
  const legacy = new PanelStore(panelCacheRoot(userData), publicKey);
  const portable = new PanelStore(portablePath, publicKey);
  const first = make('0.18.1'), next = make('0.19.0');
  const state = { current: id(first), previous: null, pending: id(next) };
  await legacy.stage(await legacy.readState(), first.manifest, first.bytes);
  await legacy.stage({ ...state, pending: null }, next.manifest, next.bytes);

  await portable.importLegacy(legacy);
  const offline = new PanelUpdater(portablePath, publicKey, async () => assert.fail('migrated startup must not access the network'));
  const opened = [];
  await offline.boot(async (panel) => opened.push(panel.version), new AbortController().signal);
  assert.deepEqual(opened, ['0.19.0']);
  assert.deepEqual(await legacy.readState(), state);
  assert.deepEqual(await readFile(join(portablePath, 'bundles', bundleName(id(next)))), next.bytes);
  assert.deepEqual(await portable.readState(), { current: id(next), previous: id(first), pending: null });
  await portable.importLegacy(legacy);
  assert.deepEqual(await portable.readState(), { current: id(next), previous: id(first), pending: null });
});
