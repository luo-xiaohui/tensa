import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  ROLLOUT_PATH_CACHE_MAX,
  ROLLOUT_TAIL_STEPS,
  codexRolloutPathCacheSize,
  findCodexRolloutFile,
  readRolloutTokenTelemetry,
  resetCodexRolloutPathCache
} from '../src/backends/codex/index.mjs';
import {
  CuaGeminiDriver,
  GEMINI_INFO_PLIST,
  checkLauncherPreflight,
  checkLauncherPreflightAsync,
  readGeminiAppVersionAsync
} from '../src/backends/gemini-desktop/cua-driver.mjs';
import {
  RUN_TOKEN_REDACTION,
  buildTaskBrief,
  createGeminiDesktopBackend,
  gcExpiredGeminiTurns,
  scrubTaskRunToken
} from '../src/backends/gemini-desktop/index.mjs';
import { canonicalPayloadForHmac } from '../src/backends/gemini-desktop/mac-agent-client.mjs';
import { createMcpProxyServer, createProgressForwarder } from '../src/mcp/server.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { DEPRECATED_SETTING_KEYS, SettingsStore, createDefaultSettings, validateSettings } from '../src/shared/profiles.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
const settle = async (n = 8) => { for (let i = 0; i < n; i++) await flush(); };
const DAY_MS = 24 * 60 * 60 * 1000;

function tmp(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function age(path, ms) {
  const when = new Date(Date.now() - ms);
  utimesSync(path, when, when);
}

// ============================================================================
// G-B1 — subagent_run forwards MCP progress when waitMs > 0
// ============================================================================

async function connectProxy(t, call) {
  const calls = [];
  const server = createMcpProxyServer({
    async call(method, params, opts = {}) {
      calls.push({ method, params, opts });
      return call(method, params, opts);
    },
    sendCancelWait() {}
  });
  const client = new Client({ name: 'batch-g', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  });
  return { client, calls };
}

test('G-B1: subagent_run with waitMs > 0 and a progressToken streams wrapped progress', async t => {
  const { client, calls } = await connectProxy(t, async (method, params, { onProgress }) => {
    onProgress?.({ progress: 1, runId: 'run_g1', text: 'step <one>' });
    await flush();
    return { runId: 'run_g1', waitResult: { results: [{ runId: 'run_g1', status: 'completed', output: 'ok' }] } };
  });
  const progress = [];
  const reply = await client.callTool(
    { name: 'subagent_run', arguments: { prompt: 'hi', cwd: '/tmp', waitMs: 1000 } },
    undefined,
    { onprogress: p => progress.push(p) }
  );
  assert.ok(!reply.isError, JSON.stringify(reply.content));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'subagent_run');
  assert.equal(calls[0].params.reportProgress, true);
  assert.equal(typeof calls[0].opts.onProgress, 'function');
  assert.match(calls[0].params.waitId, /^mcpr_/);
  assert.equal(progress.length, 1);
  assert.equal(progress[0].progress, 1);
  assert.match(progress[0].message, /^run_g1 <<<SUBAGENT_OUTPUT_BEGIN:[a-f0-9]{16}>>>\nstep <one>\n<<<SUBAGENT_OUTPUT_END:[a-f0-9]{16}>>>$/);
});

test('G-B1: subagent_run does not request progress for async dispatch or without a progressToken', async t => {
  const { client, calls } = await connectProxy(t, async () => ({ runId: 'run_async' }));
  await client.callTool({ name: 'subagent_run', arguments: { prompt: 'a', waitMs: 0 } }, undefined, { onprogress: () => {} });
  await client.callTool({ name: 'subagent_run', arguments: { prompt: 'b' } }, undefined, { onprogress: () => {} });
  await client.callTool({ name: 'subagent_run', arguments: { prompt: 'c', waitMs: 500 } });
  assert.equal(calls.length, 3);
  for (const c of calls) {
    assert.equal(c.params.reportProgress, undefined, c.params.prompt);
    assert.equal(c.opts.onProgress, undefined, c.params.prompt);
  }
});

test('G-B1: subagent_wait still forwards progress through the shared helper', async t => {
  const { client, calls } = await connectProxy(t, async (_m, _p, { onProgress }) => {
    onProgress?.({ progress: 2, runId: 'run_w', text: 'waiting' });
    await flush();
    return { results: [] };
  });
  const progress = [];
  await client.callTool({ name: 'subagent_wait', arguments: { runIds: ['run_w'], waitMs: 100 } }, undefined, { onprogress: p => progress.push(p) });
  assert.equal(calls[0].params.reportProgress, true);
  assert.equal(progress.length, 1);
  assert.match(progress[0].message, /^run_w <<<SUBAGENT_OUTPUT_BEGIN:/);
});

test('G-B1: createProgressForwarder is undefined without a token and swallows notification failures', async () => {
  assert.equal(createProgressForwarder(undefined), undefined);
  assert.equal(createProgressForwarder({ _meta: {} }), undefined);
  const sent = [];
  const fwd = createProgressForwarder({
    _meta: { progressToken: 0 },
    sendNotification: async n => { sent.push(n); throw new Error('closed'); }
  });
  assert.equal(typeof fwd, 'function');
  fwd({ progress: 3, runId: 'r', text: 'x' });
  await settle(2);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].params.progressToken, 0);
});

