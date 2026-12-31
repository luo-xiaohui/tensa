import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { scopeMcpRequest } from '../src/core/host-scope.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { UiRpcRouter, SUPPORTED_UI_RPC_METHODS, isMutation } from '../src/core/ui-router.mjs';
import { DbClient } from '../src/db/client.mjs';
import { runMigrations } from '../src/db/schema.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import {
  TOKEN_PARTS,
  USAGE_INSIGHTS_METHOD,
  coverageNote,
  fmtDuration,
  fmtPct,
  fmtTokens,
  fmtUsd,
  groupCells,
  isPartialCost,
  normalizeUsageDays,
  sumCells,
  usageBuckets,
  usageChart
} from '../src/ui/shared/usage-insights-model.mjs';
import { createMiniReact, createStore, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';

async function setupFixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'usage-insights-')));
  const paths = getDataPaths(join(dir, 'data'));
  mkdirSync(paths.backupsDir, { recursive: true });
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  t.after(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await db.start();
  const orchestrator = new Orchestrator({
    db,
    paths,
    settingsStore: { get: createDefaultSettings },
    eventBus: { notifyRunStatus() {} }
  });
  const router = new UiRpcRouter({ orchestrator });
  return { dir, paths, db, orchestrator, router };
}

async function seedSessionAndRun(db, {
  sessionId,
  runId,
  backend = 'claude',
  model = 'claude-sonnet-4-6',
  title = '',
  ownerKey = '',
  usage = null
}) {
  const now = Date.now();
  await db.call('acceptRun', {
    session: {
      sessionId,
      backend,
      model,
      permission: 'read-only',
      title: title || `Session ${sessionId}`,
      cwd: '/tmp',
      effectiveCwd: '/tmp',
      ownerKey,
      startFingerprint: {}
    },
    run: {
      runId,
      backend,
      model,
      permission: 'read-only',
      turn: 1,
      promptSummary: 'test',
      createdAt: now
    }
  });
  await db.call('finalizeRun', { runId, sessionId, status: 'completed' });
  if (usage) {
    await db.call('upsertUsage', {
      runId,
      sessionId,
      backend,
      model,
      ...usage
    });
  }
}

