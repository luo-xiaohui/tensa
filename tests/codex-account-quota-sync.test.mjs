import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCodexAccountFingerprinter, watchCodexAuth } from '../src/backends/codex/account-fingerprint.mjs';
import { readCodexAccountLimits } from '../src/backends/codex/app-server.mjs';
import { createCodexBackend } from '../src/backends/codex/index.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { publicBackendHealth } from '../src/core/orchestrator-queries.mjs';
import { AccountQuotaSync, QuotaGuard } from '../src/core/quota-guard.mjs';
import { isMutation, SUPPORTED_UI_RPC_METHODS, UiRpcRouter } from '../src/core/ui-router.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createDefaultSettings, SettingsStore } from '../src/shared/profiles.mjs';

// Never touch the real ~/.codex: every path below lives under a private CODEX_HOME.
const CODEX_HOME = realpathSync(mkdtempSync(join(tmpdir(), 'codex-acct-home-')));
process.env.CODEX_HOME = CODEX_HOME;
delete process.env.CODEX_API_KEY;
process.on('exit', () => rmSync(CODEX_HOME, { recursive: true, force: true }));

const SECRETS = {
  accountTeam: 'acct-team-7f3a91c2',
  accountSolo: 'acct-solo-55e0b7d1',
  userAlice: 'user-alice-0c4b2e19',
  userBob: 'user-bob-9a8d7c6b',
  email: 'alice.secret@example.com',
  apiKey: 'sk-proj-SECRETKEY-1234567890',
  refresh: 'rt-SECRETREFRESH'
};

function temp(t, prefix = 'codex-acct-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = claims => `${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims)}.sig`;

function chatgptAuth({ accountId, userId, generation = 1, accountField = true } = {}) {
  const claims = {
    sub: 'auth0|' + userId, email: SECRETS.email, exp: 1_900_000_000 + generation,
    'https://api.openai.com/auth': { chatgpt_account_id: accountId, chatgpt_user_id: userId, chatgpt_plan_type: 'plus' }
  };
  return {
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwt(claims), access_token: jwt({ ...claims, scope: 'gen-' + generation }),
      refresh_token: `${SECRETS.refresh}-${generation}`, ...(accountField ? { account_id: accountId } : {})
    },
    last_refresh: new Date(1_800_000_000_000 + generation).toISOString()
  };
}

const ALICE_TEAM = { accountId: SECRETS.accountTeam, userId: SECRETS.userAlice };
const BOB_TEAM = { accountId: SECRETS.accountTeam, userId: SECRETS.userBob };
const BOB_SOLO = { accountId: SECRETS.accountSolo, userId: SECRETS.userBob };

