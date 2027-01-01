import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { claudeToolArgsFields, createClaudeBackend, createClaudeStreamParser, isClaudeAuthFailure } from '../src/backends/claude/index.mjs';
import { codexItemTarget, codexToolArgsFields, createCodexBackend, isCodexAuthFailure } from '../src/backends/codex/index.mjs';
import { NODE24_BIN, getDataPaths } from '../src/shared/constants.mjs';
import { ModelWindowRegistry, isSyntheticModelName } from '../src/shared/context-window.mjs';
import { redactObject, redactText, sanitizeToolArgs, TOOL_ARGS_LIMITS, truncateHeadTail } from '../src/shared/redact.mjs';

const makeTempDir = prefix => mkdtempSync(join(tmpdir(), prefix));
const jsonLen = value => JSON.stringify(value).length;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function collectStrings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach(v => collectStrings(v, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      collectStrings(v, out);
    }
  }
  return out;
}

// ---------------------------------------------------------------- F4: sanitizeToolArgs

test('F4 sanitizeToolArgs: defaults and existing redact exports keep their semantics', () => {
  assert.deepEqual({ ...TOOL_ARGS_LIMITS }, { maxStringChars: 6144, maxTotalChars: 16_384, maxDepth: 8, maxKeys: 64, maxArrayItems: 64 });
  assert.equal(redactText('Bearer abcdefghijklmnop'), 'Bearer <redacted>');
  assert.deepEqual(redactObject({ token: 'x', a: ['sk-ant-aaaaaaaaaaaaaaaaaaaa'] }), { token: '<redacted>', a: ['<redacted-api-key>'] });
  assert.equal(truncateHeadTail('abc').truncated, false);

  const small = { command: 'ls -la', nested: { n: 1, ok: true, nil: null, list: [1, 'two'] } };
  const res = sanitizeToolArgs(small);
  assert.equal(res.truncated, false);
  assert.deepEqual(res.value, small);
  assert.notEqual(res.value, small, 'returns a copy');
  assert.deepEqual(sanitizeToolArgs(undefined), { value: null, truncated: false });
  assert.deepEqual(sanitizeToolArgs('Bearer abcdefghijklmnop'), { value: 'Bearer <redacted>', truncated: false });
});

test('F4 sanitizeToolArgs: long strings keep head+tail with a compact marker', () => {
  const raw = `HEAD-${'a'.repeat(10_000)}${'b'.repeat(10_000)}-TAIL`;
  const { value, truncated } = sanitizeToolArgs({ content: raw });
  assert.equal(truncated, true);
  assert.ok(value.content.length <= 6144, `clipped length ${value.content.length}`);
  assert.ok(value.content.startsWith('HEAD-aaa'));
  assert.ok(value.content.endsWith('bbb-TAIL'));
  const m = /\n\.\.\.\[truncated (\d+) chars\]\.\.\.\n/.exec(value.content);
  assert.ok(m, 'marker present');
  assert.equal(value.content.length - m[0].length + Number(m[1]), raw.length, 'omitted count is exact');

  const custom = sanitizeToolArgs({ s: 'x'.repeat(500) }, { maxStringChars: 100 });
  assert.ok(custom.value.s.length <= 100);
  assert.equal(custom.truncated, true);
});

