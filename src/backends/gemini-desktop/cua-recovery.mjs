import { isNonInteractiveWindow, thumbnailError } from './window-state.mjs';
import { execFile } from 'node:child_process';
import { normalizeWindows } from './cua-compat.mjs';
import { basename } from 'node:path';
import { sleepAbortable, terminateChildOnAbort, waitUntil } from './cua-async.mjs';
import {
  NON_MAIN_TITLES, detectAuthScreen, detectConnectorDetailsPage, detectSpellCheckerDeadlock,
  isMainWindowReady, isStageThumbnailWindow, isStrictMainWindow, notOnChatPageError
} from './cua-ax-parsers.mjs';
import { GEMINI_APP_PATH, isValidAppBundlePath } from './cua-preflight.mjs';
import { kernelProcessInfo } from '../../shared/peer-auth.mjs';
import { buildTrustedDesktopLaunchEnv } from '../../shared/env.mjs';

export const DEADLOCK_RECOVERY_COOLDOWN_MS = 60_000;
export const DEFAULT_MAX_DEADLOCK_RECOVERIES = 2;

export async function verifyCuaWriteWindow(driver, target, signal) {
  const listed = await driver.callCua('list_windows', { app: 'Gemini' }, { timeoutMs: 5000, signal });
  const w = normalizeWindows(listed).find(item => item.pid === target.pid && item.window_id === target.windowId);
  if (!w) throw Object.assign(new Error('Gemini 主窗口已变化，请重试。'), {
    beforeScript: true, code: 'gemini-window-not-found', uiMutated: false, submitted: false
  });
  const key = `${target.pid}:${target.windowId}`;
  if (isNonInteractiveWindow(w)) {
    // Allow Stage Manager background thumbnails only when not minimized and the full AX tree
    // strictly matches the Gemini main window (matching findMainWindow's read-only verification).
    if (!(w.minimized || w.is_minimized || w.isMinimized) && isStageThumbnailWindow(w)) {
      const st = await driver.callCua('get_window_state', {
        session: driver.sessionName,
        pid: w.pid,
        window_id: w.window_id,
        max_depth: 2,
        include_screenshot: false,
        timeout_ms: 15_000
      }, { timeoutMs: 20_000, signal }).catch(() => null);
      if (st?.tree_markdown && isStrictMainWindow(st.tree_markdown)) {
        driver._stageThumbnailWindows.add(key);
        return;
      }
    }
    throw thumbnailError();
  }
  driver._stageThumbnailWindows.delete(key);
}

const INSTALLED_GEMINI_PROCESS_RE = String.raw`^/Applications/Gemini\.app/Contents/MacOS/Gemini$`;

function escapeEre(text) {
  return String(text).replace(/[.^$*+?()[\]{}|\\]/g, '\\$&');
}

function normalizeAppPath(p) {
  return typeof p === 'string' ? p.replace(/\/+$/, '') : '';
}

export function assertConfiguredRecoveryLauncher(launcherAppPath) {
  const requested = normalizeAppPath(launcherAppPath);
  if (!requested || !isValidAppBundlePath(requested) || requested === GEMINI_APP_PATH) {
    throw Object.assign(
      new Error('自动恢复拒绝直接启动默认裸 /Applications/Gemini.app，请配置专用启动器 (launchGuards.launcherAppPath)。'),
      { code: 'gemini-launcher-required' }
    );
  }
  return requested;
}

function buildGeminiProcessPatterns(launcherAppPath) {
  const baseExec = String.raw`Gemini\.app/Contents/MacOS/Gemini`;
  const stripped = normalizeAppPath(launcherAppPath);
  const stem = isValidAppBundlePath(stripped) ? basename(stripped, '.app') : '';
  if (!stem || stem === 'Gemini') {
    return {
      processRe: `^/(.*/)?${baseExec}([[:space:]]|$)`,
      nameRe: '^Gemini$'
    };
  }
  const esc = escapeEre(stem);
  return {
    processRe: `^/(.*/)?(${baseExec}|${esc}\\.app/Contents/MacOS/(Gemini|${esc}))([[:space:]]|$)`,
    nameRe: `^(Gemini|${esc})$`
  };
}

