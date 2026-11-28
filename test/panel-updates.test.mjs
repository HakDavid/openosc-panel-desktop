import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { activatePanel } from '../dist/activate-panel.js';
import { bundleName, fetchBundle, fetchManifest, isNewer, signBundle, verifyManifest } from '../dist/panel-feed.js';
import { emptyState, panelCacheRoot, PanelStore } from '../dist/panel-store.js';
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
const activate = (store, state, mount, report) =>
  activatePanel(store, state, mount, report, [state.pending, state.current, state.previous]);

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
  let state = await activate(store, await store.readState(), load, unexpected);
  assert.deepEqual(state, { ...emptyState(), current: id(first) });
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
  assert.deepEqual(await activate(store, staged, load, (error) => errors.push(error.message)), { ...state, failed: [id(next)] });
  assert.match(errors[0], /integrity check/);

  await store.stage(state, next.manifest, next.bytes);
  state = await activate(store, await store.readState(), load, unexpected);
  assert.deepEqual(state, { ...emptyState(), current: id(next), previous: id(first) });
  await store.writeState(state);
  await store.stage(state, failing.manifest, failing.bytes);
  assert.deepEqual(await activate(store, await store.readState(), async (panel) => {
    if (panel.version === '0.20.0') throw new Error('Renderer startup failed');
    await load(panel);
  }, (error) => errors.push(error.message)), { ...state, failed: [id(failing)] });
  assert.equal(errors.at(-1), 'Renderer startup failed');

  await store.writeState({ ...state, pending: state.previous });
  assert.deepEqual(await activate(store, await store.readState(), load, unexpected),
    { ...emptyState(), current: id(first), previous: id(next) });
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
  assert.equal(await updater.check(false, async () => false), 'declined');
  assert.deepEqual(requests, ['manifest.json']);
  assert.equal(await updater.check(true, async () => true), 'staged');
  assert.deepEqual(versions, ['0.18.1']);

  const offline = new PanelUpdater(root, publicKey, async () => assert.fail('cached startup must not access the network'));
  assert.equal(await offline.boot(mount, signal), false);
  assert.deepEqual(versions, ['0.18.1', '0.19.0']);
});

test('downloaded versions stay available offline, and a manual selection survives newer downloads', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'openosc-panel-history-test-'));
  t.after(() => rm(root, { recursive: true }));
  const first = make('0.9.9'), second = make('0.10.0'), third = make('0.11.0'), fourth = make('0.12.0');
  const opened = [];
  const boot = (updater) => updater.boot(async (panel) => opened.push(panel.version), new AbortController().signal);
  const online = (published) => new PanelUpdater(root, publicKey, async (url) =>
    new Response(url.pathname.endsWith('/manifest.json') ? signed(published) : published.bytes));
  const offline = () => new PanelUpdater(root, publicKey, async () => assert.fail('cached startup must not access the network'));
  const approve = async () => true;
  await boot(online(first));
  for (const published of [second, third]) {
    const updater = online(published);
    await boot(updater);
    assert.equal(await updater.check(true, approve), 'staged');
  }
  const updater = online(fourth);
  await boot(updater);
  assert.equal(opened.at(-1), '0.11.0');
  assert.deepEqual(updater.versions.map(({ version }) => version), ['0.11.0', '0.10.0', '0.9.9']);
  assert.equal(await updater.select(id(first), async () => false), false);
  assert.equal(await updater.select(id(first), async (version) => {
    assert.equal(version, '0.9.9');
    return true;
  }), true);
  assert.equal(opened.at(-1), '0.11.0');

  const pinned = online(fourth);
  await boot(pinned);
  assert.equal(opened.at(-1), '0.9.9');
  assert.equal(await pinned.check(true, approve), 'saved');
  const cached = offline();
  await boot(cached);
  assert.equal(opened.at(-1), '0.9.9');
  assert.equal(cached.selected, id(first));
  assert.deepEqual(cached.versions.map(({ version }) => version), ['0.12.0', '0.11.0', '0.10.0', '0.9.9']);
  assert.equal(await cached.select(null, approve), true);
  await boot(offline());
  assert.equal(opened.at(-1), '0.12.0');
});

test('the automatic choice falls back once and does not retry a failing cached version on every boot', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'openosc-panel-history-fallback-'));
  t.after(() => rm(root, { recursive: true }));
  const store = new PanelStore(root, publicKey);
  const first = make('0.18.1'), failing = make('0.19.0');
  await store.stage(await store.readState(), first.manifest, first.bytes);
  await store.stage(await store.readState(), failing.manifest, failing.bytes);
  const attempts = [];
  const boot = () => new PanelUpdater(root, publicKey, async () => assert.fail('offline fallback must not fetch'))
    .boot(async (panel) => {
      attempts.push(panel.version);
      if (panel.version === '0.19.0') throw new Error('Renderer startup failed');
    }, new AbortController().signal);
  assert.equal(await boot(), true);
  assert.equal(await boot(), false);
  assert.deepEqual(attempts, ['0.19.0', '0.18.1', '0.18.1']);
  assert.deepEqual(await readFile(join(root, 'bundles', bundleName(id(failing)))), failing.bytes);
});

test('portable storage uses the executable directory and copies all verified versions from the legacy profile', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'openosc-panel-portable-test-'));
  t.after(() => rm(root, { recursive: true }));
  const userData = join(root, 'profile');
  const executableDir = join(root, 'portable app');
  const portablePath = panelCacheRoot(userData, executableDir);
  assert.equal(portablePath, join(executableDir, 'OpenOsc_PanelRepositories'));
  assert.throws(() => panelCacheRoot(userData, 'relative'), /not an absolute path/);
  const legacy = new PanelStore(panelCacheRoot(userData), publicKey);
  const portable = new PanelStore(portablePath, publicKey);
  const archived = make('0.17.9'), first = make('0.18.1'), next = make('0.19.0');
  for (const { manifest, bytes } of [archived, first, next]) {
    await legacy.stage(await legacy.readState(), manifest, bytes);
  }
  const state = { current: id(first), previous: null, pending: id(next) };
  await writeFile(join(panelCacheRoot(userData), 'state.json'), JSON.stringify(state));

  await portable.importLegacy(legacy);
  const offline = new PanelUpdater(portablePath, publicKey, async () => assert.fail('migrated startup must not access the network'));
  const opened = [];
  await offline.boot(async (panel) => opened.push(panel.version), new AbortController().signal);
  assert.deepEqual(opened, ['0.19.0']);
  assert.deepEqual(await legacy.readState(), { ...emptyState(), ...state });
  assert.deepEqual(offline.versions.map(({ version }) => version), ['0.19.0', '0.18.1', '0.17.9']);
  assert.deepEqual(await readFile(join(portablePath, 'bundles', bundleName(id(next)))), next.bytes);
  assert.deepEqual(await portable.readState(), { ...emptyState(), current: id(next), previous: id(first) });
  await portable.importLegacy(legacy);
  assert.deepEqual(await portable.readState(), { ...emptyState(), current: id(next), previous: id(first) });
});
