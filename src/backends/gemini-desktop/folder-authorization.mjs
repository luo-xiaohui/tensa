import { randomBytes } from 'node:crypto';
import { existsSync, statSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isInsideFolder } from './folder-access.mjs';
import { pickNewConversation } from './cua-ax-parsers.mjs';
import { uncertainSubmission } from './dispatch-journal.mjs';

const refuse = (code, message) => ({ ok: false, code, message });

/** Checks a folder the user wants to authorise. Returns its real path or the reason it cannot be used. */
export function checkAuthorizableFolder(path, { home = homedir(), isProtected = () => '' } = {}) {
  if (typeof path !== 'string' || !isAbsolute(path) || path !== path.trim() || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(path)) return refuse('invalid-folder', '文件夹路径无效。');
  let real, base;
  try {
    real = realpathSync.native(path);
    base = realpathSync.native(home);
    if (!statSync(real).isDirectory()) return refuse('invalid-folder', '这不是文件夹。');
  } catch { return refuse('invalid-folder', '文件夹不存在或无法读取。'); }
  if (!isInsideFolder(real, base)) return refuse('outside-home', '只能授权主目录或其中的文件夹。');
  if (isInsideFolder(real, join(base, 'Library')) || isProtected(real)) {
    return refuse('folder-protected', 'Gemini 不能使用这个文件夹。');
  }
  return { ok: true, path: real };
}

/** First-level folders of the home directory that hold the most recent workspaces. */
export function suggestFolders(cwds, { home = homedir(), limit = 2 } = {}) {
  const counts = new Map();
  for (const cwd of cwds) {
    if (typeof cwd !== 'string' || cwd === home || !isInsideFolder(cwd, home)) continue;
    const name = cwd.slice(home.length + 1).split(sep)[0];
    if (name.startsWith('.') || name === 'Library') continue;
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([name]) => join(home, name));
}

const requestText = (tag, path) => `[GD:${tag}] 用户在 Tensa 里点了“授权文件夹”。请只调用一次 client:connect_folders，请求连接这个文件夹：${JSON.stringify(path)}。`
  + '不要读写任何文件，不要使用其他工具，不要重试。用户同意或拒绝后，只回复“完成”。';

const POLL_MS = 1500, START_MS = 15_000, DIALOG_MS = 45_000, ANSWER_MS = 120_000, CHOOSE_MS = 180_000, SKIP_REQUEST_MS = 30 * 60_000;
// macOS translates the names of these folders of the home directory. The Chinese ones are known; for any other
// language the user is told which name to expect in the dialog.
const TRANSLATED = { Desktop: ['桌面'], Documents: ['文稿', '文档'], Downloads: ['下载'], Movies: ['影片'], Music: ['音乐'], Pictures: ['图片'], Public: ['公共'] };
/** 'same', 'other', or 'unsure' for a name that could belong to either. */
export function dialogNames(name, path, home = homedir()) {
  const own = basename(path), known = path === join(home, own) ? TRANSLATED[own] : null;
  if (name === own) return 'same';
  const exists = existsSync(join(home, name));
  if (known?.includes(name)) return exists ? 'unsure' : 'same';
  // A folder that exists under that name is certainly another one.
  return known && !exists ? 'unsure' : 'other';
}
const CLOSED = new Set(['gemini-window-not-found', 'gemini-not-running']);

/**
 * Asks Gemini to show its own folder dialog, one at a time. The user answers it in Gemini.
 * The result is read back from Gemini's folder menu, never inferred from the click.
 */