export async function pgrepGeminiPids(driver, pattern, signal, timeout, flag) {
  signal?.throwIfAborted();
  let stdout;
  try {
    stdout = await driver.execPgrep('/usr/bin/pgrep', [flag, pattern], { timeout, signal: signal ?? undefined });
  } catch (err) {
    signal?.throwIfAborted();
    if (err?.code === 1) return []; // pgrep reports no matches with exit status 1.
    throw err;
  }
  signal?.throwIfAborted();
  const pids = stdout.trim().split(/\s+/).map(Number);
  if (pids.some(pid => !Number.isSafeInteger(pid) || pid <= 1)) {
    throw new Error('pgrep returned an invalid Gemini PID list');
  }
  return [...new Set(pids)];
}

export async function listGeminiPids(driver, signal) {
  const { processRe, nameRe } = buildGeminiProcessPatterns(driver?.launcherAppPath);
  const candidates = await driver._pgrepGeminiPids(processRe, signal);
  if (candidates.length === 0) return candidates;
  // The full argv can contain a bundle path in an argument. Verify the process name too.
  const named = await driver._pgrepGeminiPids(nameRe, signal, 2000, '-x');
  return candidates.filter(pid => named.includes(pid));
}

export function findGeminiAppPidsAsync(driver, signal, timeoutMs) {
  // Keep launch ownership and deadlock recovery scoped to the installed target.
  return driver._pgrepGeminiPids(INSTALLED_GEMINI_PROCESS_RE, signal, timeoutMs);
}

export function sampleSpellCheckerDeadlock(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 1 || signal?.aborted) return Promise.resolve(false);
  return new Promise(resolveDead => {
    const child = execFile(
      '/usr/bin/sample',
      [String(pid), '1', '-mayDie'],
      { encoding: 'utf8', timeout: 6000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted || err) return resolveDead(false);
        resolveDead(detectSpellCheckerDeadlock(`${stdout || ''}\n${stderr || ''}`));
      }
    );
    const onAbort = () => resolveDead(false);
    signal?.addEventListener('abort', onAbort, { once: true });
    terminateChildOnAbort(child, signal);
  });
}

export async function confirmPersistentDeadlockAsync(driver, pid, signal) {
  if (!(await driver._isGeminiProcessDeadlockedAsync(pid, signal))) return false;
  if (driver.deadlockConfirmDelayMs > 0) {
    await sleepAbortable(driver.deadlockConfirmDelayMs, signal);
  }
  if (signal?.aborted) return false;
  return await driver._isGeminiProcessDeadlockedAsync(pid, signal);
}

export function launchAppBundle(launcherAppPath, { signal = null, timeoutMs = 25_000, exec = execFile } = {}) {
  const requested = normalizeAppPath(launcherAppPath);
  if (!isValidAppBundlePath(requested)) {
    return Promise.reject(new Error(`Invalid Gemini launcher path: ${launcherAppPath}`));
  }
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? Object.assign(new Error('Gemini Desktop launch aborted'), { code: 'ABORT_ERR' }));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(res);
    };
    const onAbort = () => finish(signal.reason ?? Object.assign(new Error('Gemini Desktop launch aborted'), { code: 'ABORT_ERR' }));
    signal?.addEventListener('abort', onAbort, { once: true });
    const child = exec(
      '/usr/bin/open',
      ['-g', '-a', requested],
      { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1024 * 1024, env: buildTrustedDesktopLaunchEnv(process.env) },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || err.message || err).trim();
          return finish(new Error(`${basename(requested)} launch failed: ${detail}`));
        }
        finish(null, { ok: true, stdout: stdout || '', stderr: stderr || '' });
      }
    );
    if (child && typeof child.kill === 'function') {
      terminateChildOnAbort(child, signal);
    }
  });
}

function readProcessStartUs(driver, pid) {
  const raw = typeof driver?._readProcessStartUs === 'function'
    ? driver._readProcessStartUs(pid)
    : kernelProcessInfo(pid)?.startUs;
  return Number.isSafeInteger(raw) && raw > 0 ? raw : 0;
}

