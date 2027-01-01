/** Lets the user authorise a folder for Gemini Desktop. Gemini shows its own dialog and the user answers it there. */
import { msg } from '../../../i18n/core.mjs';
import { t } from '../../../i18n/ui.mjs';

const START = 'gemini.authorizeFolder', STATUS = 'gemini.folderAuthorization';
const POLL_MS = 1200, MAX_MISSES = 10;

export const shortFolder = path => String(path || '').replace(/^\/Users\/[^/]+(?=\/|$)/, '~');

export function folderAuthorizationText(state) {
  const isHome = shortFolder(state?.path) === '~';
  const name = isHome ? t('主目录') : shortFolder(state?.path);
  switch (state?.phase) {
    case 'checking': return t('正在检查是否已经授权…');
    case 'requesting': return t('正在请 Gemini 弹出授权框，大约 10 秒…');
    case 'waiting':
      if (state.shownAs !== undefined) {
        return state.shownAs
          ? t`Gemini 的弹框里写的是“${state.shownAs}”。确认它就是 ${name}，再点 Allow；不是就点 Cancel。`
          : t`没读到 Gemini 弹框里的文件夹名。确认它就是 ${name}，再点 Allow；不是就点 Cancel。`;
      }
      return t`请在 Gemini 里点 Allow，允许使用 ${name}。`;
    case 'opening': return t('Gemini 这次没有弹出授权框，正在打开它的选文件夹窗口…');
    case 'choosing':
      if (state.preselected) {
        return t`请在 Gemini 弹出的窗口里点 Select Folder，已经选好了 ${name}。如果刚切换过 Gemini 账号，退出并重新打开 Gemini 后会恢复弹框。`;
      }
      if (isHome) {
        return t('请在 Gemini 弹出的窗口里选中 主目录（按 ⇧⌘H），再点 Select Folder。如果刚切换过 Gemini 账号，退出并重新打开 Gemini 后会恢复弹框。');
      }
      return t`请在 Gemini 弹出的窗口里选中 ${name}，再点 Select Folder。如果刚切换过 Gemini 账号，退出并重新打开 Gemini 后会恢复弹框。`;
    case 'verifying': return t('正在核实结果…');
    case 'done':
      if (state.result === 'authorized') return t`已授权 ${name}，以后的任务会自动连接。`;
      if (state.result === 'already-authorized') return t`${name} 早已授权，不用再点。`;
      return t.render(state.message) || t('授权没有完成。');
    default: return '';
  }
}

export const isAuthorizing = state => Boolean(state?.phase) && !['idle', 'done'].includes(state.phase);

export function createFolderAuthorize({ UI, store, pickDirectory = null }) {
  const { R, h } = UI;

  /** `folders`: [{ path, label }]. With `suggest` the daemon adds the folders used most. */
  return function FolderAuthorize({ folders = [], suggest = false, disabled = false }) {
    const [state, setState] = R.useState(null);
    const [found, setFound] = R.useState({ suggest: [], home: '' });
    const alive = R.useRef(true), timer = R.useRef(null);
    const available = store.supportsMethod?.(START) === true && typeof store.request === 'function';

    const follow = (misses = 0) => {
      clearTimeout(timer.current);
      timer.current = setTimeout(async () => {
        let next;
        try { next = (await store.request(STATUS, {}))?.state; } catch { /* a short reconnect is fine */ }
        if (!alive.current) return;
        if (next) {
          // A restarted daemon has forgotten the request.
          setState(next.phase === 'idle' ? { phase: 'done', message: msg('后台重启过，请再点一次确认结果。') } : next);
          if (isAuthorizing(next)) follow();
        } else if (misses < MAX_MISSES) follow(misses + 1);
        else setState({ phase: 'done', message: msg('和后台的连接断开了，请稍后再点一次确认结果。') });
      }, POLL_MS);
    };

    R.useEffect(() => {
      alive.current = true;
      if (available) {
        void Promise.resolve(store.request(STATUS, suggest ? { suggest: true } : {})).then(reply => {
          if (!alive.current || !reply?.ok) return;
          if (suggest) setFound({ suggest: reply.suggest || [], home: reply.home || '' });
          if (isAuthorizing(reply.state)) { setState(reply.state); follow(); }
        }).catch(() => {});
      }
      return () => { alive.current = false; clearTimeout(timer.current); };
    }, []);

    if (!available) return null;
    const busy = isAuthorizing(state);

    const authorize = async path => {
      if (busy || disabled || !path) return;
      setState({ phase: 'checking', path });
      let reply;
      try { reply = await store.request(START, { path }); } catch (error) { reply = { ok: false, message: error?.message }; }
      if (!alive.current) return;
      if (reply?.ok || reply?.code === 'in-progress') { setState(reply.state); follow(); }
      else setState({ phase: 'done', path, message: reply?.message || reply?.error });
    };
    const pick = async () => {
      try {
        const chosen = await pickDirectory();
        if (chosen?.path) await authorize(chosen.path);
      } catch (error) { if (alive.current) setState({ phase: 'done', message: error?.message || msg('选择文件夹失败。') }); }
    };

    const options = folders.includes('home') ? [{ path: found.home, label: t('授权主目录') }]
      : suggest ? found.suggest.map(path => ({ path, label: t`授权 ${shortFolder(path)}` })) : folders;
    const text = folderAuthorizationText(state);
    const failed = state?.phase === 'done' && !state.result;
    return h('div', { className: 'asub-folder-authorize', 'data-testid': 'agysub-folder-authorize' },
      h('div', { className: 'asub-folder-authorize-actions' },
        options.filter(option => option.path).map(option => h(UI.Button, {
          key: option.path, size: 'sm', variant: 'secondary', type: 'button', disabled: busy || disabled, title: option.path,
          onClick: () => { void authorize(option.path); }
        }, option.label)),
        !folders.includes('home') && pickDirectory && h(UI.Button, {
          size: 'sm', variant: 'secondary', type: 'button', disabled: busy || disabled, onClick: () => { void pick(); }
        }, t('选择其他文件夹…'))
      ),
      text && h('div', { className: 'asub-folder-authorize-status', role: failed ? 'alert' : 'status', 'data-tone': failed ? 'err' : undefined }, text)
    );
  };
}