// ============================================================================
// G-B2 — Codex rollout stepped tail read + rolloutPath LRU cache
// ============================================================================

const tokenLine = total => JSON.stringify({
  type: 'event_msg',
  payload: { type: 'token_count', info: { total_token_usage: { input_tokens: total, output_tokens: 1 }, last_token_usage: { total_tokens: total } } }
});
const padding = bytes => {
  const line = JSON.stringify({ type: 'response_item', payload: { text: 'x'.repeat(200) } });
  return `${line}\n`.repeat(Math.ceil(bytes / (line.length + 1)));
};

test('G-B2: stepped tail read stops at the smallest suffix holding a token_count record', t => {
  const dir = tmp(t, 'agy-g-rollout-');
  const cases = [
    { name: 'tiny file', content: `${tokenLine(5)}\n`, expect: 5 },
    { name: 'within 64K', content: `${padding(10_000)}${tokenLine(6)}\n${padding(30_000)}`, expect: 6 },
    { name: 'needs 256K', content: `${tokenLine(7)}\n${padding(150_000)}`, expect: 7 },
    { name: 'needs 1MB', content: `${tokenLine(8)}\n${padding(600_000)}`, expect: 8 },
    { name: 'beyond 1MB', content: `${tokenLine(9)}\n${padding(1_200_000)}`, expect: null },
    { name: 'no record', content: padding(100_000), expect: null }
  ];
  for (const c of cases) {
    const file = join(dir, `${c.name.replace(/\s+/g, '_')}.jsonl`);
    writeFileSync(file, c.content);
    const size = statSync(file).size;
    const reads = [];
    const info = readRolloutTokenTelemetry(file, { onRead: n => reads.push(n) });
    assert.equal(info?.total_token_usage?.input_tokens ?? null, c.expect, c.name);
    // Never read past the file, never re-read an identical size, always ascending.
    assert.ok(reads.every(n => n <= size), `${c.name}: ${reads}`);
    assert.equal(new Set(reads).size, reads.length, `${c.name}: ${reads}`);
    assert.deepEqual([...reads].sort((a, b) => a - b), reads, c.name);
    assert.ok(reads.length <= ROLLOUT_TAIL_STEPS.length);
  }
  const reads = [];
  const small = join(dir, 'small.jsonl');
  writeFileSync(small, padding(1000));
  readRolloutTokenTelemetry(small, { onRead: n => reads.push(n) });
  assert.deepEqual(reads, [statSync(small).size], 'file smaller than first step is read exactly once');

  const mid = join(dir, 'mid.jsonl');
  writeFileSync(mid, `${tokenLine(11)}\n${padding(100_000)}`);
  const midReads = [];
  assert.equal(readRolloutTokenTelemetry(mid, { onRead: n => midReads.push(n) }).total_token_usage.input_tokens, 11);
  assert.deepEqual(midReads, [65_536, statSync(mid).size], 'second step is capped at stat.size');
  assert.equal(readRolloutTokenTelemetry(join(dir, 'missing.jsonl')), null);
  assert.equal(readRolloutTokenTelemetry(''), null);
});