function normalizeLaunchRecord(entry) {
  if (!entry) return null;
  if (typeof entry === 'string') return { startTime: entry, startUs: 0, causalConfirmed: true };
  if (typeof entry === 'object') {
    if (entry.causalConfirmed === false) return null;
    const startTime = typeof entry.startTime === 'string' ? entry.startTime : '';
    const startUs = Number.isSafeInteger(entry.startUs) && entry.startUs > 0 ? entry.startUs : 0;
    if (!startTime && !startUs) return null;
    return { startTime, startUs, causalConfirmed: true };
  }
  return null;
}

function matchesLaunchRecord(expected, currentStartTime, currentStartUs) {
  if (!expected) return false;
  if (expected.startUs > 0 && currentStartUs > 0) {
    return currentStartUs === expected.startUs;
  }
  return Boolean(expected.startTime && currentStartTime && currentStartTime === expected.startTime);
}

export async function launchAndTrackPluginPid(driver, launcherAppPath, beforePids, signal) {
  const configured = normalizeAppPath(driver?.launcherAppPath);
  const rawRequested = normalizeAppPath(launcherAppPath);
  if (configured && configured !== GEMINI_APP_PATH && rawRequested !== configured) {
    throw new Error(`Gemini Desktop launch requires configured launcher ${basename(configured)}`);
  }
  const requested = assertConfiguredRecoveryLauncher(launcherAppPath);
  const launcherName = basename(requested);
  const launch = { beforeSet: new Set(beforePids), tracked: new Set(), ambiguous: !Array.isArray(beforePids) };
  const launcher = typeof driver?.launchAppBundle === 'function'
    ? driver.launchAppBundle.bind(driver)
    : launchAppBundle;
  const res = await launcher(requested, { timeoutMs: 25_000, signal });
  if (res?.error) throw new Error(`${launcherName} launch failed: ${JSON.stringify(res.error)}`);
  if (launch.ambiguous) return launch;
  await waitUntil(async remainingMs => {
    if (signal?.aborted) return true;
    const pids = await driver._findGeminiAppPidsAsync(signal, Math.min(2000, Math.ceil(remainingMs))).catch(() => []);
    await driver._trackLaunchPids(launch, pids, signal);
    return launch.ambiguous || launch.tracked.size > 0;
  }, { intervalMs: driver.pidPollIntervalMs, timeoutMs: driver.pidPollTimeoutMs, now: driver.now, sleep: ms => driver.sleep(ms, signal) });
  return launch;
}

export async function trackLaunchPids(driver, launch, pids, signal) {
  if (!launch?.tracked || launch.ambiguous || signal?.aborted) return;
  const fresh = new Set(pids.filter(pid => !launch.beforeSet.has(pid)));
  launch.observed ??= new Set(launch.tracked);
  for (const pid of fresh) launch.observed.add(pid);
  if (launch.observed.size > 1) {
    // A second candidate can appear in a later poll. Revoke only this launch's records.
    launch.ambiguous = true;
    for (const pid of launch.tracked) {
      if (driver.pluginLaunchedPids.get(pid) === launch.record) driver.pluginLaunchedPids.delete(pid);
    }
    launch.tracked.clear();
    return;
  }
  const [pid] = fresh;
  if (!pid || launch.tracked.has(pid)) return;
  const startTime = await driver._readProcessStartTimeAsync(pid);
  if (!startTime || signal?.aborted || launch.ambiguous) return;
  const startUs = readProcessStartUs(driver, pid);
  launch.record = { startTime, startUs, causalConfirmed: true };
  driver.pluginLaunchedPids.set(pid, launch.record);
  launch.tracked.add(pid);
}

