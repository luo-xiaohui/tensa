import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { isWaitingApproval } from '../src/ui/native/shared.mjs';
import {
  isSweepableOverviewRow,
  isSweptRow,
  createHostSurfaces
} from '../src/ui/native/components/overview-and-aux.mjs';
import { describeHistoryStatus } from '../src/ui/native/components/workspace-helpers.mjs';
import { groupHistory } from '../src/ui/native/components/workspace-sidebar.mjs';
import { geminiPanelHealth } from '../src/ui/web/navigation.mjs';
import { healthLabels } from '../src/ui/shared/diagnostics-model.mjs';
import {
  formatQuotaHealthPills,
  describeBackendTrafficLight
} from '../src/ui/shared/attention-inbox.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import {
  buildGeminiDiagnostics,
  createSettingsView
} from '../src/ui/native/components/settings-view.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const TestReact = {
  ...React,
  useSyncExternalStore: (_sub, getSnap) => getSnap()
};

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (/\.(m?js|css)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const PERMS = [
  { value: 'read-only', title: '只读' },
  { value: 'workspace-write', title: '编辑' },
  { value: 'workspace-exec', title: '编辑与命令' },
  { value: 'full-access', title: '完全访问' }
];

// --- Item 1: Overview cleaned-worktree archived sweep + showSwept collapse button ---
test('Item 1: isSweepableOverviewRow whitelists archived+cleaned worktree rows and blocks active/uncleaned archived', () => {
  const cleanedArchived = {
    sessionId: 's1',
    status: 'archived',
    archived: true,
    worktreeStatus: 'cleaned',
    latestRunStatus: 'completed',
    updatedAt: 1000
  };
  assert.equal(isSweepableOverviewRow(cleanedArchived), true);
  assert.equal(isSweptRow(cleanedArchived, { cutoff: 2000 }), true);

  assert.equal(isSweepableOverviewRow({
    sessionId: 's2',
    status: 'archived',
    worktreeStatus: 'active',
    latestRunStatus: 'completed'
  }), false);

  assert.equal(isSweepableOverviewRow({
    sessionId: 's3',
    status: 'archived',
    worktreeStatus: 'cleaned',
    hasActiveRun: true
  }), false);

  assert.equal(isSweepableOverviewRow({
    sessionId: 's4',
    status: 'archived',
    worktreeStatus: 'cleaned',
    latestRunStatus: 'cancel_unconfirmed'
  }), false);

  assert.equal(isSweepableOverviewRow({
    sessionId: 's5',
    status: 'completed',
    latestRunStatus: 'completed'
  }), true);
});

test('Item 1: OverviewSubagents keeps toggle-swept collapse button visible whenever showSwept is active', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/ui/native/components/overview-and-aux.mjs'), 'utf8');
  assert.match(src, /const showSwept = Boolean\(sameConv && sweep\.showSwept\)/);
  assert.match(src, /\(sweptConvSessions\.length > 0 \|\| showSwept\) && h\('button'/);
  assert.match(src, /if \(!approvalError && !showSwept && primaryList\.length === 0/);
});

// --- Item 2: Unified isWaitingApproval across Overview / AuxTab / Sidebar / Helpers ---
test('Item 2: isWaitingApproval rejects all terminal & archived statuses and detects both waiting_approval and approval_required', () => {
  const terminals = [
    'completed', 'failed', 'cancelled', 'canceled', 'interrupted',
    'input_required', 'auth_required', 'cancel_unconfirmed', 'paused_quota', 'archived'
  ];
  for (const st of terminals) {
    assert.equal(isWaitingApproval({
      status: st,
      latestRunStatus: st,
      latestStatusPhase: 'waiting_approval'
    }), false, `terminal ${st} must not be waiting approval`);
    assert.equal(isWaitingApproval({
      status: st,
      latestRunStatus: st,
      latestStatusPhase: 'approval_required'
    }), false, `terminal ${st} must not be approval_required`);
  }

  assert.equal(isWaitingApproval({
    status: 'running',
    archived: true,
    latestStatusPhase: 'waiting_approval'
  }), false);

  assert.equal(isWaitingApproval({
    status: 'running',
    latestRunStatus: 'running',
    latestStatusPhase: 'waiting_approval'
  }), true);

  assert.equal(isWaitingApproval({
    status: 'idle',
    latestStatusPhase: 'approval_required'
  }), true);

  assert.equal(isWaitingApproval({
    status: 'waiting_approval'
  }), true);

  assert.equal(isWaitingApproval({
    status: 'running',
    latestRunStatus: 'approval_required'
  }), true);
});

test('Item 2: describeHistoryStatus aligns with unified isWaitingApproval', () => {
  assert.equal(describeHistoryStatus({
    status: 'running',
    latestRunStatus: 'running',
    latestStatusPhase: 'approval_required'
  }).label, '待审批');

  assert.equal(describeHistoryStatus({
    status: 'completed',
    latestRunStatus: 'completed',
    latestStatusPhase: 'waiting_approval'
  }).label, '');

  assert.equal(describeHistoryStatus({
    status: 'failed',
    latestRunStatus: 'failed',
    latestStatusPhase: 'approval_required'
  }).label, '失败');
});

test('Item 2: AuxSubagentTab marks approval_required as data-waiting-approval and ignores terminal residue', () => {
  const mkStore = sessions => ({
    state: {
      sessions,
      auxSessionId: sessions[0].sessionId,
      auxSelected: true,
      status: {},
      details: new Map()
    },
    subscribeSlices: () => () => {},
    getSliceVersion: () => 1
  });
  const UI = { R: TestReact, h: React.createElement, Icon: () => null };
  const Widgets = { StatusIcon: () => null, SubagentContextRing: () => null };
  const adapter = { currentConversationId: () => 'c1' };
  const actions = { activateAuxTab: () => {}, closeAuxPane: () => {}, openInAuxPane: () => {} };

  const activeHtml = renderToStaticMarkup(React.createElement(
    createHostSurfaces({
      UI, Widgets,
      store: mkStore([{ sessionId: 's-live', status: 'idle', latestStatusPhase: 'approval_required' }]),
      adapter, actions
    }).AuxSubagentTab,
    { sessionId: 's-live' }
  ));
  assert.match(activeHtml, /data-waiting-approval="true"/);

  const terminalHtml = renderToStaticMarkup(React.createElement(
    createHostSurfaces({
      UI, Widgets,
      store: mkStore([{ sessionId: 's-done', status: 'completed', latestRunStatus: 'completed', latestStatusPhase: 'waiting_approval' }]),
      adapter, actions
    }).AuxSubagentTab,
    { sessionId: 's-done' }
  ));
  assert.doesNotMatch(terminalHtml, /data-waiting-approval="true"/);
});

// --- Item 3: Sidebar grouping (cancel_unconfirmed, archived flag, terminal states) + auto-select alignment ---
test('Item 3: groupHistory classifies cancel_unconfirmed as active, archived flag as archived, and terminal states as finished', () => {
  const rows = [
    { sessionId: 'arch-status', conversationId: 'c1', status: 'archived', updatedAt: 10 },
    { sessionId: 'arch-flag', conversationId: 'c1', status: 'completed', archived: true, updatedAt: 20 },
    { sessionId: 'cancel-unconf', conversationId: 'c1', status: 'cancel_unconfirmed', updatedAt: 30 },
    { sessionId: 'cancel-unconf-run', conversationId: 'c1', status: 'running', latestRunStatus: 'cancel_unconfirmed', updatedAt: 35 },
    { sessionId: 'attn-approval', conversationId: 'c1', status: 'running', latestStatusPhase: 'approval_required', updatedAt: 40 },
    { sessionId: 'term-input', conversationId: 'c1', status: 'input_required', updatedAt: 50 },
    { sessionId: 'term-auth', conversationId: 'c1', status: 'auth_required', updatedAt: 60 },
    { sessionId: 'term-quota', conversationId: 'c1', status: 'paused_quota', updatedAt: 70 },
    { sessionId: 'done', conversationId: 'c1', status: 'completed', updatedAt: 80 }
  ];
  const g = groupHistory(rows, true);
  assert.deepEqual(g.archivedSessions.map(s => s.sessionId), ['arch-flag', 'arch-status']);
  assert.deepEqual(g.attentionSessions.map(s => s.sessionId), ['attn-approval']);
  assert.deepEqual(g.activeSessions.map(s => s.sessionId), ['cancel-unconf-run', 'cancel-unconf']);
  assert.deepEqual(g.finishedSessions.map(s => s.sessionId), ['done', 'term-quota', 'term-auth', 'term-input']);
});

test('Item 3: workspace-sidebar removes dead imports and workspace auto-selects by groupHistory visual order', () => {
  const sidebarSrc = fs.readFileSync(path.join(ROOT, 'src/ui/native/components/workspace-sidebar.mjs'), 'utf8');
  assert.doesNotMatch(sidebarSrc, /\bcompareAttentionFirst\b/);
  assert.doesNotMatch(sidebarSrc, /\bneedsIntervention\b/);

  const wsSrc = fs.readFileSync(path.join(ROOT, 'src/ui/native/components/workspace.mjs'), 'utf8');
  assert.match(wsSrc, /const grouped = groupHistory\(candidates, sessionScoped\)/);
  assert.match(wsSrc, /grouped\.attentionSessions/);
});

// --- Item 4: Embedded panel geminiPanelHealth adapts optional cua-driver ---
test('Item 4: geminiPanelHealth returns ready when available and driver is not forced to cua', () => {
  assert.deepEqual(
    geminiPanelHealth({ available: true, cuaCompat: { ok: false, daemon: 'offline' } }),
    { ready: true, text: '就绪' }
  );
  assert.deepEqual(
    geminiPanelHealth({ available: true, desktopDriver: 'auto', checks: { cuaCompat: { ok: false, state: 'unavailable' } } }),
    { ready: true, text: '就绪' }
  );
  assert.deepEqual(
    geminiPanelHealth({ available: true, desktopDriver: 'native', cuaCompat: { ok: false, daemon: 'offline' } }),
    { ready: true, text: '就绪' }
  );
  assert.deepEqual(
    geminiPanelHealth({ available: true, desktopDriver: 'cua', cuaCompat: { ok: false, daemon: 'offline' } }),
    { ready: false, text: '不可用 · 守护进程未运行' }
  );
  assert.deepEqual(
    geminiPanelHealth({ available: false, error: 'Native Helper 不可用', cuaCompat: { ok: false, daemon: 'offline' } }),
    { ready: false, text: '不可用 · Native Helper 不可用' }
  );
  assert.equal(
    geminiPanelHealth({ available: null, cuaCompat: { ok: false, daemon: 'offline' } }),
    null
  );
});

// --- Item 5: SettingsView controlled checks drawer + 5 diagnostic copy fixes ---
test('Item 5: healthLabels does not mislabel auto without active CUA as hybrid', () => {
  const settings = { global: {}, platforms: { 'gemini-desktop': { desktopDriver: 'auto' } } };
  const labelsAutoNoCua = healthLabels('gemini-desktop', settings, { checks: { cuaOptional: { active: false } } }, PERMS);
  assert.ok(labelsAutoNoCua.includes('原生驱动'));
  assert.ok(!labelsAutoNoCua.includes('混合（Native+CUA）'));

  const labelsAutoActiveCua = healthLabels('gemini-desktop', settings, { checks: { cuaOptional: { active: true } } }, PERMS);
  assert.ok(labelsAutoActiveCua.includes('混合（Native+CUA）'));

  const labelsHybrid = healthLabels('gemini-desktop', settings, { activeDriver: 'hybrid' }, PERMS);
  assert.ok(labelsHybrid.includes('混合（Native+CUA）'));

  const labelsCua = healthLabels('gemini-desktop', settings, { activeDriver: 'cua' }, PERMS);
  assert.ok(labelsCua.includes('CUA'));
});

test('Item 5: buildGeminiDiagnostics sets driverTone=err when explicit cua driver is unavailable or incompatible', () => {
  const diagUnavail = buildGeminiDiagnostics({
    policy: { desktopDriver: 'cua' },
    probe: { available: false, checks: { cuaCompat: { ok: false } } }
  });
  const chip1 = diagUnavail.chips.find(c => c.key === 'driver');
  assert.equal(chip1.tone, 'err');

  const diagOk = buildGeminiDiagnostics({
    policy: { desktopDriver: 'cua' },
    probe: { available: true, checks: { cuaCompat: { ok: true } } }
  });
  const chip2 = diagOk.chips.find(c => c.key === 'driver');
  assert.equal(chip2.tone, 'ok');
});

test('Item 5: SettingsView renders 不可用 badge for gemini-desktop, gates cua version suffix, and wires controlled checks drawer', () => {
  const settings = {
    global: { defaultBackend: 'codex', defaultPermission: 'workspace-exec', permissionCeiling: 'full-access', maxConcurrent: 4 },
    platforms: {
      claude: { enabled: true, defaultModel: 'sonnet', defaultPermission: 'workspace-exec', permissionCeiling: 'full-access' },
      codex: { enabled: true, defaultModel: 'gpt-5.4', defaultPermission: 'workspace-exec', permissionCeiling: 'full-access' },
      agy: { enabled: true, defaultModel: 'default', defaultPermission: 'workspace-exec', permissionCeiling: 'full-access' },
      'gemini-desktop': { enabled: true, defaultModel: 'default', desktopDriver: 'auto', defaultPermission: 'workspace-exec', permissionCeiling: 'full-access' }
    }
  };
  const makeStore = (probes, status = { supportedMethods: ['backend.refreshQuota'], backendHealth: {} }) => ({
    state: {
      settings,
      probes,
      probing: false,
      probeError: '',
      status,
      modelCatalog: {},
      storage: null
    },
    subscribeSlices: () => () => {},
    getSliceVersion: () => 1,
    supportsMethod: m => Array.isArray(status.supportedMethods) && status.supportedMethods.includes(m),
    refreshQuota: async () => ({ ok: true }),
    loadSettings: async () => settings,
    loadProbes: async () => probes,
    loadStatus: async () => status
  });
  const UI = {
    R: TestReact,
    h: React.createElement,
    Icon: () => null,
    Switch: ({ checked }) => React.createElement('input', { type: 'checkbox', defaultChecked: checked })
  };

  // Case A: gemini-desktop unavailable (not explicitly uninstalled) -> badge '不可用', no cua suffix when cuaOptional inactive
  const storeA = makeStore({
    claude: { available: true, version: '1.0.0' },
    codex: { available: true, version: '0.50.0' },
    agy: { available: true, version: '2.0.0' },
    'gemini-desktop': {
      available: false,
      version: '3.2.0',
      checks: {
        launcher: { ok: true, installed: true },
        cuaCompat: { ok: false, version: '0.9.1' },
        cuaOptional: { active: false }
      }
    }
  });
  const { SettingsView: SettingsViewA } = createSettingsView({ UI, store: storeA });
  const allPages = View => ['health', 'backends'].map(id => { settingsPage.open(id); return renderToStaticMarkup(React.createElement(View, {})); }).join('');
  const htmlA = allPages(SettingsViewA);
  assert.match(htmlA, /data-testid="agysub-backend-card-gemini-desktop"[^>]*>[\s\S]*?不可用/);
  assert.doesNotMatch(htmlA, /cua v0\.9\.1/);
  assert.match(htmlA, /data-testid="agysub-health-refresh-quota-codex"/);

  // Case B: cuaOptional active -> shows cua version suffix; explicitly uninstalled -> shows '未安装'
  const storeB = makeStore({
    claude: { available: true, version: '1.0.0' },
    codex: { available: true, version: '0.50.0' },
    agy: { available: true, version: '2.0.0' },
    'gemini-desktop': {
      available: false,
      version: '3.2.0',
      checks: {
        launcher: { ok: false, installed: false },
        cuaCompat: { ok: true, version: '0.9.1' },
        cuaOptional: { active: true }
      }
    }
  });
  const { SettingsView: SettingsViewB } = createSettingsView({ UI, store: storeB });
  const htmlB = allPages(SettingsViewB);
  assert.match(htmlB, /v3\.2\.0 · cua v0\.9\.1/);
  assert.match(htmlB, /data-testid="agysub-backend-card-gemini-desktop"[^>]*>[\s\S]*?未安装/);

  // Verify controlled checks drawer logic in source
  const src = fs.readFileSync(path.join(ROOT, 'src/ui/native/components/settings-view.mjs'), 'utf8');
  assert.match(src, /checksOpenOverride/);
  assert.match(src, /onToggle:\s*e\s*=>/);
});

// --- Item 6: Codex account-switch refresh states + rpc-store.refreshQuota + 60s lightweight timer ---
test('Item 6: formatQuotaHealthPills and describeBackendTrafficLight handle probing, deferred-busy, and post-switch empty quota', () => {
  const now = 1_800_000_000_000;

  // 1. probing after account switch
  const probingSwitched = {
    codex: {
      account: { fp8: 'a1b2c3d4', mode: 'chatgpt', switchedAt: now - 5000, verified: true },
      quotaSync: { state: 'probing', lastProbeAt: now - 60_000, errorCode: '' }
    }
  };
  const pillsProbing = formatQuotaHealthPills(probingSwitched, now);
  assert.equal(pillsProbing.length, 1);
  assert.equal(pillsProbing[0].label, 'Codex 切号刷新中…');
  const tlProbing = describeBackendTrafficLight({
    backend: 'codex',
    profile: { enabled: true },
    status: { backendHealth: probingSwitched },
    probes: { codex: { available: true } },
    now
  });
  assert.equal(tlProbing.detail, '切号刷新中…');

  // 2. probing without switch
  const probingPlain = {
    codex: {
      quotaSync: { state: 'probing', lastProbeAt: now - 60_000, errorCode: '' }
    }
  };
  assert.equal(formatQuotaHealthPills(probingPlain, now)[0].label, 'Codex 同步额度中…');

  // 3. deferred-busy
  const deferredBusy = {
    codex: {
      account: { fp8: 'a1b2c3d4', mode: 'chatgpt', switchedAt: now - 2000, verified: true },
      quotaSync: { state: 'deferred-busy', lastProbeAt: 0, errorCode: '' }
    }
  };
  assert.equal(formatQuotaHealthPills(deferredBusy, now)[0].label, 'Codex 任务结束后同步额度');
  const tlDeferred = describeBackendTrafficLight({
    backend: 'codex',
    profile: { enabled: true },
    status: { backendHealth: deferredBusy },
    probes: { codex: { available: true } },
    now
  });
  assert.equal(tlDeferred.detail, '任务结束后同步额度');

  // 4. no quota windows but just switched account -> clear hint instead of blank
  const postSwitchEmpty = {
    codex: {
      account: { fp8: 'deadbeef', mode: 'chatgpt', switchedAt: now - 1000, verified: true },
      quotaSync: { state: 'pending-first-run', lastProbeAt: 0, errorCode: '' }
    }
  };
  const pillsEmpty = formatQuotaHealthPills(postSwitchEmpty, now);
  assert.equal(pillsEmpty.length, 1);
  assert.match(pillsEmpty[0].label, /刚切号/);
  const tlEmpty = describeBackendTrafficLight({
    backend: 'codex',
    profile: { enabled: true },
    status: { backendHealth: postSwitchEmpty },
    probes: { codex: { available: true } },
    now
  });
  assert.match(tlEmpty.detail, /刚切号/);
});

test('Item 6: rpc-store.refreshQuota enforces capability gate, deduplicates concurrent calls, updates status, and fails safely', async () => {
  const calls = [];
  let pendingResolve = null;
  let shouldFail = false;

  const store = createRpcStore({
    transport: raw => {
      const msg = JSON.parse(raw);
      calls.push({ method: msg.method, params: msg.params });
      if (msg.method === 'backend.refreshQuota') {
        if (shouldFail) {
          queueMicrotask(() => store.receive(msg.id, { code: 'probe-timeout', error: 'probe timeout' }));
          return;
        }
        pendingResolve = () => {
          store.receive(msg.id, {
            ok: true,
            backend: 'codex',
            account: { fp8: '11223344', mode: 'chatgpt', switchedAt: 1000, verified: true },
            quotaSync: { state: 'synced', lastProbeAt: 2000, errorCode: '' },
            quota: { windows: [{ id: 'primary', label: '5h', usedPercent: 20 }] }
          });
        };
      } else if (msg.method === 'status.get') {
        queueMicrotask(() => store.receive(msg.id, {
          supportedMethods: ['backend.refreshQuota'],
          backendHealth: {
            codex: {
              account: { fp8: '11223344', mode: 'chatgpt', switchedAt: 1000, verified: true },
              quotaSync: { state: 'synced', lastProbeAt: 2000, errorCode: '' },
              quota: { windows: [{ id: 'primary', label: '5h', usedPercent: 20 }] }
            }
          }
        }));
      }
    }
  });

  // 1. Old daemon without capability -> safe unsupported result, no RPC sent
  const unsup = await store.refreshQuota('codex');
  assert.equal(unsup.ok, false);
  assert.equal(unsup.unsupported, true);
  assert.equal(calls.length, 0);

  // 2. Enable capability and verify concurrent deduplication
  store.state.status = { supportedMethods: ['backend.refreshQuota'], backendHealth: {} };
  const p1 = store.refreshQuota('codex');
  const p2 = store.refreshQuota('codex');
  assert.equal(calls.filter(c => c.method === 'backend.refreshQuota').length, 1);
  assert.deepEqual(calls[0].params, { backend: 'codex', force: true });
  pendingResolve();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(store.state.status.backendHealth.codex.account.fp8, '11223344');

  // 3. Failure falls back safely and releases in-flight lock
  shouldFail = true;
  const rFail = await store.refreshQuota('codex');
  assert.equal(rFail.ok, false);
  assert.match(rFail.error, /probe timeout/);

  store.dispose();
});

test('Item 6: 60s lightweight quota expiry timer exists with cleanup in SettingsView and OverviewSubagents', () => {
  for (const rel of [
    'src/ui/native/components/settings-view.mjs',
    'src/ui/native/components/overview-and-aux.mjs'
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(src, /setInterval\(\(\) => setQuotaNow\(Date\.now\(\)\), 60_000\)/, rel);
    assert.match(src, /clearInterval\(timer\)/, rel);
  }
});

// --- Static UI Redlines & R22 Slice Isolation ---
test('Static UI redlines: zero forbidden patterns in src/ui/** and R22 slice isolation in OverviewSubagents', () => {
  const uiFiles = walkFiles(path.join(ROOT, 'src/ui'));
  assert.ok(uiFiles.length > 0);
  const forbidden = [
    { name: 'innerHTML', re: /\binnerHTML\b/ },
    { name: 'dangerouslySetInnerHTML', re: /\bdangerouslySetInnerHTML\b/ },
    { name: 'window.confirm', re: /\bwindow\.confirm\b/ },
    { name: 'backdrop-filter', re: /backdrop-filter/i },
    { name: 'node:* import', re: /['"]node:[^'"]+['"]/ },
    { name: 'warning sign U+26A0', re: /\u26A0/ }
  ];
  for (const file of uiFiles) {
    const content = fs.readFileSync(file, 'utf8');
    for (const rule of forbidden) {
      assert.doesNotMatch(content, rule.re, `${path.relative(ROOT, file)} violated redline: ${rule.name}`);
    }
  }

  // R22 slice isolation: OverviewSubagents subscribes ONLY to ['sessions', 'sessions:live', 'status']
  const ovSrc = fs.readFileSync(path.join(ROOT, 'src/ui/native/components/overview-and-aux.mjs'), 'utf8');
  const m = ovSrc.match(/function OverviewSubagents\(\)\s*\{\s*useStoreSlices\(R,\s*store,\s*(\[[^\]]+\])\)/);
  assert.ok(m, 'OverviewSubagents must call useStoreSlices');
  assert.equal(m[1], "['sessions', 'sessions:live', 'status']");
});
