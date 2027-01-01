import { copyFileSync, existsSync, lstatSync, rmdirSync, unlinkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { checkLogins } from '../cli/login-check.mjs';
import { msg } from '../i18n/core.mjs';
import { getDataPaths, getPluginRoot, TERMINAL_RUN_STATUSES } from '../shared/constants.mjs';
import { runParams } from './ui-run-params.mjs';
import { CLAUDE_HOST_IDS, computeHostsStatus, normalizeHostId, parseTimestamp, readInstallRecord } from '../shared/onboarding-hosts.mjs';
export { HOST_DISPLAY_NAMES, computeHostsStatus, normalizeHostId, readInstallRecord } from '../shared/onboarding-hosts.mjs';

const TRIAL_PROMPT_MSG = msg(
  '只读检查这个文件夹里的 README.md、shipping.js 和 orders.json。对照 README 的运费规则，找出 shipping.js 写错的地方，说明在第几行，以及哪几笔订单因此算错。用三条以内说完，不要改文件。'
);
const TRIAL_TITLE_MSG = msg('上手试跑');
const NO_READY_BACKEND_MSG = msg('没有可用的代理可以试跑。');

export const ONBOARDING_TRIAL_PROMPT_ZH = TRIAL_PROMPT_MSG.source;

export const ONBOARDING_TRIAL_PROMPT_EN =
  'Read-only check README.md, shipping.js, and orders.json in this folder. Compare against the shipping rules in README.md, identify the bugs in shipping.js with line numbers, and list which orders are miscalculated. Summarize in 3 bullet points or fewer, and do not modify any files.';

export const TRIAL_ASSET_FILES = Object.freeze(['README.md', 'shipping.js', 'orders.json']);

export const AGENT_BACKENDS = Object.freeze(['codex', 'claude', 'gemini-desktop', 'agy']);

function onboardingStatePath(dataDir) {
  return join(getDataPaths(dataDir).stateDir, 'onboarding.json');
}

function defaultOnboardingState() {
  return {
    version: 1,
    state: 'pending',
    dismissedAt: null,
    completedAt: null,
    hostsSeen: {},
    geminiAsked: false,
    trialRunId: '',
    trialSessionId: '',
    trialBackend: '',
    trialFailure: null,
    trialWorkspace: null,
    defaultBackendApplied: false
  };
}

export function readOnboardingState(dataDir) {
  const base = defaultOnboardingState();
  try {
    const file = onboardingStatePath(dataDir);
    if (!existsSync(file)) return base;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return base;
    const state = ['pending', 'done', 'dismissed'].includes(parsed.state) ? parsed.state : 'pending';
    const hostsSeen = {};
    if (parsed.hostsSeen && typeof parsed.hostsSeen === 'object' && !Array.isArray(parsed.hostsSeen)) {
      for (const [k, v] of Object.entries(parsed.hostsSeen)) {
        const ts = parseTimestamp(v);
        if (k && ts > 0) hostsSeen[k] = ts;
      }
    }
    return {
      ...base,
      state,
      dismissedAt: parseTimestamp(parsed.dismissedAt) || null,
      completedAt: parseTimestamp(parsed.completedAt) || null,
      hostsSeen,
      geminiAsked: Boolean(parsed.geminiAsked),
      trialRunId: typeof parsed.trialRunId === 'string' ? parsed.trialRunId : '',
      trialSessionId: typeof parsed.trialSessionId === 'string' ? parsed.trialSessionId : '',
      trialBackend: typeof parsed.trialBackend === 'string' ? parsed.trialBackend : '',
      trialFailure: parsed.trialFailure || null,
      trialWorkspace: parsed.trialWorkspace || null,
      defaultBackendApplied: Boolean(parsed.defaultBackendApplied)
    };
  } catch {
    return base;
  }
}

export function writeOnboardingState(dataDir, nextState) {
  const { stateDir } = getDataPaths(dataDir);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = onboardingStatePath(dataDir);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(nextState, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
  return nextState;
}

export function recordHostConnected(dataDir, hostKind, at = Date.now()) {
  const id = normalizeHostId(hostKind);
  if (!id || id === 'workbench') return null;
  const ts = parseTimestamp(at) || Date.now();
  // Only a fresh installation waits for a restart, and only until the app has connected once since.
  const record = readInstallRecord(dataDir);
  if (!parseTimestamp(record?.firstInstalledAt)) return null;
  const current = readOnboardingState(dataDir);
  if (!computeHostsStatus(record, current).some(host => host.needsRestart && (host.id === id || (CLAUDE_HOST_IDS.has(id) && CLAUDE_HOST_IDS.has(host.id))))) return current;
  const prev = current.hostsSeen[id] || 0;
  if (ts <= prev && (!CLAUDE_HOST_IDS.has(id) || (current.hostsSeen.claude >= ts && current.hostsSeen['claude-desktop'] >= ts))) {
    return current;
  }
  const hostsSeen = { ...current.hostsSeen, [id]: Math.max(prev, ts) };
  // claude and claude-desktop share host identity per INTERFACES.md
  if (CLAUDE_HOST_IDS.has(id)) {
    hostsSeen.claude = Math.max(hostsSeen.claude || 0, ts);
    hostsSeen['claude-desktop'] = Math.max(hostsSeen['claude-desktop'] || 0, ts);
  }
  return writeOnboardingState(dataDir, { ...current, hostsSeen });
}

export function dismissOnboarding(dataDir, at = Date.now()) {
  const current = readOnboardingState(dataDir);
  const ts = parseTimestamp(at) || Date.now();
  if (current.state === 'done') return current;
  return writeOnboardingState(dataDir, {
    ...current,
    state: 'dismissed',
    dismissedAt: ts
  });
}

export function markGeminiAsked(dataDir) {
  const current = readOnboardingState(dataDir);
  if (current.geminiAsked) return current;
  return writeOnboardingState(dataDir, { ...current, geminiAsked: true });
}

function normalizeLoginEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const loggedIn = typeof raw.loggedIn === 'boolean'
    ? raw.loggedIn
    : (raw.status === 'not-logged-in' || raw.status === 'auth-required' ? false : null);
  const source = typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim() : null;
  const fix = typeof raw.fix === 'string' && raw.fix.trim() ? raw.fix.trim() : null;
  const fixApp = typeof raw.fixApp === 'string' && raw.fixApp.trim() ? raw.fixApp.trim() : null;
  const installed = typeof raw.installed === 'boolean' ? raw.installed : (raw.status === 'not-found' ? false : null);
  return { loggedIn, source, fix, fixApp, installed };
}

function buildAgentItem(backend, probe, rawLogin, settings, health) {
  const login = normalizeLoginEntry(rawLogin);
  const item = { backend, source: login?.source || probe?.source || null,
    fix: login?.fix || null, fixApp: login?.fixApp || null };
  const gemini = backend === 'gemini-desktop';
  if (!probe || probe.installed === false || login?.installed === false || (gemini && !probe.installed) ||
      (!probe.available && /not found|未安装|未检测到|ENOENT/i.test(probe.error))) {
    return { ...item, state: 'missing' };
  }
  const caps = probe.capabilities || {};
  if (settings?.platforms?.[backend]?.enabled === false || probe.disabled || health?.state === 'cooldown' ||
      caps.meetsExecBaseline === false || caps.permissionPromptsNone === false || caps.acpProbe === false ||
      probe.versionCheck?.result === 'problem') return { ...item, state: 'failed' };
  if (gemini) {
    if (!probe.available || probe.checks?.accessibility?.axTrusted !== true) return { ...item, state: 'failed' };
    return rawLogin?.hasLoginRecord === true ? { ...item, state: 'ready' }
      : { ...item, state: 'signed-out', fixApp: 'Gemini' };
  }
  if (login?.loggedIn === false || probe.errorCode === 'auth-required') return { ...item, state: 'signed-out' };
  if (!probe.available || probe.acp?.available === false || rawLogin?.error) {
    return { ...item, state: 'failed', errorCode: probe.errorCode };
  }
  if (login?.loggedIn === true && (!login.source || !probe.source || login.source === probe.source)) return { ...item, state: 'ready' };
  return { ...item, state: backend === 'agy' ? 'unknown' : 'failed' };
}

function buildGeminiStatus(probe, state) {
  if (probe?.installed !== true) return null;
  return { trusted: probe.checks?.accessibility?.axTrusted ?? null, asked: Boolean(state.geminiAsked) };
}

function pickTrialBackend(agents, settings, failure) {
  const ready = agents.filter(a => a.state === 'ready' && a.backend !== failure?.backend);
  const preferred = ready.find(a => a.backend === settings?.global?.defaultBackend);
  return preferred?.backend ?? ready[0]?.backend ?? agents.find(a => a.state === 'unknown' && a.backend !== failure?.backend)?.backend ?? null;
}

export async function markTrialCompleted({ dataDir, settingsStore, orchestrator, macAgentController, backend, runId } = {}) {
  const current = readOnboardingState(dataDir);
  if (runId && current.trialRunId && current.trialRunId !== runId) return current;
  if (current.state === 'done' && !current.trialWorkspace) return current;
  let defaultBackendApplied = current.defaultBackendApplied;
  const targetBackend = backend || current.trialBackend;
  if (!current.completedAt && parseTimestamp(readInstallRecord(dataDir)?.firstInstalledAt) && !defaultBackendApplied && targetBackend && settingsStore?.get && settingsStore?.update) {
    try {
      const live = settingsStore.get();
      if (live && !live.defaultBackendChosen && live.global?.defaultBackend !== targetBackend) {
        const updated = settingsStore.update({ global: { defaultBackend: targetBackend } }, live.version, { automatic: true });
        defaultBackendApplied = true;
        orchestrator?.onSettingsUpdated?.(updated);
        // Workbenches reload settings when the preference revision advances.
        orchestrator?.eventBus?.notifyUiLanguage?.(updated.global.uiLanguage, updated.version);
        await macAgentController?.onSettingsUpdated?.(updated);
      }
    } catch {
      // Non-fatal: settings might have been concurrently edited by user
    }
  }
  const latest = readOnboardingState(dataDir);
  if (latest.trialRunId !== current.trialRunId) return latest;
  return writeOnboardingState(dataDir, {
    ...latest,
    trialFailure: null,
    trialWorkspace: null,
    state: 'done',
    completedAt: current.completedAt || Date.now(),
    trialRunId: runId || current.trialRunId,
    trialBackend: targetBackend || current.trialBackend,
    defaultBackendApplied
  });
}

function workspaceIdentity(path) {
  const { dev, ino, birthtimeMs } = lstatSync(path);
  const files = {};
  for (const name of TRIAL_ASSET_FILES) {
    const st = lstatSync(join(path, name), { throwIfNoEntry: false });
    if (st?.isFile()) files[name] = { ino: st.ino, birthtimeMs: st.birthtimeMs };
  }
  return { path, dev, ino, birthtimeMs, files };
}

// Never sweep by prefix. A reused path, a symlink, or extra user files must survive.
function removeTrialWorkspace(saved) {
  if (!saved?.path) return;
  try {
    const { path } = saved;
    if (dirname(path) !== realpathSync(tmpdir()) || !/^tensa-trial-[a-zA-Z0-9]{6}$/.test(basename(path))) return;
    const st = lstatSync(path);
    if (!st.isDirectory() || st.dev !== saved.dev || st.ino !== saved.ino || st.birthtimeMs !== saved.birthtimeMs) return;
    for (const name of TRIAL_ASSET_FILES) {
      const file = join(path, name);
      const info = lstatSync(file, { throwIfNoEntry: false });
      const original = saved.files?.[name];
      if (info?.isFile() && info.ino === original?.ino && info.birthtimeMs === original.birthtimeMs) unlinkSync(file);
    }
    rmdirSync(path);
  } catch { /* Cleanup is best effort and never recursive. */ }
}

async function finishTrial(context, status, workspace) {
  const { dataDir, runId, backend, orchestrator } = context;
  const resumable = ['input_required', 'auth_required', 'paused_quota', 'cancel_unconfirmed'].includes(status);
  if (!resumable) removeTrialWorkspace(workspace);
  if (status === 'completed') return markTrialCompleted(context);
  let errorCode;
  if (status === 'failed' && orchestrator?.db?.call) {
    try { errorCode = (await orchestrator.db.call('getRun', { runId }))?.errorCode; } catch {}
  }
  const current = readOnboardingState(dataDir);
  if (current.trialRunId !== runId || current.trialFailure) return current;
  return writeOnboardingState(dataDir, {
    ...current, trialWorkspace: resumable ? workspace : null,
    trialFailure: { backend, status, errorCode }
  });
}

async function reconcilePendingTrial({ dataDir, onboardingState, orchestrator, settingsStore, macAgentController }) {
  const { trialRunId: runId, trialBackend: backend, trialWorkspace } = onboardingState;
  if (!runId || onboardingState.trialFailure || (onboardingState.completedAt && !trialWorkspace)) return onboardingState;
  let status = orchestrator?.eventBus?.runStates?.get?.(runId);
  if (!status && orchestrator?.db?.call) {
    try { status = (await orchestrator.db.call('getRun', { runId }))?.status; } catch {}
  }
  if (!TERMINAL_RUN_STATUSES.has(status)) return onboardingState;
  return finishTrial({ dataDir, settingsStore, orchestrator, macAgentController, backend, runId }, status, trialWorkspace);
}

export async function getOnboardingStatus({
  orchestrator = null,
  settingsStore = null,
  macAgentController = null,
  dataDir,
  force = false,
  always = false,
  checkLoginsFn = checkLogins,
  installRecordOverride
} = {}) {
  const installRecord = installRecordOverride !== undefined ? installRecordOverride : readInstallRecord(dataDir);
  let state = readOnboardingState(dataDir);
  state = await reconcilePendingTrial({ dataDir, onboardingState: state, orchestrator, settingsStore, macAgentController });

  const hasFirstInstall = Boolean(installRecord && parseTimestamp(installRecord.firstInstalledAt) > 0);
  const visible = hasFirstInstall && state.state === 'pending';
  // Checking the agents starts their programs. Nobody sees the list here, so leave them alone.
  if (!visible && !force && !always) return { visible, fresh: hasFirstInstall, state: state.state, agents: [], hosts: [], gemini: null, trial: { backend: null } };

  const settings = settingsStore?.get?.() || null;
  let probes = {};
  if (orchestrator && typeof orchestrator.probeBackends === 'function') {
    try {
      probes = await orchestrator.probeBackends({ force: Boolean(force), active: true }) || {};
    } catch {
      probes = {};
    }
  }

  let logins = {};
  if (typeof checkLoginsFn === 'function') {
    try {
      const res = await checkLoginsFn({
        env: process.env,
        settings,
        clients: Array.isArray(installRecord?.clients) ? installRecord.clients : [],
        probes,
        geminiHost: probes['gemini-desktop']?.installed === true,
        force: Boolean(force)
      });
      if (res && typeof res === 'object') logins = res;
    } catch {
      logins = {};
    }
  }

  const health = orchestrator?.quotaGuard?.getSnapshot?.(AGENT_BACKENDS) ?? orchestrator?.getBackendHealth?.() ?? {};
  const agents = AGENT_BACKENDS.map(bk => buildAgentItem(bk, probes?.[bk], logins?.[bk], settings, health[bk]));
  const hosts = computeHostsStatus(installRecord, state);
  const gemini = buildGeminiStatus(probes?.['gemini-desktop'], state);
  const trialBackend = pickTrialBackend(agents, settings, state.trialFailure);
  const retryBackend = !trialBackend && agents.find(a => a.backend === state.trialFailure?.backend &&
    ['ready', 'unknown'].includes(a.state))?.backend;

  return {
    visible,
    fresh: hasFirstInstall,
    state: state.state,
    agents,
    hosts,
    gemini,
    trial: { backend: trialBackend, failure: state.trialFailure, ...(retryBackend && { retryBackend }) }
  };
}

/** A copy outside the data and program folders: Gemini Desktop and Antigravity CLI refuse to work in those. */
export function prepareTrialWorkspace({ pluginRoot = getPluginRoot(), parent = tmpdir() } = {}) {
  const sourceDir = join(pluginRoot, 'assets', 'trial');
  for (const name of TRIAL_ASSET_FILES) {
    const src = join(sourceDir, name);
    if (!existsSync(src)) {
      throw Object.assign(new Error(`Missing trial asset: ${name}`), { code: 'trial-assets-missing' });
    }
  }
  const trialDir = realpathSync(mkdtempSync(join(parent, 'tensa-trial-')));
  try {
    for (const name of TRIAL_ASSET_FILES) copyFileSync(join(sourceDir, name), join(trialDir, name));
    return trialDir;
  } catch (error) {
    removeTrialWorkspace(workspaceIdentity(trialDir));
    throw error;
  }
}

function resolveEnglish(uiLanguage, settings) {
  const lang = typeof uiLanguage === 'string' && uiLanguage.trim()
    ? uiLanguage.trim().toLowerCase()
    : String(settings?.global?.uiLanguage || '').trim().toLowerCase();
  return lang === 'en' || lang.startsWith('en-');
}

export async function startTrialRun({
  orchestrator,
  settingsStore = null,
  macAgentController = null,
  dataDir,
  pluginRoot = getPluginRoot(),
  uiLanguage = '',
  retryBackend = '',
  checkLoginsFn = checkLogins,
  installRecordOverride
} = {}) {
  if (!orchestrator || typeof orchestrator.run !== 'function') {
    throw Object.assign(new Error('Orchestrator is unavailable.'), { code: 'not-supported' });
  }
  const status = await getOnboardingStatus({
    orchestrator,
    settingsStore,
    macAgentController,
    dataDir,
    always: true,
    checkLoginsFn,
    installRecordOverride
  });
  // Retrying the failed agent requires an explicit choice, even if it is the only one left.
  const backend = retryBackend ? (status.trial?.retryBackend === retryBackend ? retryBackend : null) : status.trial?.backend;
  if (!backend) {
    throw Object.assign(new Error(NO_READY_BACKEND_MSG.source), { code: 'no-ready-backend' });
  }

  const trialDir = prepareTrialWorkspace({ pluginRoot });
  const settings = settingsStore?.get?.() || null;
  const isEn = resolveEnglish(uiLanguage, settings);
  const prompt = isEn ? ONBOARDING_TRIAL_PROMPT_EN : ONBOARDING_TRIAL_PROMPT_ZH;
  const title = isEn ? 'Quick trial run' : TRIAL_TITLE_MSG.source;

  const workspace = workspaceIdentity(trialDir);
  let accepted;
  try {
    accepted = await orchestrator.run(runParams('runs.start', {
      backend, cwd: trialDir, prompt, title, permission: 'read-only',
      lockPermission: true, ephemeral: true, hostKind: 'workbench'
    }));
  } catch (error) {
    removeTrialWorkspace(workspace);
    const current = readOnboardingState(dataDir);
    writeOnboardingState(dataDir, { ...current, trialFailure: { backend, status: 'failed', errorCode: error.code } });
    throw error;
  }

  const { runId, sessionId } = accepted;
  const current = readOnboardingState(dataDir);
  if (current.trialFailure && !orchestrator.activeRuns?.has(current.trialRunId) &&
      !orchestrator.isolatedSlots?.has(current.trialRunId)) removeTrialWorkspace(current.trialWorkspace);
  writeOnboardingState(dataDir, {
    ...current, trialRunId: runId, trialSessionId: sessionId, trialBackend: backend,
    trialFailure: null, trialWorkspace: workspace
  });

  const bus = orchestrator.eventBus;
  if (runId && typeof bus?.subscribe === 'function') {
    const context = { dataDir, settingsStore, orchestrator, macAgentController, backend, runId };
    const finish = status => {
      if (!TERMINAL_RUN_STATUSES.has(status)) return;
      unsubscribe();
      void finishTrial(context, status, workspace).catch(() => {});
    };
    const unsubscribe = bus.subscribe(msg => {
      if (msg?.kind === 'run_status' && msg.runId === runId) finish(msg.status);
    });
    // A very short trial can finish before run() returns.
    finish(bus.runStates?.get?.(runId));
  }

  return { sessionId, runId };
}