test('F4 sanitizeToolArgs: secrets are redacted on full strings before truncation (no partial leak)', () => {
  // The key straddles the head/tail cut; truncating first would leave a bare suffix that no longer matches
  const secretBody = 'K'.repeat(9000);
  const raw = `${'a'.repeat(8000)} sk-ant-${secretBody} ${'z'.repeat(1000)}`;
  assert.match(truncateHeadTail(raw, 6144).text, /K{8}/, 'sanity: naive truncate-first would keep a bare remnant');
  const { value, truncated } = sanitizeToolArgs({ cmd: raw });
  assert.equal(truncated, true);
  assert.ok(!/K{8}/.test(value.cmd), 'no secret remnant survives');
  assert.ok(value.cmd.includes('<redacted-api-key>'));

  const tailSecret = sanitizeToolArgs({ cmd: `${'x'.repeat(20_000)} Authorization: Bearer abcdefghijklmnopqrstuvwxyz` });
  assert.ok(tailSecret.value.cmd.endsWith('Bearer <redacted>'));
  assert.ok(!tailSecret.value.cmd.includes('abcdefghijklmnop'));

  const keyed = sanitizeToolArgs({ password: 'hunter2hunter2', apiKey: { nested: 'v' }, ok: 'password=supersecret1' });
  assert.deepEqual(keyed.value, { password: '<redacted>', apiKey: '<redacted>', ok: 'password=<redacted>' });

  // redactObject stops redacting past depth 8; sanitizeToolArgs still never emits a deep secret
  let deep = { s: 'sk-ant-deepdeepdeepdeepdeep' };
  for (let i = 0; i < 12; i++) deep = { d: deep };
  const deepRes = sanitizeToolArgs(deep);
  assert.ok(!JSON.stringify(deepRes.value).includes('sk-ant-deep'));
  assert.equal(deepRes.truncated, true);
  assert.match(JSON.stringify(deepRes.value), /\[truncated: max depth\]/);
});

test('F4 sanitizeToolArgs: circular references, shared refs and non-plain values are safe', () => {
  const root = { name: 'root', list: [] };
  root.self = root;
  root.list.push(root, { back: root });
  const res = sanitizeToolArgs(root);
  assert.equal(res.truncated, true);
  assert.deepEqual(res.value, { name: 'root', list: ['[circular]', { back: '[circular]' }], self: '[circular]' });
  assert.doesNotThrow(() => JSON.stringify(res.value));

  const shared = { v: 1 };
  const diamond = sanitizeToolArgs({ a: shared, b: shared });
  assert.deepEqual(diamond, { value: { a: { v: 1 }, b: { v: 1 } }, truncated: false });

  const throwing = { ok: 1 };
  Object.defineProperty(throwing, 'boom', { enumerable: true, get() { throw new Error('getter'); } });
  const exotic = sanitizeToolArgs({
    big: 10n, fn() {}, sym: Symbol('s'), date: new Date(0), bad: new Date(NaN), re: /x/g,
    buf: Buffer.from('secret'), map: new Map([['k', 'v']]), set: new Set([1]), err: new Error('nope'),
    nan: NaN, inf: Infinity, undef: undefined, arrUndef: [undefined], throwing
  });
  assert.deepEqual(exotic.value, {
    big: '10', fn: '[function]', sym: '[Symbol(s)]', date: '1970-01-01T00:00:00.000Z', bad: null, re: '/x/g',
    buf: '[Uint8Array byteLength=6]', map: [['k', 'v']], set: [1], err: { name: 'Error', message: 'nope' },
    nan: null, inf: null, arrUndef: [null], throwing: { ok: 1, boom: '[unreadable]' }
  });

  const proto = sanitizeToolArgs(JSON.parse('{"__proto__":{"polluted":true},"x":1}'));
  assert.deepEqual(Object.keys(proto.value), ['__proto__', 'x']);
  assert.equal(Object.getPrototypeOf(proto.value), Object.prototype);
  assert.equal({}.polluted, undefined);
});