// Codex rewrites auth.json atomically; mirror that so the inode changes like in production.
function writeAuth(authPath, value) {
  const tmp = authPath + '.tmp';
  writeFileSync(tmp, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  renameSync(tmp, authPath);
}

// One base for the file: two equal readings must not differ because a second passed between them.
const baseSec = Math.floor(Date.now() / 1000);
const futureSec = offsetMin => baseSec + offsetMin * 60;
const limits = (primary, secondary = 10) => ({
  planType: 'plus', limitId: 'codex',
  primary: { usedPercent: primary, windowDurationMins: 300, resetsAt: futureSec(120) },
  secondary: { usedPercent: secondary, windowDurationMins: 10080, resetsAt: futureSec(5000) }
});
const hit = (ms = 3_600_000) => ({ isQuota: true, resetAtMs: Date.now() + ms, estimated: false });

function scanForSecrets(label, text, extra = []) {
  for (const secret of [...Object.values(SECRETS), ...extra]) {
    assert.equal(String(text).includes(secret), false, `${label} leaked ${secret.slice(0, 6)}…`);
  }
}

function syncFixture(t, { probe, statePath = '', timing, env = {} } = {}) {
  const home = temp(t, 'codex-acct-auth-');
  const authPath = join(home, 'auth.json');
  const logs = [];
  const logger = { info: (event, data) => logs.push([event, data]), warn: (event, data) => logs.push([event, data]) };
  let pushes = 0;
  const guard = new QuotaGuard({ statePath, logger, accountBackends: ['codex'], onStateChange: () => { pushes++; } });
  let writes = 0;
  const serialize = guard._serialize.bind(guard);
  guard._serialize = () => { writes++; return serialize(); };
  const fingerprinter = createCodexAccountFingerprinter({ authPath, saltPath: join(home, 'state', 'codex-account-salt'), env, logger });
  let clock = Date.now();
  let busy = false;
  const probes = [];
  const sync = new AccountQuotaSync({
    guard, logger, timing, now: () => clock,
    readAccount: () => fingerprinter.read(),
    isBusy: () => busy,
    probeLimits: async opts => {
      probes.push(opts);
      return probe ? probe(opts, probes.length) : { ok: true, mode: 'chatgpt', rateLimits: limits(20) };
    }
  });
  t.after(() => { sync.dispose(); guard.dispose(); });
  return {
    home, authPath, guard, sync, fingerprinter, logs, probes, logger,
    get pushes() { return pushes; }, get writes() { return writes; },
    setBusy(value) { busy = value; }, advance(ms) { clock += ms; }, get clock() { return clock; }
  };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('1/6 fingerprint: token refresh keeps the identity, Team users differ, cache hits are fast', t => {
  const f = syncFixture(t);
  writeAuth(f.authPath, chatgptAuth({ ...ALICE_TEAM, generation: 1 }));
  const first = f.fingerprinter.read();
  assert.equal(first.state, 'known');
  assert.equal(first.mode, 'chatgpt');
  assert.match(first.fp, /^[0-9a-f]{16}$/);
  assert.equal(first.fp8, first.fp.slice(0, 8));
  assert.equal(f.fingerprinter.read(), first, 'unchanged auth.json is served from the stat-keyed cache');

  // The stat-keyed cache path stays well under 0.1 ms (best batch of five, robust to parallel test load).
  const batches = [];
  for (let b = 0; b < 5; b++) {
    const start = process.hrtime.bigint();
    for (let i = 0; i < 500; i++) f.fingerprinter.read();
    batches.push(Number(process.hrtime.bigint() - start) / 1e6 / 500);
  }
  assert.ok(Math.min(...batches) < 0.1, `cached read took ${Math.min(...batches)}ms`);

  writeAuth(f.authPath, chatgptAuth({ ...ALICE_TEAM, generation: 2 }));
  const refreshed = f.fingerprinter.read();
  assert.notEqual(refreshed, first, 'a rewritten file is read again');
  assert.equal(refreshed.fp, first.fp, 'a token refresh never changes the account fingerprint');

  writeAuth(f.authPath, chatgptAuth({ ...ALICE_TEAM, generation: 3, accountField: false }));
  assert.equal(f.fingerprinter.read().fp, first.fp, 'account id falls back to the id_token auth claim');

  writeAuth(f.authPath, chatgptAuth(BOB_TEAM));
  const teammate = f.fingerprinter.read();
  assert.equal(teammate.state, 'known');
  assert.notEqual(teammate.fp, first.fp, 'two users of one Team workspace are different accounts');
  writeAuth(f.authPath, chatgptAuth(BOB_SOLO));
  assert.notEqual(f.fingerprinter.read().fp, teammate.fp);

  writeAuth(f.authPath, { OPENAI_API_KEY: SECRETS.apiKey, tokens: null });
  const key = f.fingerprinter.read();
  assert.deepEqual([key.state, key.mode], ['known', 'apikey']);
  writeAuth(f.authPath, { OPENAI_API_KEY: SECRETS.apiKey + 'x', tokens: null });
  assert.notEqual(f.fingerprinter.read().fp, key.fp);

  // The install salt is private: 0600, and a second fingerprinter on the same salt agrees.
  const saltPath = join(f.home, 'state', 'codex-account-salt');
  assert.equal(statSync(saltPath).mode & 0o777, 0o600);
  writeAuth(f.authPath, chatgptAuth(ALICE_TEAM));
  const again = createCodexAccountFingerprinter({ authPath: f.authPath, saltPath, env: {} }).read();
  assert.equal(again.fp, first.fp);
  assert.equal(again.saltId, first.saltId);
  // Different installs (salts) cannot correlate the same account.
  const other = createCodexAccountFingerprinter({ authPath: f.authPath, saltPath: join(f.home, 'other-salt'), env: {} }).read();
  assert.notEqual(other.fp, first.fp);
});

test('1 a token refresh never clears the current cooldown or quota', async t => {
  const f = syncFixture(t);
  writeAuth(f.authPath, chatgptAuth({ ...ALICE_TEAM, generation: 1 }));
  f.sync.check({ force: true, reason: 'startup' });
  await settle();
  const cooldown = f.guard.recordHit('codex', hit());
  assert.ok(cooldown.accountFp);
  for (let generation = 2; generation < 6; generation++) {
    writeAuth(f.authPath, chatgptAuth({ ...ALICE_TEAM, generation }));
    f.sync.check({ force: true, reason: 'watch' });
  }
  const health = f.guard.getSnapshot(['codex']).codex;
  assert.equal(health.state, 'cooldown');
  assert.equal(health.resetAtMs, cooldown.resetAtMs);
  assert.equal(health.account.switchedAt, null);
  assert.equal(health.account.verified, true);
  assert.equal(f.probes.length, 1, 'only the first sighting schedules a probe');
});

test('2/3 A→B shelves A in one write, B starts clean; A→B→A restores the unexpired cooldown and reminder', async t => {
  const statePath = join(temp(t), 'quota-state.json');
  const release = Promise.withResolvers();
  const f = syncFixture(t, { statePath, probe: (_opts, n) => (n === 1 ? { ok: true, mode: 'chatgpt', rateLimits: limits(30) } : release.promise) });
  writeAuth(f.authPath, chatgptAuth(ALICE_TEAM));
  f.sync.check({ force: true, reason: 'startup' });
  await settle();
  const alice = f.fingerprinter.read();
  const cooldown = f.guard.recordHit('codex', hit(), { runId: 'run_a', sessionId: 'sess_a' });
  f.guard.recordRateLimits('codex', limits(100), { source: 'codex-rollout' });
  f.guard.scheduleReminder('codex');
  assert.equal(f.guard.timers.size, 1);

  writeAuth(f.authPath, chatgptAuth(BOB_SOLO));
  const before = { writes: f.writes, pushes: f.pushes };
  f.sync.check({ force: true, reason: 'watch' });
  const bob = f.fingerprinter.read();
  assert.equal(f.writes - before.writes, 1, 'the switch is a single state write');
  // One push for the switch itself, one for the follow-up probe entering `probing`.
  assert.equal(f.pushes - before.pushes, 2);
  let health = f.guard.getSnapshot(['codex']).codex;
  assert.equal(health.state, 'ok');
  assert.equal(health.quota, undefined);
  assert.deepEqual(health.account, { fp8: bob.fp8, mode: 'chatgpt', switchedAt: f.clock, verified: true });
  assert.equal(health.quotaSync.state, 'probing');
  assert.equal(f.guard.timers.size, 0, "A's reminder is parked with A");
  const persisted = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(persisted.accounts.codex.fp, bob.fp);
  assert.deepEqual(persisted.cooldowns, {});
  assert.equal(persisted.accountShelf.codex[alice.fp].cooldown.resetAtMs, cooldown.resetAtMs);
  assert.equal(persisted.accountShelf.codex[alice.fp].rateLimits.windows[0].usedPercent, 100);

  release.resolve({ ok: true, mode: 'chatgpt', rateLimits: limits(5) });
  await settle();
  await settle();
  health = f.guard.getSnapshot(['codex']).codex;
  assert.equal(health.quota.windows[0].usedPercent, 5);
  assert.equal(health.quota.accountFp8, bob.fp8);
  assert.equal(health.quotaSync.state, 'synced');

  f.advance(1000);
  writeAuth(f.authPath, chatgptAuth(ALICE_TEAM));
  f.sync.check({ force: true, reason: 'watch' });
  health = f.guard.getSnapshot(['codex']).codex;
  assert.equal(health.state, 'cooldown');
  assert.equal(health.resetAtMs, cooldown.resetAtMs);
  assert.equal(health.hitAt, cooldown.hitAt);
  assert.equal(health.reminderScheduled, true);
  assert.equal(f.guard.timers.size, 1, "A's reminder is re-armed on return");
  assert.equal(health.quota.windows[0].usedPercent, 100);
  assert.equal(health.quota.accountFp8, alice.fp8);
  assert.equal(f.guard.accountShelf.get('codex').get(bob.fp).rateLimits.windows[0].usedPercent, 5);
});

test('3 an expired shelved cooldown is not restored and the shelf keeps at most four accounts', async t => {
  const f = syncFixture(t, { probe: () => ({ ok: false, code: 'probe-failed' }) });
  writeAuth(f.authPath, chatgptAuth(ALICE_TEAM));
  f.sync.check({ force: true });
  f.guard.recordHit('codex', hit(40));
  writeAuth(f.authPath, chatgptAuth(BOB_SOLO));
  f.sync.check({ force: true });
  await new Promise(resolve => setTimeout(resolve, 60));
  writeAuth(f.authPath, chatgptAuth(ALICE_TEAM));
  f.sync.check({ force: true });
  assert.equal(f.guard.getActive('codex'), null);

  const ids = [];
  for (let i = 0; i < 7; i++) {
    writeAuth(f.authPath, chatgptAuth({ accountId: 'acct-lru-' + i, userId: 'user-lru-' + i }));
    f.sync.check({ force: true });
    ids.push(f.fingerprinter.read().fp);
    f.guard.recordHit('codex', hit());
  }
  const shelf = f.guard.accountShelf.get('codex');
  assert.equal(shelf.size, 4);
  assert.deepEqual([...shelf.keys()].sort(), ids.slice(2, 6).sort(), 'the least recently shelved accounts are evicted');
});

async function orchestratorFixture(t, { execute, probe, now, auth = ALICE_TEAM } = {}) {
  const root = temp(t, 'codex-acct-orch-');
  const authPath = join(root, 'codex-home', 'auth.json');
  mkdirSync(join(root, 'codex-home'));
  writeAuth(authPath, chatgptAuth(auth));
  const paths = getDataPaths(join(root, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const settingsStore = new SettingsStore(paths.settingsJson);
  const logs = [];
  const logger = { info: (e, d) => logs.push([e, d]), warn: (e, d) => logs.push([e, d]), error: (e, d) => logs.push([e, d]) };
  const probes = [];
  const orch = new Orchestrator({
    paths, db, settingsStore, eventBus: new EventBus(db), logger, persistQuotaState: true,
    backends: { codex: { execute } },
    codexAccountSync: {
      authPath, env: {}, watch: false, startupDelayMs: 0, now,
      probeLimits: async opts => { probes.push(opts); return probe ? probe(probes.length, opts) : { ok: true, mode: 'chatgpt', rateLimits: limits(20) }; }
    }
  });
  t.after(async () => { await orch.shutdown(); await db.close(); });
  return { root, authPath, paths, db, orch, logs, probes, cwd: root };
}

test('4 an in-flight run started on A never pollutes B, A keeps its cooldown, and the busy probe runs after the run', async t => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const contexts = [];
  const f = await orchestratorFixture(t, {
    probe: n => ({ ok: true, mode: 'chatgpt', rateLimits: limits(n === 1 ? 30 : 7) }),
    async execute(ctx) {
      contexts.push(ctx);
      if (contexts.length > 1) return { status: 'completed', finalText: 'on B' };
      started.resolve();
      await gate.promise;
      ctx.onRateLimits(limits(100), 'codex-app-server');
      return {
        status: 'failed', errorCode: 'quota-exceeded', errorMessage: "You've hit your usage limit",
        quotaInfo: { isQuota: true, resetAtMs: Date.now() + 3_600_000, estimated: false }
      };
    }
  });
  await settle();
  const alice = f.orch.quotaGuard.accounts.get('codex');
  assert.equal(f.probes.length, 1, 'first sighting at startup schedules one probe');
  const first = await f.orch.run({ backend: 'codex', cwd: f.cwd, prompt: 'long task on A', permission: 'read-only' });
  await started.promise;

  writeAuth(f.authPath, chatgptAuth(BOB_SOLO));
  f.orch.checkBackendAccount('codex', { force: true, reason: 'watch' });
  const bobFp = f.orch.quotaGuard.currentAccountFp('codex');
  assert.notEqual(bobFp, alice.fp);
  assert.equal(f.orch.getBackendHealth().codex.quotaSync.state, 'deferred-busy', 'no probe while a Codex run is active');
  assert.equal(f.probes.length, 1);

  gate.resolve();
  await f.orch.runPromises.get(first.runId);
  await settle();
  const health = f.orch.getBackendHealth().codex;
  assert.equal(health.state, 'ok', "A's quota hit never cools down B");
  assert.equal(f.probes.length, 2, 'the deferred probe runs once the last Codex run ends');
  assert.equal(health.quota.windows[0].usedPercent, 7);
  assert.equal(health.quota.accountFp8, bobFp.slice(0, 8));
  assert.equal(health.quotaSync.state, 'synced');
  const shelved = f.orch.quotaGuard.accountShelf.get('codex').get(alice.fp);
  assert.equal(shelved.cooldown.lastRunId, first.runId);
  assert.equal(shelved.rateLimits.windows[0].usedPercent, 100);

  // B can dispatch immediately while A is still cooling down.
  const second = await f.orch.run({ backend: 'codex', cwd: f.cwd, prompt: 'task on B', permission: 'read-only' });
  await f.orch.runPromises.get(second.runId);
  assert.equal((await f.db.call('getRun', { runId: second.runId })).status, 'completed');

  // Public list output carries only the 8-hex account summary.
  const listed = await f.orch.list({});
  const publicCodex = listed.backendHealth.codex;
  assert.deepEqual(Object.keys(publicCodex.account).sort(), ['fp8', 'mode', 'switchedAt', 'verified']);
  assert.equal(publicCodex.account.fp8, bobFp.slice(0, 8));
  assert.deepEqual(Object.keys(publicCodex.quotaSync).sort(), ['errorCode', 'lastProbeAt', 'state']);
  const listedText = JSON.stringify(listed);
  scanForSecrets('list()', listedText, [alice.fp, bobFp]);
  assert.equal('lastRunId' in publicCodex, false);

  writeAuth(f.authPath, chatgptAuth(ALICE_TEAM));
  f.orch.checkBackendAccount('codex', { force: true });
  assert.equal(f.orch.getBackendHealth().codex.state, 'cooldown', "switching back restores A's cooldown");
  await assert.rejects(f.orch.run({ backend: 'codex', cwd: f.cwd, prompt: 'blocked on A', permission: 'read-only' }),
    { code: 'backend-quota-cooldown' });
  scanForSecrets('quota-state.json', readFileSync(f.paths.quotaStateJson, 'utf8'));
  scanForSecrets('logs', JSON.stringify(f.logs));
});

test('5 an offline switch is recognised at restart, and an unreadable auth.json at restart clears nothing', async t => {
  const root = temp(t);
  const authPath = join(root, 'auth.json');
  const paths = getDataPaths(join(root, 'data'));
  const create = () => new Orchestrator({
    paths, persistQuotaState: true, eventBus: { async flush() {} }, backends: { codex: { execute() {} } },
    codexAccountSync: { authPath, env: {}, watch: false, startupDelayMs: 0, probeLimits: async () => ({ ok: false, code: 'probe-failed' }) }
  });
  writeAuth(authPath, chatgptAuth(ALICE_TEAM));
  let orch = create();
  const cooldown = orch.quotaGuard.recordHit('codex', hit());
  await orch.shutdown();

  writeAuth(authPath, chatgptAuth(BOB_SOLO));
  orch = create();
  let health = orch.getBackendHealth().codex;
  assert.equal(health.state, 'ok', 'the daemon was stopped during the switch; startup still detects it');
  assert.ok(health.account.switchedAt);
  await orch.shutdown();

  writeAuth(authPath, chatgptAuth(ALICE_TEAM));
  orch = create();
  health = orch.getBackendHealth().codex;
  assert.equal(health.state, 'cooldown');
  assert.equal(health.resetAtMs, cooldown.resetAtMs);
  const aliceFp8 = health.account.fp8;
  await orch.shutdown();

  rmSync(authPath);
  orch = create();
  health = orch.getBackendHealth().codex;
  assert.equal(health.state, 'cooldown', 'missing auth.json is not evidence of a switch');
  assert.deepEqual([health.account.fp8, health.account.verified], [aliceFp8, false]);
  await orch.shutdown();
});

test('7 damaged, symlinked, oversized, keyring and env-overridden auth.json are unknown, clear nothing and leak nothing', async t => {
  const f = syncFixture(t);
  writeAuth(f.authPath, chatgptAuth(ALICE_TEAM));
  f.sync.check({ force: true });
  const cooldown = f.guard.recordHit('codex', hit());
  const aliceFp8 = f.fingerprinter.read().fp8;
  const outside = join(temp(t), 'real-auth.json');
  writeFileSync(outside, JSON.stringify(chatgptAuth(BOB_SOLO)));
  const configPath = join(f.home, 'config.toml');
  const cases = [
    ['missing', () => rmSync(f.authPath, { force: true })],
    ['invalid-json', () => writeAuth(f.authPath, `{"tokens":{"account_id":"${SECRETS.accountSolo}","refresh_token":"${SECRETS.refresh}"`)],
    ['symlink', () => { rmSync(f.authPath, { force: true }); symlinkSync(outside, f.authPath); }],
    ['too-large', () => writeAuth(f.authPath, { ...chatgptAuth(BOB_SOLO), pad: 'x'.repeat(70 * 1024) })],
    ['not-file', () => { rmSync(f.authPath, { force: true }); mkdirSync(f.authPath); }],
    ['no-account-id', () => { rmSync(f.authPath, { recursive: true, force: true }); writeAuth(f.authPath, { tokens: { refresh_token: SECRETS.refresh } }); }],
    ['unsupported-auth-mode', () => writeAuth(f.authPath, { ...chatgptAuth(BOB_SOLO), auth_mode: 'headers' })],
    ['not-logged-in', () => writeAuth(f.authPath, { OPENAI_API_KEY: '', tokens: null })],
    ['keyring', () => { writeAuth(f.authPath, chatgptAuth(BOB_SOLO)); writeFileSync(configPath, 'model = "x"\ncli_auth_credentials_store = "keyring"\n[mcp_servers.a]\n'); }]
  ];
  for (const [reason, mutate] of cases) {
    mutate();
    const reading = f.sync.check({ force: true, reason: 'watch' });
    assert.deepEqual([reading.state, reading.reason], ['unknown', reason], reason);
    const health = f.guard.getSnapshot(['codex']).codex;
    assert.equal(health.state, 'cooldown', `${reason} must not clear the cooldown`);
    assert.equal(health.resetAtMs, cooldown.resetAtMs);
    assert.deepEqual([health.account.fp8, health.account.verified], [aliceFp8, false], reason);
  }
  rmSync(configPath);
  const envOverride = createCodexAccountFingerprinter({ authPath: f.authPath, saltPath: join(f.home, 'state', 'codex-account-salt'),
    env: { CODEX_API_KEY: SECRETS.apiKey } }).read();
  assert.deepEqual([envOverride.state, envOverride.mode, envOverride.reason], ['unknown', 'apikey', 'env-key-override']);

  // Back to the same account: verified again, still nothing cleared.
  writeAuth(f.authPath, chatgptAuth(ALICE_TEAM));
  f.sync.check({ force: true });
  const health = f.guard.getSnapshot(['codex']).codex;
  assert.deepEqual([health.state, health.account.verified, health.account.switchedAt], ['cooldown', true, null]);
  scanForSecrets('logs', JSON.stringify(f.logs));
  scanForSecrets('health', JSON.stringify(f.guard.getSnapshot(['codex'])));
  scanForSecrets('salt', readFileSync(join(f.home, 'state', 'codex-account-salt'), 'utf8'));
  assert.ok(f.logs.every(([, data]) => !data || Object.values(data).every(v => typeof v !== 'string' || v.length <= 40)));
});

test('8 probe: success, single flight, -32601 degrade, timeout backoff and API-key not-applicable', async t => {
  const results = [];
  const f = syncFixture(t, { probe: () => results.shift() ?? { ok: true, mode: 'chatgpt', rateLimits: limits(20) } });
  writeAuth(f.authPath, chatgptAuth(ALICE_TEAM));
  const gate = Promise.withResolvers();
  results.push(gate.promise);
  f.sync.check({ force: true, reason: 'startup' });
  const shared = f.sync.requestProbe({ manual: true, force: true });
  assert.equal(f.probes.length, 1, 'concurrent requests share the in-flight probe');
  gate.resolve({ ok: true, mode: 'chatgpt', rateLimits: limits(42) });
  assert.deepEqual(await shared, { ok: true, state: 'synced' });
  let health = f.guard.getSnapshot(['codex']).codex;
  assert.equal(health.quota.source, 'codex-account-probe');
  assert.equal(health.quota.windows[0].usedPercent, 42);
  assert.equal(health.quotaSync.state, 'synced');
  assert.equal(f.probes[0].timeoutMs, 20_000);

  // Same account: auto ≥60s, manual ≥10s (forced) or ≥60s after a success.
  assert.equal((await f.sync.requestProbe()).throttled, true);
  assert.equal((await f.sync.requestProbe({ manual: true })).throttled, true);
  f.advance(10_001);
  assert.equal((await f.sync.requestProbe({ manual: true })).throttled, true);
  assert.equal((await f.sync.requestProbe({ manual: true, force: true })).state, 'synced');
  assert.equal(f.probes.length, 2);

  // Timeouts back off exponentially for automatic probes: 60s → 120s → … capped at 10 min.
  const gaps = [];
  for (let i = 0; i < 6; i++) {
    f.advance(700_000);
    results.push({ ok: false, code: 'probe-timeout' });
    const before = f.clock;
    assert.deepEqual(await f.sync.requestProbe(), { ok: false, code: 'probe-timeout' });
    gaps.push(f.sync.nextAllowedAt - before);
  }
  assert.deepEqual(gaps, [60_000, 120_000, 240_000, 480_000, 600_000, 600_000]);
  health = f.guard.getSnapshot(['codex']).codex;
  assert.deepEqual([health.quotaSync.state, health.quotaSync.errorCode], ['error', 'probe-timeout']);
  f.advance(599_000);
  assert.equal((await f.sync.requestProbe()).throttled, true, 'still inside the backoff window');

  // -32601: unsupported, degraded to pending-first-run on an account without quota; never probed again.
  writeAuth(f.authPath, chatgptAuth(BOB_SOLO));
  results.push({ ok: false, code: 'unsupported' });
  f.sync.check({ force: true });
  await settle();
  health = f.guard.getSnapshot(['codex']).codex;
  assert.deepEqual([health.quotaSync.state, health.quotaSync.errorCode], ['pending-first-run', 'unsupported']);
  const calls = f.probes.length;
  f.advance(3_600_000);
  assert.equal((await f.sync.requestProbe({ manual: true, force: true })).code, 'unsupported');
  assert.equal(f.probes.length, calls);
  f.guard.recordRateLimits('codex', limits(64), { source: 'codex-rollout' });
  assert.equal(f.guard.getSnapshot(['codex']).codex.quotaSync.state, 'unsupported', 'a first run fills the quota');

  writeAuth(f.authPath, { OPENAI_API_KEY: SECRETS.apiKey, tokens: null });
  f.sync.check({ force: true });
  assert.equal(f.guard.getSnapshot(['codex']).codex.quotaSync.state, 'not-applicable');
  assert.equal(f.guard.getSnapshot(['codex']).codex.account.mode, 'apikey');
  assert.equal(f.probes.length, calls, 'API-key mode never probes');
});

test('8 probe: a switch during the probe discards it and re-probes the new account; busy defers until idle', async t => {
  let f;
  const answers = [];
  f = syncFixture(t, {
    probe: (_opts, n) => {
      if (n === 1) {
        writeAuth(f.authPath, chatgptAuth(BOB_SOLO));
        return { ok: true, mode: 'chatgpt', rateLimits: limits(91) };
      }
      return answers.shift() ?? { ok: true, mode: 'chatgpt', rateLimits: limits(12) };
    }
  });
  writeAuth(f.authPath, chatgptAuth(ALICE_TEAM));
  f.sync.check({ force: true, reason: 'startup' });
  const aliceFp = f.guard.currentAccountFp('codex');
  await settle();
  await settle();
  const bobFp = f.guard.currentAccountFp('codex');
  assert.notEqual(bobFp, aliceFp);
  assert.equal(f.probes.length, 2, 'the switch found during verification schedules a fresh probe');
  const health = f.guard.getSnapshot(['codex']).codex;
  assert.equal(health.quota.windows[0].usedPercent, 12, "the 91% answer was never recorded for A or B");
  assert.equal(f.guard.accountShelf.get('codex')?.get(aliceFp)?.rateLimits, undefined);
  assert.ok(f.logs.some(([event, data]) => event === 'quota_probe_discarded' && data.reason === 'account-changed'));

  // Busy: deferred and marked, then probed exactly once after the last run ends.
  f.setBusy(true);
  f.advance(120_000);
  assert.deepEqual(await f.sync.requestProbe({ manual: true, force: true }), { ok: true, deferred: true, state: 'deferred-busy' });
  assert.equal(f.guard.getSnapshot(['codex']).codex.quotaSync.state, 'deferred-busy');
  f.sync.onBackendIdle();
  assert.equal(f.probes.length, 2, 'still busy');
  f.setBusy(false);
  answers.push({ ok: true, mode: 'chatgpt', rateLimits: limits(13) });
  f.sync.onBackendIdle();
  await settle();
  assert.equal(f.probes.length, 3);
  assert.equal(f.guard.getSnapshot(['codex']).codex.quota.windows[0].usedPercent, 13);
  f.sync.onBackendIdle();
  assert.equal(f.probes.length, 3, 'no duplicate after-idle probe');
});

function fakeAppServer(t, scenario) {
  const root = temp(t, 'codex-acct-probe-');
  const bin = join(root, 'codex'), trace = join(root, 'trace.jsonl'), pidFile = join(root, 'pid');
  writeFileSync(bin, '#!' + process.execPath + '\n' + String.raw`
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const trace = x => fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(x) + '\n');
const scenario = ${JSON.stringify(scenario)};
trace({ args: process.argv.slice(2) });
const send = x => process.stdout.write(JSON.stringify(x) + '\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const x = JSON.parse(line);
  trace({ method: x.method, params: x.params });
  if (x.id === undefined) return;
  const reply = result => send({ id: x.id, result });
  if (x.method === 'initialize') return reply({ userAgent: 'fake' });
  if (x.method === 'account/read') {
    if (scenario === 'apikey') return reply({ account: { type: 'apiKey' }, userId: null, requiresOpenaiAuth: true });
    return reply({ account: { type: 'chatgpt', email: ${JSON.stringify(SECRETS.email)}, planType: 'plus', workspaceName: 'Team' },
      userId: ${JSON.stringify(SECRETS.userAlice)}, requiresOpenaiAuth: true });
  }
  if (x.method === 'account/rateLimits/read') {
    if (scenario === 'unsupported') return send({ id: x.id, error: { code: -32601, message: 'method not found' } });
    if (scenario === 'hang') return;
    const win = (usedPercent, mins) => ({ usedPercent, windowDurationMins: mins, resetsAt: Math.floor(Date.now() / 1000) + 3600 });
    return reply({ ordinaryUsageAllowed: true, accountId: ${JSON.stringify(SECRETS.accountTeam)},
      rateLimits: { limitId: null, limitName: null, primary: win(1, 300), secondary: null, planType: 'plus' },
      rateLimitsByLimitId: { codex: { limitId: 'codex', limitName: 'Codex', primary: win(33, 300), secondary: win(8, 10080), planType: 'plus' } },
      rateLimitResetCredits: null });
  }
  send({ id: x.id, error: { code: -32601, message: 'unexpected ' + x.method } });
});
`, { mode: 0o700 });
  return {
    bin,
    trace: () => (existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []),
    pid: () => Number(readFileSync(pidFile, 'utf8'))
  };
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('8 readCodexAccountLimits talks only to initialize/account/read/rateLimits and drops identity fields', async t => {
  const ok = fakeAppServer(t, 'ok');
  const result = await readCodexAccountLimits({ codexBin: ok.bin, env: process.env, cwd: tmpdir() });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'chatgpt');
  assert.deepEqual([result.rateLimits.primary.usedPercent, result.rateLimits.secondary.usedPercent], [33, 8], 'prefers the codex bucket');
  assert.equal(result.rateLimits.planType, 'plus');
  scanForSecrets('probe result', JSON.stringify(result));
  const frames = ok.trace();
  assert.deepEqual(frames[0].args, ['app-server', '--stdio', '-c', 'features.memories=false', '-c', 'notify=[]']);
  assert.deepEqual(frames.slice(1).map(f => f.method), ['initialize', 'initialized', 'account/read', 'account/rateLimits/read']);
  assert.deepEqual(frames[3].params, { refreshToken: false });
  assert.deepEqual(frames[4].params, { excludeResetCreditDetails: true, supportsLunaReserve: false });
  assert.equal(alive(ok.pid()), false, 'the probe process group is gone');

  const unsupported = fakeAppServer(t, 'unsupported');
  assert.deepEqual(await readCodexAccountLimits({ codexBin: unsupported.bin, cwd: tmpdir() }), { ok: false, code: 'unsupported' });

  const apikey = fakeAppServer(t, 'apikey');
  assert.deepEqual(await readCodexAccountLimits({ codexBin: apikey.bin, cwd: tmpdir() }), { ok: true, mode: 'apikey', rateLimits: null });
  assert.equal(apikey.trace().some(f => f.method === 'account/rateLimits/read'), false);

  const hang = fakeAppServer(t, 'hang');
  const startedAt = Date.now();
  assert.deepEqual(await readCodexAccountLimits({ codexBin: hang.bin, cwd: tmpdir(), timeoutMs: 400 }), { ok: false, code: 'probe-timeout' });
  assert.ok(Date.now() - startedAt < 4000);
  assert.equal(alive(hang.pid()), false);

  const controller = new AbortController();
  const aborted = readCodexAccountLimits({ codexBin: fakeAppServer(t, 'hang').bin, cwd: tmpdir(), signal: controller.signal });
  controller.abort();
  assert.deepEqual(await aborted, { ok: false, code: 'aborted' });

  assert.deepEqual(await readCodexAccountLimits({ codexBin: join(tmpdir(), 'missing-codex-binary-xyz'), cwd: tmpdir() }),
    { ok: false, code: 'codex-not-found' });
  for (const frames of [ok.trace(), unsupported.trace(), apikey.trace(), hang.trace()]) {
    assert.equal(frames.some(f => /^(thread|turn)\//.test(f.method || '')), false, 'never starts a thread or turn');
  }

  const adapter = createCodexBackend({ codexBin: ok.bin });
  assert.equal((await adapter.readAccountLimits(createDefaultSettings())).rateLimits.primary.usedPercent, 33);
  assert.deepEqual(ok.trace().filter(f => f.args).at(-1).args, ['app-server', '--stdio', '--disable', 'plugins', '-c', 'features.memories=false', '-c', 'notify=[]'],
    'the adapter keeps the run transports\' plugin policy');
  assert.deepEqual(await createCodexBackend({ codexBin: '' }).readAccountLimits(createDefaultSettings()), { ok: false, code: 'codex-not-found' });
});

test('9 the auth watcher coalesces ten events into one check and degrades gracefully', async t => {
  const dir = temp(t);
  let listener;
  const watcher = new EventEmitter();
  watcher.close = () => { watcher.closed = true; };
  let calls = 0;
  const handle = watchCodexAuth({
    authPath: join(dir, 'auth.json'), debounceMs: 60, onChange: () => { calls++; },
    watchImpl: (path, opts, cb) => { assert.equal(path, dir); assert.equal(opts.persistent, false); listener = cb; return watcher; }
  });
  for (let i = 0; i < 10; i++) listener('rename', 'auth.json');
  listener('change', 'models_cache.json');
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(calls, 1);
  listener('change', null);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(calls, 2, 'platforms without a file name still trigger');
  listener('rename', 'auth.json.tmp');
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(calls, 2);
  watcher.emit('error', Object.assign(new Error('gone'), { code: 'EPERM' }));
  assert.equal(handle.active, false);
  assert.equal(watcher.closed, true);
  listener('rename', 'auth.json');
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(calls, 2, 'a failed watcher stays quiet');

  const missing = watchCodexAuth({ authPath: join(dir, 'nope', 'auth.json'), onChange() {} });
  assert.equal(missing.active, false, 'a missing ~/.codex just disables the watcher');
  missing.close();

  // Real directory watcher with the default 400ms debounce: an atomic replace triggers one check.
  const authPath = join(dir, 'auth.json');
  writeAuth(authPath, chatgptAuth(ALICE_TEAM));
  let real = 0;
  const failures = [];
  const live = watchCodexAuth({ authPath, onChange: () => { real++; },
    logger: { warn: (name, data) => failures.push([name, data.code]) } });
  t.after(() => live.close());
  await new Promise(resolve => setTimeout(resolve, 100));
  for (let i = 0; i < 10; i++) writeAuth(authPath, chatgptAuth({ ...ALICE_TEAM, generation: i + 2 }));
  for (let waited = 0; live.active && real === 0 && waited < 5000; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
  await new Promise(resolve => setTimeout(resolve, 500));
  if (live.active) assert.equal(real, 1);
  else {
    // Sandboxed macOS can reject FSEvents asynchronously. Verify that a forced
    // dispatch read still detects the next atomic auth replacement.
    assert.deepEqual(failures, [['codex_auth_watch_failed', 'EMFILE']]);
    assert.equal(real, 0);
    t.diagnostic('Native fs.watch reported EMFILE. Checked the forced-read fallback.');
    const reader = createCodexAccountFingerprinter({ authPath, saltPath: join(dir, 'salt'), env: {} });
    const guard = new QuotaGuard();
    const sync = new AccountQuotaSync({ guard, readAccount: () => reader.read(), isEnabled: () => false });
    const alice = sync.check({ force: true });
    writeAuth(authPath, chatgptAuth(BOB_SOLO));
    assert.notEqual(sync.check({ force: true, reason: 'dispatch' }).fp, alice.fp);
    sync.dispose();
  }
});

// --- P1-3: forks start from the parent's rollout copy ---------------------------------------------

const sessionsDir = join(CODEX_HOME, 'sessions', '2026', '12', '20');
const parentTotals = { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200, reasoning_output_tokens: 50, total_tokens: 1200 };
const freshTotals = { input_tokens: 1300, cached_input_tokens: 500, output_tokens: 260, reasoning_output_tokens: 70, total_tokens: 1560 };
const rolloutLimits = used => ({
  primary: { used_percent: used, window_minutes: 300, resets_at: futureSec(100) },
  secondary: { used_percent: 10, window_minutes: 10080, resets_at: futureSec(5000) }, plan_type: 'plus'
});
const tokenLine = (total, rateLimits) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count',
  info: { total_token_usage: total, last_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, total_tokens: 15 },
    model_context_window: 200_000 }, rate_limits: rateLimits } });

function writeParentRollout(parentId, rate = rolloutLimits(40)) {
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(sessionsDir, `rollout-2026-12-20T00-00-00-${parentId}.jsonl`),
    JSON.stringify({ type: 'session_meta', payload: { id: parentId } }) + '\n' + tokenLine(parentTotals, rate) + '\n');
}

function forkCtx(t, extra = {}) {
  const cwd = temp(t, 'codex-acct-fork-');
  const rate = [], usage = [];
  return {
    rate, usage,
    ctx: {
      settings: createDefaultSettings(), runId: 'run_fork', effectiveCwd: cwd, model: 'fake', effort: 'high', prompt: 'continue',
      permission: 'read-only', isFork: true, isResume: false, backendSessionId: '', signal: new AbortController().signal,
      modelWindows: { resolve: () => ({}) }, onStatusLine() {}, registerAbortHandler() {}, async onProcessLaunched() {},
      async onBackendSessionId() {}, onEvent() {}, async onUsage(u) { usage.push(u); },
      onRateLimits(raw, source) { rate.push({ raw, source }); }, registerSteerHandler() { return () => {}; },
      ...extra
    }
  };
}

for (const scenario of ['stale', 'fresh']) {
  test(`10 exec fork (${scenario}): inherited token_count is neither quota nor usage`, async t => {
    const parentId = `parent-exec-${scenario}`, childId = `child-exec-${scenario}`;
    writeParentRollout(parentId);
    const bin = join(temp(t), 'codex');
    writeFileSync(bin, '#!' + process.execPath + '\n' + String.raw`
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2);
const parent = args[args.indexOf('fork') + 1];
process.stdin.resume();
process.stdin.on('end', () => {
  const dir = ${JSON.stringify(sessionsDir)};
  const source = fs.readdirSync(dir).find(f => f.includes(parent));
  let copy = fs.readFileSync(path.join(dir, source), 'utf8');
  if (${JSON.stringify(scenario)} === 'fresh') copy += ${JSON.stringify(tokenLine(freshTotals, rolloutLimits(55)))} + '\n';
  fs.writeFileSync(path.join(dir, 'rollout-2026-12-20T00-00-01-' + ${JSON.stringify(childId)} + '.jsonl'), copy);
  const out = x => process.stdout.write(JSON.stringify(x) + '\n');
  out({ type: 'thread.started', thread_id: ${JSON.stringify(childId)} });
  out({ type: 'turn.started' });
  out({ type: 'item.completed', item: { id: 'm', type: 'agent_message', text: 'forked' } });
  out({ type: 'turn.completed' });
});
`, { mode: 0o700 });
    const execSettings = createDefaultSettings();
    execSettings.platforms.codex.experimentalAppServer = false;
    const f = forkCtx(t, { forkFromBackendSessionId: parentId, startFingerprint: {}, settings: execSettings });
    const result = await createCodexBackend({ codexBin: bin, paths: getDataPaths(temp(t)) }).execute(f.ctx);
    assert.equal(result.status, 'completed');
    if (scenario === 'stale') {
      assert.deepEqual(f.rate, [], "the parent's limits are never reported as the fork's");
      assert.deepEqual(f.usage, [], "the parent's totals are never recorded as this turn's usage");
    } else {
      assert.ok(f.rate.length >= 1);
      assert.ok(f.rate.every(r => r.raw.primary.used_percent === 55));
      const last = f.usage.at(-1);
      assert.deepEqual([last.inputTokens, last.cacheReadTokens, last.outputTokens, last.thinkingTokens], [200, 100, 60, 20]);
    }
  });
}

for (const scenario of ['stale', 'fresh', 'limits-first']) {
  test(`P1-6 app-server fork (${scenario}): held parent snapshot is released only by fresh token usage`, async t => {
    const parentId = `parent-app-${scenario}`;
    const parentLimits = rolloutLimits(40);
    writeParentRollout(parentId, parentLimits);
    const bin = join(temp(t), 'codex');
    writeFileSync(bin, '#!' + process.execPath + '\n' + String.raw`
const scenario = ${JSON.stringify(scenario)};
const send = x => process.stdout.write(JSON.stringify(x) + '\n');
const threadId = 'child-app-' + scenario, turnId = 'U';
const note = (method, params) => send({ method, params: { threadId, turnId, ...params } });
const camel = used => ({ primary: { usedPercent: used, windowDurationMins: 300, resetsAt: ${JSON.stringify(parentLimits.primary.resets_at)} },
  secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: ${JSON.stringify(parentLimits.secondary.resets_at)} }, planType: 'plus' });
const total = t => ({ total: { inputTokens: t.input_tokens, cachedInputTokens: t.cached_input_tokens, outputTokens: t.output_tokens,
  reasoningOutputTokens: t.reasoning_output_tokens }, last: { totalTokens: 15 } });
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const x = JSON.parse(line), p = x.params || {};
  const reply = result => send({ id: x.id, result });
  if (x.method === 'initialize') return reply({});
  if (x.method === 'config/read') return reply({ config: { web_search: 'disabled' } });
  if (x.method === 'thread/fork') return reply({ thread: { id: threadId }, cwd: p.cwd, model: p.model, approvalPolicy: 'never', sandbox: { type: 'readOnly' } });
  if (x.method === 'turn/start') {
    reply({ turn: { id: turnId, status: 'inProgress' } });
    send({ method: 'account/rateLimits/updated', params: { rateLimits: camel(40) } });
    note('thread/tokenUsage/updated', { tokenUsage: total(${JSON.stringify(parentTotals)}) });
    if (scenario === 'limits-first') {
      send({ method: 'account/rateLimits/updated', params: { rateLimits: camel(55) } });
      send({ method: 'account/rateLimits/updated', params: { rateLimits: camel(40) } });
      note('thread/tokenUsage/updated', { tokenUsage: total(${JSON.stringify(freshTotals)}) });
    }
    if (scenario === 'fresh') {
      note('thread/tokenUsage/updated', { tokenUsage: total(${JSON.stringify(freshTotals)}) });
      send({ method: 'account/rateLimits/updated', params: { rateLimits: camel(55) } });
    }
    note('item/completed', { item: { id: 'm', type: 'agentMessage', text: 'forked', phase: 'final_answer' } });
    note('turn/completed', { turn: { id: turnId, status: 'completed', items: [] } });
  }
});
`, { mode: 0o700 });
    const f = forkCtx(t, { forkFromBackendSessionId: parentId, startFingerprint: { transport: 'app-server' } });
    const result = await createCodexBackend({ codexBin: bin, paths: getDataPaths(temp(t)) }).execute(f.ctx);
    assert.deepEqual(result, { status: 'completed', finalText: 'forked' });
    if (scenario === 'stale') {
      assert.deepEqual(f.rate, []);
      assert.deepEqual(f.usage, []);
    } else {
      assert.deepEqual(f.rate.map(r => r.raw.primary.usedPercent), scenario === 'limits-first' ? [55] : [40, 55]);
      assert.equal(f.usage.length, 1);
      assert.deepEqual([f.usage[0].inputTokens, f.usage[0].cacheReadTokens, f.usage[0].outputTokens], [200, 100, 60]);
    }
  });
}

test('11 identical readings inside 60s refresh memory only; changes and stale writes persist and push', t => {
  const statePath = join(temp(t), 'quota-state.json');
  let pushes = 0;
  const guard = new QuotaGuard({ statePath, onStateChange: () => { pushes++; } });
  let writes = 0;
  const serialize = guard._serialize.bind(guard);
  guard._serialize = () => { writes++; return serialize(); };
  const base = Date.now();
  guard.recordRateLimits('codex', limits(50), { nowMs: base, source: 'codex-app-server' });
  assert.deepEqual([writes, pushes], [1, 1]);
  const camelSnapshot = guard.recordRateLimits('codex', limits(50), { nowMs: base + 10_000, source: 'codex-app-server' });
  assert.deepEqual([writes, pushes], [1, 1], 'no duplicate write or push');
  assert.equal(camelSnapshot.updatedAt, base + 10_000);
  assert.equal(guard.getSnapshot(['codex'], base + 10_000).codex.quota.updatedAt, base + 10_000, 'freshness is kept in memory');
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).rateLimits.codex.updatedAt, base);
  const snake = { plan_type: 'plus', primary: { used_percent: 50, window_minutes: 300, resets_at: limits(50).primary.resetsAt },
    secondary: { used_percent: 10, window_minutes: 10080, resets_at: limits(50).secondary.resetsAt } };
  guard.recordRateLimits('codex', snake, { nowMs: base + 20_000, source: 'codex-rollout' });
  assert.deepEqual([writes, pushes], [1, 1], 'the same reading from another feed is still a duplicate');
  assert.equal(guard.getSnapshot(['codex'], base + 20_000).codex.quota.source, 'codex-rollout');
  guard.recordRateLimits('codex', limits(50), { nowMs: base + 60_000 });
  assert.deepEqual([writes, pushes], [2, 2], 'a duplicate after 60s is written again');
  guard.recordRateLimits('codex', limits(51), { nowMs: base + 61_000 });
  assert.deepEqual([writes, pushes], [3, 3], 'a changed percentage is written at once');
  guard.recordRateLimits('codex', { ...limits(51), planType: 'pro' }, { nowMs: base + 62_000 });
  assert.equal(writes, 4, 'a plan change is a change');
});