export async function recoverDeadlockedGemini(driver, {
  targetPid,
  autoLaunch,
  onStatus,
  signal,
  reason,
  maxRecoveries = DEFAULT_MAX_DEADLOCK_RECOVERIES,
  cooldownMs = DEADLOCK_RECOVERY_COOLDOWN_MS,
  confirmDeadlock = false
} = {}) {
  if (!autoLaunch || !driver.canRecoverDeadlock() || signal?.aborted) return false;
  if (!Number.isInteger(targetPid) || targetPid <= 1) return false;
  const nowFn = typeof driver.now === 'function' ? () => driver.now() : () => Date.now();
  const nowMs = nowFn();
  if (Number.isFinite(driver._lastDeadlockRecoveryAt) && (nowMs - driver._lastDeadlockRecoveryAt) < cooldownMs) {
    return false;
  }
  if ((driver._deadlockRecoveryCount || 0) >= maxRecoveries) {
    return false;
  }
  const expectedEntry = driver.pluginLaunchedPids.get(targetPid);
  const expected = normalizeLaunchRecord(expectedEntry);
  if (!expected) return false; // NEVER kill a pre-existing user-opened Gemini.app instance!
  const currentStartTime = await driver._readProcessStartTimeAsync(targetPid);
  const currentStartUs = readProcessStartUs(driver, targetPid);
  if (!matchesLaunchRecord(expected, currentStartTime, currentStartUs)) {
    driver.pluginLaunchedPids.delete(targetPid);
    return false; // PID exited or was reused; refuse to SIGKILL!
  }
  if (typeof driver._findGeminiAppPidsAsync === 'function') {
    const runningPids = await driver._findGeminiAppPidsAsync(signal);
    if (runningPids.length > 1 || (runningPids.length === 1 && runningPids[0] !== targetPid)) {
      return false; // Refuse to SIGKILL unless targetPid is the sole Gemini.app instance.
    }
  }
  if (confirmDeadlock && typeof driver._confirmPersistentDeadlockAsync === 'function') {
    if (!(await driver._confirmPersistentDeadlockAsync(targetPid, signal))) {
      return false;
    }
  }
  const preflight = await driver.ensureIpPreflight({ force: true });
  const preflightLauncher = assertConfiguredRecoveryLauncher(preflight?.launcherAppPath);
  const launcherName = basename(preflightLauncher);
  onStatus?.(`双次采样证实插件启动的 Gemini.app (PID ${targetPid}) 陷入 ${reason || 'NSSpellChecker AB-BA 死锁'}，正在经 ${launcherName} 自动冷重启恢复…`);
  const beforePids = (await driver._findGeminiAppPidsAsync(signal)).filter(p => p !== targetPid);
  const beforeSignalStart = await driver._readProcessStartTimeAsync(targetPid);
  const beforeSignalStartUs = readProcessStartUs(driver, targetPid);
  if (signal?.aborted || driver.pluginLaunchedPids.get(targetPid) !== expectedEntry) return false;
  if (!matchesLaunchRecord(expected, beforeSignalStart, beforeSignalStartUs)) {
    driver.pluginLaunchedPids.delete(targetPid);
    return false;
  }
  try { process.kill(targetPid, 'SIGKILL'); } catch { return false; }
  driver._lastDeadlockRecoveryAt = nowFn();
  driver._deadlockRecoveryCount = (driver._deadlockRecoveryCount || 0) + 1;
  driver.pluginLaunchedPids.delete(targetPid);
  driver.cachedWindow = null;
  await driver.sleep(1200, signal);
  if (signal?.aborted) return false;
  const relaunchPreflight = await driver.ensureIpPreflight({ force: true });
  if (signal?.aborted) return false;
  const relaunchPath = assertConfiguredRecoveryLauncher(relaunchPreflight?.launcherAppPath);
  const existingPids = await driver._findGeminiAppPidsAsync(signal);
  return driver._launchAndTrackPluginPid(relaunchPath, [...beforePids, ...existingPids], signal);
}

/**
 * Shared missing-window / deadlock cold-restart recovery flow for both Native and CUA drivers.
 * Refuses to launch bare `/Applications/Gemini.app` (`gemini-launcher-required`), enforces
 * `ensureIpPreflight({ force: true })`, single-process + plugin ownership + double-sample
 * deadlock confirmation with bounded retries (1-2) and 60s cooldown.
 */