test('F4 sanitizeToolArgs: collection caps and total serialized cap', () => {
  const wideObj = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, i]));
  const wide = sanitizeToolArgs(wideObj);
  assert.equal(wide.truncated, true);
  assert.equal(Object.keys(wide.value).length, 65);
  assert.equal(wide.value['[truncated]'], '36 more keys');

  const arr = sanitizeToolArgs({ a: Array.from({ length: 200 }, (_, i) => i) });
  assert.equal(arr.value.a.length, 65);
  assert.equal(arr.value.a.at(-1), '[... 136 more items]');

  // Many medium strings: each under maxStringChars, but together far above maxTotalChars
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f${i}`, `${i}:`.padEnd(3000, 'm')]));
  const capped = sanitizeToolArgs(many);
  assert.equal(capped.truncated, true);
  assert.ok(jsonLen(capped.value) <= 16_384, `serialized ${jsonLen(capped.value)}`);
  assert.equal(Object.keys(capped.value).length, 60, 'keys kept; strings shrunk');
  assert.ok(capped.value.f59.startsWith('59:'));

  // Nested blobs at every level
  let nested = { blob: 'n'.repeat(5000) };
  for (let i = 0; i < 6; i++) nested = { blob: 'n'.repeat(5000), items: [nested, 'q'.repeat(5000)] };
  const nestedRes = sanitizeToolArgs(nested);
  assert.equal(nestedRes.truncated, true);
  assert.ok(jsonLen(nestedRes.value) <= 16_384);

  // Escape-heavy content (JSON escaping inflates length) and long keys still respect the cap
  const escapes = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`${'K'.repeat(400)}${i}`, { ['Q'.repeat(400)]: ['\u0001'.repeat(2000)] }]));
  const escRes = sanitizeToolArgs(escapes);
  assert.equal(escRes.truncated, true);
  assert.ok(jsonLen(escRes.value) <= 16_384, `serialized ${jsonLen(escRes.value)}`);

  for (const maxTotalChars of [200, 1000, 4096]) {
    const r = sanitizeToolArgs(many, { maxTotalChars });
    assert.ok(jsonLen(r.value) <= maxTotalChars, `${maxTotalChars}: ${jsonLen(r.value)}`);
    assert.equal(r.truncated, true);
  }

  const bigArray = sanitizeToolArgs(Array.from({ length: 100_000 }, () => 'x'.repeat(100)));
  assert.ok(jsonLen(bigArray.value) <= 16_384);
  assert.equal(bigArray.truncated, true);
});

test('F4 sanitizeToolArgs: output never contains lone UTF-16 surrogates', () => {
  const emoji = '😀'.repeat(5000); // 10000 code units, pairs everywhere
  for (const limit of [64, 65, 100, 101, 6144]) {
    const { value } = sanitizeToolArgs({ e: emoji, ['😀'.repeat(300)]: 1 }, { maxStringChars: limit });
    for (const s of collectStrings(value)) assert.ok(!LONE_SURROGATE_RE.test(s), `limit ${limit}`);
    assert.ok(value.e.length <= limit);
  }
  const lone = sanitizeToolArgs({ s: `a\uD83Db\uDE00c` });
  assert.equal(lone.value.s, 'a�b�c');
  const cap = sanitizeToolArgs(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, emoji])));
  for (const s of collectStrings(cap.value)) assert.ok(!LONE_SURROGATE_RE.test(s));
  assert.ok(jsonLen(cap.value) <= 16_384);
});

test('F4 backend helpers attach argsTruncated only when trimming happened', () => {
  for (const helper of [claudeToolArgsFields, codexToolArgsFields]) {
    assert.deepEqual(helper({ command: 'ls' }), { args: { command: 'ls' } });
    assert.deepEqual(helper(undefined), { args: {} });
    const big = helper({ content: 'c'.repeat(50_000), token: 'abc' });
    assert.equal(big.argsTruncated, true);
    assert.equal(big.args.token, '<redacted>');
    assert.ok(jsonLen(big.args) <= 16_384);
  }
});

test('F4 Claude stream parser emits bounded args on every tool_call / tool_call_update site', () => {
  const events = [];
  const parser = createClaudeStreamParser({ runStartedAt: 0, now: () => 1000, onEvent: e => events.push(e) });
  const bigInput = { file_path: '/tmp/a.txt', content: `${'w'.repeat(40_000)} sk-ant-${'s'.repeat(30)}` };
  // stream_event content_block_start (with an inline input)
  parser.processMessage({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1', model: 'claude-x' } } });
  parser.processMessage({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'Write', input: bigInput } } });
  // assistant frame tool_use
  parser.processMessage({ type: 'assistant', message: { id: 'm2', model: 'claude-x', content: [{ type: 'tool_use', id: 't2', name: 'Write', input: bigInput }, { type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'ls' } }] } });
  // user tool_result -> tool_call_update
  parser.processMessage({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }, { type: 'tool_result', tool_use_id: 't3', content: 'ok' }] } });
  parser.dispose();

  const toolEvents = events.filter(e => e.type === 'tool_call' || e.type === 'tool_call_update');
  const byKey = new Map(toolEvents.map(e => [`${e.type}:${e.payload.toolId}`, e.payload]));
  for (const key of ['tool_call:t1', 'tool_call:t2', 'tool_call_update:t2']) {
    const p = byKey.get(key);
    assert.ok(p, key);
    assert.equal(p.argsTruncated, true, key);
    assert.ok(jsonLen(p.args) <= 16_384, key);
    assert.ok(p.args.content.length <= 6144, key);
    assert.ok(!p.args.content.includes('sk-ant-sss'), key);
    assert.equal(p.args.file_path, '/tmp/a.txt');
  }
  for (const key of ['tool_call:t3', 'tool_call_update:t3']) {
    const p = byKey.get(key);
    assert.deepEqual(p.args, { command: 'ls' }, key);
    assert.equal('argsTruncated' in p, false, key);
  }
});

// ---------------------------------------------------------------- F8.5: codex file_change target

test('F8.5 codexItemTarget derives file_change target from changes[0].path safely', () => {
  assert.equal(codexItemTarget({ type: 'file_change', changes: [{ path: 'src/a.mjs', kind: 'update' }, { path: 'b' }] }), 'src/a.mjs');
  assert.equal(codexItemTarget({ type: 'file_change', path: 'explicit.txt', changes: [{ path: 'x' }] }), 'explicit.txt');
  assert.equal(codexItemTarget({ type: 'file_change', changes: [] }), '');
  assert.equal(codexItemTarget({ type: 'file_change' }), '');
  assert.equal(codexItemTarget({ type: 'file_change', changes: [null] }), '');
  assert.equal(codexItemTarget({ type: 'file_change', changes: 'oops' }), '');
  assert.equal(codexItemTarget({ type: 'web_search', query: 'node test' }), 'node test');
  assert.equal(codexItemTarget({ type: 'mcp_tool_call', server: 's', tool: 't' }), '');
  assert.equal(codexItemTarget(null), '');
});

// ---------------------------------------------------------------- F8.7: auth classification (pure)

const AUTH_POSITIVE = [
  'Invalid API key · Please run /login',
  'Not logged in · Please run /login',
  'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired. Please obtain a new token or refresh your existing token."}}',
  'OAuth token revoked',
  'Please run `codex login` to authenticate.',
  'Error: invalid_grant',
  'You need to re-authenticate.',
  'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header',
  'exceeded retry limit, last status: 401 Unauthorized'
];
const AUTH_NEGATIVE = [
  'Claude AI usage limit reached|1767225600',
  'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}',
  'exceeded retry limit, last status: 429 Too Many Requests',
  'You\'ve hit your usage limit. Upgrade to Pro or try again later.',
  'Quota exceeded. Check your plan and billing details.',
  'insufficient_quota: You exceeded your current quota',
  'Credit balance is too low',
  'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
  'billing_error: payment required',
  // Mixed auth wording + quota wording stays failed (precision over recall)
  'Invalid API key or rate limit exceeded',
  'Not logged in? You may have hit the 5-hour limit reached for your plan',
  // Generic failures
  'Claude exited with 1',
  'Error: ENOENT: no such file or directory',
  'gh: You are not logged into any GitHub hosts', // "logged into" is not "logged in"
  'HTTP 403 Forbidden',
  ''
];

test('F8.7 auth classifier: unambiguous login failures match for Claude and Codex', () => {
  for (const text of AUTH_POSITIVE) {
    assert.equal(isClaudeAuthFailure([text]), true, `claude: ${text}`);
    assert.equal(isCodexAuthFailure([text]), true, `codex: ${text}`);
  }
  assert.equal(isCodexAuthFailure(['Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.']), true);
  assert.equal(isCodexAuthFailure(['refresh_token_reused']), true);
});

test('F8.7 auth classifier: quota / rate-limit / 429 / overloaded / billing never classify as auth', () => {
  for (const text of AUTH_NEGATIVE) {
    assert.equal(isClaudeAuthFailure([text]), false, `claude: ${text}`);
    assert.equal(isCodexAuthFailure([text]), false, `codex: ${text}`);
  }
  // A structured auth frame cannot override a quota/rate-limit message either
  assert.equal(isClaudeAuthFailure(['Claude AI usage limit reached|1'], { authErrorFrame: true }), false);
  assert.equal(isClaudeAuthFailure(['Some opaque failure'], { authErrorFrame: true }), true);
  // Negative signal anywhere in the combined sources wins
  assert.equal(isCodexAuthFailure(['401 Unauthorized', '', 'rate limit exceeded']), false);
});

// ---------------------------------------------------------------- CLI fixtures (Claude + Codex end-to-end)

function writeCliFixture(dir) {
  const bin = join(dir, 'cli-fixture');
  const argvFile = join(dir, 'argv.json');
  const scenarioFile = join(dir, 'scenario.json');
  writeFileSync(bin, `#!${NODE24_BIN}
