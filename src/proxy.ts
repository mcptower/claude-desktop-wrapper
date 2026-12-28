// The local server inside every extension. It forwards tools to the private
// server, and starts without it so that the VPN may be off.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import {
  ErrorCode,
  McpError,
  ResultSchema,
  ToolListChangedNotificationSchema,
  type Notification,
  type Request,
  type Result,
} from '@modelcontextprotocol/sdk/types.js';
import type { Snapshot } from './config.ts';
import { connect, describe, httpStatus, isAuthError, listTools, LOST_CONNECTION, redact } from './upstream.ts';

const LIST_TIMEOUT = 8_000;
const CALL_TIMEOUT = 30 * 60_000; // since the last progress update
const FIRST_RETRY = 5_000;
const MAX_RETRY = 60_000;

interface Connection {
  client: Client;
  calls: number;
  retired: boolean;
}

type Extra = RequestHandlerExtra<Request, Notification>;

const snapshot = JSON.parse(readFileSync(join(__dirname, 'snapshot.json'), 'utf8')) as Snapshot;

let tools = snapshot.tools; // the last list we know
let stale = false; // Claude was given a list that did not come from the server
let connection: Connection | undefined;
let connecting: Promise<Connection> | undefined;
let retryTimer: NodeJS.Timeout | undefined;
let retryDelay = FIRST_RETRY;

const server = new Server(snapshot.server, {
  capabilities: { tools: { listChanged: true } },
  instructions: snapshot.instructions,
});

// Not setRequestHandler: it drops result fields that this SDK does not know.
server.fallbackRequestHandler = async (request, extra) => {
  if (request.method === 'tools/list') return { tools: await currentTools() };
  if (request.method === 'tools/call') return callTool(request, extra as Extra);
  throw new McpError(ErrorCode.MethodNotFound, 'Method not found');
};

function log(message: string) {
  console.error(redact(message, snapshot)); // stdout carries the protocol
}

function getConnection(): Promise<Connection> {
  if (connection) return Promise.resolve(connection);
  connecting ??= open().finally(() => {
    connecting = undefined;
  });
  return connecting;
}

async function open(): Promise<Connection> {
  const client = await connect(snapshot, snapshot.server.version);
  const opened: Connection = { client, calls: 0, retired: false };
  client.onclose = () => retire(opened);
  client.onerror = (error) => {
    log(`Connection: ${error.message}`);
    // Both mean that the event stream is gone and will not come back.
    if (!(client.transport instanceof StreamableHTTPClientTransport) || /Maximum reconnection attempts/.test(error.message)) {
      retire(opened);
      void client.close().catch(() => {});
    }
  };
  client.setNotificationHandler(ToolListChangedNotificationSchema, notifyListChanged);
  connection = opened;
  clearTimeout(retryTimer);
  retryTimer = undefined;
  retryDelay = FIRST_RETRY;
  log(`Connected to ${snapshot.url}`);
  if (stale) await notifyListChanged();
  return opened;
}

/** Stops using a connection, and closes it when its last call is done. */
function retire(old: Connection) {
  old.retired = true;
  if (connection === old) connection = undefined;
  if (old.calls === 0) void old.client.close().catch(() => {});
}

async function notifyListChanged() {
  stale = false;
  await server.sendToolListChanged().catch((error) => log(`Cannot notify Claude: ${error}`));
}

async function currentTools() {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The server took too long to answer')), LIST_TIMEOUT);
  });
  try {
    tools = await Promise.race([withConnection((client) => listTools(client, LIST_TIMEOUT)), timeout]);
    stale = false;
  } catch (error) {
    log(`Showing the saved tool list. ${describe(error, snapshot)}`);
    stale = true;
    if (!isAuthError(error)) scheduleRetry();
  } finally {
    clearTimeout(timer);
  }
  return tools;
}

/** Looks for the server until it is back, then has Claude reload the list. */
function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(async () => {
    retryTimer = undefined;
    if (!stale) return;
    try {
      const existing = connection;
      await getConnection(); // a new connection notifies Claude by itself
      if (existing && stale) await notifyListChanged();
    } catch (error) {
      if (!isAuthError(error)) scheduleRetry();
    }
  }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, MAX_RETRY);
}

/** Runs a request, once more in a new session if the server forgot the old one. */
async function withConnection<T>(run: (client: Client) => Promise<T>, retry = true): Promise<T> {
  const current = await getConnection();
  current.calls++;
  try {
    return await run(current.client);
  } catch (error) {
    const isAnswer = error instanceof McpError && error.code !== LOST_CONNECTION && error.code !== ErrorCode.ConnectionClosed;
    if (!isAnswer) retire(current);
    // 404 means the request was not accepted, so repeating it is safe.
    if (retry && httpStatus(error) === 404) return withConnection(run, false);
    throw error;
  } finally {
    current.calls--;
    if (current.retired && current.calls === 0) void current.client.close().catch(() => {});
  }
}

async function callTool(request: Request, extra: Extra): Promise<Result> {
  const progressToken = (request.params?._meta as { progressToken?: string | number } | undefined)?.progressToken;
  let sent = false;
  try {
    return await withConnection((client) => {
      sent = true;
      return client.request({ method: request.method, params: request.params }, ResultSchema, {
        signal: extra.signal,
        timeout: CALL_TIMEOUT,
        resetTimeoutOnProgress: true,
        ...(progressToken !== undefined && {
          onprogress: (progress) => {
            void extra
              .sendNotification({ method: 'notifications/progress', params: { ...progress, progressToken } })
              .catch(() => {});
          },
        }),
      });
    });
  } catch (error) {
    if (extra.signal.aborted) throw error;
    const lost = error instanceof McpError && (error.code === LOST_CONNECTION || error.code === ErrorCode.ConnectionClosed);
    if (error instanceof McpError && !lost && error.code !== ErrorCode.RequestTimeout) {
      // The server's own error. McpError put a prefix on the message.
      const message = error.message.replace(/^MCP error -?\d+: /, '');
      throw Object.assign(new Error(message), { code: error.code, data: error.data });
    }
    let text = describe(error, snapshot);
    if (lost) text = 'The connection to the server was lost before it answered.';
    if (sent && httpStatus(error) === undefined) text += ' The tool may already have run.';
    log(`Tool call failed. ${text}`);
    return { content: [{ type: 'text', text }], isError: true };
  }
}

async function shutDown() {
  setTimeout(() => process.exit(0), 1_000).unref();
  const transport = connection?.client.transport;
  if (transport instanceof StreamableHTTPClientTransport) await transport.terminateSession().catch(() => {});
  process.exit(0);
}

process.stdin.on('end', shutDown);
process.on('SIGTERM', shutDown);
process.on('SIGINT', shutDown);

server.connect(new StdioServerTransport()).catch((error) => {
  log(`Cannot start: ${error}`);
  process.exit(1);
});
