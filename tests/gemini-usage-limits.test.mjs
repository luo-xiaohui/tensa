import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseGeminiUsageLimits } from '../src/backends/gemini-desktop/ax-parsers.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { DesktopRuntime } from '../src/backends/gemini-desktop/desktop-runtime.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { panelStatus } from '../src/core/panel-actions.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { quotaCells } from '../src/ui/native/components/quota-strip.mjs';

const backend = 'gemini-desktop';
const texts = ['About reaching 100% usage', 'Updated 1 min ago', 'Current usage', '1% used', 'Resets at 23:14',
  'Weekly limit', '7% used', 'Resets Jan 5 at 17:14', 'Use AI credits', '0 credits remaining'];
const local = (...args) => new Date(...args).getTime();

test('Usage limits reads local 24h and 12h clocks across midnight and New Year', () => {
  const now = local(2026, 11, 31, 22);
  const expected = {
    primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: local(2026, 11, 31, 23, 14) },
    secondary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: local(2027, 0, 5, 17, 14) }
  };
  assert.deepEqual(parseGeminiUsageLimits(texts, now), expected);
  assert.deepEqual(parseGeminiUsageLimits(['Updated just now', '1% used', 'Resets at 11:14 PM',
    'Weekly limit', '7% used', 'Resets Jan 5 at 5:14 PM'], now), expected);
  assert.equal(parseGeminiUsageLimits(['0% used', 'Resets at 12:05 AM'], now).primary.resetsAt, local(2027, 0, 1, 0, 5));
});