export async function recoverMissingWindow(driver, {
  searchWindow,
  launchIfMissing = true,
  autoLaunch = true,
  signal = null,
  onStatus = null,
  maxDeadlockRecoveries = DEFAULT_MAX_DEADLOCK_RECOVERIES,
  cooldownMs = DEADLOCK_RECOVERY_COOLDOWN_MS
} = {}) {
  if (!launchIfMissing || !autoLaunch) return null;

  let recoveredAttempts = 0;
  let launch;

  const existingPids = await driver._findGeminiAppPidsAsync(signal).catch(err => {
    if (signal?.aborted || err?.code === 'ABORT_ERR') throw err;
    return null;
  });
  if (existingPids?.length === 1 && await driver._confirmPersistentDeadlockAsync(existingPids[0], signal)) {
    if (driver.pluginLaunchedPids.has(existingPids[0]) && driver.canRecoverDeadlock()) {
      recoveredAttempts += 1;
      launch = await driver._recoverDeadlockedGemini({
        targetPid: existingPids[0],
        autoLaunch,
        onStatus,
        signal,
        reason: 'NSSpellChecker AB-BA 死锁',
        maxRecoveries: maxDeadlockRecoveries,
        cooldownMs
      });
    } else {
      const configuredName = basename(normalizeAppPath(driver?.launcherAppPath) || 'launcher');
      throw Object.assign(
        new Error(`Pre-existing Gemini.app (PID ${existingPids[0]}) appears deadlocked (NSSpellChecker AB-BA). Refusing to SIGKILL a user-opened instance; please quit it and relaunch via ${configuredName}.`),
        { code: 'gemini-deadlock-detected' }
      );
    }
  } else {
    const preflight = await driver.ensureIpPreflight({ force: true });
    const launcherPath = assertConfiguredRecoveryLauncher(preflight?.launcherAppPath);
    const launcherName = basename(launcherPath);
    const tzHint = preflight.tz ? ` (TZ=${preflight.tz})` : '';
    onStatus?.(`正在通过 ${launcherName} 启动 Gemini 桌面端${tzHint}…`);
    launch = await driver._launchAndTrackPluginPid(launcherPath, existingPids, signal);
  }

  const waitReady = async timeoutMs => {
    const startedAt = driver.now();
    const deadline = startedAt + timeoutMs;
    let lastWindowCount = 0;
    while (driver.now() < deadline) {
      if (signal?.aborted) throw Object.assign(new Error('Cancelled waiting for Gemini'), { code: 'ABORT_ERR' });
      const pids = await driver._findGeminiAppPidsAsync(signal).catch(() => []);
      await driver._trackLaunchPids(launch, pids, signal);
      const probe = await searchWindow();
      lastWindowCount = probe.windowCount || 0;
      if (probe.win) {
        if (launch?.tracked && !launch.tracked.has(probe.win.pid) && !launch.beforeSet.has(probe.win.pid)) {
          const freshPids = await driver._findGeminiAppPidsAsync(signal).catch(() => []);
          await driver._trackLaunchPids(launch, freshPids, signal);
        }
        return { win: { ...probe.win, launched: true }, deadlockedPid: 0, windowCount: lastWindowCount };
      }
      if (probe.authSeen) {
        throw Object.assign(new Error('Gemini.app opened on sign-in screen; please sign in manually.'), { code: 'gemini-auth-required' });
      }
      if (probe.connectorPageSeen) throw notOnChatPageError();
      if (recoveredAttempts < maxDeadlockRecoveries && (driver.now() - startedAt) > 7000 && driver.canRecoverDeadlock()) {
        if (launch?.tracked?.has(pids[0]) && pids.length === 1 && driver.pluginLaunchedPids.has(pids[0]) && await driver._confirmPersistentDeadlockAsync(pids[0], signal)) {
          return { win: null, deadlockedPid: pids[0], windowCount: lastWindowCount };
        }
      }
      await driver.sleep(Math.min(1500, Math.max(0, deadline - driver.now())), signal);
    }
    return { win: null, deadlockedPid: 0, windowCount: lastWindowCount };
  };

  let outcome = await waitReady(driver.launchTimeoutMs);
  while (!outcome.win && outcome.deadlockedPid > 0 && recoveredAttempts < maxDeadlockRecoveries && driver.canRecoverDeadlock()) {
    recoveredAttempts += 1;
    launch = await driver._recoverDeadlockedGemini({
      targetPid: outcome.deadlockedPid,
      autoLaunch,
      onStatus,
      signal,
      reason: '冷启动 NSSpellChecker AB-BA 死锁',
      maxRecoveries: maxDeadlockRecoveries,
      cooldownMs
    });
    if (!launch) break;
    outcome = await waitReady(driver.launchTimeoutMs);
  }
  if (outcome.win) return outcome.win;
  throw Object.assign(
    new Error(`Timed out waiting for Gemini.app main window after ${driver.launchTimeoutMs}ms (observed ${outcome.windowCount} window(s)).`),
    { code: 'gemini-launch-timeout' }
  );
}

