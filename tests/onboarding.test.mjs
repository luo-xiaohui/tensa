import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLAUDE_INSTALL_CMD,
  CHATGPT_DOWNLOAD_URL,
  FOCUS_RECHECK_MIN_MS,
  GEMINI_DOWNLOAD_URL,
  createOnboardingChecklist
} from '../src/ui/shared/onboarding.mjs';
import {
  ONBOARDING_TRIAL_PROMPT_EN,
  ONBOARDING_TRIAL_PROMPT_ZH,
  TRIAL_ASSET_FILES,
  computeHostsStatus,
  dismissOnboarding,
  getOnboardingStatus,
  markGeminiAsked,
  markTrialCompleted,
  prepareTrialWorkspace,
  readOnboardingState,
  recordHostConnected,
  startTrialRun
} from '../src/core/onboarding.mjs';
import { findGeminiProtectedPath } from '../src/backends/gemini-desktop/index.mjs';
import { buildAgySettings } from '../src/backends/agy/index.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { UiRpcRouter } from '../src/core/ui-router.mjs';
import { setUiPreference } from '../src/i18n/ui.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createHomeComposer } from '../src/ui/shared/home-composer.mjs';
import { createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import { createMiniReact, createStore, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';

const HAN_RE = /\p{Script=Han}/u;

function makeTempDataDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-onboarding-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeInstallJson(dataDir, payload) {
  const stateDir = join(dataDir, 'state');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'universal-install.json'), JSON.stringify(payload, null, 2));
}

function makeFakeSettingsStore(initial = {}) {
  let current = {
    version: initial.version ?? 1,
    defaultBackendChosen: initial.defaultBackendChosen === true,
    global: {
      defaultBackend: initial.defaultBackend ?? 'codex',
      uiLanguage: initial.uiLanguage ?? 'zh-CN'
    },
    platforms: {
      codex: { enabled: true },
      claude: { enabled: true },
      'gemini-desktop': { enabled: true },
      agy: { enabled: true }
    }
  };
  return {
    get: () => current,
    update: (patch, expectedVersion) => {
      if (expectedVersion !== undefined && expectedVersion !== current.version) {
        throw new Error('version mismatch');
      }
      current = {
        ...current,
        version: current.version + 1,
        global: { ...current.global, ...(patch?.global || {}) }
      };
      return current;
    }
  };
}

function makeEventBus() {
  const listeners = new Set();
  const runStates = new Map();
  return {
    runStates,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit(msg) {
      if (msg?.kind === 'run_status' && msg.runId) runStates.set(msg.runId, msg.status);
      for (const fn of [...listeners]) fn(msg);
    }
  };
}

// ============================================================================
// 1. Core state, visibility, host restart tracking, and trial run
// ============================================================================

test('legacy users without firstInstalledAt stay hidden; new users see checklist until dismissed', async (t) => {
  const dataDir = makeTempDataDir(t);
  const orchestrator = { probeBackends: async () => ({ codex: { available: true } }) };
  const checkLoginsFn = async () => ({ codex: { loggedIn: true } });

  // No universal-install.json -> hidden
  const empty = await getOnboardingStatus({ orchestrator, dataDir, checkLoginsFn });
  assert.equal(empty.visible, false);
  assert.equal(empty.state, 'pending');

  // Existing install without firstInstalledAt -> legacy user -> hidden
  writeInstallJson(dataDir, { clients: ['claude'], updatedAt: Date.now() });
  const legacy = await getOnboardingStatus({ orchestrator, dataDir, checkLoginsFn });
  assert.equal(legacy.visible, false);

  // Fresh install with firstInstalledAt -> visible
  writeInstallJson(dataDir, {
    firstInstalledAt: Date.now() - 5000,
    clients: ['claude', 'chatgpt']
  });
  const fresh = await getOnboardingStatus({ orchestrator, dataDir, checkLoginsFn });
  assert.equal(fresh.visible, true);
  assert.equal(fresh.state, 'pending');

  // Dismiss persists and hides
  dismissOnboarding(dataDir);
  const afterDismiss = await getOnboardingStatus({ orchestrator, dataDir, checkLoginsFn });
  assert.equal(afterDismiss.visible, false);
  assert.equal(afterDismiss.state, 'dismissed');
});