test('backend.refreshQuota is a UI-only mutation that returns the public account summary and never throws', async t => {
  assert.ok(SUPPORTED_UI_RPC_METHODS.includes('backend.refreshQuota'));
  assert.equal(isMutation('backend.refreshQuota'), true);
  const root = temp(t);
  const authPath = join(root, 'auth.json');
  writeAuth(authPath, chatgptAuth(ALICE_TEAM));
  const orch = new Orchestrator({
    paths: getDataPaths(join(root, 'data')), eventBus: { async flush() {} }, backends: { codex: { execute() {} } },
    codexAccountSync: { authPath, env: {}, watch: false, startupDelayMs: 60_000,
      probeLimits: async () => ({ ok: true, mode: 'chatgpt', rateLimits: limits(27) }) }
  });
  t.after(() => orch.shutdown());
  let pushed = 0;
  const router = new UiRpcRouter({ orchestrator: orch, onChange: () => { pushed++; } });
  const reply = await router.invoke({ method: 'backend.refreshQuota', params: { backend: 'codex', force: true } });
  const fp = orch.quotaGuard.currentAccountFp('codex');
  assert.equal(reply.ok, true);
  assert.equal(reply.backend, 'codex');
  assert.deepEqual(reply.account, { fp8: fp.slice(0, 8), mode: 'chatgpt', switchedAt: null, verified: true });
  assert.deepEqual([reply.quotaSync.state, reply.quotaSync.errorCode], ['synced', '']);
  assert.ok(Number.isFinite(reply.quotaSync.lastProbeAt));
  assert.equal(reply.quota.windows[0].usedPercent, 27);
  assert.equal(reply.quota.accountFp8, fp.slice(0, 8));
  assert.equal(pushed, 1, 'the snapshot is pushed');
  scanForSecrets('refreshQuota reply', JSON.stringify(reply), [fp]);
  const health = orch.getBackendHealth().codex;
  assert.deepEqual(Object.keys(health.quotaSync).sort(), ['errorCode', 'lastProbeAt', 'state']);

  assert.equal((await router.invoke({ method: 'backend.refreshQuota', params: { backend: 'codex' } })).throttled, true);
  assert.deepEqual(await router.invoke({ method: 'backend.refreshQuota', params: { backend: 'direct-api' } }),
    { ok: false, code: 'unsupported-backend', error: '这个后端没有可以查询剩余额度的途径。' });

  const disabled = new Orchestrator({ paths: getDataPaths(join(root, 'data2')), eventBus: { async flush() {} }, backends: {}, codexAccountSync: false });
  t.after(() => disabled.shutdown());
  assert.equal((await new UiRpcRouter({ orchestrator: disabled }).invoke({ method: 'backend.refreshQuota', params: { backend: 'codex' } })).code,
    'quota-sync-unavailable');

  const throwing = new UiRpcRouter({ orchestrator: { async refreshBackendQuota() { throw Object.assign(new Error(SECRETS.email), { code: 'boom' }); } } });
  assert.deepEqual(await throwing.invoke({ method: 'backend.refreshQuota', params: { backend: 'codex' } }),
    { ok: false, code: 'boom', error: '刷新额度失败。' });
  const remote = new UiRpcRouter({ orchestrator: {}, remote: async () => { throw new Error('owner unreachable'); } });
  assert.deepEqual(await remote.invoke({ method: 'backend.refreshQuota', params: { backend: 'codex' } }),
    { ok: false, code: 'rpc-error', error: '刷新额度失败。' });
  assert.deepEqual(await new UiRpcRouter({ orchestrator: {} }).invoke({ method: 'backend.refreshQuota', params: {} }),
    { ok: false, code: 'not-supported', error: '当前守护进程不支持刷新额度。' });
});

