// Connection to the private MCP server, shared by `read` and the proxy.

import * as tls from 'node:tls';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { McpError, ResultSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { Agent, fetch as undiciFetch } from 'undici';
import { resolveHeaders, secrets, type Target, type Tool } from './config.ts';

export const CONNECT_TIMEOUT = 15_000;

export class ConnectTimeout extends Error {}

/** Connects with Streamable HTTP, or the older SSE transport if the server lacks it. */
export async function connect(target: Target, clientVersion: string): Promise<Client> {
  const url = new URL(target.url);
  const options = { requestInit: { headers: resolveHeaders(target.headers) } };
  const network = trackedFetch(target);

  const attempt = async (transport: Transport) => {
    const client = new Client({ name: 'claude-desktop-wrapper', version: clientVersion });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ConnectTimeout('Timed out while connecting')), CONNECT_TIMEOUT);
    });
    try {
      // The timeout covers opening an SSE stream too, which connect's own does not.
      await Promise.race([client.connect(transport, { timeout: CONNECT_TIMEOUT }), timeout]);
      return client;
    } catch (error) {
      void client.close().catch(() => {});
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };

  const streamable = new StreamableHTTPClientTransport(url, { ...options, fetch: network.fetch });
  network.watch(streamable);
  try {
    return await attempt(streamable);
  } catch (error) {
    if (![400, 404, 405, 406, 415].includes(httpStatus(error) ?? 0)) throw error;
    const sse = new SSEClientTransport(url, { ...options, fetch: network.fetch });
    try {
      return await attempt(sse);
    } catch (sseError) {
      // The first error describes a Streamable HTTP server better.
      throw isAuthError(sseError) ? sseError : error;
    }
  }
}

/** Reads every page of the tool list. */
export async function listTools(client: Client, timeout: number): Promise<Tool[]> {
  const tools: Tool[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    // ResultSchema leaves tool definitions as the server sent them.
    const page = await client.request({ method: 'tools/list', params: cursor ? { cursor } : {} }, ResultSchema, { timeout });
    if (!Array.isArray(page.tools)) throw new Error('The server returned an invalid tool list');
    tools.push(...(page.tools as Tool[]));
    cursor = typeof page.nextCursor === 'string' ? page.nextCursor : undefined;
    if (cursor && seen.has(cursor)) throw new Error('The server returned the same page of tools twice');
    if (cursor) seen.add(cursor);
  } while (cursor);
  return tools;
}

const secureContexts = new Map<string, tls.SecureContext>();

/** Trusts the usual CAs, the operating system's, and the embedded ones. */
function secureContext(extra = ''): tls.SecureContext {
  let context = secureContexts.get(extra);
  if (!context) {
    // Missing in older Node versions, and possibly in Claude Desktop's.
    const get = (tls as { getCACertificates?: (type: string) => string[] }).getCACertificates;
    const read = (type: string): readonly string[] => {
      try {
        return get?.(type) ?? [];
      } catch {
        return [];
      }
    };
    const defaults = read('default');
    const ca = [...(defaults.length ? defaults : tls.rootCertificates), ...read('system')];
    if (extra) ca.push(extra);
    context = tls.createSecureContext({ ca: [...new Set(ca)] });
    secureContexts.set(extra, context);
  }
  return context;
}

/**
 * A fetch with our certificates and no response time limit. It also fails a
 * request whose event stream ends without an answer: the SDK would leave it
 * waiting.
 */
function trackedFetch(target: Target) {
  const secure = new URL(target.url).protocol === 'https:';
  const dispatcher = new Agent({
    headersTimeout: 0,
    bodyTimeout: 0,
    connect: { timeout: CONNECT_TIMEOUT, ...(secure && { secureContext: secureContext(target.ca) }) },
  });
  const unanswered = new Set<string | number>();
  let transport: Transport | undefined;

  const fail = (id: string | number) => {
    // Wait for messages that were received but not handled yet.
    setTimeout(() => {
      if (!unanswered.delete(id)) return;
      transport?.onmessage?.({ jsonrpc: '2.0', id, error: { code: LOST_CONNECTION, message: 'The connection was lost' } });
    }, 100);
  };

  const fetch: FetchLike = async (url, init) => {
    const response = (await undiciFetch(url, { ...init, dispatcher } as never)) as unknown as Response;
    const id = init?.method === 'POST' && transport ? requestId(init.body) : undefined;
    const isStream = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream');
    if (id === undefined || !response.ok || !isStream || !response.body) return response;

    unanswered.add(id);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let resumable = false; // events with an ID let the SDK resume the stream
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (!done) {
            resumable ||= /^id:/m.test(decoder.decode(value, { stream: true }));
            controller.enqueue(value);
            return;
          }
          controller.close();
        } catch (error) {
          controller.error(error);
        }
        if (!resumable) fail(id);
      },
      cancel: (reason) => reader.cancel(reason),
    });
    return new Response(body, { status: response.status, headers: response.headers });
  };

  return {
    fetch,
    watch(t: Transport) {
      transport = t;
      // The client keeps this handler and calls it before its own.
      t.onmessage = (message: JSONRPCMessage) => {
        if ('id' in message && message.id !== undefined && !('method' in message)) unanswered.delete(message.id);
      };
    },
  };
}

function requestId(body: unknown): string | number | undefined {
  try {
    const message = JSON.parse(String(body)) as { id?: string | number; method?: string };
    return message.method ? message.id : undefined;
  } catch {
    return undefined;
  }
}

export const LOST_CONNECTION = -32099;

/** The HTTP status behind a transport error, if there is one. */
export function httpStatus(error: unknown): number | undefined {
  if (error instanceof McpError) return undefined; // its codes are not HTTP's
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof code === 'number' && code >= 300 && code < 600) return code;
  const match = String(message).match(/\(HTTP (\d{3})\)/);
  return match ? Number(match[1]) : undefined;
}

export function isAuthError(error: unknown): boolean {
  return [401, 403].includes(httpStatus(error) ?? 0);
}

/** Explains a failure to a person, without any configured secret. */
export function describe(error: unknown, target: Target): string {
  const codes: string[] = [];
  for (let e = error as { code?: unknown; cause?: unknown } | undefined, i = 0; e && i < 5; e = e.cause as typeof e, i++) {
    if (typeof e.code === 'string') codes.push(e.code);
  }
  const host = new URL(target.url).host;
  const message = redact(error instanceof Error ? error.message : String(error), target).slice(0, 300);
  const status = httpStatus(error);

  if (isAuthError(error)) {
    return target.headers.length
      ? `${host} refused access (HTTP ${status}). Check your token in the extension's settings.`
      : `${host} refused access (HTTP ${status}). It needs authentication, but this extension was built without any.`;
  }
  if (codes.some((c) => /CERT|SELF_SIGNED|UNABLE_TO_|ERR_TLS|ERR_SSL/.test(c))) {
    return `The certificate of ${host} is not trusted (${codes.join(', ')}). If it comes from an internal CA, rebuild the extension with --ca-cert.`;
  }
  if (status !== undefined) return `${host} answered with HTTP ${status}: ${message}`;
  if (error instanceof ConnectTimeout || codes.length || message === 'fetch failed') {
    return `Cannot reach ${host}${codes.length ? ` (${codes.join(', ')})` : ''}. Check that you are on the right network or connected to the VPN.`;
  }
  return message;
}

export function redact(text: string, target: Target): string {
  return secrets(target.headers).reduce((t, secret) => t.replaceAll(secret, '[hidden]'), text);
}
