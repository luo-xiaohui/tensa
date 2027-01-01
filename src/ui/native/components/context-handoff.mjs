import { msg } from '../../../i18n/core.mjs';
import { t } from '../../../i18n/ui.mjs';
import { sendWithReceipt } from '../../shared/receipt.mjs';
import { fmtPct } from '../shared.mjs';
import { renderSummaryDialog } from './handoff-dialog.mjs';
import { buildFreshSessionParams } from './handoff-params.mjs';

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
      const summary = store.hostScoped
        ? await store.loadHandoffSummary(selectedId, 'context', latestRunId)
        : await store.loadHandoffSummary(selectedId, 'context');
      if (pending.current !== request || !current()) return;
      if (summary?.sessionId !== selectedId || summary.backend !== backend
          || (summary.mode && summary.mode !== 'context') || typeof summary.summaryPrompt !== 'string') {
        throw new Error(t('交接草稿与当前会话不匹配，请刷新后重试。'));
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
      if (pending.current === request && current()) setActionError(failAction(err, msg('加载交接草稿失败')));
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
      const params = buildFreshSessionParams(session, active, resumeCwd, latestRun.permission, effectiveWakeParent);
      if (store.hostScoped) params.handoffSourceRunId = latestRunId;
      if (dialog) {
        onOpenNewRunDraft(params);
        setDraft(null);
        return;
      }
      submitting.current = true;
      setSending(true);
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
      if (current()) setActionError(failAction(err, msg('新开会话交接失败')));
    } finally {
      if (submitting.current) {
        submitting.current = false;
        setSending(false);
      }
    }
  }

  return {
    draft: active, open, loading, backend,
    permission: latestRun.permission || session.permission || session.startFingerprint?.permission,
    dismissed: dismissed[selectedId] === key,
    dismiss: () => setDismissed(prev => ({ ...prev, [selectedId]: key })),
    edit: text => setDraft(prev => prev?.key === key ? { ...prev, text } : prev),
    cancel: () => { pending.current = null; setLoading(false); setDraft(null); },
    submit: () => submit(),
    dialog: onOpenNewRunDraft ? () => submit(true) : null
  };
}

export function renderContextHandoff(UI, handoff, cwPct, sending, warningPct = cwPct, compactDisabled = false, error = null) {
  if (!handoff) return null;
  if (handoff.draft || handoff.loading) {
    return renderSummaryDialog(UI, handoff, {
      busy: sending, backend: handoff.backend, permission: handoff.permission, error
    });
  }
  if (compactDisabled !== true || cwPct == null || !(warningPct >= 80) || handoff.dismissed) return null;
  const { h, Button } = UI;
  return h('div', { className: 'asub-ctx-banner asub-tel-hint', 'data-tone': 'warn', 'data-testid': 'agysub-ctx-handoff-banner' },
    h('span', null, t`自动整理已关闭，上下文已达 ${fmtPct(cwPct)}，建议带摘要开新会话`),
    h(Button, { size: 'sm', variant: 'ghost', onClick: handoff.open, disabled: sending }, t('带摘要开新会话')),
    h('button', { type: 'button', className: 'asub-aux-tab-close', 'aria-label': t('关闭本轮交接提醒'), onClick: handoff.dismiss }, '×')
  );
}