test('public health drops full fingerprints, identifiers and unknown fields', () => {
  const sanitized = publicBackendHealth({
    backend: 'codex', state: 'ok', lastRunId: 'run', lastSessionId: 'sess',
    account: { fp8: '0123abcd', mode: 'chatgpt', switchedAt: 5, verified: true, fp: '0123abcd0123abcd', accountId: SECRETS.accountTeam },
    quotaSync: { state: 'synced', lastProbeAt: 7, errorCode: '', unsupported: true },
    quota: { windows: [], source: 'codex-account-probe', accountFp: '0123abcd0123abcd', accountFp8: '0123abcd' }
  });
  assert.deepEqual(sanitized, {
    backend: 'codex', state: 'ok',
    account: { fp8: '0123abcd', mode: 'chatgpt', switchedAt: 5, verified: true },
    quotaSync: { state: 'synced', lastProbeAt: 7, errorCode: '' },
    quota: { windows: [], source: 'codex-account-probe', accountFp8: '0123abcd' }
  });
});

test('gemini resume self-heals a damaged vision-binding.json instead of failing the turn', async t => {
  const root = temp(t, 'gem-binding-');
  const cwd = join(root, 'project');
  mkdirSync(cwd);
  const paths = getDataPaths(join(root, 'data'));
  const taskRoot = join(paths.geminiDir, 'gd');
  mkdirSync(taskRoot, { recursive: true });
  const bindingPath = join(taskRoot, 'vision-binding.json');
  writeFileSync(bindingPath, '{"convId":"target","folder":');
  let out;
  const replies = [];
  const backend = createGeminiDesktopBackend({
    paths, thinkingReader: null, isScreenLocked: async () => false, notify() {},
    driver: {
      async dispatchNewTask() { throw new Error('a resumed turn must reply, not dispatch'); },
      async replyToConversation(args) {
        replies.push(args);
        const nonce = readFileSync(join(out, '..', 'TASK.md'), 'utf8').match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
        writeFileSync(join(out, 'RESULT.md'), 'healed');
        writeFileSync(join(out, 'DONE.json'), JSON.stringify({ task_id: 'gd', turn: 2, handoff_nonce: nonce, status: 'completed' }));
        return { ok: true, submitted: true };
      }
    },
    adminClient: {
      paths: { eventsJsonl: join(root, 'events.jsonl') },
      async issueRun({ outboxDir }) { out = outboxDir; return { run_token: 'abc', run_secret: 'def' }; },
      async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
    },
    watchOutbox(dir) {
      out = dir;
      const watcher = new EventEmitter();
      watcher.close = () => {};
      return watcher;
    }
  });
  const result = await backend.execute({
    sessionId: 'gd', runId: 'run_heal', turn: 2, isResume: true, backendSessionId: 'target', prompt: '继续',
    permission: 'read-only', settings: { platforms: { 'gemini-desktop': {} } }, model: 'neon', effectiveCwd: cwd, images: [],
    registerAbortHandler() {}, async onBackendSessionId() {}, async onUsage() {}, onEvent() {}, onStatusLine() {}
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.finalText, 'healed');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].priorFolder, '', 'a damaged binding means no prior folder to detach');
  assert.equal(existsSync(bindingPath), false, 'the damaged binding is removed');
  assert.equal(readdirSync(taskRoot).includes('vision-binding.json'), false);
});

