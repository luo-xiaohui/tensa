#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { getDataPaths } from '../src/shared/constants.mjs';
import { CuaGeminiDriver, DEFAULT_CUA_BIN, NON_MAIN_TITLES, isMainWindowReady, parseSidebar } from '../src/backends/gemini-desktop/cua-driver.mjs';
import { buildRunScriptArgs, identifyCuaBinary, normalizeWindows, probeCuaContract, probeCuaRuntime } from '../src/backends/gemini-desktop/cua-compat.mjs';
import * as scripts from '../src/backends/gemini-desktop/cua-scripts.mjs';
import { SCRIPT_ATTACH, buildPasteScript } from '../src/backends/gemini-desktop/cua-attachment-scripts.mjs';
import { prepareVision } from '../src/backends/gemini-desktop/vision-ui.mjs';

export function scriptSizes() {
  const opts = { text: '', shortTag: 'gd', modelLabel: 'Neon', convId: 'id', taskRoot: '/task', expectedTitle: 'Task' };
  const sizes = {};
  for (const [name, build] of Object.entries(scripts)) {
    if (/^build\w+Script$/.test(name)) sizes[name] = Buffer.byteLength(build(opts));
  }
  sizes.buildPasteScript = Buffer.byteLength(buildPasteScript({
    guardJs: scripts.SCRIPT_STATE + scripts.SCRIPT_CONVERSATION + SCRIPT_ATTACH,
    pickerName: 'replyInput', pid: 123, windowId: 456, ordinal: 1, total: 1
  }));
  const vision = prepareVision({ path: '/task/images', label: 'images' }, 'replyInput');
  sizes.buildTextReplyWithVision = Buffer.byteLength(scripts.buildTextReplyScript({ ...opts, vision }));
  return sizes;
}

const execFileAsync = promisify(execFile);

// One read-only transaction covers all owners, including queued follow-ups.
// No connection to the service or activation of a dormant service is needed.
export async function geminiIdle(exec, db = getDataPaths().stateDb) {
  const sql = `SELECT NOT EXISTS (
    SELECT 1 FROM runs WHERE backend='gemini-desktop'
      AND status IN ('queued','starting','running','cancelling','cancel_unconfirmed')
    UNION ALL SELECT 1 FROM queued_follow_up_items JOIN sessions USING(session_id) WHERE backend='gemini-desktop'
    UNION ALL SELECT 1 FROM queued_follow_ups JOIN sessions USING(session_id) WHERE backend='gemini-desktop'
  )`;
  const result = await exec('/usr/bin/sqlite3', ['-readonly', '-init', '/dev/null', db, sql]);
  return String(result?.stdout ?? result).trim() === '1';
}

const session = 'agy-verify-' + process.pid;
const appMethods = ['getState', 'click', 'hotkey', 'pressKey', 'setValue'];

async function checkWindow({ callCua, idle, pids, contract }) {
  if (await idle() !== true) return { state: 'unavailable', reason: 'Gemini busy or queue unknown' };
  const running = await pids();
  if (!running.length) return { state: 'unavailable', reason: 'Gemini not running' };
  const windows = normalizeWindows(await callCua('list_windows', { app: 'Gemini' }));
  const area = w => w.bounds.width * w.bounds.height;
  const win = windows.filter(w => Number.isSafeInteger(w.pid) && w.pid > 1 && running.includes(w.pid) && w.app_name === 'Gemini' && w.layer === 0 &&
    Number.isSafeInteger(w.window_id) && w.bounds?.width >= 60 && w.bounds?.height >= 60 &&
    !NON_MAIN_TITLES.has(String(w.title || '').trim()))
    .sort((a, b) => Number(!a.is_on_screen) - Number(!b.is_on_screen) || area(b) - area(a))[0];
  if (!win) return { state: 'unavailable', reason: 'No Gemini window' };

  const { pid, window_id } = win;
  const tree = await callCua('get_window_state', {
    session, pid, window_id, tree_format: 'both', include_screenshot: false, timeout_ms: 1500, max_elements: 1500
  });
  if (tree?.degraded_reason || tree?.truncated) return { state: 'unavailable', reason: 'Incomplete window state' };
  const elements = tree?.elements ?? tree?.structuredContent?.elements;
  const snapshot = tree?.snapshot_id;
  if (!tree?.tree_markdown || typeof tree.tree_markdown !== 'string' || typeof snapshot !== 'string' || !snapshot ||
      !Array.isArray(elements) || !elements.length || !elements.every(e => Number.isInteger(e?.element_index) && e.element_index >= 0 &&
        e.element_token === snapshot + ':' + e.element_index)) {
    return { state: 'incompatible', reason: 'Invalid window snapshot or token' };
  }
  const mainWindow = isMainWindowReady(tree.tree_markdown);
  const sidebarCount = parseSidebar(tree.tree_markdown).length;
  const labels = Object.fromEntries(['title', 'name', 'label'].map(k => [k, elements.filter(e => typeof e[k] === 'string').length]));
  if (!mainWindow) return { state: 'unavailable', reason: 'Main window not ready' };
  const script = `const app = await cua.getApp(${JSON.stringify({ pid, windowId: window_id })});
return ${JSON.stringify(appMethods)}.every(key => typeof app?.[key] === 'function');`;
  const result = await callCua('run_script', buildRunScriptArgs({ session, script, timeoutMs: 1500, maxCalls: 1 }, contract));
  if (result?.value !== true) return { state: 'incompatible', reason: 'Missing app methods' };
  return { state: 'ok', mainWindow, sidebarCount, labels, tokens: elements.length, appMethods: true };
}