test('computeHostsStatus and recordHostConnected handle restart tracking and shared claude identity', (t) => {
  const dataDir = makeTempDataDir(t);
  const t0 = 1_700_000_000_000;
  const installRecord = {
    firstInstalledAt: t0,
    clients: ['claude-desktop', 'codex'],
    clientsChangedAt: { 'claude-desktop': t0 + 1000, codex: t0 + 1000 }
  };
  const named = chatGpt => computeHostsStatus(installRecord, readOnboardingState(dataDir), { chatGpt }).map(h => [h.id, h.name, h.needsRestart]);
  assert.deepEqual(named(true), [['claude-desktop', 'Claude', true], ['codex', 'ChatGPT', true]]);
  assert.deepEqual(named(false)[1], ['codex', 'Codex', true]);

  // Somebody who had Tensa before gets no list, so nothing is written for them.
  assert.equal(recordHostConnected(dataDir, 'claude', t0 + 2000), null);
  writeInstallJson(dataDir, { ...installRecord, firstInstalledAt: undefined });
  assert.equal(recordHostConnected(dataDir, 'claude', t0 + 2000), null);
  assert.equal(existsSync(join(dataDir, 'state', 'onboarding.json')), false);
  writeInstallJson(dataDir, installRecord);

  // Connecting as 'claude' clears 'claude-desktop' too (shared host identity)
  recordHostConnected(dataDir, 'claude', t0 + 2000);
  // Connecting as 'workbench' is ignored
  recordHostConnected(dataDir, 'workbench', t0 + 2000);
  const hosts = computeHostsStatus(installRecord, readOnboardingState(dataDir));
  assert.equal(hosts.find(h => h.id === 'claude-desktop').needsRestart, false);
  assert.equal(hosts.find(h => h.id === 'codex').needsRestart, true);

  // Graceful degradation when Block A clientsChangedAt is missing
  const noTimestamps = computeHostsStatus({ firstInstalledAt: t0, clients: ['antigravity'] }, readOnboardingState(dataDir));
  assert.deepEqual(noTimestamps, [{ id: 'antigravity', name: 'Antigravity', needsRestart: false }]);
});