const dispatch = (f, extra = {}) => f.orch.run({ backend: 'codex', cwd: f.cwd, prompt: 'test', permission: 'read-only', ...extra });

async function finished(f, { runId }) {
  await f.orch.runPromises.get(runId);
  return f.db.call('getRun', { runId });
}

// Switch at an actual await boundary, independently of SQLite worker scheduling.
function switchAfterDb(t, f, method, auth) {
  const call = f.db.call.bind(f.db);
  let armed = true;
  t.mock.method(f.db, 'call', async (name, ...args) => {
    const result = await call(name, ...args);
    if (armed && name === method) {
      armed = false;
      writeAuth(f.authPath, chatgptAuth(auth));
    }
    return result;
  });
}

for (const transport of ['exec', 'app-server']) {
  test(`P1-1 ${transport} filters diagnostics before status, logs, SQLite and list`, async t => {
    const bin = join(temp(t), 'codex');
    const identity = `${SECRETS.email} account_id=raw-123 "chatgpt_user_id":"raw-456" accountId: ${SECRETS.accountTeam}`;
    const messages = [
      '401 Unauthorized: private-reason ' + identity,
      'service unavailable ' + identity,
      'usage limit reached, try again in 10 minutes ' + identity
    ];
    const statuses = [], results = [];
    const f = await orchestratorFixture(t, {
      async execute(ctx) {
        const message = messages[results.length];
        writeFileSync(bin, '#!' + process.execPath + '\n' + String.raw`
const send = x => process.stdout.write(JSON.stringify(x) + '\n');
const message = ${JSON.stringify(message)};
if (process.argv[2] === 'app-server') {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const x = JSON.parse(line);
    if (x.method === 'initialize') send({ id: x.id, error: { code: -32000, message } });
  });
} else {
  process.stdin.resume().on('end', () => {
    send({ type: 'error', message });
    send({ type: 'turn.failed', error: { message } });
    process.stderr.write(message);
    process.exitCode = 1;
  });
}
`, { mode: 0o700 });
        const result = await createCodexBackend({ codexBin: bin, paths: f.paths }).execute({
          ...ctx, startFingerprint: { ...ctx.startFingerprint, transport },
          onStatusLine(text, phase) { statuses.push(text); ctx.onStatusLine(text, phase); }
        });
        results.push(result);
        return result;
      }
    });
    for (const expected of ['auth_required', 'failed', 'paused_quota']) {
      const ref = await dispatch(f);
      const row = await finished(f, ref);
      assert.equal(row.status, expected, row.errorMessage);
      if (expected === 'auth_required') assert.equal(row.errorMessage, 'Codex 认证失败，请运行 codex login 重新登录。');
      else if (expected === 'failed') {
        assert.match(row.errorMessage, /service unavailable/);
        assert.ok(f.logs.some(([name]) => name === 'run_terminal_issue'));
      } else {
        assert.match(row.errorMessage, /usage limit/);
        assert.equal(results.at(-1).quotaInfo.estimated, false);
      }
      const events = await f.db.call('getRunEvents', { runId: ref.runId });
      const listed = await f.orch.list({});
      assert.ok(listed.sessions.some(s => s.sessionId === ref.sessionId && s.latestSummary));
      scanForSecrets('diagnostics', JSON.stringify({ results, statuses, row, events, listed, logs: f.logs }),
        ['private-reason', 'raw-123', 'raw-456']);
    }
  });

  test(`P1-7 ${transport} resume requires actual quota evidence in the rollout`, async t => {
    const bin = join(temp(t), 'codex');
    const old = tokenLine(parentTotals, rolloutLimits(100)) + '\n';
    const unrelated = JSON.stringify({ payload: { type: 'task_started', note: '新任务 token_count', rate_limits: rolloutLimits(99) } }) + '\n';
    const read = (total, percent) => tokenLine(total, rolloutLimits(percent)) + '\n';
    for (const [name, next, expected] of [
      ['metadata', old + unrelated, null],
      ['identical-token', old + old, 100],
      ['changed-limits', read(parentTotals, 11), 11],
      ['advanced-usage', read(freshTotals, 100), 100]
    ]) {
      const threadId = 'resume-' + transport + '-' + name;
      const path = join(sessionsDir, 'rollout-' + threadId + '.jsonl');
      mkdirSync(sessionsDir, { recursive: true });
      writeFileSync(path, old);
      writeFileSync(bin, '#!' + process.execPath + '\n' + String.raw`
const change = () => require('node:fs').writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(next)});
if (process.argv[2] === 'app-server') {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const x = JSON.parse(line), p = x.params || {};
    const send = body => process.stdout.write(JSON.stringify({ id: x.id, ...body }) + '\n');
    if (x.method === 'initialize') send({ result: {} });
    if (x.method === 'config/read') send({ result: { config: { web_search: 'disabled' } } });
    if (x.method === 'thread/resume') send({ result: { thread: { id: p.threadId }, cwd: p.cwd, model: p.model,
      approvalPolicy: 'never', sandbox: { type: 'readOnly' } } });
    if (x.method === 'turn/start') { change(); send({ error: { code: -32000, message: 'test failure' } }); }
  });
} else {
  process.stdin.resume().on('end', () => { change(); process.stderr.write('test failure'); process.exitCode = 1; });
}
`, { mode: 0o700 });
      const f = forkCtx(t, { isFork: false, isResume: true, backendSessionId: threadId, startFingerprint: { transport } });
      const result = await createCodexBackend({ codexBin: bin, paths: getDataPaths(temp(t)) }).execute(f.ctx);
      assert.match(result.errorMessage, /test failure/);
      assert.deepEqual(f.rate.map(r => r.raw.primary.used_percent), expected == null ? [] : [expected], name);
    }
  });
}