const { readFileSync, writeFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const argv = process.argv.slice(2);
writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(argv));
if (argv.includes('--input-format')) {
  const settings = JSON.parse(readFileSync(argv[argv.indexOf('--settings') + 1], 'utf8'));
  execFileSync('/bin/sh', ['-c', settings.hooks.SessionStart[0].hooks[0].command], { input: '{}' });
}
process.stdin.resume();
process.stdin.on('end', () => {
  const sc = JSON.parse(readFileSync(${JSON.stringify(scenarioFile)}, 'utf8'));
  if (sc.stderr) process.stderr.write(sc.stderr);
  process.stdout.write(sc.lines.map(l => JSON.stringify(l)).join('\\n') + '\\n', () => process.exit(sc.exit || 0));
});
`, { mode: 0o700 });
  return { bin, argvFile, scenarioFile };
}

async function withCliFixture(fn) {
  const dir = makeTempDir('agy-batch-f-cli-');
  const fixture = writeCliFixture(dir);
  const paths = getDataPaths(join(dir, 'data'));
  const workspace = join(dir, 'workspace');
  mkdirSync(workspace);
  const claude = createClaudeBackend({ paths, claudeBin: fixture.bin });
  const codex = createCodexBackend({ codexBin: fixture.bin });
  let count = 0;
  const run = async (adapter, scenario, extras = {}) => {
    writeFileSync(fixture.scenarioFile, JSON.stringify(scenario));
    const events = [];
    const result = await adapter.execute({
      runId: `batchf_${++count}`, sessionId: 'session', cwd: workspace, effectiveCwd: workspace,
      prompt: 'fixture only', permission: 'read-only', allowWebSearch: false, model: '',
      registerAbortHandler() {}, async onProcessLaunched() {}, async onBackendSessionId() {},
      onStatusLine() {}, onEvent: e => events.push(e), async onUsage() {}, modelWindows: { resolve: () => ({}) },
      ...extras
    });
    return { result, events, argv: JSON.parse(readFileSync(fixture.argvFile, 'utf8')) };
  };
  try {
    await fn({ claude, codex, run });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('F4 + F8.5 Codex adapter: every tool_call / tool_call_update carries bounded args and file_change target', () =>
  withCliFixture(async ({ codex, run }) => {
    const longCmd = `echo ${'x'.repeat(20_000)} --password=abcdefghijk`;
    const bigArgs = { query: 'q', blob: 'b'.repeat(30_000), apiKey: 'zzzzzzzz' };
    const { result, events } = await run(codex, {
      lines: [
        { type: 'thread.started', thread_id: 'th_1' },
        { type: 'item.started', item: { id: 'c1', type: 'command_execution', command: longCmd } },
        { type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: longCmd, aggregated_output: 'ok', exit_code: 0 } },
        { type: 'item.started', item: { id: 'c2', type: 'command_execution', command: 'ls' } },
        { type: 'item.completed', item: { id: 'c2', type: 'command_execution', command: 'ls', aggregated_output: 'ok', exit_code: 0 } },
        { type: 'item.started', item: { id: 'm1', type: 'mcp_tool_call', server: 's', tool: 't', arguments: bigArgs } },
        { type: 'item.completed', item: { id: 'm1', type: 'mcp_tool_call', server: 's', tool: 't', arguments: bigArgs, result: 'done' } },
        { type: 'item.started', item: { id: 'f1', type: 'file_change', changes: [{ path: 'src/changed.mjs', kind: 'update' }] } },
        { type: 'item.completed', item: { id: 'f1', type: 'file_change', changes: [{ path: 'src/changed.mjs', kind: 'update' }], status: 'completed' } },
        { type: 'item.started', item: { id: 'f2', type: 'file_change', changes: [] } },
        { type: 'item.completed', item: { id: 'f2', type: 'file_change', status: 'completed' } },
        { type: 'item.completed', item: { id: 'a1', type: 'agent_message', text: 'done' } },
        { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }
      ]
    });
    assert.equal(result.status, 'completed');
    const tool = new Map(events.filter(e => e.type === 'tool_call' || e.type === 'tool_call_update').map(e => [`${e.type}:${e.payload.toolId}`, e.payload]));
    assert.equal(tool.size, 10);
    for (const [key, p] of tool) {
      assert.ok('args' in p, key);
      assert.ok(jsonLen(p.args) <= 16_384, key);
    }
    for (const key of ['tool_call:c1', 'tool_call_update:c1']) {
      const p = tool.get(key);
      assert.equal(p.argsTruncated, true, key);
      assert.ok(p.args.command.length <= 6144);
      assert.ok(p.args.command.endsWith('--password=<redacted>'), key);
      assert.ok(p.target.length <= 120);
    }
    for (const key of ['tool_call:m1', 'tool_call_update:m1']) {
      const p = tool.get(key);
      assert.equal(p.argsTruncated, true, key);
      assert.equal(p.args.apiKey, '<redacted>');
      assert.ok(p.args.blob.length <= 6144);
    }
    for (const key of ['tool_call:c2', 'tool_call_update:c2', 'tool_call:f1', 'tool_call_update:f1']) {
      assert.equal('argsTruncated' in tool.get(key), false, key);
    }
    assert.deepEqual(tool.get('tool_call:c2').args, { command: 'ls' });
    assert.equal(tool.get('tool_call:f1').target, 'src/changed.mjs');
    assert.equal(tool.get('tool_call_update:f1').target, 'src/changed.mjs');
    assert.equal(tool.get('tool_call:f2').target, '');
    assert.equal(tool.get('tool_call_update:f2').target, '');
  }));

test('F8.7 Claude adapter: auth failures -> auth_required, quota/rate-limit stay failed', () =>
  withCliFixture(async ({ claude, run }) => {
    const authRes = await run(claude, {
      exit: 1,
      lines: [{ type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login' }]
    });
    assert.deepEqual(authRes.result, {
      status: 'auth_required', finalText: 'Invalid API key · Please run /login', errorCode: 'claude-auth-required', errorMessage: 'Invalid API key · Please run /login'
    });

    const stderrAuth = await run(claude, { exit: 1, stderr: 'Error: OAuth token has expired\n', lines: [] });
    assert.equal(stderrAuth.result.status, 'auth_required');
    assert.equal(stderrAuth.result.errorCode, 'claude-auth-required');

    const frameAuth = await run(claude, {
      exit: 1,
      lines: [
        { type: 'assistant', error: 'authentication_failed', message: { id: 'm1', content: [{ type: 'text', text: 'Something went wrong' }] } },
        { type: 'result', subtype: 'success', is_error: true, result: 'Something went wrong' }
      ]
    });
    assert.equal(frameAuth.result.status, 'auth_required');

    for (const [msg, expectedCode] of [
      ['Claude AI usage limit reached|1767225600', 'quota-exceeded'],
      ['API Error: 429 rate_limit_error', 'quota-exceeded'],
      ['Credit balance is too low', 'quota-exceeded'],
      ['API Error: 529 overloaded_error', 'claude-exit-error']
    ]) {
      const { result } = await run(claude, { exit: 1, lines: [{ type: 'result', subtype: 'success', is_error: true, result: msg }] });
      assert.equal(result.status, 'failed', msg);
      assert.equal(result.errorCode, expectedCode, msg);
      assert.equal(result.errorMessage, msg);
    }

    // Model prose on a successful run never triggers auth classification
    const ok = await run(claude, { lines: [{ type: 'result', subtype: 'success', is_error: false, result: 'The user is not logged in; please run /login.' }] });
    assert.equal(ok.result.status, 'completed');
    // Non-zero exit after a successful result frame: model prose is ignored for classification
    const exitAfterSuccess = await run(claude, { exit: 2, lines: [{ type: 'result', subtype: 'success', is_error: false, result: 'Please run /login to continue the demo' }] });
    assert.equal(exitAfterSuccess.result.status, 'failed');
    assert.equal(exitAfterSuccess.result.errorCode, 'claude-exit-error');
  }));

test('F8.7 Codex adapter: auth failures -> auth_required, quota/rate-limit stay failed', () =>
  withCliFixture(async ({ codex, run }) => {
    const authRes = await run(codex, {
      lines: [
        { type: 'thread.started', thread_id: 'th_auth' },
        { type: 'error', message: 'unexpected status 401 Unauthorized: Missing bearer authentication' },
        { type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized: Missing bearer authentication' } }
      ]
    });
    assert.deepEqual(authRes.result, {
      status: 'auth_required', finalText: '', errorCode: 'codex-auth-required',
      errorMessage: 'Codex 认证失败，请运行 codex login 重新登录。'
    });

    const stderrAuth = await run(codex, { exit: 1, stderr: 'Error: Not logged in. Please run `codex login`.\n', lines: [] });
    assert.equal(stderrAuth.result.status, 'auth_required');
    assert.equal(stderrAuth.result.errorCode, 'codex-auth-required');

    for (const msg of [
      'exceeded retry limit, last status: 429 Too Many Requests',
      "You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing) or try again later.",
      'Quota exceeded. Check your plan and billing details.'
    ]) {
      const { result } = await run(codex, { lines: [{ type: 'turn.failed', error: { message: msg } }] });
      assert.equal(result.status, 'failed', msg);
      assert.equal(result.errorCode, 'quota-exceeded', msg);
    }
    const plainExit = await run(codex, { exit: 3, stderr: 'boom', lines: [] });
    assert.equal(plainExit.result.status, 'failed');
    assert.equal(plainExit.result.errorCode, 'codex-exit-error');
  }));

test('F3 adapters honor boolean allowWebSearch identically on initial run, resume and fork', () =>
  withCliFixture(async ({ claude, codex, run }) => {
    const ok = { lines: [{ type: 'result', subtype: 'success', is_error: false, result: 'done' }] };
    const codexOk = { lines: [{ type: 'item.completed', item: { id: 'a', type: 'agent_message', text: 'done' } }] };
    const modes = [
      {},
      { isResume: true, backendSessionId: '11111111-1111-4111-8111-111111111111' },
      { isFork: true, forkFromBackendSessionId: '22222222-2222-4222-8222-222222222222' }
    ];
    for (const mode of modes) {
      for (const allowWebSearch of [true, false]) {
        const c = await run(claude, ok, { ...mode, allowWebSearch });
        assert.equal(c.argv[c.argv.indexOf('--tools') + 1], allowWebSearch ? 'Read,Glob,Grep,WebSearch,WebFetch' : 'Read,Glob,Grep');
        assert.equal(c.argv.includes('--allowedTools'), allowWebSearch);
        const x = await run(codex, codexOk, { ...mode, allowWebSearch });
        assert.ok(x.argv.includes(allowWebSearch ? 'web_search="live"' : 'web_search="disabled"'));
        const sub = mode.isFork ? 'fork' : mode.isResume ? 'resume' : '-';
        assert.ok(x.argv.indexOf(allowWebSearch ? 'web_search="live"' : 'web_search="disabled"') < x.argv.indexOf(sub));
      }
      // Truthy non-boolean is never treated as true
      const c = await run(claude, ok, { ...mode, allowWebSearch: 'true' });
      assert.equal(c.argv[c.argv.indexOf('--tools') + 1], 'Read,Glob,Grep');
      const x = await run(codex, codexOk, { ...mode, allowWebSearch: 1 });
      assert.ok(x.argv.includes('web_search="disabled"'));
    }
  }));

// ---------------------------------------------------------------- F8.8: synthetic model names

test('F8.8 isSyntheticModelName matches bracketed placeholders only', () => {
  for (const name of ['<synthetic>', '  <synthetic>  ', '<x\ny>', '<>']) assert.equal(isSyntheticModelName(name), true, name);
  for (const name of ['claude-opus-5', 'gpt-5<x>', '<partial', '', null, undefined, 42]) assert.equal(isSyntheticModelName(name), false, String(name));
});

test('F8.8 ModelWindowRegistry ignores synthetic names and strips legacy keys on load', () => {
  const dir = makeTempDir('agy-batch-f-mw-');
  try {
    const file = join(dir, 'model-windows.json');
    writeFileSync(file, JSON.stringify({
      '<synthetic>': { contextWindow: 123, observedAt: 'x' },
      ' <other> ': { contextWindow: 456, observedAt: 'x' },
      'claude-opus-5': { contextWindow: 1_000_000, observedAt: 'x' }
    }));
    const reg = new ModelWindowRegistry(file);
    assert.deepEqual(Object.keys(reg.observed), ['claude-opus-5']);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8'))), ['claude-opus-5'], 'cleaned file persisted');
    assert.deepEqual(readdirSync(dir), ['model-windows.json'], 'no tmp leftovers');

    reg.recordObserved('<synthetic>', 999);
    reg.recordObserved('  <synthetic>', 999);
    const res = reg.resolve('codex', '<synthetic>', { runtimeWindow: 777 });
    assert.equal(res.contextWindow, 777, 'runtime window still reported');
    assert.equal('<synthetic>' in reg.observed, false);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8'))), ['claude-opus-5']);

    reg.recordObserved('gpt-5', 400_000);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8'))).sort(), ['claude-opus-5', 'gpt-5']);

    // Clean file: load does not rewrite it
    const before = readFileSync(file, 'utf8');
    new ModelWindowRegistry(file);
    assert.equal(readFileSync(file, 'utf8'), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F8.8 ModelWindowRegistry load tolerates a read-only directory while stripping synthetic keys', () => {
  const dir = makeTempDir('agy-batch-f-mw-ro-');
  const roDir = join(dir, 'ro');
  mkdirSync(roDir);
  const file = join(roDir, 'model-windows.json');
  writeFileSync(file, JSON.stringify({ '<synthetic>': { contextWindow: 1 }, 'gpt-5': { contextWindow: 400_000 } }));
  chmodSync(roDir, 0o500);
  try {
    let reg;
    assert.doesNotThrow(() => { reg = new ModelWindowRegistry(file); });
    assert.deepEqual(Object.keys(reg.observed), ['gpt-5']);
    assert.equal(reg.resolve('codex', 'gpt-5').contextWindow, 400_000);
    assert.deepEqual(readdirSync(roDir), ['model-windows.json']);
    assert.ok(existsSync(file));
  } finally {
    chmodSync(roDir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('short head-tail budgets never duplicate content or report a negative omitted count', () => {
  const input = 'x'.repeat(401);
  for (const max of [400, 100, 64, 10, 1, 0]) {
    const cut = truncateHeadTail(input, max);
    assert.ok(cut.truncated && cut.omittedChars > 0);
    assert.ok(cut.text.length <= max);
    assert.equal(cut.text.split('x').length - 1 + cut.omittedChars, input.length);
  }
});
