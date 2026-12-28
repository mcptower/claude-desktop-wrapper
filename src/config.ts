// What `read` stores in an extension folder and the proxy loads at startup.

export const SNAPSHOT_FILE = 'server/snapshot.json';
export const PROXY_FILE = 'server/index.js';

export interface Header {
  name: string;
  /** Header value; `{placeholder}` parts are filled in from the user's settings. */
  value: string;
}

export interface Tool {
  name: string;
  description?: string;
  [key: string]: unknown;
}

export interface ServerInfo {
  name: string;
  version: string;
  title?: string;
  [key: string]: unknown;
}

export interface Target {
  url: string;
  headers: Header[];
  /** Extra CA certificates to trust, PEM. */
  ca?: string;
}

export interface Snapshot extends Target {
  server: ServerInfo;
  instructions?: string;
  tools: Tool[];
}

const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;

export function placeholders(headers: Header[]): string[] {
  return [...new Set(headers.flatMap((h) => [...h.value.matchAll(PLACEHOLDER)].map((m) => m[1]!)))];
}

/** The environment variable that carries the value of a placeholder. */
export function envName(placeholder: string): string {
  return 'MCP_' + placeholder.toUpperCase();
}

function setting(placeholder: string): string {
  const value = (process.env[envName(placeholder)] ?? '').trim();
  // Claude Desktop may pass the template through when a setting is empty.
  return value.startsWith('${user_config.') ? '' : value;
}

/** Values the user configured. They must never be logged or stored. */
export function secrets(headers: Header[]): string[] {
  return placeholders(headers).map(setting).filter(Boolean);
}

/** Fills in the placeholders. Headers with an empty setting are left out. */
export function resolveHeaders(headers: Header[]): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const { name, value } of headers) {
    const names = placeholders([{ name, value }]);
    if (names.some((p) => !setting(p))) continue;
    for (const p of names) {
      // Checked here because fetch would quote the value in its error.
      if (!/^[\t\x20-\x7e\x80-\xff]*$/.test(setting(p))) {
        throw new Error(`The "${p}" setting contains characters that are not allowed in a header`);
      }
    }
    resolved[name] = value.replace(PLACEHOLDER, (_, p: string) => setting(p));
  }
  return resolved;
}
