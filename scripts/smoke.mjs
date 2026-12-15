import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import electron from 'electron';
import { signBundle } from '../dist/panel-feed.js';
import { PanelStore } from '../dist/panel-store.js';

async function until(read, message) {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  throw new Error(message);
}

async function inspectPanel(executable, args, profile, inspect) {
  const child = spawn(executable, [...args, `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--host-resolver-rules=MAP * ~NOTFOUND'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = once(child, 'close');
  let logs = '';
  child.stderr.setEncoding('utf8').on('data', (data) => { logs += data; });
  try {
    const endpoint = await until(() => {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`Electron exited (${child.exitCode ?? child.signalCode}).`);
      }
      return /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(logs)?.[1];
    }, 'Electron debugging endpoint not available.');
    const page = await until(async () => {
      const response = await fetch(`http://127.0.0.1:${endpoint}/json/list`, { signal: AbortSignal.timeout(2000) });
      return (await response.json()).find((target) => target.url === 'openosc://panel/');
    }, 'Panel did not load.');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    try {
      await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
      let id = 0;
      const evaluate = async (expression) => {
        const requestId = ++id;
        const { promise, resolve, reject } = Promise.withResolvers();
        const signal = AbortSignal.timeout(12_000);
        signal.addEventListener('abort', () => reject(new Error('Electron runtime evaluation timed out.')), { once: true });
        ws.addEventListener('message', function listener(event) {
          const response = JSON.parse(event.data);
          if (response.id !== requestId) return;
          ws.removeEventListener('message', listener);
          if (response.error || response.result.exceptionDetails) {
            reject(new Error(JSON.stringify(response.error ?? response.result.exceptionDetails)));
          } else resolve(response.result.result.value);
        }, { signal });
        ws.send(JSON.stringify({ id: requestId, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
        return promise;
      };
      await until(() => evaluate("document.getElementById('openosc-desktop-ready') !== null"), 'Panel did not render.');
      assert.deepEqual(await evaluate(`(async () => ({
        secure: isSecureContext, origin: location.origin, require: typeof require, process: typeof process,
        serial: Array.isArray(await navigator.serial.getPorts())
      }))()`), { secure: true, origin: 'openosc://panel', require: 'undefined', process: 'undefined', serial: true });
      await inspect?.(evaluate);
    } finally {
      ws.close();
    }
  } catch (error) {
    throw new Error(`${error.message}\nElectron stderr:\n${logs}`, { cause: error });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
}

const indexedDb = (write) => `(async () => {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open('desktop-smoke');
    open.onupgradeneeded = () => open.result.createObjectStore('records');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction('records', ${JSON.stringify(write ? 'readwrite' : 'readonly')});
      const store = transaction.objectStore('records');
      const request = ${write ? "store.put('saved', 'check')" : "store.get('check')"};
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
})()`;

async function checkSignedPanels(scratch, profile) {
  const wrapper = join(scratch, 'wrapper');
  await mkdir(wrapper);
  await cp('dist', join(wrapper, 'dist'), { recursive: true });
  const metadata = JSON.parse(await readFile('package.json', 'utf8'));
  await writeFile(join(wrapper, 'package.json'), JSON.stringify({ ...metadata, main: 'smoke-entry.mjs' }));
  await writeFile(join(wrapper, 'smoke-entry.mjs'), `
import { app } from 'electron';
app.on('browser-window-created', (_event, window) => {
  window.webContents.on('did-finish-load', () => {
    if (window.webContents.getURL() === 'openosc://panel/' && window.getTitle() !== 'OpenOSC Panel Desktop') {
      console.error('Unexpected native window title:', window.getTitle());
      app.exit(1);
    }
  });
});
globalThis.fetch = async () => { throw new Error('The update feed is offline in the smoke test.'); };
await import('./dist/main.js');
`);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  await writeFile(join(wrapper, 'panel-public-key.pem'), publicKey);
  const store = new PanelStore(join(profile, 'panel-cache'), publicKey);
  const first = await readFile(join('.panel-dev', 'panel.json.gz'));
  const firstManifest = signBundle(first, privateKey);
  const panel = JSON.parse(gunzipSync(first).toString('utf8'));
  const [major, minor, patch] = panel.version.split('.').map(Number);
  const next = gzipSync(JSON.stringify({ ...panel, version: `${major}.${minor}.${patch + 1}` }));
  const nextManifest = signBundle(next, privateKey);
  await store.stage(await store.readState(), firstManifest, first);
  await inspectPanel(electron, [wrapper], profile, async (evaluate) => {
    await until(async () => (await store.readState()).current === firstManifest.release.sha256, 'First panel was not activated.');
    await until(() => evaluate(`Array.from(document.querySelectorAll('header span, div.text-lg.font-semibold'))
      .some((label) => Array.from(label.childNodes).some((node) =>
        node.nodeType === Node.TEXT_NODE && node.textContent.trim() === 'OpenOSC Panel Desktop'))`), 'Panel heading was not branded.');
    await evaluate(`(() => {
      const fixture = document.createElement('header');
      fixture.id = 'desktop-branding-test';
      fixture.innerHTML = '<span>OpenOSC Panel</span>';
      document.body.append(fixture);
    })()`);
    await until(() => evaluate("document.querySelector('#desktop-branding-test span').textContent === 'OpenOSC Panel Desktop'"),
      'A newly rendered panel heading was not branded.');
    await evaluate("document.getElementById('desktop-branding-test').remove()");
    await evaluate(indexedDb(true));
  });
  await store.stage(await store.readState(), nextManifest, next);
  await inspectPanel(electron, [wrapper], profile, async (evaluate) => {
    await until(async () => (await store.readState()).current === nextManifest.release.sha256, 'Next panel was not activated.');
    assert.equal((await store.readState()).previous, firstManifest.release.sha256);
    assert.equal(await evaluate(indexedDb(false)), 'saved');
  });
  await store.writeState({ ...await store.readState(), selected: firstManifest.release.sha256 });
  await inspectPanel(electron, [wrapper], profile, async (evaluate) => {
    await until(async () => (await store.readState()).current === firstManifest.release.sha256, 'Selected older panel was not activated.');
    assert.equal(await evaluate(indexedDb(false)), 'saved');
  });
  console.log('Electron switched between signed panels offline, exposed Web Serial, and preserved IndexedDB.');
}

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--packaged' || !args[1])) {
  throw new Error('Usage: smoke.mjs [--packaged <unpacked application executable>]');
}
const scratch = await mkdtemp(join(tmpdir(), 'openosc-desktop-smoke-'));
try {
  const profile = join(scratch, 'profile');
  if (args.length) {
    await inspectPanel(resolve(args[1]), [], profile);
    console.log('The packaged application rendered the panel on a clean profile with external DNS disabled and exposed Web Serial.');
  } else {
    await checkSignedPanels(scratch, profile);
  }
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
