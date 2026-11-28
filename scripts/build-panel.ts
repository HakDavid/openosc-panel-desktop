import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { encodePanel, isVersion } from '../src/bundle.ts';

const upstream = 'https://github.com/Fyfar/openosc-panel';
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run this script with npm run panel:build.');

const args = process.argv.slice(2);
const runChecks = args.includes('--check');
const [requestedTag, output = '.panel-dev/panel.json.gz'] = args.filter((arg) => arg !== '--check');
async function latestTag() {
  const response = await fetch('https://api.github.com/repos/Fyfar/openosc-panel/releases/latest', {
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Upstream release lookup failed (HTTP ${response.status}).`);
  const release: unknown = await response.json();
  if (!release || typeof release !== 'object' || !('tag_name' in release)) throw new Error('Upstream release has no tag.');
  return release.tag_name;
}
const tag = requestedTag ?? await latestTag();
if (typeof tag !== 'string' || !tag.startsWith('v') || !isVersion(tag.slice(1))) {
  throw new Error('Expected a stable upstream tag such as v0.18.1.');
}

const checkout = await mkdtemp(join(tmpdir(), 'openosc-panel-'));
try {
  execFileSync('git', ['-c', 'advice.detachedHead=false', 'clone', '--quiet', '--depth', '1', '--branch', tag, `${upstream}.git`, checkout], { stdio: 'inherit' });
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim();
  const taggedCommit = execFileSync('git', ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`], { cwd: checkout, encoding: 'utf8' }).trim();
  if (commit !== taggedCommit) throw new Error(`Checked-out commit does not match tag ${tag}.`);
  const { version } = JSON.parse(await readFile(join(checkout, 'package.json'), 'utf8'));
  if (version !== tag.slice(1)) throw new Error(`Upstream version does not match tag ${tag}.`);

  const pwaPath = join(checkout, 'src', 'pwa.ts');
  const pwa = await readFile(pwaPath, 'utf8');
  const browserOnly = "if (import.meta.env.PROD && 'serviceWorker' in navigator) {";
  if (pwa.split(browserOnly).length !== 2) throw new Error('Upstream PWA bootstrap changed; review the desktop adaptation.');
  const desktopGuard = "if (import.meta.env.PROD && import.meta.env.VITE_OPENOSC_DESKTOP !== '1' && 'serviceWorker' in navigator) {";
  await writeFile(pwaPath, pwa.replace(browserOnly, desktopGuard));

  const entryPath = join(checkout, 'src', 'main.tsx');
  const entry = await readFile(entryPath, 'utf8');
  const app = '<App />';
  if (entry.split(app).length !== 2) throw new Error('Upstream panel entry changed; review the desktop readiness marker.');
  await writeFile(entryPath, entry.replace(app, `${app}\n      <span id="openosc-desktop-ready" hidden />`));

  for (const args of [['ci'], ['run', 'build'], ...(runChecks ? [['run', 'check']] : [])]) {
    execFileSync(process.execPath, [npm, ...args], {
      cwd: checkout,
      env: { ...process.env, VITE_OPENOSC_DESKTOP: '1' },
      stdio: 'inherit',
    });
  }
  const bytes = await encodePanel(join(checkout, 'dist'), version, commit, await readFile(join(checkout, 'LICENSE')));
  const target = resolve(output);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
  console.log(`Built OpenOSC Panel ${tag} (${commit}): ${target}`);
} finally {
  await rm(checkout, { recursive: true });
}
