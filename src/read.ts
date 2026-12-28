// `read`: turns a running MCP server into an extension folder.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { envName, PROXY_FILE, placeholders, secrets, SNAPSHOT_FILE, type Header, type Snapshot, type Target } from './config.ts';
import { createManifest, updateManifest, type Details, type Manifest } from './manifest.ts';
import { connect, describe, listTools } from './upstream.ts';

declare const PROXY_SOURCE: string;
declare const CLI_VERSION: string;

/** A mistake in the input. Shown without a stack trace. */
export class UserError extends Error {}

export interface ReadOptions extends Omit<Details, 'name'> {
  url: string;
  name?: string;
  headers: string[];
  caCert?: string;
  out?: string;
}

export async function read(options: ReadOptions): Promise<string> {
  const url = parseUrl(options.url);
  if (options.name !== undefined) checkName(options.name);
  if (options.version !== undefined && !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.test(options.version)) {
    throw new UserError(`--version must look like 1.2.3, not "${options.version}"`);
  }
  if (options.icon && !readFile(options.icon).subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) {
    throw new UserError('--icon must be a PNG file');
  }

  // Known before connecting only if the folder or the name was given.
  const early = options.out ?? options.name;
  let previous = early === undefined ? undefined : loadExisting(early);
  const target = buildTarget(url, options, previous?.snapshot);
  warnAbout(url, target);

  const snapshot = await capture(target);
  const name = options.name ?? previous?.manifest.name ?? defaultName(snapshot.server.name);
  const folder = early ?? name;
  previous ??= loadExisting(folder);
  if (early === undefined && previous) {
    // Its saved settings were not used above, so do not overwrite them.
    throw new UserError(`${folder} already exists. Pass --name ${name} to update it.`);
  }

  const text = JSON.stringify(snapshot, null, 2);
  if (secrets(target.headers).some((s) => text.includes(JSON.stringify(s).slice(1, -1)))) {
    throw new UserError('The server repeats your credentials in its tool list, so they would end up in the extension. Nothing was written.');
  }

  const details: Details = { ...options, name, icon: options.icon && 'icon.png' };
  const manifest = previous
    ? updateManifest(previous.manifest, details, snapshot, previous.snapshot.headers)
    : createManifest(details, snapshot);

  mkdirSync(join(folder, dirname(PROXY_FILE)), { recursive: true });
  if (options.icon) copyFileSync(options.icon, join(folder, 'icon.png'));
  writeFileSync(join(folder, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(join(folder, SNAPSHOT_FILE), text + '\n');
  writeFileSync(join(folder, PROXY_FILE), PROXY_SOURCE);

  console.log(`Read ${snapshot.tools.length} tools from ${url.host} into ${folder}`);
  if (previous && !options.version) {
    console.log(`The version is still ${manifest.version}. Raise it with --version when you share an update.`);
  }
  return folder;
}

async function capture(target: Target): Promise<Snapshot> {
  let client;
  try {
    client = await connect(target, CLI_VERSION);
    const server = client.getServerVersion()!;
    const instructions = client.getInstructions();
    const tools = await listTools(client, 60_000);
    return { ...target, server, ...(instructions && { instructions }), tools };
  } catch (error) {
    const missing = placeholders(target.headers).filter((p) => !secrets([{ name: '', value: `{${p}}` }]).length);
    const hint = missing.length ? ` No value was given for: ${missing.map((p) => `${envName(p)} (environment variable)`).join(', ')}.` : '';
    throw new UserError(describe(error, target).replace(" in the extension's settings", '') + hint);
  } finally {
    await client?.close().catch(() => {});
  }
}

function parseUrl(text: string): URL {
  const url = URL.canParse(text) ? new URL(text) : undefined;
  if (!url || !['http:', 'https:'].includes(url.protocol)) throw new UserError(`Not an http(s) URL: ${text}`);
  if (url.username || url.password) throw new UserError('The URL would be stored in the extension, so it cannot contain a password. Use --header.');
  return url;
}

function checkName(name: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw new UserError(`--name may only have letters, digits, ".", "_" and "-", not "${name}"`);
  }
}

function defaultName(serverName: string): string {
  const name = serverName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!name) throw new UserError('The server has no usable name, pass --name');
  return name;
}

function buildTarget(url: URL, options: ReadOptions, previous?: Snapshot): Target {
  const headers = options.headers.length ? options.headers.map(parseHeader) : (previous?.headers ?? []);
  const names = placeholders(headers);
  if (new Set(names.map(envName)).size !== names.length) throw new UserError('Placeholders must differ in more than upper and lower case');
  const ca = options.caCert ? readCertificates(options.caCert) : previous?.ca;
  return { url: url.href, headers, ...(ca && { ca }) };
}

function parseHeader(text: string): Header {
  const match = text.match(/^([!#$%&'*+.^_`|~0-9A-Za-z-]+):\s*(.+)$/);
  if (!match) throw new UserError('--header must look like "Name: value"');
  const header = { name: match[1]!, value: match[2]!.trim() };
  if (/^(accept|content-type|content-length|host|connection|last-event-id|mcp-.*)$/i.test(header.name)) {
    throw new UserError(`The ${header.name} header is set by the protocol`);
  }
  if (!placeholders([header]).length && /auth|cookie|token|secret|key|password/i.test(header.name)) {
    // Do not repeat the value: it is probably a real credential.
    throw new UserError(`The ${header.name} value would be readable by everyone who gets the extension. Use a placeholder: --header "${header.name}: {token}"`);
  }
  return header;
}

function readFile(path: string): Buffer {
  try {
    return readFileSync(path);
  } catch {
    throw new UserError(`Cannot read ${path}`);
  }
}

function readCertificates(path: string): string {
  const pem = readFile(path).toString('utf8');
  if (pem.includes('PRIVATE KEY')) throw new UserError(`${path} contains a private key. Pass only the CA certificate.`);
  const certificates = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (!certificates) throw new UserError(`${path} has no PEM certificate`);
  return certificates.join('\n') + '\n';
}

function warnAbout(url: URL, target: Target) {
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol === 'http:' && placeholders(target.headers).length && !local) {
    console.error('Warning: this URL is not encrypted, so credentials can be read by others on the network.');
  }
  if (url.search) console.error('Warning: everyone who gets the extension can read the URL, including its query parameters.');
}

function loadExisting(folder: string): { manifest: Manifest; snapshot: Snapshot } | undefined {
  if (!existsSync(folder) || readdirSync(folder).length === 0) return undefined;
  try {
    return {
      manifest: JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8')) as Manifest,
      snapshot: JSON.parse(readFileSync(join(folder, SNAPSHOT_FILE), 'utf8')) as Snapshot,
    };
  } catch {
    throw new UserError(`${folder} exists and is not a valid extension folder. Fix or remove it, or choose another --out.`);
  }
}
