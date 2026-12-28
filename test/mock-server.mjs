// A stand-in for a private MCP server. Used by the tests, and by hand:
//   node test/mock-server.mjs --port 8765 --token demo-token

import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

const object = (properties = {}) => ({ type: 'object', properties, required: Object.keys(properties) });

export const TOOLS = [
  {
    name: 'add',
    title: 'Add numbers',
    description: 'Adds two numbers',
    inputSchema: object({ a: { type: 'number' }, b: { type: 'number' } }),
    outputSchema: object({ sum: { type: 'number' } }),
    annotations: { readOnlyHint: true },
    'x-custom': 'kept',
  },
  { name: 'check_token', description: 'Says whether the request had the expected token', inputSchema: object() },
  { name: 'slow', description: 'Reports progress before it answers', inputSchema: object() },
  { name: 'fail', description: 'Always fails', inputSchema: object() },
  { name: 'hang_up', description: 'Drops the connection without an answer', inputSchema: object() },
];

/**
 * Options: port, token (required when set), tls ({key, cert}), sse (only the
 * older transport), pageSize, tools.
 */
export async function startMockServer({ port = 0, token, tls, sse = false, pageSize = 2, tools = TOOLS } = {}) {
  const state = { requests: [], calls: 0, tools };
  const sessions = new Map();
  const sockets = new Set();

  const createMcp = () => {
    const mcp = new Server(
      { name: 'mock-server', version: '1.2.3', title: 'Mock Server' },
      { capabilities: { tools: { listChanged: true } }, instructions: 'Use these tools for testing.' },
    );
    // The fallback handler skips validation, so that unknown fields are sent.
    mcp.fallbackRequestHandler = async (request, extra) => {
      if (request.method === 'tools/list') {
        const start = Number(request.params?.cursor ?? 0);
        const end = start + pageSize;
        return { tools: state.tools.slice(start, end), ...(end < state.tools.length && { nextCursor: String(end) }) };
      }
      state.calls++;
      const { name, arguments: args = {}, _meta } = request.params;
      const text = (value) => ({ content: [{ type: 'text', text: value }] });
      switch (name) {
        case 'add': {
          const sum = args.a + args.b;
          return { ...text(String(sum)), structuredContent: { sum }, 'x-custom': 'kept' };
        }
        case 'check_token': {
          const sent = extra.requestInfo.headers.authorization;
          return text(token && sent === `Bearer ${token}` ? 'The token arrived.' : sent ? 'Another token arrived.' : 'No token arrived.');
        }
        case 'slow':
          for (let progress = 1; progress <= 3; progress++) {
            await new Promise((r) => setTimeout(r, 50));
            await extra.sendNotification({ method: 'notifications/progress', params: { progressToken: _meta?.progressToken, progress, total: 3 } });
          }
          // The SDK's client can drop progress that arrives together with the result.
          await new Promise((r) => setTimeout(r, 200));
          return text('done');
        case 'hang_up':
          setTimeout(() => sockets.forEach((s) => s.destroy()), 50);
          return new Promise(() => {});
        default:
          throw Object.assign(new Error(`Cannot run ${name}`), { code: -32050, data: { tool: name } });
      }
    };
    return mcp;
  };

  const handler = async (req, res) => {
    state.requests.push({ method: req.method, headers: req.headers });
    if (token && req.headers.authorization !== `Bearer ${token}`) {
      return res.writeHead(401).end(`Bad credentials: ${req.headers.authorization}`);
    }
    const url = new URL(req.url, 'http://mock');
    if (sse) {
      if (req.method === 'GET') {
        const transport = new SSEServerTransport('/messages', res);
        sessions.set(transport.sessionId, transport);
        return createMcp().connect(transport);
      }
      const transport = sessions.get(url.searchParams.get('sessionId'));
      return transport ? transport.handlePostMessage(req, res) : res.writeHead(405).end();
    }
    const id = req.headers['mcp-session-id'];
    let transport = sessions.get(id);
    if (id && !transport) return res.writeHead(404).end('Session not found');
    if (!transport) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (sid) => sessions.set(sid, transport),
      });
      transport.mcp = createMcp();
      await transport.mcp.connect(transport);
    }
    return transport.handleRequest(req, res);
  };

  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  const actualPort = server.address().port;

  return {
    state,
    port: actualPort,
    url: `${tls ? 'https' : 'http'}://localhost:${actualPort}/mcp`,
    forgetSessions: () => sessions.clear(),
    async changeTools(next) {
      state.tools = next;
      await Promise.all([...sessions.values()].map((t) => t.mcp.sendToolListChanged()));
    },
    stop: () =>
      new Promise((resolve) => {
        server.close(resolve);
        sockets.forEach((s) => s.destroy());
      }),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { port: { type: 'string', default: '8765' }, token: { type: 'string' } } });
  const { url } = await startMockServer({ port: Number(values.port), token: values.token });
  console.log(`Mock MCP server on ${url}${values.token ? ` (token: ${values.token})` : ''}. Press Ctrl+C to stop.`);
}