test('schema migration adds usage_source, last_usage_json, and idx_usage_updated on legacy DBs', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'usage-mig-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'legacy.db');
  const backupsDir = join(dir, 'backups');
  mkdirSync(backupsDir, { recursive: true });

  // Create a legacy v8 usage_metrics table without the new Wave 5C columns/index
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY, owner_key TEXT NOT NULL DEFAULT '');
    CREATE TABLE runs (run_id TEXT PRIMARY KEY, session_id TEXT NOT NULL);
    CREATE TABLE usage_metrics (
      run_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      backend TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      context_tokens INTEGER,
      context_window INTEGER,
      compact_window INTEGER,
      compact_source TEXT NOT NULL DEFAULT 'none',
      input_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_create_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_ttl TEXT NOT NULL DEFAULT '',
      cost_usd REAL,
      speed_tps REAL,
      thinking_tokens INTEGER,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO sessions VALUES ('s_old', '');
    INSERT INTO runs VALUES ('r_old', 's_old');
    INSERT INTO usage_metrics (run_id, session_id, backend, input_tokens, output_tokens, updated_at)
      VALUES ('r_old', 's_old', 'codex', 100, 50, 1700000000000);
    PRAGMA user_version = 8;
  `);

  runMigrations(raw);

  const cols = raw.prepare('PRAGMA table_info(usage_metrics)').all().map(c => c.name);
  assert.ok(cols.includes('usage_source'));
  assert.ok(cols.includes('last_usage_json'));
  const idx = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_usage_updated'").get();
  assert.equal(idx?.name, 'idx_usage_updated');
  const legacyRow = raw.prepare('SELECT usage_source, last_usage_json FROM usage_metrics WHERE run_id = ?').get('r_old');
  assert.equal(legacyRow.usage_source, '');
  assert.equal(legacyRow.last_usage_json, '');
  raw.close();
});

test('upsertUsage persists usageSource, fallback inference, and caps oversized lastUsage JSON', async t => {
  const { db } = await setupFixture(t);

  await seedSessionAndRun(db, {
    sessionId: 's_reported',
    runId: 'r_reported',
    backend: 'claude',
    usage: {
      inputTokens: 1000,
      cacheReadTokens: 2000,
      outputTokens: 500,
      costUsd: 0.0125,
      lastUsage: { step: 3, inputTokens: 250, outputTokens: 120 }
    }
  });
  await seedSessionAndRun(db, {
    sessionId: 's_derived',
    runId: 'r_derived',
    backend: 'codex',
    usage: {
      inputTokens: 800,
      outputTokens: 200,
      costUsd: null,
      lastUsage: { bigBlob: 'x'.repeat(8000), step: 1 }
    }
  });
  await seedSessionAndRun(db, {
    sessionId: 's_estimated',
    runId: 'r_estimated',
    backend: 'agy',
    usage: {
      inputTokens: 100,
      outputTokens: 50,
      usageSource: 'estimated'
    }
  });
  await seedSessionAndRun(db, {
    sessionId: 's_empty',
    runId: 'r_empty',
    backend: 'gemini-desktop',
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      costUsd: null
    }
  });

  const r1 = await db.call('getRun', { runId: 'r_reported' });
  assert.equal(r1.usage.usageSource, 'reported');
  assert.deepEqual(r1.usage.lastUsage, { step: 3, inputTokens: 250, outputTokens: 120 });
  assert.equal(r1.usage.costUsd, 0.0125);

  const r2 = await db.call('getRun', { runId: 'r_derived' });
  assert.equal(r2.usage.usageSource, 'derived');
  assert.equal(r2.usage.costUsd, null);
  assert.ok(r2.usage.lastUsage && typeof r2.usage.lastUsage === 'object');
  assert.ok(JSON.stringify(r2.usage.lastUsage).length <= 4096);

  const r3 = await db.call('getRun', { runId: 'r_estimated' });
  assert.equal(r3.usage.usageSource, 'estimated');

  const r4 = await db.call('getRun', { runId: 'r_empty' });
  assert.equal(r4.usage.usageSource, '');
});

test('getUsageInsights aggregates across backends, ranges, hostKinds, and enforces honest cost accuracy', async t => {
  const { db, router } = await setupFixture(t);
  const now = Date.now();
  const dayMs = 86_400_000;

  // 1. Claude (reported cost, 2 days ago, antigravity host)
  await seedSessionAndRun(db, {
    sessionId: 's_claude_1',
    runId: 'r_claude_1',
    backend: 'claude',
    model: 'claude-sonnet-4-6',
    title: 'Claude Refactor',
    ownerKey: '',
    usage: {
      inputTokens: 1000,
      cacheReadTokens: 3000,
      cacheCreateTokens: 1000,
      outputTokens: 500,
      thinkingTokens: 200,
      costUsd: 0.15,
      updatedAt: now - 2 * dayMs
    }
  });

  // 2. Codex subscription (no cost reported, today, claude host)
  await seedSessionAndRun(db, {
    sessionId: 's_codex_1',
    runId: 'r_codex_1',
    backend: 'codex',
    model: 'gpt-5.4',
    title: 'Codex Audit',
    ownerKey: 'claude',
    usage: {
      inputTokens: 2000,
      cacheReadTokens: 2000,
      cacheCreateTokens: 0,
      outputTokens: 1000,
      thinkingTokens: 350,
      costUsd: null,
      updatedAt: now - 1000
    }
  });

  // 3. Gemini Desktop (no cost reported, 15 days ago, antigravity host)
  await seedSessionAndRun(db, {
    sessionId: 's_gem_1',
    runId: 'r_gem_1',
    backend: 'gemini-desktop',
    model: 'gemini-2.5-pro',
    title: 'Gemini UI Check',
    ownerKey: '',
    usage: {
      inputTokens: 500,
      cacheReadTokens: 0,
      outputTokens: 300,
      costUsd: null,
      updatedAt: now - 15 * dayMs
    }
  });

  // 4. Old run (100 days ago, only visible in days=0)
  await seedSessionAndRun(db, {
    sessionId: 's_old_1',
    runId: 'r_old_1',
    backend: 'claude',
    model: 'claude-opus-4-6',
    title: 'Ancient Run',
    ownerKey: '',
    usage: {
      inputTokens: 10000,
      cacheReadTokens: 0,
      outputTokens: 2000,
      costUsd: 1.25,
      updatedAt: now - 100 * dayMs
    }
  });

  // Default / invalid days normalizes to 30
  const invalidRes = await router.invoke({ method: USAGE_INSIGHTS_METHOD, params: { days: 42 } });
  assert.equal(invalidRes.range.days, 30);
  assert.equal(invalidRes.totals.runs, 3);
  assert.equal(invalidRes.totals.sessions, 3);
  assert.equal(invalidRes.totals.inputTokens, 3500);
  assert.equal(invalidRes.totals.cacheReadTokens, 5000);
  assert.equal(invalidRes.totals.cacheSavedTokens, 5000);
  assert.equal(invalidRes.totals.cacheCreateTokens, 1000);
  assert.equal(invalidRes.totals.outputTokens, 1800);
  // Codex thinkingTokens (350) are preserved in thinkingTokens metric but NOT double-counted into totalTokens
  assert.equal(invalidRes.totals.thinkingTokens, 550);
  assert.equal(invalidRes.totals.totalTokens, 11500);
  assert.equal(invalidRes.totals.costUsd, 0.15);
  assert.equal(invalidRes.totals.reportedCostRuns, 1);
  assert.equal(invalidRes.totals.missingCostRuns, 2);
  assert.equal(invalidRes.totals.costComplete, false);
  // cacheHitRatio = 5000 / (3500 + 5000 + 1000) = 5000 / 9500 = 0.5263
  assert.equal(invalidRes.totals.cacheHitRatio, 0.5263);

  // byBackend honest accuracy check
  const byBk = Object.fromEntries(invalidRes.byBackend.map(b => [b.backend, b]));
  assert.equal(byBk.claude.costUsd, 0.15);
  assert.equal(byBk.claude.costComplete, true);
  assert.equal(byBk.codex.costUsd, 0);
  assert.equal(byBk.codex.reportedCostRuns, 0);
  assert.equal(byBk.codex.missingCostRuns, 1);
  assert.equal(byBk.codex.costComplete, false);
  assert.equal(byBk['gemini-desktop'].costUsd, 0);
  assert.equal(byBk['gemini-desktop'].costComplete, false);

  // byDay sorted ascending
  assert.ok(invalidRes.byDay.length >= 2);
  for (let i = 1; i < invalidRes.byDay.length; i++) {
    assert.ok(invalidRes.byDay[i - 1].day < invalidRes.byDay[i].day);
  }

  // cells add up to the totals and carry the outcome of each run
  const sum = key => invalidRes.cells.reduce((n, c) => n + (c[key] ?? 0), 0);
  assert.equal(sum('runs'), invalidRes.totals.runs);
  assert.equal(sum('completed'), 3);
  assert.equal(sum('totalTokens'), invalidRes.totals.totalTokens);
  const cells = Object.fromEntries(invalidRes.cells.map(c => [c.backend, c]));
  assert.ok(cells.codex.costUsd > 0 && cells.codex.costUsd === cells.codex.estimatedCostUsd, 'an unreported cost is estimated');
  assert.equal(cells.claude.costUsd, 0.15, 'a reported cost is never replaced by an estimate');
  assert.equal(cells.claude.estimatedCostUsd, 0);
  assert.deepEqual(invalidRes.pricing.models.map(m => [m.backend, m.pricedAs]).filter(([b]) => b === 'codex'), [['codex', 'gpt-5.4']]);
  assert.equal(cells.codex.model, 'gpt-5.4');
  assert.deepEqual(invalidRes.topSessionsByBackend['gemini-desktop'].map(x => x.sessionId), ['s_gem_1']);

  // topSessions sorted by totalTokens DESC, unbilled session has costUsd: null
  assert.equal(invalidRes.topSessions[0].sessionId, 's_claude_1');
  assert.equal(invalidRes.topSessions[0].costUsd, 0.15);
  assert.equal(invalidRes.topSessions[1].sessionId, 's_codex_1');
  assert.equal(invalidRes.topSessions[1].costUsd, null);
  assert.equal(invalidRes.topSessions[1].hostKind, 'claude');

  // 7-day range excludes 15-day and 100-day runs
  const res7 = await router.invoke({ method: USAGE_INSIGHTS_METHOD, params: { days: 7 } });
  assert.equal(res7.range.days, 7);
  assert.equal(res7.totals.runs, 2);

  // All history (days = 0) includes 100-day run
  const resAll = await router.invoke({ method: USAGE_INSIGHTS_METHOD, params: { days: 0 } });
  assert.equal(resAll.range.days, 0);
  assert.equal(resAll.range.sinceMs, 0);
  assert.equal(resAll.totals.runs, 4);
  assert.equal(resAll.totals.costUsd, 1.4);

  // Filter by backend + hostKind
  const claudeOnly = await router.invoke({ method: USAGE_INSIGHTS_METHOD, params: { days: 0, backend: 'claude' } });
  assert.equal(claudeOnly.totals.runs, 2);
  assert.equal(claudeOnly.totals.costComplete, true);

  const hostClaude = await router.invoke({ method: USAGE_INSIGHTS_METHOD, params: { days: 30, hostKind: 'claude' } });
  assert.equal(hostClaude.totals.runs, 1);
  assert.equal(hostClaude.topSessions[0].sessionId, 's_codex_1');

  const hostAgy = await router.invoke({ method: USAGE_INSIGHTS_METHOD, params: { days: 30, hostKind: 'antigravity' } });
  assert.equal(hostAgy.totals.runs, 2);
});

test('usage.insights is strictly UI-only (not mutation, not exposed to MCP or sidecar-proxy)', async t => {
  const { paths, orchestrator } = await setupFixture(t);
  assert.equal(SUPPORTED_UI_RPC_METHODS.includes(USAGE_INSIGHTS_METHOD), true);
  assert.equal(isMutation(USAGE_INSIGHTS_METHOD), false);
  const daemon = new SubagentsDaemon({ dataDir: paths.root });
  daemon.orchestrator = orchestrator;
  const status = await daemon._buildStatusPayload();
  assert.equal(status.supportedMethods.includes(USAGE_INSIGHTS_METHOD), true);
  assert.equal(daemon._isMethodAllowedForRole('mcp', USAGE_INSIGHTS_METHOD), false);
  assert.equal(daemon._isMethodAllowedForRole('sidecar-proxy', USAGE_INSIGHTS_METHOD), false);
  await assert.rejects(
    scopeMcpRequest(null, { hostKind: 'antigravity', ownerKey: '' }, 'panel.read', { method: USAGE_INSIGHTS_METHOD }),
    { code: 'host-scope-denied' }
  );
});

test('usage-insights-model pure helpers format tokens, ratios, USD, KPIs, and daily bars', () => {
  assert.equal(normalizeUsageDays(7), 7);
  assert.equal(normalizeUsageDays(0), 0);
  assert.equal(normalizeUsageDays(999), 30);
  assert.equal(fmtTokens(0), '0');
  assert.equal(fmtTokens(950), '950');
  assert.equal(fmtTokens(12500), '12.5K');
  assert.equal(fmtTokens(1_500_000), '1.50M');
  assert.equal(fmtPct(0.5263), '52.6%');
  assert.equal(fmtUsd(null), '—');
  assert.equal(fmtUsd(0.0042), '$0.0042');
  assert.equal(fmtUsd(1.25), '$1.25');
  assert.equal(fmtUsd(1426.4), '$1,426.40');
  assert.deepEqual([0, 30_000, 119_000, 3_600_000, 5_460_000, 400 * 3_600_000 + 60_000].map(fmtDuration),
    ['0 分', '不到 1 分', '2 分', '1 小时', '1 小时 31 分', '400 小时']);
});

const cell = (day, backend, over = {}) => ({ day, backend, model: 'm', runs: 1, completed: 1, unfinished: 0, stopped: 0,
  durationMs: 60_000, totalTokens: 0, cacheReadTokens: 0, costUsd: null, ...over });

test('usage totals never turn missing data into zero, and the completion rate skips stopped runs', () => {
  const gemini = cell('2026-12-18', 'gemini-desktop', { runs: 5, completed: 2, unfinished: 1, stopped: 1 });
  const claude = cell('2026-12-19', 'claude', { totalTokens: 100, costUsd: 0 });
  assert.equal(sumCells([gemini]).tokens, null);
  assert.equal(sumCells([gemini]).cost, null);
  assert.equal(sumCells([claude]).cost, 0, 'a reported zero is still a report');
  assert.equal(sumCells([gemini]).rate, 2 / 3);
  assert.equal(sumCells([cell('2026-12-18', 'agy', { completed: 0, stopped: 1 })]).rate, null);
  assert.equal(coverageNote([gemini, claude], 'cost'), '只含 Claude');
  assert.equal(coverageNote([gemini, claude, cell('2026-12-19', 'codex', { totalTokens: 5 })], 'tokens'), '不含 Gemini');
  assert.equal(coverageNote([claude], 'cost'), '', 'nothing to explain when every backend shown reports it');
  assert.deepEqual(groupCells([gemini, claude, claude], 'model').map(g => [g.backend, g.runs]), [['claude', 2], ['gemini-desktop', 5]], 'most tokens first');
});

test('a cost is partial only when a used model has no price', () => {
  assert.equal(isPartialCost(sumCells([cell('2026-12-19', 'claude', { costUsd: 0.5 }), cell('2026-12-19', 'codex', { unpricedRuns: 2 })])), true);
  assert.equal(isPartialCost(sumCells([cell('2026-12-19', 'claude', { costUsd: 0.5 })])), false);
  assert.equal(isPartialCost(sumCells([cell('2026-12-19', 'codex', { unpricedRuns: 2 })])), false, 'without any cost there is nothing partial');
});

test('the four token parts add up to the total, and the hit rate is a share of the input', () => {
  const total = sumCells([cell('2026-12-19', 'claude', { totalTokens: 1000, inputTokens: 50, cacheReadTokens: 800, cacheCreateTokens: 50 })]);
  assert.equal(TOKEN_PARTS.reduce((n, [key]) => n + total[key], 0), total.tokens);
  assert.equal(total.output, 100);
  assert.equal(total.hitRate, 800 / 900);
});

test('the overall and the per-backend top ten are cut separately', async t => {
  const { db, paths, router } = await setupFixture(t);
  const now = Date.now();
  for (let i = 1; i <= 11; i++) await seedSessionAndRun(db, { sessionId: `s_${i}`, runId: `r_${i}`, backend: 'gemini-desktop', usage: { updatedAt: now - 100_000 + i * 1000 } });
  // The newer a session, the shorter it ran: both orders are exact opposites.
  const raw = new DatabaseSync(paths.stateDb);
  for (let i = 1; i <= 11; i++) raw.prepare('UPDATE runs SET started_at = ?, ended_at = ? WHERE run_id = ?').run(now - 50_000, now - 50_000 + (12 - i) * 1000, `r_${i}`);
  raw.close();
  const res = await router.invoke({ method: USAGE_INSIGHTS_METHOD, params: { days: 30 } });
  assert.deepEqual(res.topSessions.map(s => s.sessionId), Array.from({ length: 10 }, (_, i) => `s_${11 - i}`));
  assert.deepEqual(res.topSessionsByBackend['gemini-desktop'].map(s => s.sessionId), Array.from({ length: 10 }, (_, i) => `s_${i + 1}`));
});

test('usage chart keeps empty days, stacks backends in a fixed order and switches to weeks for long ranges', () => {
  const until = new Date(2026, 11, 21, 9).getTime();
  const cells = [cell('2026-12-18', 'claude', { runs: 2 }), cell('2026-12-18', 'gemini-desktop'), cell('2026-12-20', 'claude', { runs: 9 })];
  const chart = usageChart(cells, 'runs', until);
  assert.deepEqual(chart.bars.map(b => [b.label, b.value]), [['12-18', 3], ['12-19', 0], ['12-20', 9], ['12-21', 0]]);
  assert.deepEqual(chart.series, ['gemini-desktop', 'claude']);
  assert.deepEqual(chart.bars[0].parts.map(p => p.backend), ['gemini-desktop', 'claude']);
  assert.ok(chart.max >= 9 && chart.ticks.at(-1).value === chart.max);
  assert.deepEqual(usageChart(cells, 'tokens', until).series, [], 'nobody reported tokens');
  const millions = usageChart([cell('2026-12-20', 'claude', { totalTokens: 3.2e8 })], 'tokens', until);
  assert.deepEqual(millions.ticks.map(t => t.label), ['0', '200M', '400M']);

  const long = usageBuckets([cell('2026-09-02', 'codex'), cell('2026-12-20', 'codex')], until);
  assert.equal(long[0].from, '2026-08-31', 'weeks start on Monday');
  assert.equal(long.flatMap(b => b.cells).length, 2, 'no record is lost when days merge');
  assert.equal(usageBuckets([], until).length, 0);
  assert.equal(usageBuckets([{ day: 'invalid' }, ...cells], until).length, 4);
  const weeks = usageBuckets(cells, '2026-12-21', 45, '2026-09-23');
  assert.equal(weeks.length, 14);
  assert.equal(weeks[0].from, '2026-09-21');
});

test('SettingsView lazy-loads UsageInsightsPanel only on usage mode, supports range/refresh/navigation, and preserves existing anchors', async t => {
  const original = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  t.after(() => { globalThis.document = original; });

  const { R, expand, flushEffects } = createMiniReact();
  const { store } = createStore();
  const rpcCalls = [];
  const navigated = [];

  const mockPayload = {
    range: { days: 30, fromDay: '2026-11-20', untilDay: '2026-12-19', sinceMs: new Date(2026, 10, 20).getTime(), untilMs: new Date(2026, 11, 20, 1).getTime() },
    totals: {
      runs: 3, sessions: 2, inputTokens: 3000, cacheReadTokens: 5000, cacheCreateTokens: 500,
      outputTokens: 1500, thinkingTokens: 0, totalTokens: 10000, cacheHitRatio: 0.5882,
      cacheSavedTokens: 5000, costUsd: 0.24, reportedCostRuns: 1, missingCostRuns: 2, costComplete: false
    },
    byBackend: [
      { backend: 'claude', runs: 1, sessions: 1, totalTokens: 6000, cacheHitRatio: 0.7, costUsd: 0.24, reportedCostRuns: 1, missingCostRuns: 0, costComplete: true, usageSources: ['reported'] },
      { backend: 'codex', runs: 2, sessions: 1, totalTokens: 4000, cacheHitRatio: 0.4, costUsd: 0, reportedCostRuns: 0, missingCostRuns: 2, costComplete: false, usageSources: ['derived'] }
    ],
    byDay: [
      { day: '2026-12-18', runs: 1, inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 500, totalTokens: 3500, costUsd: 0.24 },
      { day: '2026-12-19', runs: 2, inputTokens: 2000, cacheReadTokens: 3000, outputTokens: 1000, totalTokens: 6500, costUsd: 0 }
    ],
    topSessions: [
      { sessionId: 'sess_top_1', title: 'Wave 5C Build', backend: 'claude', model: 'claude-sonnet-4-6', hostKind: 'antigravity', runs: 1, totalTokens: 6000, cacheReadTokens: 4200, cacheHitRatio: 0.7, costUsd: 0.24, usageSource: 'reported', updatedAt: Date.now() }
    ],
    cells: [
      { day: '2026-12-18', backend: 'claude', model: 'claude-sonnet-4-6', runs: 1, completed: 1, unfinished: 0, stopped: 0, durationMs: 120000, totalTokens: 6000, cacheReadTokens: 4200, costUsd: 0.24 },
      { day: '2026-12-19', backend: 'gemini-desktop', model: 'neon', runs: 2, completed: 1, unfinished: 1, stopped: 0, durationMs: 240000, totalTokens: 0, cacheReadTokens: 0, costUsd: null }
    ],
    topSessionsByBackend: {}
  };

  store.supportsMethod = () => true;
  store.request = async (method, params) => {
    rpcCalls.push([method, params]);
    if (method === USAGE_INSIGHTS_METHOD) return mockPayload;
    return {};
  };

  const { SettingsView } = createSettingsView({ UI: createUiKit({ React: R }), store });
  const render = () => expand(R.createElement(SettingsView, { onNavigateSession: sid => navigated.push(sid) }));
  const get = id => findByTestId(render(), 'agysub-' + id);
  const flush = async () => { render(); flushEffects(); await Promise.resolve(); await Promise.resolve(); };

  // Nothing is queried before the usage page is opened.
  settingsPage.open('health');
  await flush();
  assert.equal(rpcCalls.filter(([m]) => m === USAGE_INSIGHTS_METHOD).length, 0);
  get('settings-page-usage').props.onClick();
  await flush();
  assert.deepEqual(rpcCalls.filter(([m]) => m === USAGE_INSIGHTS_METHOD), [[USAGE_INSIGHTS_METHOD, { days: 30 }]]);
  const anchors = () => findAll(render(), n => n.props?.id?.startsWith('pref-')).map(n => n.props.id);
  assert.deepEqual(anchors(), ['pref-usage']);

  const tree = render();
  const fullText = textOf(tree);
  assert.match(textOf(findByTestId(tree, 'agysub-usage-kpi-cost')), /费用\$0\.240后端上报 · 只含 Claude · 订阅不扣费/);
  assert.match(textOf(findByTestId(tree, 'agysub-usage-kpi-runs')), /3完成率 66\.7% · 未完成 1/);
  for (const id of ['kpi-tokens', 'kpi-cost', 'kpi-runs', 'kpi-duration', 'mix', 'backends', 'trend'])
    assert.ok(findByTestId(tree, 'agysub-usage-' + id), id);
  assert.match(fullText, /每天的 Token/);

  const columns = findAll(tree, n => n.props?.className === 'asub-usage-bar-col');
  assert.equal(columns.length, 30);
  assert.match(columns.at(-1).props['aria-label'], /^12-19/);

  // The picked metric is the one the chart draws
  const queries = () => rpcCalls.filter(([m]) => m === USAGE_INSIGHTS_METHOD).length;
  const before = queries();
  assert.equal(get('usage-kpi-tokens').props['aria-pressed'], true);
  get('usage-kpi-duration').props.onClick();
  assert.equal(get('usage-kpi-duration').props['aria-pressed'], true);
  assert.match(textOf(get('usage-legend')), /总耗时/);
  assert.equal(get('usage-mix'), null, 'the token breakdown belongs to the token chart');

  // Filtering to a backend without tokens says so instead of showing 0, and an unplottable metric falls back
  get('usage-kpi-tokens').props.onClick();
  get('usage-only-gemini-desktop').props.onClick();
  assert.match(textOf(get('usage-kpi-tokens')), /Token—Gemini 不提供/);
  assert.equal(get('usage-kpi-tokens').props.disabled, true);
  assert.equal(get('usage-kpi-runs').props['aria-pressed'], true);
  assert.equal(queries(), before, 'filters need no new query');
  get('usage-only-all').props.onClick();
  assert.equal(get('usage-tab-price'), null, 'an older background service sends no prices');

  // Range switch & manual refresh
  get('usage-range-7').props.onClick();
  await flush();
  assert.deepEqual(rpcCalls.at(-1), [USAGE_INSIGHTS_METHOD, { days: 7 }]);

  get('usage-refresh').props.onClick();
  await flush();
  assert.deepEqual(rpcCalls.at(-1), [USAGE_INSIGHTS_METHOD, { days: 7 }]);

  // Top session click -> onNavigateSession
  get('usage-tab-session').props.onClick();
  get('usage-session-sess_top_1').props.onClick();
  assert.deepEqual(navigated, ['sess_top_1']);
});

test('UI redlines: zero innerHTML, dangerouslySetInnerHTML, window.confirm, backdrop-filter, or node:* in usage UI files', () => {
  const files = [
    'src/ui/shared/usage-insights-model.mjs',
    'src/ui/native/components/usage-insights-panel.mjs',
    'src/ui/native/styles.mjs'
  ];
  const forbidden = /\b(innerHTML|dangerouslySetInnerHTML|window\.confirm)\b|backdrop-filter|['"]node:/;
  for (const rel of files) {
    const content = readFileSync(join(process.cwd(), rel), 'utf8');
    assert.equal(forbidden.test(content), false, `Forbidden pattern found in ${rel}`);
  }
});

test('a sorted column keeps what is not reported at the end, and a chosen range shows every day', async () => {
  const { sortRows, usageBuckets } = await import('../src/ui/shared/usage-insights-model.mjs');
  const rows = [{ id: 'a', cost: 2 }, { id: 'b', cost: null }, { id: 'c', cost: 5 }];
  const ids = descending => sortRows(rows, r => r.cost, descending).map(r => r.id).join('');
  assert.equal(ids(true), 'cab');
  assert.equal(ids(false), 'acb');
  const until = new Date(2026, 11, 31, 12).getTime();
  const cells = [{ day: '2026-12-30' }];
  assert.equal(usageBuckets(cells, until).length, 2);
  assert.equal(usageBuckets(cells, until, 45, until - 6 * 86_400_000).length, 7);
});

test('worker starts at local midnight six calendar days ago and returns inclusive dates', async t => {
  const { db } = await setupFixture(t);
  const start = new Date();
  start.setDate(start.getDate() - 6);
  start.setHours(0, 0, 0, 0);
  for (const offset of [-1, 0]) await seedSessionAndRun(db, {
    sessionId: 's' + offset, runId: 'r' + offset, usage: { inputTokens: 10, updatedAt: start.getTime() + offset }
  });
  const { range, cells } = await db.call('getUsageInsights', { days: 7 });
  assert.equal(range.sinceMs, start.getTime());
  assert.equal(range.fromDay, cells[0].day);
  assert.equal(range.untilDay, new Date(range.untilMs).toLocaleDateString('sv-SE'));
  assert.equal(cells.length, 1);
});

test('chart uses inclusive service dates across month and daylight saving changes', t => {
  const old = process.env.TZ;
  t.after(() => { if (old == null) delete process.env.TZ; else process.env.TZ = old; });
  process.env.TZ = 'America/New_York';
  for (const [from, until] of [['2026-02-24', '2026-03-02'], ['2026-03-03', '2026-03-09'], ['2026-10-27', '2026-11-02']]) {
    const bars = usageBuckets([{ day: until }, { day: '2026-01-01' }], until, 45, from);
    assert.equal(bars.length, 7);
    assert.equal(bars[0].from, from);
    assert.equal(bars.at(-1).to, until);
    assert.equal(bars.flatMap(b => b.cells).length, 1);
  }
});
