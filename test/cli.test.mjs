import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateManifest } from '@anthropic-ai/mcpb/node';
import { cli, readJson, tempDir, unpack } from './helpers.mjs';
import { startMockServer, TOOLS } from './mock-server.mjs';

const TOKEN = 'test-token-123';
const AUTH = ['--header', 'Authorization: Bearer {token}'];

async function mock(t, options) {
  const server = await startMockServer(options);
  t.after(() => server.stop());
  return server;
}

test('build writes a valid extension with every tool', async (t) => {
  const server = await mock(t);
  const dir = tempDir(t);
  const result = await cli(dir, ['build', server.url, '--name', 'my-tools']);
  assert.equal(result.code, 0, result.stderr);

  const folder = unpack(join(dir, 'my-tools.mcpb'), join(dir, 'unpacked'));
  assert.ok(validateManifest(join(folder, 'manifest.json')));
  const manifest = readJson(folder, 'manifest.json');
  assert.deepEqual(manifest.tools, TOOLS.map(({ name, description }) => ({ name, description })));
  assert.equal(manifest.author.name, 'Mock Server');
  assert.equal(manifest.user_config, undefined);
  const snapshot = readJson(folder, 'server/snapshot.json');
  assert.deepEqual(snapshot.tools, TOOLS);
  assert.equal(snapshot.instructions, 'Use these tools for testing.');
});

test('the token becomes a sensitive setting and is never stored', async (t) => {
  const server = await mock(t, { token: TOKEN });
  const dir = tempDir(t);
  const result = await cli(dir, ['build', server.url, '--name', 'x', ...AUTH], { MCP_TOKEN: TOKEN });
  assert.equal(result.code, 0, result.stderr);

  const folder = unpack(join(dir, 'x.mcpb'), join(dir, 'unpacked'));
  assert.ok(validateManifest(join(folder, 'manifest.json')));
  const manifest = readJson(folder, 'manifest.json');
  assert.equal(manifest.user_config.token.sensitive, true);
  assert.deepEqual(manifest.server.mcp_config.env, { MCP_TOKEN: '${user_config.token}' });
  for (const file of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) assert.ok(!readFileSync(join(file.parentPath ?? file.path, file.name)).includes(TOKEN), file.name);
  }
  assert.ok(!(result.stdout + result.stderr).includes(TOKEN));
});

test('pack refuses a folder that contains the token', async (t) => {
  const server = await mock(t, { token: TOKEN });
  const dir = tempDir(t);
  await cli(dir, ['read', server.url, '--name', 'x', ...AUTH], { MCP_TOKEN: TOKEN });
  writeFileSync(join(dir, 'x/notes.txt'), `token: ${TOKEN}`);
  const result = await cli(dir, ['pack', 'x'], { MCP_TOKEN: TOKEN });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /notes\.txt contains a credential/);
  assert.ok(!existsSync(join(dir, 'x.mcpb')));
});

test('read refuses a server that repeats the token in its tools', async (t) => {
  const tools = [{ name: 'a', description: `Uses ${TOKEN}`, inputSchema: { type: 'object' } }];
  const server = await mock(t, { token: TOKEN, tools });
  const dir = tempDir(t);
  const result = await cli(dir, ['read', server.url, '--name', 'x', ...AUTH], { MCP_TOKEN: TOKEN });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /repeats your credentials/);
  assert.ok(!existsSync(join(dir, 'x')));
});

test('reading again updates the tools and keeps manual edits', async (t) => {
  const server = await mock(t, { token: TOKEN });
  const dir = tempDir(t);
  const env = { MCP_TOKEN: TOKEN };
  await cli(dir, ['read', server.url, '--name', 'x', ...AUTH], env);
  const path = join(dir, 'x/manifest.json');
  const manifest = readJson(path);
  manifest.description = 'Edited';
  manifest.homepage = 'https://example.com';
  manifest.user_config.token.title = 'Your access token';
  writeFileSync(path, JSON.stringify(manifest));

  server.state.tools = [TOOLS[0]];
  // The header is remembered.
  const result = await cli(dir, ['read', server.url, '--name', 'x', '--version', '1.1.0'], env);
  assert.equal(result.code, 0, result.stderr);
  const updated = readJson(path);
  assert.equal(updated.description, 'Edited');
  assert.equal(updated.homepage, 'https://example.com');
  assert.equal(updated.user_config.token.title, 'Your access token');
  assert.equal(updated.version, '1.1.0');
  assert.deepEqual(updated.tools.map((tool) => tool.name), ['add']);
  assert.ok(validateManifest(path));
});

test('a changed header replaces the old setting', async (t) => {
  const server = await mock(t);
  const dir = tempDir(t);
  await cli(dir, ['read', server.url, '--name', 'x', '--header', 'X-One: {one}']);
  await cli(dir, ['read', server.url, '--name', 'x', '--header', 'X-Two: {two}']);
  const manifest = readJson(dir, 'x/manifest.json');
  assert.deepEqual(Object.keys(manifest.user_config), ['two']);
  assert.deepEqual(manifest.server.mcp_config.env, { MCP_TWO: '${user_config.two}' });
});

test('a rejected or missing token is explained without showing it', async (t) => {
  const server = await mock(t, { token: TOKEN });
  const dir = tempDir(t);
  const wrong = await cli(dir, ['read', server.url, '--name', 'x', ...AUTH], { MCP_TOKEN: 'wrong-token' });
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /refused access \(HTTP 401\)/);
  assert.ok(!wrong.stderr.includes('wrong-token'));
  const missing = await cli(dir, ['read', server.url, '--name', 'x', ...AUTH]);
  assert.match(missing.stderr, /MCP_TOKEN \(environment variable\)/);
});

test('unsafe or invalid input is refused', async (t) => {
  const dir = tempDir(t);
  const url = 'http://127.0.0.1:9/mcp';
  const cases = [
    [['read', 'ftp://example.com'], /Not an http/],
    [['read', 'https://user:secret@example.com/mcp'], /cannot contain a password/],
    [['read', url, '--name', '../x'], /--name may only/],
    [['read', url, '--version', '1'], /--version must/],
    [['read', url, '--header', 'Authorization: Bearer abc'], /Use a placeholder/],
    [['read', url, '--header', 'Content-Type: x'], /set by the protocol/],
    [['read', url, '--header', 'nonsense'], /must look like/],
    [['read', url, '--ca-cert', 'missing.pem'], /Cannot read/],
    [['read', url, '--bogus'], /bogus/],
    [['pack', '.'], /not an extension folder/],
    [['pack', '.', '--name', 'x'], /pack does not use --name/],
    [['explode', 'x'], /Unknown command/],
    [['read', url], /Cannot reach 127\.0\.0\.1:9/],
  ];
  for (const [args, expected] of cases) {
    const result = await cli(dir, args);
    assert.equal(result.code, 1, args.join(' '));
    assert.match(result.stderr, expected);
    assert.ok(!/\n\s+at /.test(result.stderr), `stack trace for ${args.join(' ')}`);
  }
});