for (const fork of [false, true]) {
  test(`P1-2 ${fork ? 'fork' : 'run'} re-reads auth 100ms after A→B even with A cooling down`, async t => {
    let clock = Date.now();
    const f = await orchestratorFixture(t, {
      now: () => clock,
      async execute(ctx) {
        await ctx.onBackendSessionId('thread-' + ctx.runId);
        ctx.onRateLimits(limits(37), 'codex-app-server');
        return { status: 'completed', finalText: 'ok' };
      }
    });
    const parent = await dispatch(f);
    await finished(f, parent);
    const guard = f.orch.quotaGuard;
    const alice = guard.currentAccountFp('codex');
    guard.recordHit('codex', hit(), { runId: 'on-a' });
    clock += 100;
    writeAuth(f.authPath, chatgptAuth(BOB_SOLO));
    const ref = fork ? await f.orch.fork({ sessionId: parent.sessionId, prompt: 'fork' }) : await dispatch(f);
    assert.equal((await finished(f, ref)).status, 'completed');
    const bob = guard.currentAccountFp('codex');
    assert.notEqual(bob, alice);
    assert.equal(guard.rateLimits.get('codex').accountFp, bob);
    assert.equal(guard.rateLimits.get('codex').windows[0].usedPercent, 37);
    assert.equal(guard.accountShelf.get('codex').get(alice).cooldown.lastRunId, 'on-a');
  });
}

