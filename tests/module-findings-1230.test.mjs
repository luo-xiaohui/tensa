// Regressions for the defects found by the module-by-module review of 2026-12-30.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { checkProtectedPath } from '../src/backends/claude/guard-policy.mjs';
import { formatUninstallResult } from '../src/cli/format.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { captureSharedWorkspaceState, diffSharedWorkspaceStates } from '../src/core/handoff-workspace-scan.mjs';
import { createHostNativeSubagents } from '../src/core/host-native-subagents.mjs';
import { prepareRun } from '../src/core/orchestrator-start.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { AccountQuotaSync, QuotaGuard } from '../src/core/quota-guard.mjs';
import { resolveRequestIdentity } from '../src/core/request-identity.mjs';
import { watchIdle } from '../src/core/service-life.mjs';
import { UpdateCheckService } from '../src/core/update-check-service.mjs';
import { DbClient } from '../src/db/client.mjs';
import { classifyCommandDisplay } from '../src/shared/command-classifier.mjs';
import { classifyNetworkError, NetworkError } from '../src/shared/network-error.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';
import { redactText } from '../src/shared/redact.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { readMdList } from '../src/ui/native/shared.mjs';

function temp(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'findings-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const plain = { env: { NO_COLOR: '1', TENSA_LANG: 'zh-CN' }, isTTY: false };

test('uninstalling what is not installed says so', () => {
  assert.match(formatUninstallResult({ installed: false, changes: [] }, plain), /未安装/);
  assert.match(formatUninstallResult({ installed: false, changes: ['/bin/tensa'] }, plain), /已卸载完成/);
});

test('a newer database is reported once by its own code and never retried', async t => {
  const dbPath = join(temp(t), 'state.db');
  const sql = new DatabaseSync(dbPath);
  sql.exec('PRAGMA user_version = 9999');
  sql.close();
  const db = new DbClient({ dbPath, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  t.after(() => db.close());
  await assert.rejects(db.start(), { code: 'schema-version-too-new' });
  assert.equal(db.restart, null);
});

test('an acknowledged wakeup is not overwritten by the delivery that ends later', async t => {
  const db = new DbClient({ dbPath: join(temp(t), 'state.db'), workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  t.after(() => db.close());
  await db.start();
  const row = { batchId: 'b', generation: 1, runIds: ['r'], runIdsKey: 'r', mode: 'all', ownerConversationId: 'c' };
  for (const state of ['sending', 'acked']) assert.equal((await db.call('upsertWakeBatch', { ...row, state })).ok, true);
  for (const state of ['delivered', 'unknown', 'failed']) assert.equal((await db.call('upsertWakeBatch', { ...row, state })).ok, false, state);
  assert.equal((await db.call('listWakeBatches', { states: ['acked'] })).length, 1);
  assert.equal((await db.call('upsertWakeBatch', { ...row, generation: 2, state: 'armed' })).ok, true);
});

test('a credential late on a long line stays hidden while it streams', () => {
  for (const head of ['Cookie: theme=dark; ', 'curl -sS https://example.com/api ']) {
    const bus = new EventBus(null);
    let text = 'before\n' + head;
    const emit = () => bus.emit('r', { itemId: 'm', type: 'text_delta', status: 'running', payload: { text } }).payload.text;
    for (let i = 0; i < 60; i++) { text += `item${i}=value-${i} --header x${i} `; emit(); }
    text += head.startsWith('curl') ? '-u admin-hunter2hunter2' : 'zz=hunter2hunter2';
    assert.doesNotMatch(emit(), /hunter2/, head);
    text += '\nafter';
    assert.equal(emit(), redactText(text));
  }
});

test('very long lines are hidden to the end and streamed in linear time', () => {
  const stream = (head, piece, tail) => {
    const bus = new EventBus(null);
    let text = head, out;
    const started = process.cpuUsage().user;
    const emit = () => { out = bus.emit('r', { itemId: 'm', type: 'text_delta', status: 'running', payload: { text } }).payload.text; };
    for (let i = 0; i < 700; i++) { text += piece; emit(); }
    text += tail; emit();
    return { out, text, ms: (process.cpuUsage().user - started) / 1000 };
  };
  const piece = 'k1=v1; k2=v2; k3=v3; '.repeat(5);
  const cookie = stream('Cookie: ', piece, 'zz=hunter2hunter2; more=1');
  assert.ok(cookie.text.length > 65_536);
  assert.doesNotMatch(cookie.out, /hunter2/);
  const command = stream('curl https://example.com ', '--header x '.repeat(10), ' -u admin-hunter2hunter2');
  assert.doesNotMatch(command.out, /hunter2/);
  const prose = stream('HTTP is a protocol. ', 'plain words here '.repeat(7), ' end');
  assert.equal(prose.out, prose.text);
  assert.ok(prose.ms < 1500, `${prose.ms} ms`);
  const bus = new EventBus(null);
  const next = `${'Cookie: ' + 'a=b; '.repeat(6000)}\nvisible words`;
  bus.emit('r', { itemId: 'm', type: 'text_delta', status: 'running', payload: { text: next.slice(0, 25_000) } });
  assert.match(bus.emit('r', { itemId: 'm', type: 'text_delta', status: 'running', payload: { text: next } }).payload.text, /\nvisible words$/);
});

test('every split point of a command line keeps its credentials hidden', () => {
  for (let pad = 0; pad < 40; pad++) {
    const bus = new EventBus(null);
    let text = 'x '.repeat(400 + pad) + '\ncurl ';
    const emit = () => bus.emit('r', { itemId: 'm', type: 'text_delta', status: 'running', payload: { text } }).payload.text;
    emit();
    text += 'y '.repeat(330); emit();
    text += '-u admin-hunter2hunter2';
    assert.doesNotMatch(emit(), /hunter2/, String(pad));
  }
});

test('random chunks never show more than redacting the whole text, and end the same', () => {
  let seed = 7;
  const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const secret = 'hunter2 long secret with spaces '.repeat(3).trim();
  const lines = [() => `curl -u "admin:${secret}" https://example.com/x`, () => `curl https://a.b/${'p'.repeat(rnd(400))} -u 'u:${secret}'`,
    () => `Cookie: a=${'v'.repeat(rnd(300))}; b=hunter2hunter2`, () => 'plain words don\'t matter '.repeat(rnd(20)),
    () => `curl -u 'admin:a;b&c|${secret}' https://example.com`, () => `curl -u "admin:${'hunter2 x;'.repeat(rnd(120))}" https://example.com`,
    () => `HTTP it's "quoted" and `.repeat(1 + rnd(30)), () => 'git log | curl -u a:b https://a.b && wget -q x', () => 'curl x \\ -u a\\ hunter2 y',
    () => 'About cookie: a header. '.repeat(rnd(20)), () => 'curl https://a.b ; git push -u origin main '.repeat(1 + rnd(9))];
  for (let round = 0; round < 60; round++) {
    const eol = round % 2 ? '\n' : '\r\n';
    const text = Array.from({ length: 30 }, () => lines[rnd(lines.length)]()).join(eol) + eol + 'the end';
    const bus = new EventBus(null);
    let out = '';
    for (let at = 0; at < text.length;) {
      at = Math.min(text.length, at + 1 + rnd(400));
      // The very last value may still be incomplete.
      out = bus.emit('r', { itemId: 'm', type: 'text_delta', status: 'running', payload: { text: text.slice(0, at) } }).payload.text;
    }
    assert.equal(out, redactText(text), `round ${round}`);
  }
});

test('a password of any length stays hidden, and quotes in prose cost no time', () => {
  const bus = new EventBus(null);
  const emit = text => bus.emit('r', { itemId: 'm', type: 'text_delta', status: 'running', payload: { text } }).payload.text;
  let text = 'curl -u "admin:';
  for (let i = 0; i < 80; i++) { text += 'hunter2 and; more '.repeat(20); assert.doesNotMatch(emit(text), /hunter2/); }
  assert.ok(text.length > 20_000);
  text = "HTTP it's ";
  const started = process.cpuUsage().user;
  for (let i = 0; i < 300; i++) { text += '"a" "b" "c" '.repeat(15); emit(text); }
  assert.ok((process.cpuUsage().user - started) / 1000 < 1500);
});

test('text behind a very long cookie header or a mention of one stays visible', () => {
  const long = 'Cookie: ' + 'a=b; '.repeat(2000);
  assert.match(redactText(long + '\r\nafter'), /^Cookie: <redacted>\r\nafter$/);
  for (const head of ['About cookie: a header. ', 'curl -H "Cookie: a=b" ']) {
    const bus = new EventBus(null);
    let text = head, out;
    for (let i = 0; i < 300; i++) { text += 'plain words here '.repeat(8); out = bus.emit('r', { itemId: 'm', type: 'text_delta', status: 'running', payload: { text } }).payload.text; }
    assert.equal(out, redactText(text));
  }
});

test('waiting for one run does not sit out the timer when a flush is just ending', async () => {
  const gate = Promise.withResolvers();
  let writes = 0;
  const bus = new EventBus({ async call() { if (++writes === 1) await gate.promise; return { ok: true }; } });
  bus.emit('other', { itemId: 'a', type: 'text_delta', status: 'running', payload: { text: 'x' } });
  void bus.flush({ drainAll: false });
  bus.emit('mine', { itemId: 'b', type: 'text_delta', status: 'running', payload: { text: 'y' } });
  const started = Date.now();
  const done = bus.flushThrough(['mine'], { strict: true });
  gate.resolve();
  await done;
  assert.ok(Date.now() - started < 500, `took ${Date.now() - started} ms`);
});

test('an idle service that is handing over to a new version is not stopped as well', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 });
  let stops = 0;
  const d = { isOwner: true, orchestrator: { backends: {} }, udsSockets: new Set(), sseClients: new Set(), lastActivity: 0,
    wakeupManager: { batches: new Map() }, db: { call: async () => 0 }, stop: async () => { stops++; }, draining: true };
  watchIdle(d, 1000);
  const tick = async () => { t.mock.timers.tick(5000); for (let i = 0; i < 5; i++) await new Promise(done => setImmediate(done)); };
  await tick(); await tick();
  assert.equal(stops, 0);
  d.draining = false;
  await tick(); await tick();
  assert.ok(stops > 0);
});

test('a quota read under an unreadable sign-in is not filed under the account from before', async () => {
  const fpA = 'a'.repeat(16);
  let reading = { state: 'known', mode: 'chatgpt', fp: fpA, saltId: 's' };
  const guard = new QuotaGuard({ accountBackends: ['codex'] });
  const sync = new AccountQuotaSync({ guard, backend: 'codex', readAccount: () => reading, isEnabled: () => true, isBusy: () => false,
    probeLimits: async () => ({ ok: true, mode: 'chatgpt', rateLimits: { primary: { usedPercent: 77, windowDurationMins: 300, resetsAt: 4_000_000_000 } } }) });
  sync.check({ force: true });
  assert.equal(guard.currentAccountFp('codex'), fpA);
  await sync.inflight;
  guard.rateLimits.clear();
  reading = { state: 'unknown', mode: 'unknown', reason: 'keyring' };
  sync.check({ force: true });
  await sync.requestProbe({ manual: true, force: true });
  assert.equal(guard.rateLimits.get('codex'), undefined);
  sync.dispose?.();
});

test('one key names one request, whether or not the one-time claim is still there', async t => {
  let claim = { verified: true, conversationId: 'conv' };
  const session = { sessionId: 's', conversationId: '', ownerKey: '', hostKind: 'antigravity', cwd: temp(t) };
  const orch = { db: { call: async () => session }, wakeupManager: { resolveVerifiedOwner: () => claim } };
  const params = { sessionId: 's', prompt: 'x', idempotencyKey: 'k' };
  const first = await resolveRequestIdentity(orch, 'run', params);
  claim = { verified: false, conversationId: '' };
  assert.equal((await resolveRequestIdentity(orch, 'run', params)).idempotencyKey, first.idempotencyKey);
});

test('a workspace that became a repository is not compared file by file, and links make a scan partial', async t => {
  const root = temp(t);
  writeFileSync(join(root, 'a.txt'), 'same');
  const before = await captureSharedWorkspaceState(root);
  assert.equal(before.coverage, 'complete');
  execFileSync('git', ['init', '-q'], { cwd: root });
  const diff = diffSharedWorkspaceStates(before, await captureSharedWorkspaceState(root));
  assert.deepEqual([diff.coverage, diff.changes], ['partial', []]);
  const linked = temp(t);
  symlinkSync('/etc/hosts', join(linked, 'link'));
  assert.equal((await captureSharedWorkspaceState(linked)).coverage, 'partial');
});

test('a task that needs its own worktree does not fall back to a backend without worktrees', t => {
  const settings = createDefaultSettings();
  settings.global.defaultBackend = 'codex';
  for (const key of Object.keys(settings.platforms)) settings.platforms[key].enabled = true;
  const up = { available: true }, down = { available: false };
  const orch = { backends: { claude: {}, codex: {}, 'gemini-desktop': {}, agy: {} }, quotaGuard: { getActive: () => null },
    probeCache: { ts: Date.now(), value: { claude: down, codex: down, 'gemini-desktop': up, agy: up } }, paths: {} };
  const chosen = worktree => {
    const warned = [];
    orch.logger = { warn: (_, data) => warned.push(data.to) };
    try { prepareRun(orch, { params: { cwd: temp(t), prompt: 'x', worktree }, settings }); } catch {}
    return warned[0];
  };
  assert.equal(chosen(false), 'gemini-desktop');
  assert.equal(chosen(true), 'agy');
});

test('a manifest that is not JSON is called invalid, not a network failure', async t => {
  const service = new UpdateCheckService({ repo: 'a/b', cachePath: join(temp(t), 'cache.json'),
    fetchImpl: async () => new Response('<html>portal</html>', { status: 200 }) });
  const result = await service.check({ manual: true });
  assert.equal(result.errorCode, 'invalid-manifest');
});

test('adding context to a network error keeps the wording written for it', () => {
  const err = new NetworkError({ code: 'proxy-invalid', stage: 'proxy-discovery', summary: '自己的说明', hint: '自己的建议' });
  const merged = classifyNetworkError(err, { resource: 'manifest' });
  assert.deepEqual([merged.resource, merged.summary, merged.hint], ['manifest', '自己的说明', '自己的建议']);
  const plainErr = classifyNetworkError(new NetworkError({ code: 'dns-failed' }), { targetHost: 'example.com' });
  assert.match(plainErr.summary, /example\.com/);
});

test('repository settings of submodules and worktrees are protected as well', t => {
  const root = temp(t);
  const policy = { effectiveCwd: root, permission: 'read-only', denyFirstSourceFiles: [{ root, patterns: ['.git/config', '.git/**/config'] }] };
  for (const path of ['.git/config', '.git/modules/sub/config', '.git/modules/a/b/config', '.git/worktrees/w/config'])
    assert.equal(checkProtectedPath(join(root, path), policy).blocked, true, path);
  for (const path of ['src/config', '.git/modules/sub/HEAD']) assert.equal(checkProtectedPath(join(root, path), policy).blocked, false, path);
});

test('a quoted cookie value is hidden together with what follows it', () => {
  const out = redactText('Cookie: sid="hunter2secret"; b=hunter2other');
  assert.doesNotMatch(out, /hunter2/);
  assert.doesNotMatch(redactText('Cookie: sid="hunter2secret'), /hunter2/, 'the closing quote has not arrived yet');
  assert.match(redactText(`curl -H "Cookie: a=hunter2secret" https://example.com/x`), /" https:\/\/example\.com\/x$/);
});

test('removed or damaged settings are written again from memory', t => {
  const file = join(temp(t), 'settings.json');
  const store = new SettingsStore(file);
  store.update({ global: { defaultBackend: 'claude' } }, store.get().version);
  for (const damage of [() => rmSync(file), () => writeFileSync(file, '{"version":')]) {
    store.tamperedAlert = null;
    damage();
    assert.equal(store.checkDiskIntegrity(), false);
    assert.ok(store.tamperedAlert);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).global.defaultBackend, 'claude');
    assert.equal(store.checkDiskIntegrity(), true);
  }
});

test('escaped quotes inside a wrapped command are read as the shell reads them', () => {
  for (const command of ['zsh -lc "rg \\"a|b\\" ."', 'rg "\\\\" .'])
    assert.equal(classifyCommandDisplay({ command, exitCode: 1 }).displayState, 'neutral', command);
  assert.equal(classifyCommandDisplay({ command: 'rg x | head', exitCode: 1 }).displayState, 'error');
});

test('git aimed elsewhere is not blamed on the current directory, and a sandbox refusal is named', t => {
  const cwd = temp(t);
  const show = (command, stderr) => classifyCommandDisplay({ command, exitCode: 128, stderr, cwd }).displayCategory;
  assert.equal(show('git -C /repo log', 'fatal: bad revision'), 'error');
  assert.equal(show('git clone https://example.com/x', 'fatal: could not read Username'), 'error');
  assert.equal(show('git status', "fatal: Unable to create '/r/.git/index.lock': Operation not permitted"), 'sandbox-blocked');
  assert.equal(show('git status', 'fatal: something'), 'not-git-repo');
});

test('a finished run is no longer counted as running before the next snapshot', t => {
  const store = createRpcStore({ actionNonce: 'n', transport() {} });
  t.after(() => store.dispose());
  for (const [status, expected] of [['completed', 'idle'], ['failed', 'failed'], ['interrupted', 'interrupted']]) {
    const runId = 'r-' + status;
    store.handlePush({ kind: 'snapshot', sessions: [{ sessionId: 's', latestRunId: runId, latestRunStatus: 'running', status: 'running', hasActiveRun: true }] });
    store.handlePush({ kind: 'run_status', runId, sessionId: 's', status });
    const [row] = store.state.sessions;
    assert.deepEqual([row.status, row.hasActiveRun, store.state.activeRuns || 0], [expected, false, 0]);
    // A snapshot taken before the end arrives after it.
    store.handlePush({ kind: 'snapshot', activeRuns: 2, sessions: [{ sessionId: 's', latestRunId: runId, latestRunStatus: 'running', status: 'running', hasActiveRun: true }] });
    assert.equal(store.state.activeRuns, 1);
    store.handlePush({ kind: 'snapshot', activeRuns: 0, sessions: [] });
    store.handlePush({ kind: 'snapshot', activeRuns: 1, sessions: [{ sessionId: 's', latestRunId: runId, latestRunStatus: 'running', status: 'running', hasActiveRun: true }] });
    assert.deepEqual([store.state.sessions[0].status, store.state.sessions[0].hasActiveRun], [expected, false]);
  }
});

test('the timer that stands in for a paused animation frame cancels that frame', async t => {
  const saved = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame];
  t.after(() => { [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = saved; });
  let asked = 0;
  const cancelled = [];
  globalThis.requestAnimationFrame = () => ++asked;
  globalThis.cancelAnimationFrame = id => cancelled.push(id);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = createRpcStore({ actionNonce: 'n', transport() {} });
  t.after(() => store.dispose());
  store.handlePush({ kind: 'snapshot', sessions: [{ sessionId: 's', latestRunId: 'r', latestRunStatus: 'running', status: 'running' }] });
  const before = asked;
  store.handlePush({ kind: 'event', runId: 'r', sessionId: 's', event: { seq: 1, updatedSeq: 1, itemId: 'm', type: 'text_delta', payload: { text: 'x' } } });
  assert.ok(asked >= before && asked > 0);
  t.mock.timers.tick(1000);
  assert.ok(cancelled.includes(asked), `asked ${asked}, cancelled ${cancelled}`);
});

test('text that changed before it failed does not reset the failure or lock out the earlier text', () => {
  class Component { constructor(props) { this.props = props; } }
  const { ErrorBoundary } = createUiKit({ React: { Component, createElement() {}, useState() {}, useRef() {}, useEffect() {} } });
  const step = (state, text) => ({ ...state, ...ErrorBoundary.getDerivedStateFromProps({ text }, state) });
  let state = step(new ErrorBoundary({ text: 'A' }).state, 'B');
  state = { ...state, ...ErrorBoundary.getDerivedStateFromError() };
  assert.equal(step(state, 'B').failed, true);
  assert.equal(step(state, 'A').failed, false);
});

test('inline code in three backticks does not open a code block', () => {
  assert.deepEqual(readMdList(['- ```foo``` text', '- second'], 0).items.length, 2);
  assert.equal(readMdList(['- ```js', '  - code', '  ```', '- second'], 0).items.length, 2);
});

test('clearing one conversation looks at the host that was named', t => {
  const root = temp(t);
  const native = createHostNativeSubagents({ paths: { stateDir: root }, homeDir: root });
  native.reportAntigravity('conv', [{ id: 'sub', title: 'x', status: 'idle', updatedAt: Date.now() }]);
  assert.equal(native.listClearableIds({ ownerKey: '', conversationId: 'conv' }).size ?? native.listClearableIds({ ownerKey: '', conversationId: 'conv' }).length, 1);
  const other = native.listClearableIds({ ownerKey: 'claude', hostKind: 'claude', conversationId: 'conv' });
  assert.equal(other.size ?? other.length, 0);
});
