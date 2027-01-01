import { t } from '../../../i18n/ui.mjs';

/** Hook switches update the host configuration immediately, outside the settings draft. */
function useHookSwitch({ R }, store, methodBase, host) {
  const writable = store.supportsMethod?.(methodBase + '.set') === true;
  const supported = writable || store.supportsMethod?.(methodBase + '.status') === true;
  const [state, setState] = R.useState({ enabled: false, busy: true, error: '' });
  const alive = R.useRef(true);
  async function ask(method, params) {
    setState(prev => ({ ...prev, busy: true, error: '' }));
    let reply;
    try { reply = await store.request(method, params, { timeoutMs: 25_000 }); } catch { reply = null; }
    if (!alive.current) return;
    setState(prev => reply?.ok ? { enabled: reply.enabled, busy: false, error: '' }
      : { ...prev, busy: false, error: method === methodBase + '.set' ? t`没改成功。在终端运行 tensa hook status --${host} 看原因。` : t('暂时读不到状态。') });
  }
  R.useEffect(() => {
    alive.current = true;
    if (supported) void ask(methodBase + '.status', {});
    return () => { alive.current = false; };
  }, [supported]);
  return { supported, writable, state, ask };
}

export function createClaudeWake({ UI, store, Row }) {
  const { h } = UI;
  return function ClaudeWake() {
    const { supported, writable, state, ask } = useHookSwitch(UI, store, 'claude.wake', 'claude');
    if (!supported) return null;
    return h(Row, {
      label: t('做完后自动叫醒 Claude'),
      description: t('Claude 派完任务可以先停下，做完后它会自动接着干。同时完成的几个任务合并成一次。会在 ~/.claude/settings.json 里加两条钩子，关掉就去掉。新开的对话生效。'),
      rightElement: h('div', { className: 'asub-space-title' },
        state.error && h('span', { role: 'alert', className: 'asub-space-note' }, state.error),
        h(UI.Switch, {
          checked: state.enabled, disabled: !writable || state.busy,
          'aria-label': t('做完后自动叫醒 Claude'), 'data-testid': 'agysub-claude-wake',
          onCheckedChange: enabled => writable && void ask('claude.wake.set', { enabled: Boolean(enabled) })
        }))
    });
  };
}

export function createCodexReminder({ UI, store, Row }) {
  const { h } = UI;
  return function CodexReminder() {
    const { supported, writable, state, ask } = useHookSwitch(UI, store, 'codex.remind', 'codex');
    if (!supported) return null;
    return h(Row, {
      label: t('工作中提醒 Codex'),
      description: t('子任务做完后，Codex 下次用完工具时会收到任务编号、状态和取回方法。会在 Codex 的钩子配置 hooks.json 里加一条钩子，关掉就去掉。首次请在 Codex 里用 /hooks 确认信任。Codex 空闲时叫不醒。'),
      rightElement: h('div', { className: 'asub-space-title' },
        state.error && h('span', { role: 'alert', className: 'asub-space-note' }, state.error),
        h(UI.Switch, {
          checked: state.enabled, disabled: !writable || state.busy,
          'aria-label': t('工作中提醒 Codex'), 'data-testid': 'agysub-codex-remind',
          onCheckedChange: enabled => writable && void ask('codex.remind.set', { enabled: Boolean(enabled) })
        }))
    });
  };
}
