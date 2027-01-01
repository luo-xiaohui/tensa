import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createClaudeBackend, resolveClaudeHandshakeTimeoutMs } from '../src/backends/claude/index.mjs';
import { createDesktopNotifier } from '../src/core/notifications.mjs';
import { getDataPaths, LIMITS } from '../src/shared/constants.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';

function makeTempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave-a-s3-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('P0-4: resolveClaudeHandshakeTimeoutMs scales under high load and clamps to ceiling', () => {
  assert.equal(LIMITS.CLAUDE_HANDSHAKE_TIMEOUT_MS, 45_000);
  assert.equal(resolveClaudeHandshakeTimeoutMs({ load1: 2, cpus: 8 }), 45_000);
  assert.equal(resolveClaudeHandshakeTimeoutMs({ load1: 12, cpus: 8 }), 67_500);
  assert.equal(resolveClaudeHandshakeTimeoutMs({ load1: 40, cpus: 8 }), 90_000);
});

async function runClaude(t, startFingerprint = {}, retry = false) {
  const root = makeTempDir(t);
  const cwd = join(root, 'repo');
  mkdirSync(cwd, { recursive: true });
  const counterFile = join(root, 'attempts.txt');
  const seenSessionIdsFile = join(root, 'session-ids.txt');
  const fakeBin = join(root, 'fake-claude.mjs');
  const capture = join(root, 'launch.json');

  writeFileSync(fakeBin, `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('2.1.337 (Claude Code)');
  process.exit(0);
}
writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ args, memory: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY }));
const count = existsSync(${JSON.stringify(counterFile)}) ? Number(readFileSync(${JSON.stringify(counterFile)}, 'utf8')) : 0;
writeFileSync(${JSON.stringify(counterFile)}, String(count + 1));
const sidIdx = args.indexOf('--session-id');
const sid = sidIdx >= 0 ? args[sidIdx + 1] : '';
appendFileSync(${JSON.stringify(seenSessionIdsFile)}, sid + '\\n');

if (${retry} && count === 0) {
  // First attempt stalls before firing SessionStart hook
  setInterval(() => {}, 1000);
} else {
  const settingsIdx = args.indexOf('--settings');
  const settingsPath = settingsIdx >= 0 ? args[settingsIdx + 1] : '';
  const settingsObj = JSON.parse(readFileSync(settingsPath, 'utf8'));
  const cmd = settingsObj.hooks.SessionStart[0].hooks[0].command;
  execFileSync('/bin/sh', ['-c', cmd], { input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: process.cwd() }) });
  let stdinBuf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', c => { stdinBuf += c; });
  process.stdin.on('end', () => {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-opus-5-5' }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'retry-ok:' + stdinBuf.trim().length }));
    process.exit(0);
  });
}
`, { mode: 0o755 });
  chmodSync(fakeBin, 0o755);

  const backend = createClaudeBackend({
    paths: getDataPaths(join(root, 'data')),
    claudeBin: fakeBin,
    handshakeTimeoutMs: 1800
  });
  const reportedIds = [];
  const statuses = [];
  const res = await backend.execute({
    runId: 'run-hs-retry',
    sessionId: 'sess-hs-retry',
    isResume: false,
    isFork: false,
    prompt: 'hello after retry',
    cwd,
    effectiveCwd: cwd,
    model: 'claude-opus-5-5',
    permission: 'read-only',
    backendSessionId: '00000000-0000-4000-8000-000000000001',
    startFingerprint,
    settings: createDefaultSettings(),
    signal: new AbortController().signal,
    modelWindows: { resolve: () => ({}) },
    registerAbortHandler() {},
    async onProcessLaunched() {},
    async onBackendSessionId(id) { reportedIds.push(id); },
    onEvent() {},
    onStatusLine(text) { statuses.push(text); },
    async onUsage() {}
  });

  assert.equal(res.status, 'completed');
  assert.match(res.finalText, /^retry-ok:/);
  return { counterFile, seenSessionIdsFile, reportedIds, statuses, ...JSON.parse(readFileSync(capture, 'utf8')) };
}

test('Claude memory isolation is opt-in and keeps a single user settings source', async t => {
  for (const memoryIsolated of [false, true]) {
    const { args, memory } = await runClaude(t, { memoryIsolated });
    assert.equal(args.filter(arg => arg === '--setting-sources').length, 1);
    assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
    assert.equal(memory, memoryIsolated ? '1' : undefined);
  }
});

test('P0-4: Claude handshake-timeout retries once safely before prompt write and rotates new session ID', async t => {
  const { counterFile, seenSessionIdsFile, reportedIds, statuses, memory } = await runClaude(t, {}, true);
  assert.equal(memory, undefined);
  assert.equal(Number(readFileSync(counterFile, 'utf8')), 2);
  const seen = readFileSync(seenSessionIdsFile, 'utf8').trim().split('\n');
  assert.equal(seen.length, 2);
  assert.equal(seen[0], '00000000-0000-4000-8000-000000000001');
  assert.notEqual(seen[1], seen[0]);
  assert.ok(reportedIds.includes(seen[1]));
  assert.ok(statuses.some(s => s.includes('自动重试')));
});

test('P1-6: default blockers notifications include cancel_unconfirmed and per-backend deduplicated quota_exceeded', () => {
  const sent = [];
  let nowMs = 1_800_000_000_000;
  const notifier = createDesktopNotifier({
    settingsStore: { get: () => ({ global: { uiLanguage: 'zh-CN' } }) },
    send: (title, body, meta) => sent.push({ title, body, meta }),
    now: () => nowMs
  });
  notifier.notify({ status: 'paused_quota', backend: 'codex', sessionId: 's1', title: 'Task 1' });
  notifier.notify({ status: 'paused_quota', backend: 'codex', sessionId: 's2', title: 'Task 2' });
  notifier.notify({ status: 'paused_quota', backend: 'claude', sessionId: 's3', title: 'Task 3' });
  notifier.notify({ status: 'cancel_unconfirmed', backend: 'codex', sessionId: 's4', title: 'Task 4' });
  notifier.notify({ status: 'completed', backend: 'codex', sessionId: 's5', title: 'Task 5' });
  assert.deepEqual(
    sent.map(item => [item.meta.backend, item.meta.status, item.body]),
    [
      ['codex', 'quota_exceeded', '已进入限额冷却'],
      ['claude', 'quota_exceeded', '已进入限额冷却'],
      ['codex', 'cancel_unconfirmed', '停止超时未响应，可在概览中一键清理']
    ]
  );
  nowMs += 60_001;
  notifier.notify({ status: 'paused_quota', backend: 'codex', sessionId: 's6', title: 'Task 6' });
  assert.equal(sent.length, 4);

  // cancel_unconfirmed for the same runId/session must NOT repeat after 60s
  notifier.notify({ status: 'cancel_unconfirmed', backend: 'codex', sessionId: 's4', title: 'Task 4' });
  assert.equal(sent.length, 4);
  // Distinct runIds on the same backend within 60s coalesce into one notification
  notifier.notify({ status: 'cancel_unconfirmed', backend: 'claude', runId: 'r-c1', sessionId: 's7', title: 'Task 7' });
  notifier.notify({ status: 'cancel_unconfirmed', backend: 'claude', runId: 'r-c2', sessionId: 's8', title: 'Task 8' });
  assert.equal(sent.length, 5);
  // Manual isolation release must not emit completion/failure notifications
  notifier.finish({ status: 'cancelled', errorCode: 'isolation-manually-released', backend: 'claude', runId: 'r-c1', sessionId: 's7', title: 'Task 7' });
  assert.equal(sent.length, 5);
});