// The same deadline covers every tier, including retries and the optional live gates.
export async function verifyCua(argv, services = {}) {
  if (argv.some(arg => !['--json', '--live', '--strict'].includes(arg))) {
    return { exitCode: 64, error: 'Usage: verify:cua [--live] [--strict] [--json]' };
  }
  const start = performance.now();
  const bin = services.cuaBin ?? DEFAULT_CUA_BIN;
  const driver = new CuaGeminiDriver({ cuaBin: bin, autoLaunch: false });
  const timed = async fn => {
    const timeout = Math.min(1500, Math.floor(5000 - (performance.now() - start)));
    const timeoutError = Object.assign(Error('Timeout'), { code: 'ETIMEDOUT' });
    if (timeout <= 0) throw timeoutError;
    let timer;
    try {
      return await Promise.race([
        fn(timeout),
        new Promise((_, reject) => { timer = setTimeout(() => reject(timeoutError), timeout); })
      ]);
    } finally { clearTimeout(timer); }
  };
  const exec = (file, args) => timed(timeout => (services.exec ?? execFileAsync)(file, args, { timeout, killSignal: 'SIGKILL' }));
  const call = services.callCua ?? driver.callCua.bind(driver);
  const callCua = (tool, args) => timed(timeoutMs => call(tool, args, { timeoutMs, killSignal: 'SIGKILL' }));
  driver.execPgrep = async (file, args) => (await exec(file, args)).stdout;
  const result = { exitCode: 2, t0: { state: 'unavailable', sizes: scriptSizes() }, t1: null, t2: null };
  try {
    const identify = file => timed(() => (services.identify ?? identifyCuaBinary)(file));
    const contract = await probeCuaContract(bin, { exec, identify });
    const tooLarge = Object.values(result.t0.sizes).some(bytes => bytes >= 65536 || bytes > contract.limits.scriptMaxLength);
    result.t0.state = contract.errors.length || tooLarge ? 'incompatible' : 'ok';
    const report = result.t1 = await probeCuaRuntime(bin, callCua, contract, { exec });
    if (argv.includes('--live') && report.ok && !tooLarge) {
      result.t2 = await checkWindow({ callCua, contract,
        idle: () => timed(services.idle ?? (() => geminiIdle(exec))),
        pids: () => timed(services.pids ?? (() => driver.listGeminiPids())) });
    }
    const states = [result.t0.state, report.state, result.t2?.state];
    result.exitCode = states.includes('incompatible') || (argv.includes('--strict') && report.warnings.length)
      ? 1 : states.includes('unavailable') ? 2 : 0;
  } catch (err) {
    if (err.code === 'cua-incompatible' || err.code === 'cua-script-too-large') result.exitCode = 1;
    result.error = err.code === 'ETIMEDOUT' ? 'CUA verification timed out' : 'CUA verification could not complete';
  }
  result.elapsedMs = Math.round(performance.now() - start);
  return result;
}

export function formatResult(result) {
  const { t0, t1, t2, error, elapsedMs } = result;
  if (!t0) return error;
  return [
    `T0 ${t0.state} · CLI ${t1?.version ?? '?'} · largest baseline ${Math.max(...Object.values(t0.sizes))} bytes`,
    t1 && `T1 ${t1.state} · daemon ${t1.daemon} ${t1.daemonVersion ?? '?'} · AX ${t1.accessibility} · smoke ${t1.smoke}`,
    ...(t1?.warnings ?? []), ...(t1?.errors ?? []),
    t2 && `T2 ${t2.state} · ${t2.reason ?? JSON.stringify(t2.labels)}`, error, `${elapsedMs} ms`
  ].filter(Boolean).join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const result = await verifyCua(argv);
  console.log(argv.includes('--json') ? JSON.stringify(result) : formatResult(result));
  process.exitCode = result.exitCode;
}