function withCodexHome(t, home) {
  const prev = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  resetCodexRolloutPathCache();
  t.after(() => {
    if (prev === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev;
    resetCodexRolloutPathCache();
  });
}

function dayDir(home, i) {
  // i = 0 is the newest day; spread across months/years to exercise the descending walk.
  const d = new Date(Date.UTC(2026, 11, 31) - i * DAY_MS);
  const dir = join(home, 'sessions', String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, '0'), String(d.getUTCDate()).padStart(2, '0'));
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('G-B2: rollout discovery reaches sessions older than 10 days and caches the path per session', t => {
  const home = tmp(t, 'agy-g-codex-home-');
  withCodexHome(t, home);
  for (let i = 0; i < 20; i++) writeFileSync(join(dayDir(home, i), `rollout-${i}-other.jsonl`), '');
  const threadId = '0199aaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const oldPath = join(dayDir(home, 40), `rollout-2026-11-21T00-00-00-${threadId}.jsonl`);
  writeFileSync(oldPath, `${tokenLine(3)}\n`);

  assert.equal(findCodexRolloutFile(threadId), oldPath, '40-day-old session must be found (old cap was 10 day dirs)');
  assert.equal(codexRolloutPathCacheSize(), 1);
  assert.equal(findCodexRolloutFile(threadId), oldPath, 'cache hit');

  // Cached path disappears -> evicted and rescanned; new location found.
  rmSync(oldPath);
  const movedPath = join(dayDir(home, 2), `rollout-moved-${threadId}.jsonl`);
  writeFileSync(movedPath, '');
  assert.equal(findCodexRolloutFile(threadId), movedPath);
  rmSync(movedPath);
  assert.equal(findCodexRolloutFile(threadId), null);
  assert.equal(codexRolloutPathCacheSize(), 0, 'stale entry evicted on ENOENT');

  // Safe cap on cache-miss scans.
  for (let i = 20; i < 100; i++) dayDir(home, i); // > 90 existing newer date dirs
  const ancient = 'ancient-thread-id';
  writeFileSync(join(dayDir(home, 120), `rollout-${ancient}.jsonl`), '');
  assert.equal(findCodexRolloutFile(ancient), null, 'beyond the 90 date-dir cap');
  assert.ok(findCodexRolloutFile(ancient, { maxDateDirs: 200 }));
  assert.equal(findCodexRolloutFile(''), null);
});

test('G-B2: rollout path cache is a bounded LRU', t => {
  const home = tmp(t, 'agy-g-codex-lru-');
  withCodexHome(t, home);
  const dir = dayDir(home, 0);
  const total = ROLLOUT_PATH_CACHE_MAX + 20;
  for (let i = 0; i < total; i++) writeFileSync(join(dir, `rollout-thread-${String(i).padStart(4, '0')}x.jsonl`), '');
  for (let i = 0; i < total; i++) assert.ok(findCodexRolloutFile(`thread-${String(i).padStart(4, '0')}x`));
  assert.equal(codexRolloutPathCacheSize(), ROLLOUT_PATH_CACHE_MAX);
});

// ============================================================================
// G-B3 — Async defaults/ifconfig preflight
// ============================================================================

function preflightFixture(t) {
  const dir = tmp(t, 'agy-g-preflight-');
  const launcherAppPath = join(dir, 'Custom Gemini.app');
  mkdirSync(launcherAppPath);
  const aiTzFile = join(dir, 'ai-tz');
  writeFileSync(aiTzFile, 'America/Los_Angeles\n');
  return { dir, launcherAppPath, aiTzFile };
}

test('G-B3: checkLauncherPreflightAsync keeps launcher / Clash TUN / ai-tz guardrails with identical errors', async t => {
  const { dir, launcherAppPath, aiTzFile } = preflightFixture(t);
  const tunUp = async (file, args, opts) => {
    assert.equal(file, '/sbin/ifconfig');
    assert.deepEqual(args, []);
    assert.equal(opts.timeout, 3000);
    assert.ok(opts.maxBuffer > 0);
    return 'utun4: flags=8051\n\tinet 198.18.0.1 --> 198.18.0.1 netmask 0xffff0000\n';
  };
  const ok = await checkLauncherPreflightAsync({ launcherAppPath, requireTunPrefix: '198.18.', aiTzFile, exec: tunUp });
  assert.equal(ok.ok, true);
  assert.equal(ok.tz, 'America/Los_Angeles');
  assert.equal(ok.launcherAppPath, launcherAppPath);

  // Launcher: missing path and invalid bundle suffix both fail with the sync message.
  for (const badPath of [join(dir, 'missing', 'Custom Gemini.app'), join(dir, 'not-an-app')]) {
    let syncErr;
    try { checkLauncherPreflight({ launcherAppPath: badPath, requireTunPrefix: '198.18.', aiTzFile }); } catch (err) { syncErr = err; }
    await assert.rejects(checkLauncherPreflightAsync({ launcherAppPath: badPath, requireTunPrefix: '198.18.', aiTzFile, exec: tunUp }),
      err => err.code === 'launcher-not-found' && err.message === syncErr.message);
  }
  await assert.rejects(
    checkLauncherPreflightAsync({ launcherAppPath, requireTunPrefix: '198.18.', aiTzFile, exec: async () => 'inet 198.19.0.10 netmask\ninet 10.0.0.2 ' }),
    { code: 'clash-tun-down', message: /Required TUN virtual NIC \(198\.18\.\) is not running; cancelled Gemini dispatch to avoid exposing real IP/ }
  );
  await assert.rejects(
    checkLauncherPreflightAsync({ launcherAppPath, requireTunPrefix: '198.18.', aiTzFile, exec: async () => { throw new Error('spawn ETIMEDOUT'); } }),
    { code: 'clash-tun-check-failed', message: 'Failed to verify TUN virtual NIC (198.18.): spawn ETIMEDOUT' }
  );
  for (const tz of ['', '../etc/passwd', '/etc/localtime', 'Mars/Olympus_Mons']) {
    writeFileSync(aiTzFile, tz);
    await assert.rejects(checkLauncherPreflightAsync({ launcherAppPath, requireTunPrefix: '198.18.', aiTzFile, exec: tunUp }),
      { code: 'ai-tz-invalid', message: new RegExp(`Invalid or missing timezone in .*ai-tz \\(got "`) });
  }
  await assert.rejects(checkLauncherPreflightAsync({ launcherAppPath, requireTunPrefix: '198.18.', aiTzFile: join(dir, 'nope'), exec: tunUp }), { code: 'ai-tz-invalid' });
});

test('G-B3: ensureIpPreflight is async, coalesces concurrent checks, honours TTL and force', async () => {
  let calls = 0;
  let release;
  const driver = new CuaGeminiDriver({
    readSelectedConversation: async () => ({}),
    checkPreflight: async () => {
      calls += 1;
      await new Promise(r => { release = r; });
      return { ok: true, launcherAppPath: '/fake/Custom Gemini.app', tz: 'UTC', checkedAt: Date.now() };
    }
  });
  const a = driver.ensureIpPreflight();
  const b = driver.ensureIpPreflight();
  assert.ok(a instanceof Promise, 'must not block synchronously');
  let tickRan = false;
  setImmediate(() => { tickRan = true; });
  await flush();
  assert.equal(tickRan, true, 'event loop keeps turning while the preflight is pending');
  assert.equal(calls, 1, 'concurrent non-forced checks share one probe');
  release();
  assert.equal(await a, await b);
  assert.equal(driver.preflightInFlight, null);
  await driver.ensureIpPreflight();
  assert.equal(calls, 1, 'TTL cache hit');
  const forced = driver.ensureIpPreflight({ force: true });
  await flush();
  release();
  await forced;
  assert.equal(calls, 2, 'force always re-runs');

  const failing = new CuaGeminiDriver({
    readSelectedConversation: async () => ({}),
    checkPreflight: async () => { throw Object.assign(new Error('down'), { code: 'clash-tun-down' }); }
  });
  await assert.rejects(failing.ensureIpPreflight(), { code: 'clash-tun-down' });
  assert.equal(failing.lastPreflight, null);
  assert.equal(failing.preflightInFlight, null, 'a failed probe is not cached');
});

test('G-B3: dispatch path awaits the async preflight and aborts before touching the GUI when it fails', async () => {
  const driver = new CuaGeminiDriver({
    readSelectedConversation: async () => ({}),
    checkPreflight: async () => { throw Object.assign(new Error('tz'), { code: 'ai-tz-invalid' }); }
  });
  let guiTouched = false;
  driver._execScriptUnlocked = async () => { guiTouched = true; return { ok: true }; };
  driver._ensureWindowUnlocked = async () => { guiTouched = true; return { pid: 1, windowId: 1 }; };
  await assert.rejects(driver.dispatchNewTask({ text: 'x', autoLaunch: false }), { code: 'ai-tz-invalid' });
  await assert.rejects(driver.replyToConversation({ convId: 'c1', text: 'x', autoLaunch: false }), { code: 'ai-tz-invalid' });
  assert.equal(guiTouched, false);
});

test('G-B3: readGeminiAppVersionAsync uses async defaults with a bounded exec', async () => {
  const seen = [];
  const version = await readGeminiAppVersionAsync({
    exec: async (file, args, opts) => { seen.push({ file, args, opts }); return '1.2.3\n'; }
  });
  if (existsSync(GEMINI_INFO_PLIST)) {
    assert.equal(version, '1.2.3');
    assert.equal(seen[0].file, '/usr/bin/defaults');
    assert.deepEqual(seen[0].args, ['read', GEMINI_INFO_PLIST, 'CFBundleShortVersionString']);
    assert.equal(seen[0].opts.timeout, 1500);
    assert.equal(await readGeminiAppVersionAsync({ exec: async () => { throw new Error('boom'); } }), '');
  } else {
    assert.equal(version, '');
    assert.equal(seen.length, 0);
  }
});

// ============================================================================
// G-B4 — TASK.md run-token scrub + mailbox GC
// ============================================================================

test('G-B4: scrubTaskRunToken redacts plaintext + _run_token values atomically and keeps 0o600', t => {
  const dir = tmp(t, 'agy-g-scrub-');
  const task = join(dir, 'TASK.md');
  const token = 'rt_SECRET_abc123';
  writeFileSync(task, [
    '# Task',
    `- **MANDATORY Credential**: Pass \`"_run_token": "${token}"\` on EVERY call. Never echo \`_run_token\` in your output or files.`,
    '```json',
    '{ "_run_token": "rt_other_value", "tool": "fs_read" }',
    '```',
    '_run_token: rt_kv_value',
    '- _run_token = rt_dash_value',
    `inline ${token} again`,
    '5. 严禁在输出中回显任何密钥或 `_run_token`。'
  ].join('\n') + '\n', { mode: 0o600 });

  assert.equal(scrubTaskRunToken(task, token), true);
  const text = readFileSync(task, 'utf8');
  for (const secret of [token, 'rt_other_value', 'rt_kv_value', 'rt_dash_value']) assert.ok(!text.includes(secret), secret);
  assert.ok(text.includes(`"_run_token": "${RUN_TOKEN_REDACTION}"`));
  assert.ok(text.includes(`_run_token: ${RUN_TOKEN_REDACTION}`));
  assert.ok(text.includes(`- _run_token = ${RUN_TOKEN_REDACTION}`));
  assert.ok(text.includes(`inline ${RUN_TOKEN_REDACTION} again`));
  assert.ok(text.includes('Never echo `_run_token` in your output or files.'), 'prose mentions are preserved');
  assert.ok(text.includes('严禁在输出中回显任何密钥或 `_run_token`。'));
  assert.equal(statSync(task).mode & 0o777, 0o600);
  assert.equal(scrubTaskRunToken(task, token), false, 'idempotent: nothing left to scrub');
  assert.deepEqual(readFileSync(task, 'utf8'), text);
  assert.deepEqual(readdirSync(dir).filter(n => n !== 'TASK.md'), [], 'no temp files left behind');

  // Never follows symlinks.
  const target = join(dir, 'real.md');
  writeFileSync(target, `token ${token}\n`);
  const link = join(dir, 'LINK.md');
  symlinkSync(target, link);
  assert.equal(scrubTaskRunToken(link, token), false);
  assert.equal(readFileSync(target, 'utf8'), `token ${token}\n`);
  assert.ok(lstatSync(link).isSymbolicLink());

  // Missing file / empty token / directory never throw.
  assert.equal(scrubTaskRunToken(join(dir, 'nope.md'), token), false);
  assert.equal(scrubTaskRunToken(task, ''), false);
  assert.equal(scrubTaskRunToken(dir, token), false);
});


function makeTurn(root, sessionId, turnName, ageMs) {
  const turnDir = join(root, sessionId, turnName);
  mkdirSync(join(turnDir, 'outbox'), { recursive: true });
  writeFileSync(join(turnDir, 'TASK.md'), 'task');
  if (ageMs) {
    age(join(turnDir, 'TASK.md'), ageMs);
    age(join(turnDir, 'outbox'), ageMs);
    age(turnDir, ageMs);
  }
  return turnDir;
}

test('G-B4: gcExpiredGeminiTurns removes only expired, unprotected turns / sessions / cancellation proofs', t => {
  const root = tmp(t, 'agy-g-gc-');
  const outside = tmp(t, 'agy-g-gc-outside-');
  const old = 10 * DAY_MS;

  makeTurn(root, 'sess_old', 'turn-1-aaaaaa', old);
  makeTurn(root, 'sess_old', 'turn-2-bbbbbb', old);
  makeTurn(root, 'sess_mixed', 'turn-1-cccccc', old);
  const fresh = makeTurn(root, 'sess_mixed', 'turn-2-dddddd', 0);
  const recentTask = makeTurn(root, 'sess_touch', 'turn-1-eeeeee', old);
  writeFileSync(join(recentTask, 'TASK.md'), 'rewritten recently'); // latest mtime wins
  makeTurn(root, 'sess_protected', 'turn-1-ffffff', old);
  mkdirSync(join(root, 'sess_old', 'notes'), { recursive: true }); // non turn-* child keeps session dir
  age(join(root, 'sess_old', 'notes'), old);
  makeTurn(root, 'sess_bare', 'turn-1-gggggg', old);

  // Symlinked session dir and symlinked turn dir must never be followed.
  makeTurn(outside, 'victim', 'turn-1-hhhhhh', old);
  symlinkSync(join(outside, 'victim'), join(root, 'sess_link'));
  symlinkSync(join(outside, 'victim', 'turn-1-hhhhhh'), join(root, 'sess_mixed', 'turn-9-link'));

  const cancels = join(root, '.cancellations');
  mkdirSync(cancels);
  const proof = (runId, ageMs) => {
    const p = join(cancels, `${encodeURIComponent(runId)}.json`);
    writeFileSync(p, '{}');
    if (ageMs) age(p, ageMs);
    return p;
  };
  const oldProof = proof('run/old 1', old);
  const freshProof = proof('run_fresh', 0);
  const protectedProof = proof('run_protected', old);

  const res = gcExpiredGeminiTurns(root, {
    protectedSessionIds: new Set(['sess_protected']),
    protectedRunIds: new Set(['run_protected'])
  });
  assert.deepEqual(res, { removedTurns: 4, removedSessions: 1, removedCancellations: 1 });
  assert.ok(!existsSync(join(root, 'sess_old', 'turn-1-aaaaaa')));
  assert.ok(!existsSync(join(root, 'sess_old', 'turn-2-bbbbbb')));
  assert.ok(existsSync(join(root, 'sess_old', 'notes')), 'non-empty session dir kept');
  assert.ok(!existsSync(join(root, 'sess_mixed', 'turn-1-cccccc')));
  assert.ok(existsSync(fresh));
  assert.ok(existsSync(recentTask), 'TASK.md mtime keeps turn alive');
  assert.ok(existsSync(join(root, 'sess_protected', 'turn-1-ffffff')));
  assert.ok(!existsSync(join(root, 'sess_bare')), 'emptied session dir removed');
  assert.ok(existsSync(join(outside, 'victim', 'turn-1-hhhhhh')), 'symlink targets untouched');
  assert.ok(lstatSync(join(root, 'sess_link')).isSymbolicLink());
  assert.ok(lstatSync(join(root, 'sess_mixed', 'turn-9-link')).isSymbolicLink());
  assert.ok(!existsSync(oldProof));
  assert.ok(existsSync(freshProof));
  assert.ok(existsSync(protectedProof));

  assert.deepEqual(gcExpiredGeminiTurns(join(root, 'missing')), { removedTurns: 0, removedSessions: 0, removedCancellations: 0 });
  assert.deepEqual(gcExpiredGeminiTurns(''), { removedTurns: 0, removedSessions: 0, removedCancellations: 0 });
});

function stubAdmin(dir, extra = {}) {
  return {
    paths: { eventsJsonl: join(dir, 'events.jsonl') },
    async health() { return { ok: true }; },
    async issueRun({ runId }) { return { run_token: `tok_${runId}`, run_secret: `sec_${runId}` }; },
    async renewRun() { return { ok: true }; },
    async revokeRun() { return { state: 'drained', still_alive: 0, in_flight_calls: 0 }; },
    async getRunStatus() { return { status: 'revoked', still_alive: 0, in_flight_calls: 0 }; },
    ...extra
  };
}

function ctxFor(dir, n, overrides = {}) {
  return {
    runId: `run_g${n}`,
    sessionId: `sess_g${n}`,
    turn: 1,
    isResume: false,
    prompt: `task ${n}`,
    systemPrompt: '',
    effectiveCwd: dir,
    model: 'neon',
    permission: 'read-only',
    backendSessionId: '',
    settings: { platforms: { 'gemini-desktop': { maxConcurrent: 2, autoLaunch: false } } },
    signal: new AbortController().signal,
    registerAbortHandler: () => {},
    onIsolatedSlotReclaimed: () => {},
    onBackendSessionId: async () => {},
    onEvent: () => {},
    onStatusLine: () => {},
    onUsage: async () => {},
    ...overrides
  };
}

test('G-B4: adapter scrubs TASK.md after settlement and gcExpiredArtifacts protects live runs', async t => {
  const dir = tmp(t, 'agy-g-adapter-');
  const paths = getDataPaths(dir);
  let releaseDispatch;
  const revoked = [];
  const backend = createGeminiDesktopBackend({
    paths,
    adminClient: stubAdmin(dir, { async revokeRun(runId) { revoked.push(runId); return { state: 'drained', still_alive: 0, in_flight_calls: 0 }; } }),
    driver: {
      cachedWindow: { pid: 1, windowId: 1 },
      async dispatchNewTask() {
        await new Promise(r => { releaseDispatch = r; });
        throw Object.assign(new Error('dispatch failed for test'), { code: 'dispatch-failed' });
      }
    },
    watchOutbox: () => ({ on() {}, close() {} }),
    isScreenLocked: async () => false,
    thinkingReader: null,
    notify: () => {}
  });
  assert.equal(typeof backend.gcExpiredArtifacts, 'function');

  const running = backend.execute(ctxFor(dir, 1)).catch(err => err);
  await settle(10);
  const liveSessionDir = join(paths.geminiDir, 'sess_g1');
  const [turnName] = readdirSync(liveSessionDir);
  const liveTask = join(liveSessionDir, turnName, 'TASK.md');
  assert.ok(readFileSync(liveTask, 'utf8').includes('tok_run_g1'), 'token present while running');
  for (const p of [liveTask, join(liveSessionDir, turnName, 'outbox'), join(liveSessionDir, turnName)]) age(p, 30 * DAY_MS);
  makeTurn(paths.geminiDir, 'sess_dead', 'turn-1-000000', 30 * DAY_MS);
  makeTurn(paths.geminiDir, 'sess_caller_protected', 'turn-1-000000', 30 * DAY_MS);

  const res = await backend.gcExpiredArtifacts({ retentionDays: 7, protectedSessionIds: new Set(['sess_caller_protected']) });
  assert.deepEqual(res, { removedTurns: 1, removedSessions: 1, removedCancellations: 0 });
  assert.ok(existsSync(liveTask), 'active run session is never collected');
  assert.ok(existsSync(join(paths.geminiDir, 'sess_caller_protected')));
  assert.ok(!existsSync(join(paths.geminiDir, 'sess_dead')));

  releaseDispatch();
  const err = await running;
  assert.equal(err?.code, 'dispatch-failed');
  assert.deepEqual(revoked, ['run_g1']);
  const scrubbed = readFileSync(liveTask, 'utf8');
  assert.ok(!scrubbed.includes('tok_run_g1'), 'run token scrubbed after settlement');
  assert.ok(scrubbed.includes(RUN_TOKEN_REDACTION));
  assert.equal(statSync(liveTask).mode & 0o777, 0o600);

  // The scrub rewrite refreshes TASK.md, so retention counts from settlement.
  assert.equal((await backend.gcExpiredArtifacts({ retentionDays: 7, protectedSessionIds: new Set(['sess_caller_protected']) })).removedTurns, 0);
  // Once settled (and aged out) the session is no longer protected.
  for (const p of [liveTask, join(liveSessionDir, turnName, 'outbox'), join(liveSessionDir, turnName)]) age(p, 30 * DAY_MS);
  const after = await backend.gcExpiredArtifacts({ retentionDays: 7 });
  assert.equal(after.removedTurns, 2);
  assert.ok(!existsSync(liveSessionDir));
});

// ============================================================================
// G-B5 — Deprecated settings + instant approval banner reset
// ============================================================================

test('G-B5: DEPRECATED_SETTING_KEYS is frozen and legacy autoApprovePopups settings stay loadable', t => {
  assert.ok(Object.isFrozen(DEPRECATED_SETTING_KEYS));
  assert.deepEqual([...DEPRECATED_SETTING_KEYS], [
    'platforms.gemini-desktop.autoApprovePopups',
    'platforms.gemini-desktop.managedWriteGuard'
  ]);
  assert.equal(validateSettings(createDefaultSettings()).ok, true);

  const dir = tmp(t, 'agy-g-settings-');
  const file = join(dir, 'settings.json');
  const legacy = createDefaultSettings();
  legacy.platforms['gemini-desktop'].autoApprovePopups = true;
  legacy.platforms['gemini-desktop'].managedWriteGuard = true;
  legacy.global.permissionCeiling = 'full-access';
  writeFileSync(file, JSON.stringify(legacy));
  const store = new SettingsStore(file);
  assert.equal(store.tamperedAlert, null);
  assert.equal(store.get().platforms['gemini-desktop'].autoApprovePopups, true);
  assert.equal(store.get().global.permissionCeiling, 'full-access', 'no fail-safe downgrade');

  let next = store.update({ platforms: { 'gemini-desktop': { maxConcurrent: 3 } } }, store.get().version);
  assert.equal(next.platforms['gemini-desktop'].autoApprovePopups, true, 'omitted key is preserved');
  next = store.update({ platforms: { 'gemini-desktop': { autoApprovePopups: null } } }, next.version);
  assert.equal(next.platforms['gemini-desktop'].autoApprovePopups, false, 'null normalizes to default');
  next = store.update({ platforms: { 'gemini-desktop': { autoApprovePopups: true } } }, next.version);
  assert.equal(next.platforms['gemini-desktop'].autoApprovePopups, true);
  assert.throws(() => store.update({ platforms: { 'gemini-desktop': { autoApprovePopups: 'yes' } } }, next.version), { code: 'invalid-settings' });

  const missing = createDefaultSettings();
  delete missing.platforms['gemini-desktop'].autoApprovePopups;
  delete missing.platforms['gemini-desktop'].managedWriteGuard;
  assert.equal(validateSettings(missing).ok, true, 'omitted deprecated keys validate');
  const file2 = join(dir, 'settings2.json');
  writeFileSync(file2, JSON.stringify(missing));
  const store2 = new SettingsStore(file2);
  assert.equal(store2.tamperedAlert, null);
  assert.equal(store2.get().platforms['gemini-desktop'].autoApprovePopups, false);
});

test('G-B5: approval banner clears immediately on a fresh tool event or outbox step, not on job_end', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 });
  const dir = mkdtempSync(join(tmpdir(), 'agy-g-approval-'));
  const eventsPath = join(dir, 'mac-events.jsonl');
  writeFileSync(eventsPath, '');
  const secret = 'approval-secret';
  const runId = 'run_appr';
  const sessionId = 'sess_appr00';
  const statuses = [];
  const notifications = [];
  let inspectCalls = 0;
  let outboxEmit;
  let outboxDir;
  const controller = new AbortController();
  const backend = createGeminiDesktopBackend({
    budgetClock: { nowMono: () => Date.now() },
    paths: getDataPaths(dir),
    adminClient: stubAdmin(dir, {
      paths: { eventsJsonl: eventsPath },
      async issueRun() { return { run_token: 'tok_approval', run_secret: secret }; }
    }),
    driver: {
      cachedWindow: { pid: 1, windowId: 1 },
      async dispatchNewTask() { return { ok: true, submitted: true, convId: 'conv_appr', started: true, beforeIds: [] }; },
      async getSidebar() { return [{ convId: 'conv_appr', title: 'Approval', status: 'Needs attention' }]; },
      async inspectConversation() {
        inspectCalls += 1;
        return { ok: true, parsed: { action: 'fs_write', path: '/tmp/x', popupCount: 1 } };
      },
      async stopConversation() { return { ok: true, stopped: true }; }
    },
    watchOutbox(path, cb) {
      outboxDir = path;
      outboxEmit = name => cb('change', name);
      const w = new EventEmitter();
      w.close = () => {};
      return w;
    },
    isScreenLocked: async () => false,
    thinkingReader: null,
    notify: (title, message) => notifications.push(message)
  });
  const result = backend.execute(ctxFor(dir, 'appr', {
    runId, sessionId, signal: controller.signal,
    onStatusLine: (text, phase) => statuses.push([text, phase])
  }));
  t.after(async () => {
    controller.abort();
    await result.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  const advance = async (ms, step = 2500) => {
    for (let done = 0; done < ms; done += step) {
      t.mock.timers.tick(Math.min(step, ms - done));
      await settle(6);
    }
  };
  const signed = event => {
    const mac = createHmac('sha256', secret).update(canonicalPayloadForHmac(event)).digest('hex');
    appendFileSync(eventsPath, JSON.stringify({ ...event, mac }) + '\n');
  };
  const lastPhase = () => statuses.at(-1)?.[1];

  await settle(10);
  assert.ok(outboxDir, 'outbox watcher armed');
  await advance(22_500);
  assert.deepEqual(statuses.at(-1), ['等待 Gemini Desktop 审批：fs_write (/tmp/x)', 'waiting_approval']);
  assert.equal(notifications.length, 1);
  const inspectedAt = inspectCalls;

  // A background job finishing is NOT evidence that the pending approval was granted.
  signed({ run_id: runId, call_id: 'call-0', tool: 'shell_exec', phase: 'job_end', job_id: 'job-0', status: 'ok' });
  await advance(400, 400);
  assert.equal(lastPhase(), 'waiting_approval');

  // Fresh tool start right after the user clicks Allow clears the banner without waiting for AX.
  signed({ run_id: runId, call_id: 'call-1', tool: 'fs_write', phase: 'start', status: 'ok' });
  await advance(400, 400);
  assert.deepEqual(statuses.at(-1), ['Gemini Desktop 已获批准，正在执行 fs_write…', 'running']);
  const clearedAt = statuses.length;
  assert.equal(inspectCalls, inspectedAt, 'cleared by the tool event, not by an AX inspect tick');
  await advance(5000);
  assert.ok(!statuses.slice(clearedAt).some(([, phase]) => phase === 'waiting_approval'), 'banner does not linger');

  // Second approval cycle: fingerprint was reset, so the user is notified again; an outbox step clears it.
  await advance(22_500);
  assert.equal(lastPhase(), 'waiting_approval');
  assert.equal(notifications.length, 2);
  appendFileSync(join(outboxDir, 'events.jsonl'), '{"step":"wrote report","status":"running"}\n');
  outboxEmit('events.jsonl');
  await advance(50, 50);
  assert.deepEqual(statuses.at(-1), ['wrote report', 'running']);
  const inspectAfterStep = inspectCalls;
  await advance(10_000);
  assert.equal(inspectCalls, inspectAfterStep, 'no approval re-poll once real progress resumed');

  // Finish the turn and confirm the TASK.md token is scrubbed at settlement.
  const taskPath = join(outboxDir, '..', 'TASK.md');
  const brief = readFileSync(taskPath, 'utf8');
  assert.ok(brief.includes('tok_approval'));
  const nonce = /\*\*Handoff Nonce\*\*: `([a-f0-9]+)`/.exec(brief)[1];
  writeFileSync(join(outboxDir, 'RESULT.md'), 'final');
  writeFileSync(join(outboxDir, 'DONE.json'), JSON.stringify({ task_id: sessionId, turn: 1, handoff_nonce: nonce, status: 'completed' }));
  outboxEmit('DONE.json');
  await advance(2500);
  assert.deepEqual(await result, { status: 'completed', finalText: 'final' });
  const scrubbed = readFileSync(taskPath, 'utf8');
  assert.ok(!scrubbed.includes('tok_approval'));
  assert.ok(scrubbed.includes(`"_run_token": "${RUN_TOKEN_REDACTION}"`));
});

