import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addReadinessMarker } from '../scripts/panel-entry.ts';

test('adds the readiness marker after the upstream app for both supported entries', () => {
  for (const app of ['<App />', '<App key={language} />']) {
    const entry = `<Crash>\n  ${app}\n</Crash>`;
    assert.equal(
      addReadinessMarker(entry),
      `<Crash>\n  ${app}\n      <span id="openosc-desktop-ready" hidden />\n</Crash>`,
    );
  }
});

test('rejects unrecognized or ambiguous panel entries', () => {
  for (const entry of ['<App key={other} />', '<App /><App key={language} />']) {
    assert.throws(() => addReadinessMarker(entry), /Upstream panel entry changed/);
  }
});