test('startTrialRun copies assets, uses read-only + lockPermission + ephemeral, and auto-sets defaultBackend only without a saved choice', async (t) => {
  const dataDir = makeTempDataDir(t);
  writeInstallJson(dataDir, { firstInstalledAt: Date.now() - 1000, clients: ['claude'] });

  const eventBus = makeEventBus();
  const capturedRuns = [];
  const orchestrator = {
    eventBus,
    probeBackends: async () => ({
      codex: { installed: false, available: false },
      claude: { available: true }
    }),
    run: async (req) => {
      capturedRuns.push(req);
      return { sessionId: 'sess_trial_1', runId: 'run_trial_1' };
    }
  };
  const settingsStore = makeFakeSettingsStore({ version: 1, defaultBackend: 'codex' });
  const checkLoginsFn = async () => ({
    codex: { installed: false, loggedIn: false },
    claude: { installed: true, loggedIn: true }
  });

  // 1) English prompt & trial workspace creation
  const res = await startTrialRun({
    orchestrator,
    settingsStore,
    dataDir,
    uiLanguage: 'en',
    checkLoginsFn
  });
  assert.deepEqual(res, { sessionId: 'sess_trial_1', runId: 'run_trial_1' });
  assert.equal(capturedRuns.length, 1);
  const req = capturedRuns[0];
  assert.equal(req.backend, 'claude');
  assert.equal(req.permission, 'read-only');
  assert.equal(req.lockPermission, true);
  assert.equal(req.ephemeral, true);
  assert.equal(req.ownerKey, 'workbench');
  assert.equal(req.noNativeWake, true);
  assert.equal(req.notifyOnComplete, false);
  assert.equal(req.prompt, ONBOARDING_TRIAL_PROMPT_EN);
  for (const name of TRIAL_ASSET_FILES) {
    assert.ok(existsSync(join(req.cwd, name)), `Missing copied trial asset: ${name}`);
  }
  const shippingJs = readFileSync(join(req.cwd, 'shipping.js'), 'utf8');
  assert.match(shippingJs, /function calculateShipping/);

  // 2) Completing the trial transitions onboarding to done and updates defaultBackend from codex -> claude
  eventBus.emit({ kind: 'run_status', runId: 'run_trial_1', status: 'completed' });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(readOnboardingState(dataDir).state, 'done');
  assert.equal(settingsStore.get().global.defaultBackend, 'claude');
  assert.equal(settingsStore.get().version, 2);

  // 3) Chinese prompt selection & respecting the explicit user selection
  const dataDir2 = makeTempDataDir(t);
  writeInstallJson(dataDir2, { firstInstalledAt: Date.now() - 1000, clients: ['claude'] });
  const customizedStore = makeFakeSettingsStore({ version: 3, defaultBackend: 'codex', defaultBackendChosen: true });
  const captured2 = [];
  const secondBus = makeEventBus();
  await startTrialRun({
    orchestrator: {
      eventBus: secondBus,
      probeBackends: async () => ({ claude: { available: true } }),
      run: async (r) => { captured2.push(r); return { sessionId: 's2', runId: 'r2' }; }
    },
    settingsStore: customizedStore,
    dataDir: dataDir2,
    uiLanguage: 'zh-CN',
    checkLoginsFn
  });
  assert.equal(captured2[0].prompt, ONBOARDING_TRIAL_PROMPT_ZH);
  secondBus.emit({ kind: 'run_status', runId: 'r2', status: 'completed' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(existsSync(captured2[0].cwd), false);
  assert.equal(customizedStore.get().global.defaultBackend, 'codex');
  assert.equal(customizedStore.get().version, 3);
});

test('prepareTrialWorkspace copies all 3 sample files cleanly', (t) => {
  const dataDir = makeTempDataDir(t);
  const trialDir = prepareTrialWorkspace({ dataDir });
  t.after(() => rmSync(trialDir, { recursive: true, force: true }));
  for (const name of TRIAL_ASSET_FILES) {
    assert.ok(existsSync(join(trialDir, name)));
  }
  const orders = JSON.parse(readFileSync(join(trialDir, 'orders.json'), 'utf8'));
  assert.ok(Array.isArray(orders) && orders.length === 3);
});

// ============================================================================
// 2. UiRpcRouter workbench-only guard & Block D graceful degradation
// ============================================================================

test('nobody is checked while the list is hidden, and the sample is where every agent may work', async (t) => {
  const dataDir = makeTempDataDir(t);
  let checks = 0;
  const ask = opts => getOnboardingStatus({ dataDir, orchestrator: { probeBackends: async () => { checks++; return {}; } },
    checkLoginsFn: async () => { checks++; return {}; }, ...opts });
  assert.deepEqual(await ask(), { visible: false, fresh: false, state: 'pending', agents: [], hosts: [], gemini: null, trial: { backend: null } });
  assert.equal(checks, 0);
  await ask({ force: true });
  assert.equal(checks, 2, 'opened from the settings');
  const trialDir = prepareTrialWorkspace();
  t.after(() => rmSync(trialDir, { recursive: true, force: true }));
  assert.equal(findGeminiProtectedPath(trialDir, { pluginDataDir: dataDir }), '');
  assert.doesNotThrow(() => buildAgySettings({ paths: getDataPaths(dataDir), pluginRoot: process.cwd(), permission: 'read-only', effectiveCwd: trialDir, sourceCwd: trialDir }));
});

test('UiRpcRouter enforces workbench-only guard and degrades gracefully when Block D methods are absent', async (t) => {
  const dataDir = makeTempDataDir(t);
  writeInstallJson(dataDir, { firstInstalledAt: Date.now() - 1000, clients: ['chatgpt'] });

  const router = new UiRpcRouter({
    orchestrator: {
      paths: { root: dataDir },
      probeBackends: async () => ({ codex: { available: true }, 'gemini-desktop': { installed: true, available: false } }),
      backends: { 'gemini-desktop': {} }
    },
    settingsStore: makeFakeSettingsStore()
  });

  // Non-workbench / embedded host is rejected
  const denied = await router.invoke(
    { method: 'onboarding.status', params: {} },
    { isConsoleSession: false, hostKind: 'chatgpt' }
  );
  assert.equal(denied.code, 'forbidden-method');

  const deniedAccess = await router.invoke(
    { method: 'gemini.access.request', params: {} },
    { isConsoleSession: true, hostKind: 'antigravity' }
  );
  assert.equal(deniedAccess.code, 'forbidden-method');

  // Workbench call succeeds
  const status = await router.invoke(
    { method: 'onboarding.status', params: {} },
    { isConsoleSession: true, hostKind: 'workbench' }
  );
  assert.equal(status.visible, true);

  // Block D absent -> returns { ok: false, code: 'not-supported' } and marks geminiAsked
  const reqRes = await router.invoke(
    { method: 'gemini.access.request', params: {} },
    { isConsoleSession: true, hostKind: 'workbench' }
  );
  assert.deepEqual(reqRes, { ok: false, code: 'not-supported' });
  assert.equal(readOnboardingState(dataDir).geminiAsked, true);

  const revealRes = await router.invoke(
    { method: 'gemini.access.reveal', params: {} },
    { isConsoleSession: true, hostKind: 'workbench' }
  );
  assert.deepEqual(revealRes, { ok: false, code: 'not-supported' });

  // Dismiss via RPC
  const disRes = await router.invoke(
    { method: 'onboarding.dismiss', params: {} },
    { isConsoleSession: true, hostKind: 'workbench' }
  );
  assert.deepEqual(disRes, { ok: true, state: 'dismissed' });
});

// ============================================================================
// 3. Real React rendering tests (State A, State B, Embedded, EN, Focus, Settings)
// ============================================================================

test('OnboardingChecklist renders State A, Gemini inline reveal, primary CTA only on trial, and English cleanly', async (ctx) => {
  ctx.after(() => setUiPreference('zh-CN'));
  setUiPreference('zh-CN');

  const { R, expand, flushEffects } = createMiniReact();
  const UI = createUiKit({ React: R });
  const OnboardingChecklist = createOnboardingChecklist({ UI });

  const rpcCalls = [];
  const statusPayload = {
    visible: true,
    state: 'pending',
    agents: [
      { backend: 'codex', state: 'ready', source: 'chatgpt-app', fix: null, fixApp: null },
      { backend: 'claude', state: 'signed-out', source: 'cli', fix: 'claude login', fixApp: null }
    ],
    hosts: [
      { id: 'chatgpt', name: 'ChatGPT', needsRestart: true }
    ],
    gemini: { trusted: false, asked: false },
    trial: { backend: 'codex' }
  };
  const { store } = createStore();
  store.supportsMethod = () => true;
  store.request = async (method, params) => {
    rpcCalls.push({ method, params });
    if (method === 'onboarding.status') return statusPayload;
    if (method === 'gemini.access.request') return { ok: true };
    if (method === 'gemini.access.reveal') return { ok: true };
    return { ok: true };
  };

  expand(R.createElement(OnboardingChecklist, { store }));
  flushEffects();
  await Promise.resolve();
  const tree = expand(R.createElement(OnboardingChecklist, { store }));

  assert.ok(findByTestId(tree, 'agysub-onboarding'));
  const txt = textOf(tree);
  assert.match(txt, /开始使用/);
  assert.match(txt, /可以派活的代理/);
  assert.match(txt, /Codex 已就绪/);
  assert.match(txt, /重开 ChatGPT/);
  assert.match(txt, /允许操作 Gemini/);
  assert.match(txt, /试跑一次/);
  assert.match(txt, /开始试跑/);

  // Only trial button has primary dark styling
  const primaryBtns = findAll(tree, n => typeof n?.props?.className === 'string' && n.props.className.includes('asub-onboard-btn-primary'));
  assert.equal(primaryBtns.length, 1);
  assert.equal(primaryBtns[0].props['data-testid'], 'agysub-onboard-trial');

  // Inline reveal is hidden before clicking 前往授权
  assert.equal(findByTestId(tree, 'agysub-onboard-gemini-reveal'), null);

  // Clicking 前往授权 calls gemini.access.request and reveals inline link
  const reqBtn = findByTestId(tree, 'agysub-onboard-gemini-request');
  assert.ok(reqBtn);
  await reqBtn.props.onClick();
  await Promise.resolve();
  const afterReq = expand(R.createElement(OnboardingChecklist, { store }));
  const revealBtn = findByTestId(afterReq, 'agysub-onboard-gemini-reveal');
  assert.ok(revealBtn);
  assert.match(textOf(revealBtn), /列表里没有？在访达中显示/);

  await revealBtn.props.onClick();
  assert.ok(rpcCalls.some(c => c.method === 'gemini.access.request'));
  assert.ok(rpcCalls.some(c => c.method === 'gemini.access.reveal'));

  // English mode has zero Han characters
  setUiPreference('en');
  const enTree = expand(R.createElement(OnboardingChecklist, { store }));
  const enText = textOf(enTree);
  assert.doesNotMatch(enText, HAN_RE, `Unexpected Han in English State A: ${enText}`);
  assert.match(enText, /Get started/);
  assert.match(enText, /Try a quick run/);
  assert.match(enText, /Start trial/);
});

test('OnboardingChecklist renders State B (0 ready agents), chatgpt-app signed-out has no login button, and focus recheck is throttled >= 5s', async (ctx) => {
  const prevWin = globalThis.window;
  ctx.after(() => {
    globalThis.window = prevWin;
    setUiPreference('zh-CN');
  });

  const focusHandlers = new Set();
  globalThis.window = {
    addEventListener: (ev, fn) => { if (ev === 'focus') focusHandlers.add(fn); },
    removeEventListener: (ev, fn) => { if (ev === 'focus') focusHandlers.delete(fn); }
  };

  const { R, expand, flushEffects } = createMiniReact();
  const UI = createUiKit({ React: R });
  const OnboardingChecklist = createOnboardingChecklist({ UI });

  let statusCount = 0;
  const { store } = createStore();
  store.supportsMethod = () => true;
  store.request = async (method) => {
    if (method === 'onboarding.status') {
      statusCount++;
      return {
        visible: true,
        state: 'pending',
        agents: [
          { backend: 'codex', state: 'signed-out', source: 'chatgpt-app', fix: 'codex login', fixApp: 'ChatGPT' },
          { backend: 'claude', state: 'missing', source: null, fix: null, fixApp: null },
          { backend: 'gemini-desktop', state: 'missing', source: null, fix: null, fixApp: null }
        ],
        hosts: [{ id: 'claude-desktop', name: 'Claude', needsRestart: false }],
        gemini: null,
        trial: { backend: null }
      };
    }
    return { ok: true };
  };

  expand(R.createElement(OnboardingChecklist, { store }));
  flushEffects();
  await Promise.resolve();
  const tree = expand(R.createElement(OnboardingChecklist, { store }));
  flushEffects();
  await Promise.resolve();

  const beforeFocus = statusCount;
  assert.ok(beforeFocus >= 1);
  const txt = textOf(tree);
  assert.match(txt, /还缺一个能干活的代理/);
  assert.match(txt, /已接入 Claude/);
  assert.match(txt, /请在 ChatGPT 里登录/);
  assert.match(txt, /Claude Code/);
  assert.match(txt, /Gemini/);

  // chatgpt-app signed-out must NOT show a copy-login button
  assert.equal(findByTestId(tree, 'agysub-onboard-copy-codex'), null);

  // Download URL for Gemini matches official URL
  const geminiLink = findByTestId(tree, 'agysub-onboard-download-gemini');
  assert.equal(geminiLink?.props?.href, GEMINI_DOWNLOAD_URL);
  assert.equal(CHATGPT_DOWNLOAD_URL, 'https://chatgpt.com/download');
  assert.equal(CLAUDE_INSTALL_CMD, 'curl -fsSL https://claude.ai/install.sh | bash');

  // Immediate window focus is throttled (< 5s)
  for (const fn of focusHandlers) fn();
  await Promise.resolve();
  assert.equal(statusCount, beforeFocus);

  // Simulate > 5s elapsed
  const realNow = Date.now;
  ctx.after(() => { Date.now = realNow; });
  Date.now = () => realNow() + FOCUS_RECHECK_MIN_MS + 100;
  for (const fn of focusHandlers) fn();
  await Promise.resolve();
  assert.equal(statusCount, beforeFocus + 1);

  // English State B has zero Han characters
  setUiPreference('en');
  const enTree = expand(R.createElement(OnboardingChecklist, { store }));
  assert.doesNotMatch(textOf(enTree), HAN_RE);
});

test('HomeComposer hides OnboardingChecklist in embedded mode and SettingsView exposes reopen button', async (ctx) => {
  ctx.after(() => {
    settingsPage.open('health');
    setUiPreference('zh-CN');
  });

  const { R, expand, flushEffects } = createMiniReact();
  const UI = createUiKit({ React: R });
  const Widgets = { Popover: ({ children }) => children };
  const HomeComposer = createHomeComposer({ UI, Widgets });

  const { store } = createStore();
  store.supportsMethod = () => true;
  store.request = async (method) => {
    if (method === 'onboarding.status') {
      return {
        visible: true,
        state: 'pending',
        agents: [{ backend: 'codex', state: 'ready', source: 'cli', fix: null, fixApp: null }],
        hosts: [],
        gemini: null,
        trial: { backend: 'codex' }
      };
    }
    return { ok: true };
  };

  // Embedded panel: never shows onboarding checklist
  expand(R.createElement(HomeComposer, { store, embedded: true, draft: { backend: 'codex', cwd: '/tmp' } }));
  flushEffects();
  await Promise.resolve();
  const embeddedTree = expand(R.createElement(HomeComposer, { store, embedded: true, draft: { backend: 'codex', cwd: '/tmp' } }));
  assert.equal(findByTestId(embeddedTree, 'agysub-onboarding'), null);

  // Workbench (not embedded): shows onboarding checklist
  const r2 = createMiniReact();
  const HomeComposer2 = createHomeComposer({ UI: createUiKit({ React: r2.R }), Widgets });
  r2.expand(r2.R.createElement(HomeComposer2, { store, surface: 'web', embedded: false, draft: { backend: 'codex', cwd: '/tmp' } }));
  r2.flushEffects();
  await Promise.resolve();
  const wbTree = r2.expand(r2.R.createElement(HomeComposer2, { store, surface: 'web', embedded: false, draft: { backend: 'codex', cwd: '/tmp' } }));
  assert.ok(findByTestId(wbTree, 'agysub-onboarding'));

  // SettingsView Runtime Status shows "查看上手清单" and triggers reopen
  const r3 = createMiniReact();
  settingsPage.open('health');
  const { SettingsView } = createSettingsView({ UI: createUiKit({ React: r3.R }), store, adapter: { web: true } });
  r3.expand(r3.R.createElement(SettingsView));
  r3.flushEffects();
  await Promise.resolve();
  const settingsTree = r3.expand(r3.R.createElement(SettingsView));
  const reopenBtn = findByTestId(settingsTree, 'agysub-open-onboarding');
  assert.ok(reopenBtn);
  assert.match(textOf(reopenBtn), /查看上手清单/);
  reopenBtn.props.onClick();
  assert.equal(store.state.onboardingForceShow, true);
  assert.equal(store.state.onboardingReopenSeq, 1);
});

test('C4 missing identities and native hosts cannot call either RPC family', async t=>{
  const dataDir=makeTempDataDir(t);
  for(const hostKind of [undefined,'antigravity']){
    const router=new UiRpcRouter({hostKind,orchestrator:{paths:{root:dataDir}}});
    for(const method of ['onboarding.status','onboarding.dismiss','onboarding.trial','gemini.access.request','gemini.access.reveal']){
      assert.equal((await router.invoke({method,params:{}})).code,'forbidden-method',method);
    }
  }
  assert.equal(existsSync(join(dataDir,'state/onboarding.json')),false);
});

test('C5/C6 eligible agents need a working version, login, permission and quota',async t=>{
  const dataDir=makeTempDataDir(t);
  writeInstallJson(dataDir,{firstInstalledAt:1});
  const settingsStore=makeFakeSettingsStore({defaultBackend:'agy'});
  const health={};
  const probes={codex:{available:true},claude:{available:true},agy:{available:true},
    'gemini-desktop':{available:true,installed:true,checks:{accessibility:{axTrusted:true}}}};
  const logins={codex:{loggedIn:null},claude:{loggedIn:true},'gemini-desktop':{hasLoginRecord:false}};
  const get=()=>getOnboardingStatus({dataDir,settingsStore,checkLoginsFn:async()=>logins,
    orchestrator:{probeBackends:async()=>probes,getBackendHealth:()=>health}});
  assert.deepEqual((await get()).agents.filter(a=>a.state==='ready').map(a=>a.backend),['claude']);
  assert.equal((await get()).trial.backend,'claude');
  probes.claude.capabilities={permissionPromptsNone:false};
  logins.codex.loggedIn=true;
  probes.codex.capabilities={meetsExecBaseline:false};
  settingsStore.get().platforms.agy.enabled=false;
  assert.equal((await get()).trial.backend,null);
  logins['gemini-desktop'].hasLoginRecord=true;
  assert.equal((await get()).trial.backend,'gemini-desktop');
  probes['gemini-desktop'].checks.accessibility.axTrusted=false;
  assert.equal((await get()).trial.backend,null);
  probes['gemini-desktop']={installed:false,available:false,error:'Gemini.app not installed'};
  assert.equal((await get()).gemini,null);
  probes.codex.capabilities.meetsExecBaseline=true;
  health.codex={state:'cooldown'};
  assert.equal((await get()).trial.backend,null);
  delete health.codex;
  assert.equal((await get()).trial.backend,'codex');
});

test('C7 initialization connects once for a pending restart and stays lazy otherwise',async t=>{
  const {createMcpProxyServer}=await import('../src/mcp/server.mjs');
  const dataDir=makeTempDataDir(t);
  let calls=0;
  const init=async(directHost="codex")=>{
    const server=createMcpProxyServer({paths:getDataPaths(dataDir),connect:async()=>{calls++}},{enableMcpApp:false,directHost});
    server.server.oninitialized?.();
    await new Promise(resolve=>setImmediate(resolve));
  };
  await init();
  writeInstallJson(dataDir,{clientsChangedAt:{codex:20}});
  await init();
  assert.equal(calls,0);
  writeInstallJson(dataDir,{firstInstalledAt:10,clientsChangedAt:{codex:20}});
  await init('claude');
  assert.equal(calls,0);
  await init();
  assert.equal(calls,1);
  recordHostConnected(dataDir,'codex',30);
  await init();
  assert.equal(calls,1);
});

test('C14 default choice survives reload, unrelated saves still allow a fresh trial to set and refresh it',async t=>{
  const {SettingsStore}=await import('../src/shared/profiles.mjs');
  for(const mode of ['unrelated','explicit','legacy']){
    const dataDir=makeTempDataDir(t);
    if(mode!=='legacy') writeInstallJson(dataDir,{firstInstalledAt:1});
    const path=getDataPaths(dataDir).settingsJson;
    const initial=new SettingsStore(path);
    if(mode!=='legacy') initial.update({global:mode==='explicit'?{defaultBackend:'codex'}:{uiLanguage:'en'}},1);
    const settingsStore=new SettingsStore(path);
    const updates=[];
    const orchestrator={eventBus:{notifyUiLanguage:(...args)=>updates.push(args)}};
    await markTrialCompleted({dataDir,settingsStore,orchestrator,backend:'claude'});
    assert.equal(settingsStore.get().global.defaultBackend,mode==='unrelated'?'claude':'codex',mode);
    assert.equal(updates.length,mode==='unrelated'?1:0);
  }
});

test('C17 every terminal trial unsubscribes, records a reason and avoids the failed agent',async t=>{
  for(const status of ['cancelled','input_required','auth_required','failed','interrupted','paused_quota','cancel_unconfirmed']){
    const dataDir=makeTempDataDir(t);
    writeInstallJson(dataDir,{firstInstalledAt:1});
    const eventBus=makeEventBus();
    let subscriptions=0,dir;
    const subscribe=eventBus.subscribe;
    eventBus.subscribe=fn=>{subscriptions++;const off=subscribe(fn);return ()=>{subscriptions--;off()}};
    const orchestrator={eventBus,probeBackends:async()=>({codex:{available:true},claude:{available:true}}),
      run:async req=>{dir=req.cwd;return {runId:'r',sessionId:'s'}}};
    const options={orchestrator,dataDir,checkLoginsFn:async()=>({codex:{loggedIn:true},claude:{loggedIn:true}})};
    await startTrialRun(options);
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    eventBus.emit({kind:'run_status',runId:'r',status});
    assert.equal(subscriptions,0,status);
    const result=await getOnboardingStatus(options);
    assert.equal(result.trial.failure.status,status);
    assert.equal(result.trial.backend,'claude');
    if(status==='failed') assert.equal(existsSync(dir),false);
  }
});

test('C17 trial cleanup removes the sample only and leaves unrelated trial directories alone',async t=>{
  const dataDir=makeTempDataDir(t);
  const other=prepareTrialWorkspace();
  t.after(()=>rmSync(other,{recursive:true,force:true}));
  const eventBus=makeEventBus();
  let cwd;
  const orchestrator={eventBus,probeBackends:async()=>({codex:{available:true}}),
    run:async req=>{cwd=req.cwd;return {runId:'r',sessionId:'s'}}};
  await startTrialRun({dataDir,orchestrator,checkLoginsFn:async()=>({codex:{loggedIn:true}})});
  eventBus.emit({kind:'run_status',runId:'r',status:'completed'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(existsSync(cwd),false);
  assert.ok(existsSync(other));
});

test('C10 authorization bypasses focus throttle once and offers manual steps for ok:false',async ctx=>{
  const previous=globalThis.window, handlers=new Set();
  globalThis.window={addEventListener:(k,f)=>k==='focus'&&handlers.add(f),removeEventListener:(k,f)=>handlers.delete(f)};
  ctx.after(()=>{globalThis.window=previous});
  const {store}=createStore();
  const calls=[];
  store.supportsMethod=()=>true;
  store.request=async (method,params)=>{
    if(method!=='onboarding.status') return {ok:false};
    calls.push(params.force);
    return {visible:true,agents:[],gemini:{trusted:false}};
  };
  const {R,expand,flushEffects}=createMiniReact();
  const Checklist=createOnboardingChecklist({UI:createUiKit({React:R})});
  const render=()=>expand(R.createElement(Checklist,{store}));
  render();flushEffects();await Promise.resolve();
  const tree=render();flushEffects();await Promise.resolve();
  const count=calls.length;
  findByTestId(tree,'agysub-onboard-gemini-request').props.onClick();
  await Promise.resolve();
  for(const focus of handlers) focus();
  await Promise.resolve();
  assert.equal(calls.length,count+1);
  assert.ok(calls.at(-1));
  for(const focus of handlers) focus();
  assert.equal(calls.length,count+1);
  assert.match(textOf(render()),/系统设置/);
});

test('C4/C10 settings hides workbench actions elsewhere and re-probes after returning from access',async ctx=>{
  const previous=globalThis.window;
  ctx.after(()=>{globalThis.window=previous});
  for(const adapter of [{web:true},{web:false},{web:true,embedded:true}]){
    const handlers=new Set();
    globalThis.window={addEventListener:(k,f)=>k==='focus'&&handlers.add(f),removeEventListener:(k,f)=>handlers.delete(f)};
    const {store}=createStore();
    store.state.probes['gemini-desktop']={installed:true,available:false,checks:{accessibility:{axTrusted:false,ok:true}}};
    store.supportsMethod=()=>true;
    store.request=async()=>({ok:false});
    const checks=[];
    store.loadProbes=async force=>checks.push(force);
    const {R,expand,flushEffects}=createMiniReact();
    settingsPage.open('health');
    const {SettingsView}=createSettingsView({UI:createUiKit({React:R}),store,adapter});
    const render=()=>expand(R.createElement(SettingsView));
    render();flushEffects();await Promise.resolve();
    const tree=render();
    const button=findByTestId(tree,'agysub-gemini-access-request');
    if(!adapter.web||adapter.embedded){
      assert.equal(button,null);
      assert.equal(findByTestId(tree,'agysub-open-onboarding'),null);
      continue;
    }
    assert.ok(button);
    button.props.onClick();
    await Promise.resolve();
    for(const focus of handlers) focus();
    await Promise.resolve();
    assert.deepEqual(checks,[true]);
    assert.match(textOf(render()),/系统设置/);
  }
});

test('C16 English trial uses English names and sends a language string',async ctx=>{
  setUiPreference('en');ctx.after(()=>setUiPreference('zh-CN'));
  const {store}=createStore();
  const {R,expand,flushEffects}=createMiniReact();
  const Checklist=createOnboardingChecklist({UI:createUiKit({React:R})});
  let language;
  store.request=async(method,params)=>{
    if(method==='onboarding.trial') language=params.uiLanguage;
    return {visible:true,agents:['codex','claude'].map(backend=>({backend,state:'ready'})),trial:{backend:'claude'}};
  };
  const render=()=>expand(R.createElement(Checklist,{store}));
  render();flushEffects();await Promise.resolve();
  const tree=render();
  findByTestId(tree,'agysub-onboard-trial').props.onClick();
  assert.equal(language,'en');
  assert.match(textOf(tree),/Codex, Claude Code/);
});

test('C18 dismissed fresh users stay clear of the legacy trial, native panels never request onboarding',async()=>{
  for(const [surface,fresh] of [['web',true],['web',false],['native',false]]){
    const {store}=createStore();
    let calls=0;
    store.supportsMethod=()=>true;
    store.request=async method=>{
      if(method==='onboarding.status') calls++;
      return {visible:false,fresh,state:fresh?'dismissed':'pending'};
    };
    const {R,expand,flushEffects}=createMiniReact();
    const Home=createHomeComposer({UI:createUiKit({React:R}),Widgets:{Popover:({children})=>children}});
    const render=()=>expand(R.createElement(Home,{store,surface,firstRun:()=>{}}));
    for(let i=0;i<3;i++){render();flushEffects();await Promise.resolve()}
    assert.equal(!!findByTestId(render(),'agysub-ws-trial-run'),!fresh);
    if(surface==='native') assert.equal(calls,0);
  }
});

test('C17 a single failed agent needs an explicit retry and its next action is shown in the trial row',async t=>{
  const dataDir=makeTempDataDir(t);
  writeInstallJson(dataDir,{firstInstalledAt:1});
  const eventBus=makeEventBus();
  let count=0;
  const orchestrator={eventBus,probeBackends:async()=>({codex:{available:true}}),
    run:async()=>({runId:'r'+ ++count,sessionId:'s'+count})};
  const options={dataDir,orchestrator,checkLoginsFn:async()=>({codex:{loggedIn:true}})};
  await startTrialRun(options);
  eventBus.emit({kind:'run_status',runId:'r1',status:'cancelled'});
  const result=await getOnboardingStatus(options);
  assert.equal(result.trial.backend,null);
  assert.equal(result.trial.retryBackend,'codex');
  await assert.rejects(startTrialRun(options),{code:'no-ready-backend'});
  const {store}=createStore();
  store.request=async(method,params)=>method==='onboarding.status'?result:startTrialRun({...options,...params});
  const {R,expand,flushEffects}=createMiniReact();
  const Checklist=createOnboardingChecklist({UI:createUiKit({React:R})});
  const render=()=>expand(R.createElement(Checklist,{store}));
  render();flushEffects();await Promise.resolve();
  const tree=render();
  assert.match(textOf(tree),/已取消 Codex.*重试 Codex/);
  findByTestId(tree,'agysub-onboard-trial').props.onClick();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(count,2);
  eventBus.emit({kind:'run_status',runId:'r2',status:'completed'});
});

test('C17 a new trial cleans up a waiting sample and preserves a replacement folder',async t=>{
  const {renameSync}=await import('node:fs');
  const dataDir=makeTempDataDir(t);
  writeInstallJson(dataDir,{firstInstalledAt:1});
  const eventBus=makeEventBus(),dirs=[];
  const orchestrator={eventBus,probeBackends:async()=>({codex:{available:true}}),
    run:async({cwd})=>{dirs.push(cwd);return {runId:'r'+dirs.length,sessionId:'s'+dirs.length}}};
  const options={dataDir,orchestrator,checkLoginsFn:async()=>({codex:{loggedIn:true}})};
  await startTrialRun(options);
  eventBus.emit({kind:'run_status',runId:'r1',status:'input_required'});
  await startTrialRun({...options,retryBackend:'codex'});
  assert.equal(existsSync(dirs[0]),false);
  renameSync(dirs[1],join(dataDir,'original'));
  mkdirSync(dirs[1]);
  t.after(()=>rmSync(dirs[1],{recursive:true,force:true}));
  writeFileSync(join(dirs[1],'README.md'),'mine');
  eventBus.emit({kind:'run_status',runId:'r2',status:'completed'});
  assert.equal(readFileSync(join(dirs[1],'README.md'),'utf8'),'mine');
});

test('the first-run list asks about waking Claude, switches it on by a click only and says so when that fails', async ctx => {
  ctx.after(() => setUiPreference('zh-CN'));
  const mount = ({ hosts = [{ id: 'claude', name: 'Claude Code' }], enabled = false, set = { ok: true, enabled: true }, supported = true } = {}) => {
    const { R, expand, flushEffects } = createMiniReact();
    const OnboardingChecklist = createOnboardingChecklist({ UI: createUiKit({ React: R }) });
    const { store } = createStore();
    const calls = [];
    store.supportsMethod = method => supported || !method.startsWith('claude.wake');
    store.request = async (method, params) => {
      calls.push([method, params]);
      if (method === 'onboarding.status') return { visible: true, state: 'pending', agents: [{ backend: 'codex', state: 'ready' }], hosts, gemini: null, trial: { backend: 'codex' } };
      return method === 'claude.wake.status' ? { ok: true, enabled } : set;
    };
    const render = async () => {
      let tree;
      for (let i = 0; i < 4; i++) {
        tree = expand(R.createElement(OnboardingChecklist, { store }));
        flushEffects();
        await new Promise(resolve => setImmediate(resolve));
      }
      return tree;
    };
    return { render, changes: () => calls.filter(([method]) => method === 'claude.wake.set').map(([, params]) => params) };
  };
  const list = mount();
  let tree = await list.render();
  assert.match(textOf(tree), /做完后自动叫醒 Claude可选。.*settings\.json.*打开.*试跑一次/);
  assert.deepEqual(list.changes(), [], 'nothing changes without a click');
  findByTestId(tree, 'agysub-onboard-wake').props.onClick();
  tree = await list.render();
  assert.deepEqual(list.changes(), [{ enabled: true }]);
  assert.match(textOf(tree), /已打开，新开的对话生效/);
  assert.equal(findByTestId(tree, 'agysub-onboard-wake'), null);

  const failing = mount({ set: { ok: false } });
  findByTestId(await failing.render(), 'agysub-onboard-wake').props.onClick();
  tree = await failing.render();
  assert.match(textOf(tree), /没改成功/);
  assert.ok(findByTestId(tree, 'agysub-onboard-wake'), 'it can be tried again');

  for (const options of [{ enabled: true }, { hosts: [{ id: 'codex', name: 'Codex' }] }, { supported: false }]) {
    assert.doesNotMatch(textOf(await mount(options).render()), /叫醒/, JSON.stringify(options));
  }
  setUiPreference('en');
  assert.doesNotMatch(textOf(await mount().render()), HAN_RE);
});