test('Gemini Desktop TASK.md steers away from popup-triggering tools without tightening workspace-exec allowedTools', async t => {
  const base = {
    taskId: 'gd_popup_1',
    runId: 'run_popup_1',
    turn: 1,
    cwd: '/tmp/project',
    nonce: 'a'.repeat(32),
    promptNonce: 'b'.repeat(16),
    runToken: 'tok_popup',
    systemPrompt: '',
    prompt: 'Run tests and fix bug',
    outboxDir: '/tmp/outbox',
    resultPath: '/tmp/outbox/RESULT.md',
    donePath: '/tmp/outbox/DONE.json',
    progressPath: '/tmp/outbox/progress.json',
    eventsPath: '/tmp/outbox/events.jsonl'
  };

  for (const permission of ['workspace-exec', 'full-access']) {
    const brief = buildTaskBrief({ ...base, permission });
    assert.match(brief, /exclusively via `@tensa-host`/);
    assert.match(brief, /bundled `Git`, `Obsidian`, `本机工具`/);
    assert.match(brief, /synchronous `run_shell` with an explicit `timeout_sec` \(e\.g\. `180`–`300`\)/);
    assert.match(brief, /Avoid `job_kill` and `mac_applescript`/);
    assert.doesNotMatch(brief, /destructiveHint: false/);
    assert.match(brief, /Respect native approvals/);
  }

  const ro = buildTaskBrief({ ...base, permission: 'read-only' });
  assert.match(ro, /`fs_read`, `fs_list`, and `fs_search`/);
  assert.match(ro, /local file and search operations exclusively via `@tensa-host`/);
  assert.doesNotMatch(ro, /destructiveHint: false/);
  assert.doesNotMatch(ro, /prefer synchronous `run_shell`/);

  const ww = buildTaskBrief({ ...base, permission: 'workspace-write' });
  assert.match(ww, /local file and search operations exclusively via `@tensa-host`/);
  assert.doesNotMatch(ww, /destructiveHint: false/);
  assert.doesNotMatch(ww, /prefer synchronous `run_shell`/);

  // B3 D4: workspace-exec issues explicit allowedTools excluding mac_* desktop tools.
  const dir = tmp(t, 'agy-g-exec-perm-');
  const issuedPayloads = [];
  let outboxDir;
  let outboxEmit;
  const ac = new AbortController();
  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(dir),
    adminClient: stubAdmin(dir, {
      async issueRun(payload) {
        issuedPayloads.push(payload);
        return { run_token: 'tok_exec_check', run_secret: 'sec_exec_check' };
      }
    }),
    driver: {
      cachedWindow: { pid: 1, windowId: 1 },
      async dispatchNewTask() { return { ok: true, submitted: true, convId: 'conv_exec', started: true, beforeIds: [] }; },
      async getSidebar() { return []; },
      async inspectConversation() { return { ok: true, parsed: {} }; },
      async stopConversation() { return { ok: true, stopped: true }; }
    },
    watchOutbox(path, cb) {
      outboxDir = path;
      outboxEmit = name => cb('change', name);
      const w = new EventEmitter();
      w.close = () => {};
      return w;
    },
    isScreenLocked: async () => false,
    thinkingReader: null
  });
  const p = backend.execute(ctxFor(dir, 'execperm', { runId: 'run_execperm', sessionId: 'sess_execperm', permission: 'workspace-exec', signal: ac.signal }));
  t.after(async () => { ac.abort(); await p.catch(() => {}); });
  await settle(10);
  assert.equal(issuedPayloads.length, 1);
  assert.ok(Array.isArray(issuedPayloads[0].allowedTools));
  assert.ok(issuedPayloads[0].allowedTools.includes('run_shell'));
  assert.ok(issuedPayloads[0].allowedTools.includes('fs_write'));
  assert.ok(!issuedPayloads[0].allowedTools.some(t => t.startsWith('mac_')));
  const taskBrief = readFileSync(join(outboxDir, '..', 'TASK.md'), 'utf8');
  const nonce = /\*\*Handoff Nonce\*\*: `([a-f0-9]+)`/.exec(taskBrief)[1];
  writeFileSync(join(outboxDir, 'RESULT.md'), 'done');
  writeFileSync(join(outboxDir, 'DONE.json'), JSON.stringify({ task_id: 'sess_execperm', turn: 1, handoff_nonce: nonce, status: 'completed' }));
  outboxEmit('DONE.json');
  assert.deepEqual(await p, { status: 'completed', finalText: 'done' });
});