export async function findMainWindow(driver, { launchIfMissing, autoLaunch, signal, onStatus }) {
  const searchOnce = async () => {
    const res = await driver.callCua('list_windows', { app: 'Gemini' }, { timeoutMs: 15_000, signal });
    const allWins = normalizeWindows(res).filter(w => w.layer === 0 && w.app_name === 'Gemini');
    const wins = allWins
      .filter(w =>
        !isNonInteractiveWindow(w)
        && !NON_MAIN_TITLES.has(String(w.title || '').trim())
      )
      .sort((a, b) =>
        Number(!a.is_on_screen) - Number(!b.is_on_screen)
        || ((b.bounds?.width || 0) * (b.bounds?.height || 0)) - ((a.bounds?.width || 0) * (a.bounds?.height || 0))
        || (a.window_id - b.window_id)
      );
    let authSeen = false;
    let connectorPageSeen = false;
    const readTree = async w => {
      const st = await driver.callCua('get_window_state', {
        session: driver.sessionName,
        pid: w.pid,
        window_id: w.window_id,
        max_depth: 2,
        include_screenshot: false,
        timeout_ms: 15_000
      }, { timeoutMs: 25_000, signal });
      if (['screen_locked', 'app_unresponsive'].includes(st?.degraded_reason)) {
        throw Object.assign(Error('CUA window unavailable: ' + st.degraded_reason),
          { code: st.degraded_reason, beforeScript: true });
      }
      const md = st?.tree_markdown || '';
      if (detectConnectorDetailsPage(md)) connectorPageSeen = true;
      return md;
    };
    const found = w => {
      const key = `${w.pid}:${w.window_id}`;
      if (isStageThumbnailWindow(w)) driver._stageThumbnailWindows.add(key);
      else driver._stageThumbnailWindows.delete(key);
      const startUs = readProcessStartUs(driver, w.pid);
      driver.cachedWindow = { pid: w.pid, windowId: w.window_id, ...(startUs ? { startUs } : {}) };
      return { win: { ...driver.cachedWindow, launched: false }, authSeen: false, connectorPageSeen: false, windowCount: allWins.length };
    };
    for (const w of wins) {
      try {
        const md = await readTree(w);
        if (isMainWindowReady(md)) return found(w);
        if (detectAuthScreen(md)) authSeen = true;
      } catch (err) {
        if (err?.beforeScript || err?.code === 'cua-daemon-unavailable') throw err;
      }
    }
    // Fallback: Stage Manager thumbnails (untitled, tiny). Read-only, strict, never clicked or raised.
    if (!authSeen) {
      const thumbs = allWins
        .filter(isStageThumbnailWindow)
        .sort((a, b) => Number(!a.is_on_screen) - Number(!b.is_on_screen) || (a.window_id - b.window_id));
      for (const w of thumbs) {
        try {
          const md = await readTree(w).catch(err => {
            if (err?.beforeScript || err?.code === 'cua-daemon-unavailable') throw err;
            return readTree(w);
          });
          if (isStrictMainWindow(md)) return found(w);
        } catch (err) {
          if (err?.beforeScript || err?.code === 'cua-daemon-unavailable') throw err;
        }
      }
    }
    if (!authSeen && !connectorPageSeen && launchIfMissing && allWins.some(w =>
      !NON_MAIN_TITLES.has(String(w.title || '').trim()) && isNonInteractiveWindow(w))) throw thumbnailError();
    return { win: null, authSeen, connectorPageSeen, windowCount: allWins.length };
  };

  const initial = await searchOnce();
  if (initial.win) return initial.win;
  if (initial.authSeen) {
    throw Object.assign(new Error('Gemini.app is showing a sign-in screen; sign in manually and retry.'), { code: 'gemini-auth-required' });
  }
  // The app is running on a non-chat page; launching or clicking would not help and could disturb the user.
  if (initial.connectorPageSeen) throw notOnChatPageError();
  return recoverMissingWindow(driver, {
    searchWindow: searchOnce,
    launchIfMissing,
    autoLaunch,
    signal,
    onStatus
  });
}
