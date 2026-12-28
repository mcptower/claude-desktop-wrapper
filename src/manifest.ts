// Creates or updates manifest.json, Claude Desktop's description of an extension.

import { envName, PROXY_FILE, placeholders, type Header, type Snapshot } from './config.ts';

/** Lowest manifest version that has every field used here. */
const MANIFEST_VERSION = '0.2';

export interface Details {
  name: string;
  displayName?: string;
  description?: string;
  version?: string;
  author?: string;
  icon?: string;
}

interface UserSetting {
  type: string;
  title: string;
  description: string;
  sensitive?: boolean;
  required?: boolean;
}

export interface Manifest {
  name: string;
  version: string;
  display_name?: string;
  description: string;
  author: { name: string };
  icon?: string;
  server: { mcp_config: { env?: Record<string, string> } };
  user_config?: Record<string, UserSetting>;
  [key: string]: unknown;
}

export function createManifest(details: Details, snapshot: Snapshot): Manifest {
  const title = snapshot.server.title || snapshot.server.name;
  const manifest: Manifest = {
    manifest_version: MANIFEST_VERSION,
    name: details.name,
    display_name: title,
    version: '1.0.0',
    description: `Tools from ${title}`,
    author: { name: title },
    server: {
      type: 'node',
      entry_point: PROXY_FILE,
      mcp_config: { command: 'node', args: ['${__dirname}/' + PROXY_FILE] },
    } as Manifest['server'],
    compatibility: { runtimes: { node: '>=20.18.1' } },
  };
  return updateManifest(manifest, details, snapshot, []);
}

/** Refreshes the tools and settings, and leaves everything else as it was edited. */
export function updateManifest(manifest: Manifest, details: Details, snapshot: Snapshot, oldHeaders: Header[]): Manifest {
  const updated = structuredClone(manifest);
  updated.name = details.name;
  if (details.displayName) updated.display_name = details.displayName;
  if (details.description) updated.description = details.description;
  if (details.version) updated.version = details.version;
  if (details.author) updated.author = { ...updated.author, name: details.author };
  if (details.icon) updated.icon = details.icon;

  // The format allows only these two fields. Full definitions are in the snapshot.
  updated.tools = snapshot.tools.map(({ name, description }) => ({ name, ...(description && { description }) }));
  updated.tools_generated = true; // the live list may differ

  const settings = { ...updated.user_config };
  const env = { ...updated.server.mcp_config.env };
  const current = placeholders(snapshot.headers);
  for (const old of placeholders(oldHeaders).filter((p) => !current.includes(p))) {
    delete settings[old];
    delete env[envName(old)];
  }
  for (const p of current) {
    const used = snapshot.headers.filter((h) => placeholders([h]).includes(p)).map((h) => h.name);
    const words = p.replaceAll('_', ' ');
    settings[p] ??= {
      type: 'string',
      title: words[0]!.toUpperCase() + words.slice(1),
      description: `Sent to the server in the ${used.join(' and ')} header`,
      sensitive: true,
      required: true,
    };
    env[envName(p)] = '${user_config.' + p + '}';
  }
  delete updated.user_config;
  delete updated.server.mcp_config.env;
  if (Object.keys(env).length) updated.server.mcp_config.env = env;
  if (Object.keys(settings).length) updated.user_config = settings;
  return updated;
}
