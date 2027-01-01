import { t } from '../../../i18n/ui.mjs';
const labels = () => ({
  planned: t('等待验证'), running: t('正在验证改动'), passed: t('✓ 验证通过'), failed: t('验证未通过'),
  timed_out: t('验证超时'), permission_denied: t('当前权限不支持运行验证'), skipped: t('未执行'), cancelled: t('验证已取消')
});
const IN_PROGRESS_STATUSES = new Set(['planned', 'running']);
const seconds = ms => (Math.max(0, Number(ms) || 0) / 1000).toFixed(1) + t(' 秒');

function evidenceNote(v) {
  if (v.snapshot?.changedDuringVerify || [v.freshnessReason, v.freshness].some(value => /changed[-_]during/.test(value))) return t('验证期间文件发生变化');
  if (v.freshness === 'stale' || v.freshness === 'changed') return t('验证后文件已改动');
  if (v.incomplete || ['incomplete', 'missing', 'corrupt', 'unavailable'].includes(v.evidenceState)) return t('验证记录不完整');
  if (v.freshness === 'unknown' && !IN_PROGRESS_STATUSES.has(v.status)) return t('无法确认验证记录');
  return '';
}

export function verificationNotice(v) {
  if (!v) return { text: '', risk: '' };
  const note = evidenceNote(v);
  if (v.status === 'passed' && v.freshness === 'current' && !note) return { text: t('验证通过，文件一致'), risk: '' };
  const text = v.status === 'passed' ? note || t('无法确认验证记录')
    : [labels()[v.status] || t('无法确认验证记录'), note].filter(Boolean).join(' · ');
  return { text, risk: text + t('，请核对改动后再继续。') };
}

export function createVerificationResult({ UI, store }) {
  const { R, h } = UI;
  return function VerificationResult({ run, expanded, onToggle }) {
    const { runId, verification: v } = run;
    const open = expanded ?? ['failed', 'timed_out'].includes(v.status);
    const [detail, setDetail] = R.useState(null);
    const [detailError, setDetailError] = R.useState(false);
    const mountedRef = R.useRef(true);
    R.useEffect(() => {
      mountedRef.current = true;
      return () => { mountedRef.current = false; };
    }, []);
    const [page, setPage] = R.useState(null);
    const [loading, setLoading] = R.useState(false);
    const [error, setError] = R.useState(false);
    R.useEffect(() => {
      if (!open || detail || detailError) return;
      let active = true;
      store.loadVerification(runId).then(result => {
        if (active) setDetail(result);
      }).catch(() => { if (active) setDetailError(true); });
      return () => { active = false; };
    }, [open, detail, detailError, runId]);

    async function loadOutput() {
      if (loading || !mountedRef.current) return;
      setLoading(true);
      setError(false);
      try {
        const result = await store.loadVerification(runId, page?.nextOffset ?? 0);
        if (!mountedRef.current) return;
        if (!result?.configured) setError(true);
        else setPage({ text: (page?.text ?? '') + result.text, nextOffset: result.nextOffset });
      } catch { if (mountedRef.current) setError(true); }
      finally { if (mountedRef.current) setLoading(false); }
    }

    const retryAlert = (message, retry) => h('div', { className: 'asub-alert', role: 'alert', 'data-tone': 'err' },
      h('span', { className: 'asub-alert-body' }, message),
      h(UI.Button, { type: 'button', variant: 'ghost', size: 'sm', onClick: retry }, t('重试')));
    const summary = detail?.verification || v;
    const status = summary.status || v.status;
    const total = summary.total ?? v.total;
    const passed = summary.passed ?? v.passed;
    const durationMs = summary.durationMs ?? v.durationMs;
    const note = evidenceNote({ ...v, ...summary, snapshot: detail?.snapshot ?? v.snapshot });
    const incomplete = v.incomplete || summary.incomplete || detail?.commands?.some(cmd => cmd.incomplete);
    const mode = summary.executionMode || v.executionMode;
    const scope = summary.workspaceScope || v.workspaceScope || detail?.snapshot?.scope || v.snapshot?.scope;
    const title = status === 'permission_denied' && run.agentStatus === 'completed'
      ? t('子代理已完成任务，当前权限不支持运行验证') : labels()[status] || t('无法确认验证记录');
    const hasFinishedCommand = detail?.commands?.some(cmd => !IN_PROGRESS_STATUSES.has(cmd.status));
    const canViewOutput = Boolean(detail?.configured && (!IN_PROGRESS_STATUSES.has(status) || hasFinishedCommand));
    return h('section', { className: 'asub-verify' },
      h('button', { type: 'button', className: 'asub-verify-head', 'aria-expanded': open, onClick: () => onToggle(runId, !open) },
        h(UI.Icon, { name: 'chevron_right', size: 14, className: 'asub-chev' }),
        title, total > 0 && ' · ' + passed + '/' + total + ' · ' + seconds(durationMs)),
      mode === 'full-access' && h('span', { className: 'asub-verify-note' }, t('全权限执行验证')),
      note && h('span', { className: 'asub-verify-note' }, note),
      incomplete && note !== t('验证记录不完整') && h('span', { className: 'asub-verify-note' }, t('验证记录不完整')),
      (v.truncated || summary.truncated) && h('small', null, t('仅保留部分输出')),
      open && h(R.Fragment, null,
        h('small', null, scope === 'worktree' ? t('隔离工作区') : t('任务工作区'),
          mode && mode !== 'full-access' ? t(' · 受限执行') : ''),
        detailError ? retryAlert(t('验证记录读取失败，请重试。'), () => setDetailError(false)) :
        !detail ? t('正在读取验证记录…') : !detail.configured ? t('无法确认验证记录') :
          detail.commands.map(cmd => h('div', { key: cmd.index, className: 'asub-verify-row' },
            h('code', null, cmd.label || cmd.commandPreview || t('命令 ') + (cmd.index + 1)),
            h('small', null, labels()[cmd.status] || t('未执行'), cmd.durationMs != null && ' · ' + seconds(cmd.durationMs)))),
        page && h('pre', { className: 'asub-pre' }, page.text || t('没有输出')),
        error ? retryAlert(t('输出读取失败，请重试。'), loadOutput) :
        canViewOutput && (!page || page.nextOffset != null) &&
          h(UI.Button, { type: 'button', size: 'sm', variant: 'ghost', disabled: loading, onClick: loadOutput },
            loading ? t.in('验证输出', '正在读取…') : page ? t('加载更多') : t('查看输出'))
      )
    );
  };
}
