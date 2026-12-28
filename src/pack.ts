// `pack`: zips an extension folder into an installable .mcpb file.

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zipSync, type Zippable } from 'fflate';
import { envName, PROXY_FILE, secrets, SNAPSHOT_FILE, type Snapshot } from './config.ts';
import type { Manifest } from './manifest.ts';
import { UserError } from './read.ts';

export function pack(folder: string, out?: string): string {
  const manifest = readJson<Manifest>(folder, 'manifest.json');
  const snapshot = readJson<Snapshot>(folder, SNAPSHOT_FILE);
  if (!existsSync(join(folder, PROXY_FILE))) throw new UserError(`${folder} has no ${PROXY_FILE}. Run read again.`);
  for (const field of ['name', 'version', 'description'] as const) {
    if (typeof manifest[field] !== 'string' || !manifest[field]) throw new UserError(`manifest.json needs a "${field}"`);
  }
  if (!manifest.author?.name) throw new UserError('manifest.json needs an "author" with a "name"');
  if (manifest.icon && !existsSync(join(folder, manifest.icon))) throw new UserError(`The icon ${manifest.icon} is missing`);

  const files: Zippable = {};
  // Fixed so that the same folder always gives the same file.
  const mtime = new Date(1980, 0, 1);
  const credentials = secrets(snapshot.headers);
  for (const path of listFiles(folder)) {
    const data = readFileSync(join(folder, path));
    if (credentials.some((c) => data.includes(c))) {
      throw new UserError(`${path} contains a credential from your ${envName('')}* environment variables. Nothing was packed.`);
    }
    files[path] = [data, { mtime, level: 9 }];
  }

  const output = out ?? `${manifest.name}.mcpb`;
  writeFileSync(output, zipSync(files));
  console.log(`Packed ${output}. Open it to install it in Claude Desktop.`);
  return output;
}

/** Files to pack, without hidden files and earlier output. Symlinks are skipped. */
function listFiles(folder: string, prefix = ''): string[] {
  return readdirSync(join(folder, prefix), { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith('.') && !entry.name.endsWith('.mcpb'))
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const path = prefix + entry.name;
      if (entry.isDirectory()) return listFiles(folder, path + '/');
      return entry.isFile() ? [path] : [];
    });
}

function readJson<T>(folder: string, path: string): T {
  let text;
  try {
    text = readFileSync(join(folder, path), 'utf8');
  } catch {
    throw new UserError(`${folder} is not an extension folder: it has no ${path}`);
  }
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new UserError(`${join(folder, path)} is not valid JSON: ${(error as Error).message}`);
  }
}
