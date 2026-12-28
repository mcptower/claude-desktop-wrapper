import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ResultSchema, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { unzipSync } from 'fflate';

const CLI = resolve('dist/claude-desktop-wrapper.mjs');

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wrapper-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
}

/** Runs the bundled CLI. */
export function cli(cwd, args, env = {}) {
  return new Promise((done) => {
    execFile(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, ...env } }, (error, stdout, stderr) => {
      done({ code: error ? error.code : 0, stdout, stderr });
    });
  });
}

export const readJson = (...path) => JSON.parse(readFileSync(join(...path), 'utf8'));

export function unpack(file, folder) {
  for (const [path, data] of Object.entries(unzipSync(readFileSync(file)))) {
    mkdirSync(join(folder, dirname(path)), { recursive: true });
    writeFileSync(join(folder, path), data);
  }
  return folder;
}

/** Starts an unpacked extension the way its manifest says, like Claude Desktop does. */
export async function startExtension(t, folder, settings = {}) {
  const { mcp_config: config } = readJson(folder, 'manifest.json').server;
  const fill = (text) =>
    text.replaceAll('${__dirname}', folder).replace(/\$\{user_config\.(\w+)\}/g, (all, key) => settings[key] ?? all);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: config.args.map(fill),
    env: Object.fromEntries(Object.entries(config.env ?? {}).map(([k, v]) => [k, fill(v)])),
    stderr: 'pipe',
  });
  const extension = { log: '', listChanged: 0, errors: [] };
  transport.stderr.on('data', (data) => (extension.log += data));
  const client = new Client({ name: 'test', version: '1.0.0' });
  client.onerror = (error) => extension.errors.push(error); // such as output that is not JSON-RPC
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    extension.listChanged++;
  });
  await client.connect(transport);
  t.after(() => client.close());
  extension.client = client;
  extension.list = async () => (await client.request({ method: 'tools/list' }, ResultSchema)).tools;
  extension.call = (name, args = {}, options) =>
    client.request({ method: 'tools/call', params: { name, arguments: args } }, ResultSchema, options);
  return extension;
}

export async function waitFor(condition, what, timeout = 25_000) {
  const end = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
