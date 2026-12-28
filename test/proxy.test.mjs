// Runs the proxy from a packed extension over stdio, like Claude Desktop does.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import forge from 'node-forge';
import { cli, startExtension, tempDir, unpack, waitFor } from './helpers.mjs';
import { startMockServer, TOOLS } from './mock-server.mjs';

const TOKEN = 'test-token-123';

/** Builds an extension from a mock server. Returns its folder and the server. */
async function setUp(t, options = {}, args = []) {
  const server = await startMockServer(options);
  t.after(() => server.stop());
  const dir = tempDir(t);
  if (options.token) args = [...args, '--header', 'Authorization: Bearer {token}'];
  const result = await cli(dir, ['build', server.url, '--name', 'x', ...args], { MCP_TOKEN: options.token ?? '' });
  assert.equal(result.code, 0, result.stderr);
  return { server, dir, folder: unpack(join(dir, 'x.mcpb'), join(dir, 'unpacked')) };
}

test('forwards the live list, results, progress and errors unchanged', async (t) => {
  const { server, folder } = await setUp(t);
  const extension = await startExtension(t, folder);
  assert.equal(extension.client.getServerVersion().name, 'mock-server');
  assert.equal(extension.client.getInstructions(), 'Use these tools for testing.');

  assert.deepEqual(await extension.list(), TOOLS);
  assert.deepEqual(await extension.call('add', { a: 2, b: 3 }), {
    content: [{ type: 'text', text: '5' }],
    structuredContent: { sum: 5 },
    'x-custom': 'kept',
  });

  const progress = [];
  await extension.call('slow', {}, { onprogress: (p) => progress.push(p) });
  assert.deepEqual(progress, [1, 2, 3].map((n) => ({ progress: n, total: 3 })));

  await assert.rejects(extension.call('fail'), (error) => {
    assert.equal(error.code, -32050);
    assert.equal(error.message, 'MCP error -32050: Cannot run fail');
    assert.deepEqual(error.data, { tool: 'fail' });
    return true;
  });

  await server.changeTools([TOOLS[0]]);
  await waitFor(() => extension.listChanged === 1, 'tools/list_changed');
  assert.deepEqual(await extension.list(), [TOOLS[0]]);
  assert.deepEqual(extension.errors, []);
});

test('server up, down, then up again', async (t) => {
  const { server, folder } = await setUp(t);
  const extension = await startExtension(t, folder);
  assert.equal((await extension.call('add', { a: 1, b: 1 })).structuredContent.sum, 2);

  await server.stop();
  assert.deepEqual(await extension.list(), TOOLS);
  const down = await extension.call('add', { a: 1, b: 1 });
  assert.equal(down.isError, true);
  assert.match(down.content[0].text, /Cannot reach localhost:\d+ .*VPN/);

  const again = await startMockServer({ port: server.port, tools: [TOOLS[0]] });
  t.after(() => again.stop());
  await waitFor(() => extension.listChanged > 0, 'tools/list_changed');
  assert.deepEqual(await extension.list(), [TOOLS[0]]);
  assert.equal((await extension.call('add', { a: 1, b: 2 })).structuredContent.sum, 3);
  assert.deepEqual(extension.errors, []);
});

test('starts with the server down and shows the saved list', async (t) => {
  const { server, folder } = await setUp(t);
  await server.stop();
  const extension = await startExtension(t, folder);
  assert.deepEqual(await extension.list(), TOOLS);
});

