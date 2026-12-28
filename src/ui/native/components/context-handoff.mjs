import { sendWithReceipt } from '../../shared/receipt.mjs';
import { BACKEND_LABEL, fmtPct } from '../shared.mjs';
import { handoffParams } from './handoff-params.mjs';

export function useContextHandoff(R, {
  eligible, openHandoff, view, latestRunId, selectedIdRef, store, receipts, resumeCwd, effectiveWakeParent,
  setSending, setActionError, failAction, selectSession, loadDetailSafe, setCtxOpen, onOpenNewRunDraft
}) {
  const { selectedId, session, latestRun, sending } = view;
  const backend = session?.backend;
  const [draft, setDraft] = R.useState(null);
  const [loading, setLoading] = R.useState(false);
  const [dismissed, setDismissed] = R.useState({});
  const key = selectedId + ':' + latestRunId;
  const pending = R.useRef(null);
  const submitting = R.useRef(false);
  R.useEffect(() => {
    setDraft(null);
    setLoading(false);
    return () => { pending.current = null; };
  }, [selectedId, latestRunId, eligible, backend]);
  if (!eligible || !backend || !selectedId || !latestRunId) return null;
  const active = draft?.key === key && draft.backend === backend ? draft : null;

  // Store pushes can advance either the list or the detail before React renders again.
  function current() {
    if (selectedIdRef.current !== selectedId) return false;
    const row = store.state.sessions.find(s => s.sessionId === selectedId);
    const detail = store.state.details.get(selectedId);
    return (!row?.latestRunId || row.latestRunId === latestRunId)
      && (!row?.backend || row.backend === backend)
      && detail?.runs?.at(-1)?.runId === latestRunId
      && detail.session?.sessionId === selectedId && detail.session.backend === backend;
  }

  async function open() {
    setCtxOpen(false);
    if (sending || pending.current || active || !current()) return;
    if (openHandoff) return openHandoff(latestRun, 'context');
    const request = {};
    pending.current = request;
    setLoading(true);
    setActionError(null);
    try {
      const summary = await store.loadHandoffSummary(selectedId, 'context');
      if (pending.current !== request || !current()) return;
      if (summary?.sessionId !== selectedId || summary.backend !== backend
          || (summary.mode && summary.mode !== 'context') || typeof summary.summaryPrompt !== 'string') {
        throw new Error('交接草稿与当前会话不匹配，请刷新后重试。');
      }
      const fp = session.startFingerprint;
      setDraft({
        key, backend: summary.backend, text: summary.summaryPrompt,
        warnings: Array.isArray(summary.warnings) ? summary.warnings : [],
        previousPath: summary.worktreePath,
        isolated: Boolean(summary.hasWorktree || summary.worktreePath || session.worktreePath
          || session.worktree || fp?.worktreePath || fp?.worktree || fp?.worktreeBase)
      });
    } catch (err) {
      if (pending.current === request && current()) setActionError(failAction(err, '加载交接草稿失败'));
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setLoading(false);
      }
    }
  }

  async function submit(dialog = false) {
    if (!active?.text.trim() || sending || submitting.current || !current()) return;
    setActionError(null);
    try {
      const params = handoffParams(session, active, resumeCwd, latestRun.permission);
      if (dialog) {
        onOpenNewRunDraft(params);
        return;
      }
      submitting.current = true;
      setSending(true);
      params.notifyOnComplete = effectiveWakeParent;
      // UI wake requires a verified source session. No quota retry link or cooldown override.
      if (effectiveWakeParent) params.retryOfSessionId = selectedId;
      const accepted = await sendWithReceipt(receipts, 'runs.start', params,
        request => store.request('runs.start', request),
        res => Boolean(res?.runId && res.sessionId && res.sessionId !== selectedId));
      if (current()) {
        setDraft(null);
        selectSession(accepted.sessionId);
      }
      await loadDetailSafe(accepted.sessionId);
      void store.refreshSessions().catch(() => {});
    } catch (err) {
      if (current()) setActionError(failAction(err, '新开会话交接失败'));
    } finally {
      if (submitting.current) {
        submitting.current = false;
        setSending(false);
      }
    }
  }

  return {
    draft: active, open, loading, dismissed: dismissed[selectedId] === key,
    dismiss: () => setDismissed(prev => ({ ...prev, [selectedId]: key })),
    edit: text => setDraft(prev => prev?.key === key ? { ...prev, text } : prev),
    cancel: () => setDraft(null), submit: () => submit(),
    dialog: onOpenNewRunDraft ? () => submit(true) : null
  };
}

// Keep the same section and ref through loading and editing. A late response
// must not take focus back after the user has moved to another control.
export const contextPanelFocus = {
  tabIndex: -1,
  ref: node => { node?.focus?.({ preventScroll: true }); }
};

export function renderContextHandoff(UI, handoff, cwPct, sending, warningPct = cwPct) {
  if (!handoff) return null;
  const { h, Button } = UI;
  const { draft, loading } = handoff;
  if (!draft) {
    if (loading) return h('section', { ...contextPanelFocus, role: 'status', className: 'asub-composer-notice' }, '正在生成交接草稿…');
    if (cwPct == null || warningPct < 80 || handoff.dismissed) return null;
    return h('div', { className: 'asub-ctx-banner asub-tel-hint', 'data-tone': 'warn', 'data-testid': 'agysub-ctx-handoff-banner' },
      h('span', null, warningPct > cwPct
        ? `已接近自动整理（当前上下文 ${fmtPct(cwPct)}），建议换新会话交接`
        : `上下文已达 ${fmtPct(cwPct)}，建议换新会话交接`),
      h(Button, { size: 'sm', variant: 'ghost', onClick: handoff.open, disabled: sending }, '生成交接草稿'),
      h('button', { type: 'button', className: 'asub-aux-tab-close', 'aria-label': '关闭本轮交接提醒', onClick: handoff.dismiss }, '×')
    );
  }
  const disabled = sending || !draft.text.trim();
  return h('section', { ...contextPanelFocus, className: 'asub-handoff', 'data-testid': 'agysub-context-handoff-panel', 'aria-label': '上下文交接' },
    h('strong', null, '审阅交接草稿 · 将在 ' + (BACKEND_LABEL[draft.backend] || draft.backend) + ' 新建会话'),
    ...draft.warnings.map((warning, i) => h('div', { key: i, className: 'asub-handoff-warning' }, warning)),
    draft.isolated && h('div', null, '将创建独立工作树，原工作树中的未提交改动留在原目录。'),
    h('textarea', {
      'data-testid': 'agysub-context-handoff-input', 'aria-label': '上下文交接草稿', rows: 5,
      value: draft.text, disabled: sending, onChange: e => handoff.edit(e.target.value)
    }),
    h('div', { className: 'asub-composer-actions' },
      h(Button, { variant: 'default', size: 'sm', 'data-testid': 'agysub-context-handoff-submit',
        disabled, onClick: handoff.submit }, '确认新开会话交接'),
      handoff.dialog && h(Button, { variant: 'secondary', size: 'sm', 'data-testid': 'agysub-context-handoff-dialog',
        disabled, onClick: handoff.dialog }, '在新建弹窗调整配置'),
      h(Button, { variant: 'ghost', size: 'sm', disabled: sending, onClick: handoff.cancel }, '取消')
    )
  );
}
