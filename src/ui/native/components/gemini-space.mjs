import { failureHint } from '../../../shared/failure-guide.mjs';

const actions = {
  isolate: { method: 'gemini.space.isolate', pending: '正在移动…', done: '已移到独立桌面空间。' },
  recall: { method: 'gemini.space.recall', pending: '正在召回…', done: '已召回 Gemini。' }
};

const states = new Map([
  ['shared-space', '普通桌面'],
  ['isolated-fullscreen', '独立桌面全屏运行中'],
  ['isolated-space', '独立桌面运行中'],
  ['minimized', '已最小化，请从程序坞还原'],
  ['not-running', '尚未运行，请先打开 Gemini'],
  ['needs-activation', '请先点击一次 Gemini 主窗口'],
  ['ax-not-trusted', '请在系统设置的“隐私与安全性”中允许辅助功能访问'],
  ['transitioning', '正在切换桌面'],
  ['unknown', '暂时无法确定窗口位置']
]);

const shortStates = new Map([
  ['minimized', '已最小化'],
  ['not-running', '尚未运行'],
  ['needs-activation', '等待激活'],
  ['ax-not-trusted', '需要授权']
]);

function advice(result) {
  if (result?.code === 'not-supported') return '当前环境不支持 Gemini 桌面空间切换。';
  return failureHint(result?.code) || states.get(result?.state) || '暂时无法操作 Gemini，请刷新状态后重试。';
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
          ? { role: 'status', text: result.changed === false ? '窗口位置没有变化。' : actions[action].done }
          : { role: 'alert', text: advice(result) });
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
  const summary = loading ? actions[busyAction]?.pending || '检查中'
    : shortStates.get(status.state) || states.get(status.state) || states.get('unknown');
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
      'aria-label': 'Gemini 桌面空间', 'data-testid': 'agysub-gemini-space'
    },
      h('div', { className: 'asub-space-heading' },
        h('div', { className: 'asub-space-title' },
          h('strong', null, 'Gemini 桌面空间'),
          h('span', { className: 'asub-immediate-badge' }, '立即生效')),
        h('span', { className: 'asub-space-status', role: 'status', title: summary },
          h('span', { 'aria-hidden': true }, loading ? '◌ ' : isolated ? '● ' : '○ '), summary)),
      !loading && status.ok && shortStates.has(status.state) && h('p', { className: 'asub-space-note' }, states.get(status.state)),
      status?.busy && h('p', { className: 'asub-space-note' }, 'Gemini 正忙，请稍后刷新'),
      status?.autoSwoosh === false && h('p', { className: 'asub-space-note' }, '切换应用时不会自动切到 Gemini 所在桌面'),
      h('div', { className: 'asub-space-line' },
        button('isolate', '移到独立桌面空间', status?.canIsolate),
        button('recall', '召回 Gemini', status?.canRecall),
        button('status', '刷新状态')),
      feedback && h('div', { role: feedback.role }, feedback.text),
      !loading && status.ok === false && feedback?.role !== 'alert' && h('div', { role: 'alert' }, advice(status))
    );
  };
}