export function createFolderAuthorization({ getDriver, isBusy, validate = checkAuthorizableFolder, autoLaunch = () => true,
  account = () => '', now = Date.now, sleep = delay }) {
  let state = { phase: 'idle' }, running = null;
  // After an account switch Gemini lacks the request tool until it is restarted, because the feature flags of the
  // new account are not loaded before that. A miss only saves the wait for a while, and a restarted Gemini is asked again.
  let missed = null;
  const set = patch => { state = { ...state, ...patch }; };

  async function findConversation(driver, tag) {
    for (let i = 0; i < 8; i++) {
      const match = pickNewConversation(await driver.getSidebar().catch(() => []), new Set(), tag, false, new Set());
      if (match) return match.convId;
      await sleep(POLL_MS);
    }
    return '';
  }

  /** Follows the dialog until the user answered it. Without a refusal the result can be read back. */
  async function followDialog(driver, target, path, activate) {
    const started = now();
    let shownAt = 0, quiet = 0, closed = 0;
    while (true) {
      const seen = await driver.inspectConversation(target).catch(error => ({ ok: false, code: error?.code }));
      closed = CLOSED.has(seen?.code) ? closed + 1 : 0;
      if (closed >= 3) return { refusal: refuse('gemini-closed', 'Gemini 已关闭，授权没有完成。') };
      const parsed = seen?.ok ? seen.parsed : null, dialog = seen?.ok ? seen.folderDialog : null;
      const named = !dialog ? '' : dialog.name ? dialogNames(dialog.name, path) : 'unsure';
      if (named === 'other') {
        return { refusal: refuse('unexpected-request', `Gemini 请求的是另一个文件夹“${dialog.name}”，已停止。请再试一次。`) };
      }
      if (dialog) {
        quiet = 0;
        if (!shownAt) {
          shownAt = now();
          set({ phase: 'waiting', ...(named === 'unsure' && { shownAs: dialog.name }) });
          // Without this the user still sees the request in the workbench and can switch by hand.
          await Promise.resolve(activate?.()).catch(() => {});
        }
      } else if (parsed?.popupCount > 0) {
        return { refusal: refuse('unexpected-request', 'Gemini 弹出了别的请求，已停止。请再试一次。') };
      } else if (parsed && !parsed.running && (shownAt || now() - started >= START_MS)) {
        // One missing sample can be a redraw. Before the dialog, Gemini may simply not have started yet.
        if (++quiet >= 2) return { shown: shownAt > 0 };
      } else if (parsed) quiet = 0;
      // The user may have answered unseen, for example from another conversation, so the result is always read back.
      if (now() - (shownAt || started) > (shownAt ? ANSWER_MS : DIALOG_MS)) return { shown: shownAt > 0 };
      await sleep(POLL_MS);
    }
  }

  async function perform(path, activate) {
    const driver = getDriver();
    if (typeof driver?.checkFolder !== 'function') return refuse('native-unavailable', '授权需要原生桌面驱动，请在设置里把桌面驱动改为“自动”。');
    const check = () => driver.checkFolder({ path, autoLaunch: autoLaunch() });
    const before = await check();
    if (before.authorized) return { ok: true, result: 'already-authorized' };
    if (!before.ok) return refuse(before.code, before.error || '无法读取 Gemini 的文件夹列表。');
    const win = driver.cachedWindow;
    const asked = `${account()}:${win?.expectedStartUs ?? win?.startUs ?? win?.pid ?? ''}`;
    if (missed?.asked === asked && now() - missed.at < SKIP_REQUEST_MS) return chooseByHand(driver, path, activate);

    set({ phase: 'requesting' });
    const tag = `${randomBytes(5).toString('hex')}-${randomBytes(5).toString('hex')}`;
    const sent = await driver.dispatchNewTask({ text: requestText(tag, path), shortTag: tag, modelLabel: '', autoLaunch: autoLaunch() })
      // It may be out there with its dialog open, so look for it by its one-time tag.
      .catch(error => { if (!uncertainSubmission(error)) throw error; return null; });
    const convId = sent?.convId || await findConversation(driver, tag);
    if (!convId) return refuse('conversation-not-found', sent ? '请求已发出，但没有找到对应的对话。请在 Gemini 里查看，不需要时点 Cancel。' : '不确定请求有没有发出。请在 Gemini 里查看，不需要时点 Cancel。');

    const target = { convId, shortTag: tag, tagOnly: true };
    const { refusal, shown } = await followDialog(driver, target, path, activate)
      .catch(error => ({ refusal: refuse(error?.code || 'authorization-failed', error?.message || '授权没有完成。') }));
    // Nothing more is wanted from this conversation, and an unanswered dialog must not linger.
    const stop = () => driver.stopConversation(target).catch(() => null);
    const stopped = (await stop())?.ok || (await stop())?.ok;
    const leftover = stopped || refusal?.code === 'gemini-closed' ? '' : 'Gemini 里可能还留着授权框，不需要时请点 Cancel。';
    if (refusal) return { ...refusal, message: refusal.message + leftover };

    set({ phase: 'verifying' });
    const after = await check().catch(error => ({ ok: false, code: error?.code || 'folder-check-failed', error: error?.message }));
    if (after.authorized) return { ok: true, result: 'authorized' };
    if (!after.ok) return refuse(after.code, (after.error || '没能核实授权结果，请再点一次。') + leftover);
    if (shown) return refuse('declined', '没有授权。' + leftover);
    if (leftover || typeof driver.openFolderPanel !== 'function') return refuse('dialog-missing', '没有看到 Gemini 的授权框，请再试一次。' + leftover);
    missed = { asked, at: now() };
    return chooseByHand(driver, path, activate);
  }

  /** Opens Gemini's own folder window. The user chooses and confirms there, and the result is read back. */
  async function chooseByHand(driver, path, activate) {
    set({ phase: 'opening' });
    const opened = await driver.openFolderPanel({ path, autoLaunch: autoLaunch() }).catch(error => ({ ok: false, code: error?.code, error: error?.message }));
    if (!opened?.ok) return refuse(opened?.code || 'folder-panel-missing', '没能打开 Gemini 的选文件夹窗口。请在 Gemini 输入框下面点 Folders，再点 Add new folder。');
    set({ phase: 'choosing', preselected: opened.preselected === true });
    await Promise.resolve(activate?.()).catch(() => {});
    const started = now();
    for (let gone = 0, closed = 0; gone < 2;) {
      if (now() - started > CHOOSE_MS) return refuse('declined', '等了 3 分钟还没有选好。Gemini 的选文件夹窗口还开着，不需要时请点 Cancel。');
      await sleep(POLL_MS);
      const seen = await driver.folderPanelOpen({}).catch(error => ({ ok: false, code: error?.code }));
      closed = CLOSED.has(seen?.code) ? closed + 1 : 0;
      if (closed >= 3) return refuse('gemini-closed', 'Gemini 已关闭，授权没有完成。');
      gone = seen?.ok && seen.open === false ? gone + 1 : 0;
    }
    set({ phase: 'verifying' });
    const after = await driver.checkFolder({ path, dropFolder: true, autoLaunch: autoLaunch() }).catch(error => ({ ok: false, code: error?.code, error: error?.message }));
    if (after.authorized) return { ok: true, result: 'authorized' };
    if (!after.ok) return refuse(after.code || 'folder-check-failed', after.error || '没能核实授权结果，请再点一次。');
    return refuse('declined', '没有选中这个文件夹，所以还没有授权。');
  }

  return {
    get active() { return running !== null; },
    status: () => ({ ...state }),
    /** Waits until no request is in progress. The caller must claim its slot in the same tick. */
    async whenIdle(signal, onWait) {
      while (running && !signal?.aborted) {
        onWait?.();
        await Promise.race([running, signal && new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))].filter(Boolean));
      }
    },
    start(path, { activate } = {}) {
      if (running) return { ...refuse('in-progress', '已经有一个授权请求在进行。'), state: { ...state } };
      const checked = validate(path);
      if (!checked.ok) return checked;
      if (isBusy()) return refuse('gemini-busy', 'Gemini 还有任务在运行，请等它们结束后再授权。');
      state = { phase: 'checking', path: checked.path };
      running = perform(checked.path, activate)
        .catch(error => refuse(error?.code || 'authorization-failed', error?.message || '授权没有完成。'))
        .then(outcome => { state = { ...outcome, phase: 'done', path: checked.path }; })
        .finally(() => { running = null; });
      return { ok: true, state: { ...state } };
    }
  };
}
