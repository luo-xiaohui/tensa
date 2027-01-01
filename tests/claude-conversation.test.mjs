import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeConversationLookup, hasPendingCall } from '../src/core/claude-conversation.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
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
    homeDir, find: createClaudeConversationLookup({ homeDir, retryMs: [] })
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

test('a call that only opens the panel is found although it arrives as the shortest list call', async t => {
  const { write, find } = fixture(t);
  write(A, call('t1', 'mcp__tensa__subagent_list', { panel: true }));
  write(B, call('t2', 'mcp__tensa__subagent_list', { limit: 5 }));
  assert.equal(await find('subagent_list', { limit: 1 }), A);
  assert.equal(await find('subagent_list', { limit: 5 }), B);
  write(B, call('t2', 'mcp__tensa__subagent_list', { limit: 1 }));
  assert.equal(await find('subagent_list', { limit: 1 }), '', 'two that could be meant');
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

test('a call through the shared desktop connection still tells who can be woken', async t => {
  const { write, find } = fixture(t);
  const args = { runIds: ['r1'], waitMs: 0 }, before = Date.now() - 1000;
  write(A, call('t1', 'mcp__tensa__subagent_wait', args));
  const waiting = await find.who('subagent_wait', args);
  assert.equal(waiting.conversationId, A);
  assert.equal(waiting.entrypoint, 'claude-desktop');
  assert.ok(waiting.startedAt > before);
  assert.deepEqual(await find.who('subagent_run', {}, A), waiting, 'a run was matched on arrival');
  assert.equal(await find.who('subagent_run', args), null);
  assert.equal(await find.who('subagent_wait', { runIds: ['other'] }), null);
});

const waiting = call('w', 'mcp__tensa__subagent_wait', { runIds: ['r1'] });

test('a desktop wait keeps its caller even when the same call moves to the run owner during the wait', async t => {
  const { write, find } = fixture(t);
  const daemon = Object.assign(Object.create(SubagentsDaemon.prototype), {
    inFlightRpcs: new Set(), db: { call: async () => true }, findClaudeConversation: find,
    claudeNotifications: { canWake: async caller => caller.conversationId === A },
    orchestrator: { async wait() {
      write(B, waiting, reply('w'));
      write(A, waiting);
      return { stillRunning: ['r1'] };
    } }
  });
  const ask = async () => {
    let response;
    await daemon._processUdsMessage({ id: 1, method: 'subagent_wait', params: { runIds: ['r1'], waitId: 'w', reportProgress: true } }, {
      isAuthenticated: () => true, getRole: () => 'mcp', getPeer: () => claude, socket: {}, connectionId: 'conn',
      activeWaitIds: new Set(), cancelledWaitIds: new Set(), sendLine: line => { response = line; }
    });
    assert.equal(response.ok, true);
    return response.result.wakeArmed;
  };
  write(B, waiting);
  assert.equal(await ask(), false, 'B cannot be woken for a run owned by A');
  assert.equal(await ask(), true, 'A is now the only caller');
  write(B, waiting);
  assert.equal(await ask(), false, 'an ambiguous arrival stays ambiguous');
});

test('a second desktop wait outside the 16-file scan limit makes attribution unsafe', async t => {
  const { write, find } = fixture(t);
  const older = new Date(Date.now() - 60_000);
  utimesSync(write(B, waiting), older, older);
  write(A, waiting);
  const who = () => find.who('subagent_wait', { runIds: ['r1'] });
  assert.equal(await who(), null);
  for (let i = 0; i < 15; i++) write(i.toString().padStart(8, '0') + A.slice(8), '{}');
  assert.equal(await who(), null);
});

test('a short wait match does not hide a second match deeper in another transcript', async t => {
  const { write, find } = fixture(t);
  write(B, waiting, 'x'.repeat(128 * 1024 - 40)); // the call straddles the short tail boundary
  const who = () => find.who('subagent_wait', { runIds: ['r1'] });
  assert.equal((await who()).conversationId, B);
  write(A, waiting);
  assert.equal(await who(), null);
});

test('desktop waits start with short tails and only reread changed transcripts on retry', async t => {
  const { homeDir, write, find } = fixture(t);
  const padding = 'x'.repeat(256 * 1024);
  const file = await open(write(A, padding, waiting));
  const proto = Object.getPrototypeOf(file);
  await file.close();
  const reads = [], read = proto.read;
  t.mock.method(proto, 'read', function (...args) {
    reads.push(args[2]);
    return read.apply(this, args);
  });
  const args = { runIds: ['r1'] };
  assert.equal(await find('subagent_wait', args), A);
  assert.deepEqual(reads, [128 * 1024]);
  reads.length = 0;
  write(A, padding);
  const older = new Date(Date.now() - 60_000);
  utimesSync(write(B, padding, waiting.replace('r1', 'r2')), older, older);
  let scan = 0;
  const retry = createClaudeConversationLookup({ homeDir, retryMs: [0, 0], now() {
    if (++scan === 3) write(B, padding, waiting);
    return Date.now();
  } });
  assert.equal(await retry('subagent_wait', args), B);
  const firstPass = (padding.length + 1) + (padding.length + waiting.length + 2);
  assert.equal(reads.reduce((a, b) => a + b, 0), firstPass + 128 * 1024);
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
