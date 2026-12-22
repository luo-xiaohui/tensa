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
  USAGE_INSIGHTS_METHOD,
  backendCostLabel,
  costStatusText,
  dailyTrendBars,
  fmtPct,
  fmtTokens,
  fmtUsd,
  kpiSummary,
  normalizeUsageDays,
  usageSourceLabel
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
  assert.match(costStatusText({ runs: 2, costComplete: false }), /仅含已上报费用，部分后端未上报账单/);
  assert.equal(usageSourceLabel('reported'), '后端上报用量');
  assert.equal(backendCostLabel({ runs: 1, reportedCostRuns: 0, costComplete: false, costUsd: 0 }), '费用未上报');
  assert.equal(backendCostLabel({ runs: 1, reportedCostRuns: 1, costComplete: true, costUsd: 0 }), '$0.00');

  const kpis = kpiSummary({
    totals: {
      runs: 3, sessions: 2, inputTokens: 1000, cacheReadTokens: 2000, cacheSavedTokens: 2000,
      outputTokens: 500, totalTokens: 3500, cacheHitRatio: 0.6667, costUsd: 0.12,
      reportedCostRuns: 1, missingCostRuns: 2, costComplete: false
    }
  });
  assert.equal(kpis.length, 4);
  assert.equal(kpis[2].incomplete, true);

  const bars = dailyTrendBars([
    { day: '2026-12-18', runs: 1, totalTokens: 1000, cacheReadTokens: 500, costUsd: 0.01 },
    { day: '2026-12-19', runs: 2, totalTokens: 2000, cacheReadTokens: 1000, costUsd: 0.02 }
  ]);
  assert.equal(bars.length, 2);
  assert.equal(bars[0].shortDay, '12-18');
  assert.equal(bars[1].heightPct, 100);
  assert.equal(bars[1].cachePct, 50);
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
    range: { days: 30, sinceMs: 1, untilMs: 2 },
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
    ]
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

  // Default 'all' mode includes #pref-usage and loads usage.insights({ days: 30 })
  await flush();
  assert.deepEqual(rpcCalls.filter(([m]) => m === USAGE_INSIGHTS_METHOD), [[USAGE_INSIGHTS_METHOD, { days: 30 }]]);
  const anchors = () => findAll(render(), n => n.props?.id?.startsWith('pref-')).map(n => n.props.id);
  assert.deepEqual(anchors(), ['pref-health', 'pref-storage', 'pref-usage', 'pref-global', 'pref-backends', 'pref-advanced']);
  assert.ok(get('settings-mode-usage'));

  // Switch to 'usage' mode -> focuses exclusively on #pref-usage
  get('settings-mode-usage').props.onClick();
  await flush();
  assert.deepEqual(anchors(), ['pref-usage']);

  const tree = render();
  const fullText = textOf(tree);
  assert.match(fullText, /仅含已上报费用，部分后端未上报账单/);
  assert.match(fullText, /\$0\.24/);
  assert.match(fullText, /费用未上报/);
  assert.ok(findByTestId(tree, 'agysub-usage-kpi-tokens'));
  assert.ok(findByTestId(tree, 'agysub-usage-kpi-cache'));
  assert.ok(findByTestId(tree, 'agysub-usage-kpi-cost'));
  assert.ok(findByTestId(tree, 'agysub-usage-kpi-runs'));
  assert.ok(findByTestId(tree, 'agysub-usage-backends'));
  assert.ok(findByTestId(tree, 'agysub-usage-trend'));

  // Range switch & manual refresh
  get('usage-range-7').props.onClick();
  await flush();
  assert.deepEqual(rpcCalls.at(-1), [USAGE_INSIGHTS_METHOD, { days: 7 }]);

  get('usage-refresh').props.onClick();
  await flush();
  assert.deepEqual(rpcCalls.at(-1), [USAGE_INSIGHTS_METHOD, { days: 7 }]);

  // Top session click -> onNavigateSession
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