test('P1-2 launch binds the post-recordProcessLaunch account to both quota and cooldown', async t => {
  const f = await orchestratorFixture(t, {
    async execute(ctx) {
      ctx.onRateLimits(limits(100), 'codex-app-server');
      return { status: 'failed', errorCode: 'quota-exceeded', errorMessage: 'usage limit', quotaInfo: hit() };
    }
  });
  const guard = f.orch.quotaGuard;
  const alice = guard.currentAccountFp('codex');
  switchAfterDb(t, f, 'recordProcessLaunch', BOB_SOLO);
  assert.equal((await finished(f, await dispatch(f))).status, 'paused_quota');
  const bob = guard.currentAccountFp('codex');
  assert.notEqual(bob, alice);
  assert.equal(guard.cooldowns.get('codex').accountFp, bob);
  assert.equal(guard.rateLimits.get('codex').accountFp, bob);
  assert.equal(guard.accountShelf.get('codex').get(alice).rateLimits.windows[0].usedPercent, 20);
});

function switchTo(f, account) {
  writeAuth(f.authPath, chatgptAuth(account));
  return f.orch.checkBackendAccount('codex', { force: true }).fp;
}

test('P1-3 A→B→A rejects a later B hit, a missing run id and a mismatched account for run and fork', async t => {
  const f = await orchestratorFixture(t, {
    async execute(ctx) {
      await ctx.onBackendSessionId('thread-' + ctx.runId);
      return { status: 'completed', finalText: 'ok' };
    }
  });
  const parent = await dispatch(f);
  await finished(f, parent);
  const guard = f.orch.quotaGuard;
  const a = guard.recordHit('codex', hit(), { runId: 'a', nowMs: Date.now() - 1000 });
  const bob = switchTo(f, BOB_SOLO);
  const b = guard.recordHit('codex', hit(), { runId: 'b' });
  switchTo(f, ALICE_TEAM);
  const retry = { bypassCooldown: true, expectedCooldownHitAt: a.hitAt, expectedCooldownRunId: 'a' };
  for (const [i, snapshot] of [
    { expectedCooldownHitAt: b.hitAt, expectedCooldownRunId: 'b' },
    { expectedCooldownHitAt: b.hitAt },
    { expectedCooldownRunId: '' },
    { expectedCooldownAccountFp: bob }
  ].entries()) {
    const params = { ...retry, ...snapshot, prompt: 'retry ' + i };
    await assert.rejects(dispatch(f, params), { code: 'backend-quota-cooldown' });
    await assert.rejects(f.orch.fork({ sessionId: parent.sessionId, ...params }), { code: 'backend-quota-cooldown' });
    assert.equal(guard.getActive('codex').lastRunId, 'a');
  }
  assert.equal((await finished(f, await dispatch(f, retry))).status, 'completed');
  assert.equal(guard.getActive('codex'), null);
});

for (const boundary of ['acceptRun', 'recordProcessLaunch']) {
  test(`P1-3 switch back to A during ${boundary} revokes B bypass even on identical hit and run id`, async t => {
    let calls = 0;
    const f = await orchestratorFixture(t, { async execute() { calls++; return { status: 'completed' }; } });
    const guard = f.orch.quotaGuard;
    const hitAt = Date.now();
    const record = () => guard.recordHit('codex', hit(), { runId: 'same', nowMs: hitAt });
    const alice = record().accountFp;
    switchTo(f, BOB_SOLO);
    record();
    switchAfterDb(t, f, boundary, ALICE_TEAM);
    const ref = await dispatch(f, { bypassCooldown: true, expectedCooldownHitAt: hitAt, expectedCooldownRunId: 'same' });
    const row = await finished(f, ref);
    assert.equal(row.status, 'paused_quota');
    assert.equal(row.errorCode, 'backend-quota-cooldown');
    assert.equal(calls, 0);
    assert.equal(guard.cooldowns.get('codex').accountFp, alice);
  });
}

test('P1-4 launch aborts the probe, waits for cleanup and discards even a successful late reply', async t => {
  const aborted = Promise.withResolvers(), cleanup = Promise.withResolvers();
  const order = [];
  const f = await orchestratorFixture(t, {
    async probe(n, { signal }) {
      signal.addEventListener('abort', () => { order.push('abort'); aborted.resolve(); }, { once: true });
      await cleanup.promise;
      order.push('cleaned');
      return { ok: true, mode: 'chatgpt', rateLimits: limits(99) };
    },
    async execute(ctx) {
      order.push('execute');
      ctx.onRateLimits(limits(26), 'codex-app-server');
      return { status: 'completed', finalText: 'ok' };
    }
  });
  const probe = f.orch.codexQuotaSync.inflight;
  const ref = await dispatch(f);
  try {
    await Promise.race([aborted.promise, f.orch.runPromises.get(ref.runId)]);
    await settle();
    assert.deepEqual(order, ['abort']);
    assert.equal(f.orch.quotaGuard.rateLimits.has('codex'), false);
  } finally {
    cleanup.resolve();
  }
  assert.equal((await probe).deferred, true);
  assert.equal((await finished(f, ref)).status, 'completed');
  assert.deepEqual(order, ['abort', 'cleaned', 'execute']);
  assert.equal(f.probes.length, 1);
  assert.equal(f.orch.getBackendHealth().codex.quota.windows[0].usedPercent, 26);
});

