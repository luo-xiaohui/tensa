import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpProxyServer } from '../src/mcp/server.mjs';
async function proxy(t, call) {
  const server = createMcpProxyServer({ call, sendCancelWait() {} }, { enableMcpApp: false });
  const client = new Client({ name: 'm2-c', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

test('six tools, handoff projection and UTF-16 cursor survive rewrapping', async t => {
  const input = '🧪'.repeat(145);
  const privateFields = { cwd: '/Users/private', ownerKey: 'secret', cleanupHash: 'secret', ignoredFiles: ['secret'] };
  const client = await proxy(t, async (method, { runId, section, offset, limit }) => {
    assert.equal(method, 'subagent_read');
    assert.deepEqual([runId, section, limit], ['r', 'handoff', 256]);
    return { ...privateFields, snapshot: { ...privateFields, snapshotHash: 'a'.repeat(40) }, section,
      text: input.slice(offset, offset + limit), offset, limit, totalChars: input.length,
      nextOffset: offset + limit < input.length ? offset + limit : null };
  });
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(),
    ['abort', 'fork', 'list', 'read', 'run', 'wait'].map(name => 'subagent_' + name));
  const read = async offset => (await client.callTool({ name: 'subagent_read',
    arguments: { runId: 'r', section: 'handoff', offset, limit: 256 } })).structuredContent;
  const first = await read(0), last = await read(first.nextOffset);
  const unwrap = value => /^<<<SUBAGENT_OUTPUT_BEGIN:([a-f0-9]{16})>>>\n([\s\S]*)\n<<<SUBAGENT_OUTPUT_END:\1>>>$/.exec(value)[2];
  assert.equal(unwrap(first.text) + unwrap(last.text), input);
  assert.notEqual(first.text, (await read(0)).text);
  assert.deepEqual([first.offset, first.limit, first.totalChars, first.nextOffset, last.offset, last.nextOffset], [0,256,290,256,256,null]);
  assert.doesNotMatch(JSON.stringify(first), /Users|secret|ownerKey|ignoredFiles|cleanupHash/);
});

test('H13 rejects conflicts, other operations and Gemini before dispatch', async t => {
  const calls = [];
  const client = await proxy(t, async (_, params) => { calls.push(params); return { runId: 'new' }; });
  const run = extra => client.callTool({ name: 'subagent_run', arguments: {
    backend: 'codex', prompt: 'continue', worktree: true, worktreeFromSessionId: 's',
    worktreeFromRunId: 'r', expectedSnapshotHash: 'a'.repeat(40), ...extra
  } });
  for (const [params, code] of [[{ sessionId: 's' }, 'handoff-param-conflict'], [{ worktreeBase: 'head' }, 'handoff-param-conflict'],
    [{ operation: 'enqueue' }, 'handoff-invalid-params'], [{ backend: 'gemini-desktop' }, 'handoff-worktree-unsupported']]) {
    assert.equal(JSON.parse((await run(params)).content[0].text).code, code);
  }
  assert.equal(calls.length, 0);
  assert.equal((await run({})).structuredContent.runId, 'new');
  assert.equal(calls[0].worktreeFromRunId, 'r');
});

test('absolute path quoted in a summary stays private without moving the cursor', async t => {
  const text = '检查 /Users/private/repo/file';
  const client = await proxy(t, async () => ({ text, offset: 0, totalChars: text.length, nextOffset: null }));
  const result = await client.callTool({ name: 'subagent_read', arguments: { runId: 'r', section: 'handoff' } });
  assert.doesNotMatch(JSON.stringify(result), /Users|private/);
  assert.equal(result.structuredContent.totalChars, text.length);
  assert.equal(result.structuredContent.text.split('\n')[1].length, text.length);
});

test('only subagent_run accepts isolation and preserves all three request states', async t => {
  const calls = [];
  const client = await proxy(t, async (_, params) => { calls.push(params); return { runId: 'r' }; });
  const tools = (await client.listTools()).tools;
  const schema = name => tools.find(t => t.name === name).inputSchema.properties;
  assert.equal(schema('subagent_fork').isolateMemory, undefined);
  assert.equal(schema('subagent_run').isolateMemory.type, 'boolean');
  assert.equal(schema('subagent_run').isolateMemory.default, undefined);
  for (const extra of [{}, { isolateMemory: false }, { isolateMemory: true }]) {
    await client.callTool({ name: 'subagent_run', arguments: { prompt: 'review', cwd: '/tmp', ...extra } });
    assert.equal(calls.at(-1).isolateMemory, extra.isolateMemory);
  }
});
