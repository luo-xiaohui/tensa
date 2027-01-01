import { translatedFailureHint } from '../../shared/diagnostics-model.mjs';
import { msg } from '../../../i18n/core.mjs';
import { t } from '../../../i18n/ui.mjs';

const actions = {
  isolate: { method: 'gemini.space.isolate', pending: msg`正在移动…`, done: msg`已移到独立桌面空间。` },
  recall: { method: 'gemini.space.recall', pending: msg`正在召回…`, done: msg`已召回 Gemini。` }
};

const states = new Map([
  ['shared-space', msg`普通桌面`],
  ['isolated-fullscreen', msg`独立桌面全屏运行中`],
  ['isolated-space', msg`独立桌面运行中`],
  ['minimized', msg`已最小化，请从程序坞还原`],
  ['not-running', msg`尚未运行，请先打开 Gemini`],
  ['needs-activation', msg`请先点击一次 Gemini 主窗口`],
  ['ax-not-trusted', msg`请在系统设置的“隐私与安全性”中允许辅助功能访问`],
  ['transitioning', msg`正在切换桌面`],
  ['unknown', msg`暂时无法确定窗口位置`]
]);

const shortStates = new Map([
  ['minimized', msg`已最小化`],
  ['not-running', msg`尚未运行`],
  ['needs-activation', msg`等待激活`],
  ['ax-not-trusted', msg`需要授权`]
]);

function advice(result) {
  if (result?.code === 'not-supported') return t('当前环境不支持 Gemini 桌面空间切换。');
  const hint = translatedFailureHint(result?.code);
  return hint || t.render(states.get(result?.state)) || t('暂时无法操作 Gemini，请刷新状态后重试。');
}

export function useGeminiSpace(R, store, supported, { compact = false } = {}) {
  const [status, setStatus] = R.useState(null);
  const [busyAction, setBusyAction] = R.useState('');
  const [feedback, setFeedback] = R.useState(null);
  const session = R.useRef(null);

  async function run(action) {
    const current = session.current;
    if (!current || current.busy) return;
    current.busy = true;
    setBusyAction(action);
    setFeedback(null);
    try {
      if (action !== 'status') {
        let result;
        try {
          result = await store.request(actions[action].method, {}, { timeoutMs: 30_000 });
        } catch (error) {
          result = error;
        }
        if (session.current !== current) return;
        setFeedback(result?.ok
          ? { role: 'status', text: result.changed === false ? t('窗口位置没有变化。') : t.render(actions[action].done) }
          : { role: 'alert', get text() { return advice(result); } });
        if (!compact) setBusyAction('status');
      }
      // Recheck even if a move timed out. The window may already have moved.
      const next = await store.request('gemini.space.status', {}, { timeoutMs: 10_000 });
      if (session.current === current) setStatus(next || { ok: false });
    } catch (error) {
      if (session.current === current) setStatus({ ok: false, code: error?.code });
    } finally {
      current.busy = false;
      if (session.current === current) setBusyAction('');
    }
  }

  R.useEffect(() => {
    const reset = () => { setBusyAction(''); setFeedback(null); };
    if (!supported) return reset();
    session.current = { busy: false };
    setStatus(null);
    const refresh = () => void run('status');
    refresh();
    globalThis.window?.addEventListener?.('focus', refresh);
    return () => {
      session.current = null;
      reset();
      globalThis.window?.removeEventListener?.('focus', refresh);
    };
  }, [supported, compact]);

  R.useEffect(() => {
    if (!supported || !status?.busy || busyAction) return;
    const timer = setTimeout(() => {
      if (!globalThis.document?.hidden) void run('status');
    }, 3000);
    timer.unref?.();
    return () => clearTimeout(timer);
  }, [supported, status, busyAction]);

  const loading = !status || Boolean(busyAction);
  const locked = loading || status?.busy || status?.state === 'transitioning';
  const isolated = status?.state === 'isolated-fullscreen' || status?.state === 'isolated-space';
  const summary = loading ? (actions[busyAction] ? t.render(actions[busyAction].pending) : t('检查中'))
    : t.render(shortStates.get(status.state) || states.get(status.state) || states.get('unknown'));
  const error = feedback?.role === 'alert' ? feedback.text : !loading && status?.ok === false ? advice(status) : '';
  return { status, loading, locked, isolated, summary, busyAction, feedback, error, run };
}

export function createGeminiSpace({ UI, store }) {
  const { R, h } = UI;
  return function GeminiSpace() {
    const supported = store.supportsMethod?.('gemini.space.status') === true;
    const { status, loading, locked, isolated, summary, feedback, run } = useGeminiSpace(R, store, supported);
    if (!supported) return null;
    const button = (action, label, allowed) => h(UI.Button, {
      type: 'button', variant: 'secondary', size: 'sm',
      'data-testid': 'agysub-gemini-space-' + action,
      disabled: loading || (action !== 'status' && (locked || !allowed || !store.supportsMethod?.(actions[action].method))),
      onClick: () => run(action)
    }, label);
    return h('section', {
      className: 'asub-setting-helper asub-gemini-space', 'aria-busy': loading,
      'aria-label': t('Gemini 桌面空间'), 'data-testid': 'agysub-gemini-space'
    },
      h('div', { className: 'asub-space-heading' },
        h('div', { className: 'asub-space-title' },
          h('strong', null, t('Gemini 桌面空间')),
          h('span', { className: 'asub-immediate-badge' }, t('立即生效'))),
        h('span', { className: 'asub-space-status', role: 'status', title: summary },
          summary)),
      !loading && status.ok && shortStates.has(status.state) && h('p', { className: 'asub-space-note' }, t.render(states.get(status.state))),
      status?.busy && h('p', { className: 'asub-space-note' }, t('Gemini 正忙，请稍后刷新')),
      status?.autoSwoosh === false && h('p', { className: 'asub-space-note' }, t('切换应用时不会自动切到 Gemini 所在桌面')),
      h('div', { className: 'asub-space-line' },
        button('isolate', t('移到独立桌面空间'), status?.canIsolate),
        button('recall', t('召回 Gemini'), status?.canRecall),
        button('status', t('刷新状态'))),
      feedback && h('div', { role: feedback.role, className: 'asub-space-reply' }, feedback.text),
      !loading && status.ok === false && feedback?.role !== 'alert' && h('div', { role: 'alert', className: 'asub-space-reply' }, advice(status))
    );
  };
}