test('localized percentages survive unknown reset strings and missing windows', () => {
  assert.deepEqual(parseGeminiUsageLimits(['已使用 １５％', '稍后', '每周上限', '已用 100 %', '???']), {
    primary: { usedPercent: 15, windowDurationMins: 300 },
    secondary: { usedPercent: 100, windowDurationMins: 10080 }
  });
  assert.equal(parseGeminiUsageLimits(['Weekly limit', '3,5 %']).secondary.usedPercent, 3.5);
  assert.equal(parseGeminiUsageLimits(['Updated 1 min ago', '110% used', '0 credits remaining']), null);
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-usage-'));
  const paths = getDataPaths(dir);
  const runtime = new DesktopRuntime();
  const f = { runtime, calls: [], fp: 'a'.repeat(16), reply: () => ({ ok: true, texts }) };
  const driver = createNativeDriver(runtime, {
    launchApp: assert.fail,
    runHelper: async (command, args, opts) => {
      assert.equal(command, 'usage-limits');
      assert.ok(runtime.isGuiLocked());
      assert.equal(opts.timeoutMs, 4500);
      f.calls.push(args);
      return f.reply(args);
    }
  });
  const adapter = createGeminiDesktopBackend({ driver, paths });
  const orch = f.orch = new Orchestrator({
    paths, backends: { [backend]: adapter }, codexAccountSync: false,
    geminiAccount: { read: () => f.fp && ({ state: 'known', mode: 'unknown', fp: f.fp }) },
    db: { call: async () => [backend] }, eventBus: { async flush() {} }
  });
  f.sync = orch.quotaSyncs[backend];
  f.manual = () => orch.refreshBackendQuota({ backend, force: true });
  f.snapshot = () => orch.quotaGuard.getSnapshot([backend])[backend];
  t.after(async () => {
    await orch.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return f;
}

test('only explicit refresh may open from the panel, skips are quiet and retain their codes', async t => {
  const f = fixture(t);
  f.sync.settledAt = f.sync.startupDelayMs = 0;
  f.reply = () => ({ ok: true, skipped: true, code: 'settings-closed' });
  const health = f.orch.getBackendHealth();
  assert.deepEqual(quotaCells(health), []);
  await f.sync.inflight;
  assert.equal(f.snapshot().quotaSync.state, 'idle');
  assert.equal(f.snapshot().quotaSync.errorCode, '');
  assert.deepEqual(f.calls, [{ allowOpen: false, fresh: false }]);
  for (const code of ['settings-in-use', 'gemini-not-running']) {
    f.reply = () => ({ ok: true, skipped: true, code });
    const reply = await f.manual();
    assert.equal(reply.ok, true);
    assert.equal(reply.code, code);
    assert.equal(reply.error, undefined);
    assert.deepEqual(f.calls.at(-1), { allowOpen: true, fresh: false });
    assert.deepEqual(quotaCells({ [backend]: f.snapshot() }), []);
  }
});

test('desktop sync uses the existing panel action, verifies accounts and leaves real cooldowns alone', async t => {
  const f = fixture(t);
  const guard = f.orch.quotaGuard;
  f.reply = () => ({ ok: true, texts: ['100% used', '7% used'] });
  const reply = await f.manual();
  assert.equal(reply.quota.source, 'gemini-desktop-account-probe');
  assert.equal(guard.getActive(backend), null);
  const panel = await panelStatus(f.orch, 'claude');
  assert.deepEqual(panel.refreshableBackends, [backend]);
  assert.equal(quotaCells(panel.quotaOverview)[0].value, '0%');
  assert.equal(panel.quotaOverview[backend].quota.accountFp8, undefined);
  guard.recordHit(backend, { isQuota: true, resetAtMs: Date.now() + 60000 }, { model: 'neon' });
  f.reply = () => ({ ok: true, texts });
  await f.manual();
  assert.equal(guard.getActive(backend).model, 'neon');
  f.reply = () => { f.fp = 'b'.repeat(16); return { ok: true, texts }; };
  assert.equal((await f.manual()).code, 'account-changed');
  assert.equal(f.snapshot().quota, undefined);
  assert.equal(guard.getActive(backend), null);
  f.fp = null;
  assert.equal((await f.manual()).code, 'no-account');
  f.fp = 'a'.repeat(16);
  f.orch.checkBackendAccount(backend, { force: true });
  assert.equal(f.snapshot().quota.windows[0].usedPercent, 1);
  assert.equal(guard.getActive(backend).model, 'neon');
});

test('quota is read while Gemini works, and takes its turn at the controls', async t => {
  const f = fixture(t);
  f.orch.activeRuns.set('running', { backend });
  let pending;
  await f.runtime.withGuiLock(async () => {
    pending = f.manual();
    await new Promise(done => setTimeout(done, 20));
    assert.deepEqual(f.calls, [], 'never beside another operation');
  });
  const reply = await pending;
  assert.equal(reply.deferred, undefined);
  assert.equal(reply.quota.windows[0].usedPercent, 1);
  assert.deepEqual(f.calls, [{ allowOpen: true, fresh: false }]);
  // A run nobody can account for may still be at the controls.
  f.orch.isolatedSlotsByBackend.set(backend, 1);
  assert.equal((await f.manual()).deferred, true);
  f.orch.isolatedSlotsByBackend.clear();
  f.orch.activeRuns.clear();
});

test('controls that stay taken are no failure, and a dispatch does not wait for them', async t => {
  const runtime = new DesktopRuntime();
  const driver = createNativeDriver(runtime, { launchApp: assert.fail, runHelper: assert.fail });
  const busy = { skipped: true, code: 'gemini-busy' };
  await runtime.withGuiLock(async () => {
    assert.deepEqual(await driver.readUsageLimits({ timeoutMs: 1 }), busy);
    assert.deepEqual(await driver.readUsageLimits({ timeoutMs: 1, waitMs: 20, routine: true }), busy);
  });
  assert.equal(runtime.isGuiLocked(), false);
  // Asked again in a minute, not after the ten that follow an answer.
  const f = fixture(t);
  f.sync.probeLimits = async () => busy;
  await f.sync.requestProbe({ reason: 'health' });
  assert.equal((await f.sync.requestProbe({ reason: 'health' })).throttled, true);
  f.sync.now = () => Date.now() + 61_000;
  assert.equal((await f.sync.requestProbe({ reason: 'health' })).code, 'gemini-busy');
});

test('looking at the panel asks for an old quota only once the panel has had time to open', async t => {
  const f = fixture(t);
  f.sync.settledAt = 0;
  f.sync.startupDelayMs = 30;
  f.orch.getBackendHealth();
  f.orch.getBackendHealth();
  assert.equal(f.sync.inflight, null);
  await new Promise(done => setTimeout(done, 60));
  await f.sync.inflight;
  assert.deepEqual(f.calls, [{ allowOpen: false, fresh: false }], 'once, however often it was looked at');
});

test('a temporary account read failure keeps real quota errors scoped to their model', t => {
  const f = fixture(t);
  const guard = f.orch.quotaGuard, now = Date.now();
  f.fp = null;
  f.orch.checkBackendAccount(backend, { force: true });
  guard.recordHit(backend, { isQuota: true, resetAtMs: now + 60000 }, { model: 'neon', nowMs: now, accountVerified: false });
  assert.equal(guard.getActive(backend, now, 'helium'), null);
  guard.recordSuccess(backend, { startedAtMs: now + 1, model: 'helium', accountVerified: false });
  assert.equal(guard.getActive(backend, now, 'neon').temporary, true);
});

test('reset times are read in the zone of the Gemini process', () => {
  const now = Date.UTC(2027, 0, 1, 3, 0);
  const limits = parseGeminiUsageLimits(['Current usage', '1% used', 'Resets at 23:14', 'Weekly limit', '7% used', 'Resets Jan 5 at 17:14'], now, 'America/Los_Angeles');
  assert.equal(limits.primary.resetsAt, Date.UTC(2027, 0, 1, 7, 14));
  assert.equal(limits.secondary.resetsAt, Date.UTC(2027, 0, 6, 1, 14));
});
