import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';

export const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 512;

export type Panel = {
  version: string;
  commit: string;
  files: ReadonlyMap<string, Buffer>;
};

export const isVersion = (value: unknown): value is string =>
  typeof value === 'string' && /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/.test(value);

export const isCommit = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

const isPath = (path: string) =>
  path.split('/').every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part));

export function decodePanel(bytes: Buffer): Panel {
  if (bytes.length > MAX_BUNDLE_BYTES) throw new Error('Panel bundle is too large.');
  const parsed: unknown = JSON.parse(gunzipSync(bytes, { maxOutputLength: MAX_EXPANDED_BYTES }).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' ||
      !('version' in parsed) || !isVersion(parsed.version) ||
      !('commit' in parsed) || !isCommit(parsed.commit) ||
      !('files' in parsed) || !parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) {
    throw new Error('Invalid panel bundle.');
  }
  const entries = Object.entries(parsed.files);
  if (entries.length > MAX_FILES) throw new Error('Panel bundle contains too many files.');
  const files = new Map<string, Buffer>();
  for (const [path, content] of entries) {
    if (!isPath(path) || typeof content !== 'string') throw new Error('Invalid panel bundle entry.');
    const bytes = Buffer.from(content, 'base64');
    if (bytes.toString('base64') !== content) throw new Error('Invalid panel file encoding.');
    files.set(path, bytes);
  }
  if (!files.get('index.html')?.length) throw new Error('Panel entry page is missing.');
  return { version: parsed.version, commit: parsed.commit, files };
}

export async function encodePanel(directory: string, version: string, commit: string, license: Buffer): Promise<Buffer> {
  const files = new Map<string, string>([['upstream-license.txt', license.toString('base64')]]);
  async function collect(parent: string) {
    for (const entry of await readdir(join(directory, parent), { withFileTypes: true })) {
      const path = parent ? `${parent}/${entry.name}` : entry.name;
      if (!isPath(path)) throw new Error(`Unexpected build path: ${path}`);
      if (entry.isDirectory()) await collect(path);
      else if (entry.isFile() && !files.has(path)) files.set(path, (await readFile(join(directory, path))).toString('base64'));
      else throw new Error(`Unexpected build entry: ${path}`);
    }
  }
  await collect('');
  const bytes = gzipSync(JSON.stringify({ version, commit, files: Object.fromEntries([...files].sort(([a], [b]) => a.localeCompare(b))) }));
  decodePanel(bytes);
  return bytes;
}