test('sends the token, and explains a wrong one', async (t) => {
  const { server, folder } = await setUp(t, { token: TOKEN });
  const good = await startExtension(t, folder, { token: TOKEN });
  assert.equal((await good.call('check_token')).content[0].text, 'The token arrived.');

  const bad = await startExtension(t, folder, { token: 'wrong-token' });
  assert.deepEqual(await bad.list(), TOOLS);
  const result = await bad.call('add', { a: 1, b: 1 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /HTTP 401.*Check your token/);
  assert.ok(!(bad.log + JSON.stringify(result)).includes('wrong-token'));
  assert.ok(!good.log.includes(TOKEN));
  assert.ok(server.state.requests.length > 0);
});

test('an empty setting sends no header', async (t) => {
  const { server, folder } = await setUp(t, { token: TOKEN });
  for (const settings of [{ token: '' }, {} /* not substituted */]) {
    const extension = await startExtension(t, folder, settings);
    server.state.requests.length = 0;
    await extension.call('add', { a: 1, b: 1 });
    assert.ok(server.state.requests.length > 0);
    assert.ok(server.state.requests.every((r) => r.headers.authorization === undefined));
  }
});

test('starts a new session when the server forgot the old one', async (t) => {
  const { server, folder } = await setUp(t);
  const extension = await startExtension(t, folder);
  await extension.call('add', { a: 1, b: 1 });
  server.forgetSessions();
  const results = await Promise.all([1, 2, 3].map((n) => extension.call('add', { a: n, b: 0 })));
  assert.deepEqual(results.map((r) => r.structuredContent?.sum), [1, 2, 3]);
});

test('does not repeat a call that was cut off', async (t) => {
  const { server, folder } = await setUp(t);
  const extension = await startExtension(t, folder);
  const before = server.state.calls;
  const result = await extension.call('hang_up', {}, { timeout: 10_000 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /may already have run/);
  assert.equal(server.state.calls, before + 1);
  assert.equal((await extension.call('add', { a: 1, b: 1 })).structuredContent.sum, 2);
});

test('falls back to the older SSE transport', async (t) => {
  const { folder } = await setUp(t, { sse: true, token: TOKEN });
  const extension = await startExtension(t, folder, { token: TOKEN });
  assert.deepEqual(await extension.list(), TOOLS);
  assert.equal((await extension.call('check_token')).content[0].text, 'The token arrived.');
  const cut = await extension.call('hang_up', {}, { timeout: 10_000 });
  assert.match(cut.content[0].text, /may already have run/);
  assert.equal((await extension.call('add', { a: 1, b: 1 })).structuredContent.sum, 2);
});

test('trusts an internal CA only when it is embedded', async (t) => {
  const { ca, key, cert } = createCertificates();
  const dir = tempDir(t);
  writeFileSync(join(dir, 'ca.pem'), ca);
  const { server, folder } = await setUp(t, { tls: { key, cert } }, ['--ca-cert', join(dir, 'ca.pem')]);
  const extension = await startExtension(t, folder);
  assert.equal((await extension.call('add', { a: 1, b: 1 })).structuredContent.sum, 2);

  const result = await cli(dir, ['read', server.url, '--name', 'y']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /certificate of localhost:\d+ is not trusted.*--ca-cert/);
});

test('stops when Claude closes the connection', async (t) => {
  const { folder } = await setUp(t);
  const extension = await startExtension(t, folder);
  await extension.list();
  const { pid } = extension.client.transport;
  await extension.client.close();
  await waitFor(() => !isRunning(pid), 'the proxy to exit', 3_000);
});

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function createCertificates() {
  const { pki } = forge;
  const create = (subject, issuer, publicKey, signingKey, extensions) => {
    const cert = pki.createCertificate();
    cert.publicKey = publicKey;
    cert.serialNumber = subject === issuer ? '01' : '02';
    cert.validity.notBefore = new Date(Date.now() - 86_400_000);
    cert.validity.notAfter = new Date(Date.now() + 86_400_000);
    cert.setSubject([{ name: 'commonName', value: subject }]);
    cert.setIssuer([{ name: 'commonName', value: issuer }]);
    cert.setExtensions(extensions);
    cert.sign(signingKey, forge.md.sha256.create());
    return pki.certificateToPem(cert);
  };
  const root = pki.rsa.generateKeyPair(2048);
  const leaf = pki.rsa.generateKeyPair(2048);
  return {
    ca: create('Test CA', 'Test CA', root.publicKey, root.privateKey, [{ name: 'basicConstraints', cA: true }]),
    cert: create('localhost', 'Test CA', leaf.publicKey, root.privateKey, [
      { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }] },
    ]),
    key: pki.privateKeyToPem(leaf.privateKey),
  };
}