test('P1-4 the real quota App Server process group is gone before execute', async t => {
  const server = fakeAppServer(t, 'hang');
  const initialized = Promise.withResolvers();
  let aliveAtLaunch;
  const f = await orchestratorFixture(t, {
    probe: (_n, opts) => readCodexAccountLimits({
      ...opts, codexBin: server.bin, cwd: tmpdir(),
      spawnImpl(...args) {
        const child = spawn(...args);
        child.stdout.once('data', () => initialized.resolve());
        return child;
      }
    }),
    async execute(ctx) {
      const pid = server.pid();
      aliveAtLaunch = alive(pid) || (process.platform !== 'win32' && alive(-pid));
      ctx.onRateLimits(limits(23), 'codex-app-server');
      return { status: 'completed', finalText: 'ok' };
    }
  });
  await Promise.race([initialized.promise, f.orch.codexQuotaSync.inflight]);
  assert.equal(alive(server.pid()), true);
  assert.equal((await finished(f, await dispatch(f))).status, 'completed');
  assert.equal(f.probes[0].signal.aborted, true);
  assert.equal(aliveAtLaunch, false);
  assert.equal(f.probes.length, 1);
});

test('P1-4 unresolved probe cleanup blocks another probe and launch until exit is confirmed', async t => {
  let pending = true;
  const f = await orchestratorFixture(t, {
    probe: () => ({ ok: false, code: 'probe-cleanup-unconfirmed', cleanupPending: () => pending }),
    async execute() { return { status: 'completed', finalText: 'ok' }; }
  });
  await settle();
  assert.equal((await f.orch.refreshBackendQuota()).code, 'probe-cleanup-unconfirmed');
  assert.equal((await finished(f, await dispatch(f))).errorCode, 'probe-cleanup-unconfirmed');
  assert.equal(f.probes.length, 1);
  pending = false;
  assert.equal((await finished(f, await dispatch(f))).status, 'completed');
});

test('P1-4 unconfirmed Codex slots defer probes until the last isolation is released', async t => {
  const f = await orchestratorFixture(t);
  await settle();
  f.orch._isolateSlot('one', 'codex', true);
  f.orch._isolateSlot('two', 'codex', true);
  switchTo(f, BOB_SOLO);
  const refresh = await f.orch.refreshBackendQuota({ backend: 'codex', force: true });
  assert.equal(refresh.ok, true);
  assert.equal(refresh.deferred, true);
  assert.equal(f.probes.length, 1);
  f.orch._isolateSlot('one', 'codex', false);
  assert.equal(f.probes.length, 1);
  f.orch._isolateSlot('two', 'codex', false);
  await settle();
  assert.equal(f.probes.length, 2);
  assert.equal(f.orch.getBackendHealth().codex.quotaSync.state, 'synced');
});

test('P1-5 A→B→A discards the original reply and immediately probes A at the same clock tick', async t => {
  const first = Promise.withResolvers(), next = Promise.withResolvers();
  const f = syncFixture(t, { probe: (_opts, n) => n === 1 ? first.promise : next.promise });
  writeAuth(f.authPath, chatgptAuth(ALICE_TEAM));
  f.sync.check({ force: true });
  const pending = f.sync.inflight;
  const epoch = f.sync.accountEpoch;
  for (const account of [BOB_SOLO, ALICE_TEAM]) {
    writeAuth(f.authPath, chatgptAuth(account));
    f.sync.check({ force: true });
  }
  assert.equal(f.sync.accountEpoch, epoch + 2);
  assert.equal(f.probes.length, 1);
  first.resolve({ ok: true, mode: 'chatgpt', rateLimits: limits(99) });
  assert.deepEqual(await pending, { ok: false, code: 'account-changed', discarded: true });
  assert.equal(f.guard.rateLimits.size, 0);
  assert.equal(f.probes.length, 2);
  next.resolve({ ok: true, mode: 'chatgpt', rateLimits: limits(8) });
  await f.sync.inflight;
  assert.equal(f.guard.getSnapshot(['codex']).codex.quota.windows[0].usedPercent, 8);
  assert.equal((await f.sync.requestProbe()).throttled, true);
});

test('P1-8 refreshQuota returns a real timeout with the public snapshot and preserves throttle success', async t => {
  let clock = Date.now();
  const f = await orchestratorFixture(t, {
    now: () => clock,
    probe: n => n === 1 ? { ok: true, mode: 'chatgpt', rateLimits: limits(42) } : { ok: false, code: 'probe-timeout' }
  });
  await settle();
  clock += 60_001;
  const router = new UiRpcRouter({ orchestrator: f.orch });
  const request = () => router.invoke({ method: 'backend.refreshQuota', params: { backend: 'codex', force: true } });
  const result = await request();
  const { account, quotaSync, quota } = publicBackendHealth(f.orch.getBackendHealth().codex);
  assert.deepEqual(result, { ok: false, code: 'probe-timeout', error: '刷新额度失败，请稍后重试。',
    backend: 'codex', account, quotaSync, quota });
  assert.equal(quota.windows[0].usedPercent, 42);
  assert.equal(quotaSync.state, 'error');
  const throttled = await request();
  assert.equal(throttled.ok, true);
  assert.equal(throttled.throttled, true);
  t.mock.method(f.orch.codexQuotaSync, 'requestProbe', async () => ({ ok: false }));
  assert.equal((await request()).code, 'quota-probe-failed');
});

for (const shelf of [false, true]) {
  const backend = 'gemini-desktop', a = 'a'.repeat(16), b = 'b'.repeat(16);
  test('review: success releases only that model and keeps the remaining reminder, shelf=' + shelf, t => {
    const guard = new QuotaGuard(), now = Date.now();
    t.after(() => guard.dispose());
    guard.switchAccount(backend, a);
    for (const [model, ms] of [['neon', 60000], ['helium', 120000]]) {
      guard.recordHit(backend, { isQuota: true, resetAtMs: now + ms }, { nowMs: now, model });
    }
    guard.scheduleReminder(backend);
    if (shelf) guard.switchAccount(backend, b);
    const success = startedAtMs => guard.recordSuccess(backend, { startedAtMs, model: 'neon', accountFp: a });
    assert.equal(success(now), false);
    assert.equal(success(now + 1), true);
    if (shelf) guard.switchAccount(backend, a);
    assert.equal(guard.getActive(backend, now, 'neon'), null);
    const left = guard.getActive(backend, now);
    assert.equal(left?.model, 'helium');
    assert.equal(left.remindAtMs, now + 120000);
    assert.equal(guard.recordSuccess(backend, { startedAtMs: now + 2, model: 'helium' }), true);
    assert.equal(guard.getActive(backend), null);
  });

  test('review: model estimates survive restart and never shorten an exact deadline, shelf=' + shelf, t => {
    const dir = mkdtempSync(join(tmpdir(), 'quota-models-')), now = Date.now();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const statePath = join(dir, 'quota.json');
    let guard = new QuotaGuard({ statePath });
    guard.switchAccount(backend, a);
    if (shelf) guard.switchAccount(backend, b);
    const hitModel = (model, ms, estimated) => guard.recordHit(backend,
      { isQuota: true, resetAtMs: now + ms, estimated }, { accountFp: a, model });
    hitModel('neon', 120000, false);
    hitModel('helium', 60000, true);
    const disk = JSON.parse(readFileSync(statePath));
    const rec = shelf ? disk.accountShelf[backend][a].cooldown : disk.cooldowns[backend];
    assert.equal(rec.resetAtMs, now + 60000);
    assert.equal(rec.estimated, true);
    assert.equal(rec.until.neon, now + 120000);
    guard = new QuotaGuard({ statePath });
    hitModel('neon', 30000, true);
    if (shelf) guard.switchAccount(backend, a);
    const active = model => guard.getActive(backend, now, model);
    assert.equal(active('neon').resetAtMs, now + 120000);
    assert.equal(active('neon').estimated, false);
    assert.equal(active('helium').estimated, true);
    assert.equal(active('').estimated, true);
    assert.equal(guard.getActive(backend, now + 62000).estimated, false);
    delete rec.estimatedByModel;
    rec.estimated = false;
    writeFileSync(statePath, JSON.stringify(disk));
    guard = new QuotaGuard({ statePath });
    if (shelf) guard.switchAccount(backend, a);
    assert.equal(active('neon').estimated, false);
  });
}

for (const backend of ['claude', 'agy', 'codex']) test('review: quota probe identifies ' + backend, async t => {
  const guard = new QuotaGuard();
  const sync = new AccountQuotaSync({ backend, guard, readAccount: () => ({ state: 'known', fp: 'a'.repeat(16) }),
    probeLimits: async () => ({ ok: true, rateLimits: { primary: { usedPercent: 10 } } }) });
  t.after(() => sync.dispose());
  assert.equal((await sync.requestProbe()).state, 'synced');
  assert.equal(guard.getSnapshot([backend])[backend].quota.source, backend + '-account-probe');
  sync.cleanupPending = () => true;
  await assert.rejects(sync.cancelProbeForRun(), { code: 'probe-cleanup-unconfirmed', message: new RegExp(backend, 'i') });
});

test('review: an earlier exact reset does not prevent revising another model’s estimate', () => {
  const guard = new QuotaGuard(), backend = 'gemini-desktop', now = Date.now();
  const hit = (model, ms, estimated) => guard.recordHit(backend,
    { isQuota: true, resetAtMs: now + ms, estimated }, { model, nowMs: now });
  hit('neon', 60000, false);
  hit('helium', 120000, true);
  hit('helium', 90000, true);
  assert.equal(guard.getActive(backend, now, 'helium').resetAtMs, now + 90000);
  assert.equal(guard.getActive(backend, now).estimated, false);
});
