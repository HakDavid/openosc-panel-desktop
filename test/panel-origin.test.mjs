import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { decodePanel } from '../dist/bundle.js';
import { servePanel } from '../dist/panel-origin.js';

const encode = (files) => gzipSync(JSON.stringify({ version: '0.18.1', commit: 'a'.repeat(40), files }));
const content = Buffer.from('local panel').toString('base64');

test('only packaged assets on the panel host are served', async () => {
  const panel = decodePanel(encode({ 'index.html': content, 'assets/app.js': content }));
  const index = servePanel(new Request('openosc://panel/'), panel);
  assert.equal(await index.text(), 'local panel');
  assert.match(index.headers.get('content-security-policy'), /script-src 'self'/);
  const script = servePanel(new Request('openosc://panel/assets/app.js'), panel);
  assert.equal(script.headers.get('content-type'), 'text/javascript; charset=utf-8');
  for (const url of ['openosc://desktop/', 'openosc://panel/%2e%2e%2fother.txt', 'openosc://panel/missing.js']) {
    assert.equal(servePanel(new Request(url), panel).status, 404);
  }
});

test('invalid or unsafe bundles cannot be mounted', () => {
  assert.throws(() => decodePanel(encode({ 'assets/app.js': content })), /entry page is missing/);
  for (const path of ['../secret', 'assets\\file', 'assets/%2e%2e']) {
    assert.throws(() => decodePanel(encode({ 'index.html': content, [path]: content })), /Invalid panel bundle entry/);
  }
  assert.throws(() => decodePanel(encode({ 'index.html': 'invalid!' })), /Invalid panel file encoding/);
});
