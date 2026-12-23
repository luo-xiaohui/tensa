import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeConversationLookup, hasPendingCall } from '../src/core/claude-conversation.mjs';
import { hostResult, scopeMcpRequest } from '../src/core/host-scope.mjs';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const call = (id, name, input) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const reply = id => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
const claude = { hostKind: 'claude', ownerKey: 'claude' };

function fixture(t) {
  const homeDir = mkdtempSync(join(tmpdir(), 'tensa-conv-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const dir = join(homeDir, '.claude/projects/-work');
  mkdirSync(dir, { recursive: true });
  return {
    write: (id, ...lines) => { const p = join(dir, `${id}.jsonl`); writeFileSync(p, lines.join('\n') + '\n'); return p; },
    find: createClaudeConversationLookup({ homeDir, retryMs: [] })
  };
}

test('an unanswered call with the same tool and arguments identifies the conversation', async t => {
  const { write, find } = fixture(t);
  const args = { backend: 'codex', prompt: '检查', images: ['a.png'], waitMs: 0 };
  write(A, call('t1', 'mcp__tensa__subagent_run', args));
  write(B, call('t2', 'mcp__tensa__subagent_run', { ...args, prompt: '别的' }));
  assert.equal(await find('subagent_run', { waitMs: 0, images: ['a.png'], prompt: '检查', backend: 'codex' }), A);
  assert.equal(await find('subagent_fork', args), '');
  assert.equal(await find('subagent_run', { ...args, waitMs: 1 }), '');
});

test('answered, ambiguous, quoted and stale calls never bind', async t => {
  const { write, find } = fixture(t);
  write(A, call('t1', 'mcp__tensa__subagent_list', {}), reply('t1'));
  assert.equal(await find('subagent_list', {}), '');
  const path = write(A, call('t1', 'mcp__tensa__subagent_list', {}), reply('t1'), call('t2', 'mcp__tensa__subagent_list', {}), 'broken "__subagent_list"');
  assert.equal(await find('subagent_list', {}), A);
  write(B, call('t3', 'mcp__tensa__subagent_list', {}));
  assert.equal(await find('subagent_list', {}), '');
  write(B, JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_use', id: 'x', name: 'mcp__tensa__subagent_list', input: {} }] } }));
  assert.equal(await find('subagent_list', {}), A);
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(path, old, old);
  assert.equal(await find('subagent_list', {}), '');
  assert.equal(hasPendingCall('', 'subagent_list', {}), false);
});

test('the lookup waits briefly for the transcript to be written and tolerates a missing folder', async t => {
  const homeDir = mkdtempSync(join(tmpdir(), 'tensa-conv-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const find = createClaudeConversationLookup({ homeDir, retryMs: [60] });
  const pending = find('subagent_list', { limit: 5 });
  const dir = join(homeDir, '.claude/projects/-work');
  setTimeout(() => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${A}.jsonl`), call('t', 'mcp__tensa__subagent_list', { limit: 5 }));
  }, 10);
  assert.equal(await pending, A);
});

test('scoping uses the lookup only for Claude calls that carry no conversation', async () => {
  const seen = [];
  const findClaudeConversation = async (method, args) => { seen.push([method, args]); return A; };
  const scope = (peer, method, args) => scopeMcpRequest(null, peer, method, args, 'conn', { findClaudeConversation });
  const list = await scope(claude, 'subagent_list', { limit: 5 });
  assert.deepEqual(list._verifiedAttribution, { verified: true, conversationId: A, source: 'claude-transcript' });
  assert.deepEqual(hostResult(claude, 'subagent_list', {}, list)._panelContext,
    { version: 1, hostKind: 'claude', hostConversationId: A, bound: true });
  assert.deepEqual(seen, [['subagent_list', { limit: 5 }]]);

  const known = await scope(claude, 'subagent_list', { _hostContext: { conversationId: B, source: 'claude-env-session' } });
  assert.equal(known._verifiedAttribution.conversationId, B);
  await scope({ hostKind: 'codex', ownerKey: 'codex' }, 'subagent_list', {});
  assert.equal(seen.length, 1);
  await scope(claude, 'subagent_run', { prompt: 'x', waitMs: 5, waitId: 'mcpr_1', reportProgress: true });
  assert.deepEqual(seen[1], ['subagent_run', { prompt: 'x', waitMs: 5 }]);
  // A caller cannot claim the inferred source itself.
  const forged = await scopeMcpRequest(null, claude, 'subagent_list', { _hostContext: { conversationId: B, source: 'claude-transcript' } }, 'conn');
  assert.equal(forged._verifiedAttribution.verified, false);
});

test('an inferred conversation never changes the retry key', async () => {
  const key = async id => (await scopeMcpRequest(null, claude, 'subagent_run', { prompt: 'x', idempotencyKey: 'k' }, 'conn',
    { findClaudeConversation: async () => id })).idempotencyKey;
  assert.equal(await key(A), await key(''));
});
