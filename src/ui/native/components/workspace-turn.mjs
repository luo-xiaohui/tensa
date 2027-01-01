import { displayFailure, displayToolBadge } from '../../../i18n/legacy.mjs';
import { t, useUiLocale, getUiLocale } from '../../../i18n/ui.mjs';
import { createVerificationResult } from './verification-result.mjs';
import { useStoreSlices } from '../rpc-store.mjs';
import { createFolderAuthorize, shortFolder } from './folder-authorize.mjs';
import { formatRelativeTarget } from '../gemini-display.mjs';
import { splitThinkingTitles } from '../activity-trace.mjs';
import { renderStatusMark } from '../../shared/status-mark.mjs';
import { hoverTipEvents, renderHoverTip } from '../../shared/hover-tip.mjs';
import {
  STATUS_META, isRunningStatus, statusTone, fmtDuration, formatToolDuration,
  toolIconName, shortToolAction, formatToolMetrics,
  resolveStepDisplay, permissionBadge
} from '../shared.mjs';
import { translatedFailureHint } from '../../shared/diagnostics-model.mjs';
import { explainFailure } from '../../../shared/failure-guide.mjs';
import {
  formatToolArgs, formatToolError, getCachedRunSegments, sameTurnProps, verificationKey, shouldShowGeminiResultSource, splitStreamingMarkdown
} from './workspace-helpers.mjs';

const EMPTY_EVENTS = Object.freeze([]);
const EMPTY_MAP = Object.freeze({});

function diagnosticHint(failure, inMenu) {
  if (failure.action === 'report' && (failure.kind === 'system' || failure.kind === 'other')) {
    return inMenu
      ? t('再试一次。仍然失败时，在「…」菜单打开运行诊断。')
      : t('再试一次。仍然失败时，点右上角「诊断」看原因。');
  }
  if (['claude-not-found', 'codex-not-found', 'agy-not-found'].includes(failure.code) && !failure.sent) {
    return inMenu
      ? t('确认已安装后，在「…」菜单打开运行诊断。')
      : t('确认已安装后，点右上角「诊断」看原因。');
  }
}

export function turnRecoveryKind(run, permission, canOpen) {
  if (!run || run.status === 'paused_quota' || isRunningStatus(run.status) || run.status === 'starting'
      || ['quota-exceeded', 'model-quota-exceeded', 'backend-quota-cooldown', 'submission-unknown'].includes(run.errorCode)) return '';
  if (run.errorCode === 'sandbox-unavailable' || String(run.errorCode).startsWith('verify-')) return '';
  const reason = [run.errorCode, run.errorMessage].join(' ');
  if (run.status === 'input_required' || /input[-_ ]required|等待输入|补充输入/i.test(reason)) return 'reply';
  // These name a permission of macOS or Gemini, which a higher task permission does not grant.
  const isOutside = ['ax-not-trusted', 'folder-not-authorized'].includes(run.errorCode);
  if (!isOutside && run.status !== 'auth_required' && permission !== 'full-access' && /permission|read[-_ ]only|sandbox|write[-_ ]denied|forbidden|权限|只读|沙箱/i.test(reason)) {
    return canOpen ? 'elevate' : 'fill';
  }
  if (run.status !== 'failed' && run.status !== 'auth_required') return '';
  return canOpen ? 'retry' : 'fill';
}

export function useTurnState(R) {
  const [expandedVerify, setExpandedVerify] = R.useState({});
  const [expandedThinking, setExpandedThinking] = R.useState({});
  const [expandedTools, setExpandedTools] = R.useState({});
  const [expandedPrompts, setExpandedPrompts] = R.useState({});
  const [traceOpenRev, setTraceOpenRev] = R.useState(0);
  const [traceFilters, setTraceFilters] = R.useState({});
  const [traceLimits, setTraceLimits] = R.useState({});
  return {
    expandedVerify, setExpandedVerify, expandedThinking, setExpandedThinking,
    expandedTools, setExpandedTools, expandedPrompts, setExpandedPrompts,
    traceOpenRev, setTraceOpenRev, traceFilters, setTraceFilters, traceLimits, setTraceLimits
  };
}

export function useTurnRefs(R) {
  const traceOpenMapRef = R.useRef(new Map());
  const turnCtxRef = R.useRef(null);
  return { traceOpenMapRef, turnCtxRef };
}

// Create memoized component types once per workspace factory, never during render.
export function createTurnViews({ UI, Widgets, store }) {
  const { R, h } = UI;
  const VerificationResult = createVerificationResult({ UI, store });
  const FolderAuthorize = createFolderAuthorize({ UI, store });

  function UserSteer({ seg }) {
    const [expanded, setExpanded] = R.useState(false);
    const label = { sending: t('插入发送中'), accepted: t('插入已送达'), queued: t('插入已排队'),
      rejected: t('插入已拒绝'), unknown: t('插入待核实') }[seg.delivery] || t('已插入');
    return h('button', {
      type: 'button', className: 'asub-queue-item asub-user-steer', 'data-testid': 'agysub-user-steer',
      'aria-expanded': expanded, onClick: () => {
        if (expanded && globalThis.getSelection?.()?.toString?.()) return;
        setExpanded(open => !open);
      }
    },
      h('strong', null, label),
      h('span', { className: 'asub-queued-text' }, seg.text),
      h(UI.Icon, { name: 'chevron_right', size: 14, className: 'asub-prompt-chev' })
    );
  }

  function FolderPrompt({ folders, visionMode }) {
    useStoreSlices(R, store, ['settings']);
    if (store.state.settings?.platforms?.['gemini-desktop']?.folderAccess === 'off') return null;
    return h('div', { className: 'asub-setting-helper' },
      visionMode === 'temp-view' ? t('这一轮 Gemini 在后台直接查看图片，不占用剪贴板。')
        : visionMode === 'paste' ? t('这一轮图片通过粘贴发送。') : '',
      t('授权后，Gemini 就能直接访问这个项目。'),
      h(FolderAuthorize, { folders }));
  }

  function renderError(error, recovery, ctx, quotaPaused = false, onDismiss = null, mayHaveSent = false) {
    if (!error) return null;
    const ACTION_LABELS = {
      reply: t('回复补充输入'), elevate: t('提权并重开'), fill: t('编辑后重试'), reopen: t('改配置重开')
    };
    const FILL_AFTER_LOOKING = t('确认 Gemini 桌面端未收到后，填入输入框');
    const errObj = typeof error === 'string' ? { message: error } : error;
    const failure = errObj.failure || null;
    const shown = failure && displayFailure(failure, t);
    const separator = getUiLocale().language === 'en' ? ' ' : '';
    let message = errObj.cause?.message || t.render(errObj.message);
    const hint = shown ? shown.what : translatedFailureHint(errObj.code, message,
      entry => diagnosticHint(entry, ctx?.diagnosticsInMenu));
    if (hint && errObj.code?.startsWith('handoff-')) message = hint;
    if (errObj.receiptPending) message = t`${message} 结果未确认：请先检查会话，原样重试会复用同一请求。`;
    if (errObj.accountMismatch) message = t`${message} 当前账号可能无法访问原会话，请使用「带摘要另开」审阅草稿后继续。`;
    if (errObj.newerFailure) message = t`${message} 原会话已有新的失败轮次。请关闭「唤醒主对话」后重新确认交接草稿。`;
    const hideRedundantSent = Boolean(
      failure?.sent === 'unknown'
      && /没能确认.*发[出到]|不确定.*发[出到]/.test(String(failure?.what || ''))
    );
    const failureGuidance = failure
      ? [hideRedundantSent ? '' : shown.sentText, diagnosticHint(failure, ctx?.diagnosticsInMenu) || shown.next].filter(Boolean).join(separator)
      : '';
    const verificationError = errObj.code === 'sandbox-unavailable' || String(errObj.code).startsWith('verify-');
    const detailText = verificationError ? '' : message && errObj.code && message === errObj.code
      ? t`错误码：${errObj.code}`
      : message;
    // The composer below says what to do about it. Here only a line where the turn stopped.
    if (quotaPaused || errObj.code === 'paused_quota') return h('details', { className: 'asub-quota-end' },
      h('summary', null, h('i', { className: 'asub-alert-mark', 'aria-hidden': true }), h('span', { role: 'status' }, t('额度用完，停在这里'))),
      detailText && h('p', null, detailText));
    // A new run would repeat work Gemini may already be doing.
    const buttons = mayHaveSent && recovery !== 'reply' ? ['fill'] : recovery === 'retry' ? ['fill', 'reopen'] : [recovery];
    const tone = quotaPaused || errObj.code === 'paused_quota' || /-auth-required$/.test(errObj.code || '') || recovery === 'reply' ? 'warn' : 'err';
    return h('div', { className: 'asub-alert', 'data-tone': tone },
      renderStatusMark(h, tone, { decorative: true }),
      h('div', { className: 'asub-alert-body' },
        h('div', { role: 'alert' }, hint || message,
          failureGuidance && h('div', { className: 'asub-error-next', 'data-testid': 'agysub-failure-next' }, failureGuidance),
          hint && detailText && detailText !== hint && h('small', { className: 'asub-error-detail' }, detailText)
        ),
        recovery && h('div', { className: 'asub-error-actions' },
          ...buttons.map(action => h('button', {
            key: action, type: 'button', onClick: () => ctx.recover?.(action),
            title: action === 'fill' ? mayHaveSent ? FILL_AFTER_LOOKING : ctx.cleanRetry
              ? t('将原指令填回下方输入框，可直接修改后重发（保持原对话归属）')
              : t('将本轮指令填回下方输入框，在当前对话继续重试')
              : action === 'reopen' ? t('打开任务配置窗，可调整后端、模型、权限或目录后重新发起（保持原对话归属）')
              : action === 'elevate' ? t('打开任务配置窗并预选更高权限，确认后重新发起（保持原对话归属）') : undefined
          }, mayHaveSent && action === 'fill' ? FILL_AFTER_LOOKING : ACTION_LABELS[action]))
        ),
        errObj.retry && h('div', { className: 'asub-recovery-actions' },
          h(UI.Button, { size: 'sm', onClick: errObj.retry }, t('重试')),
          errObj.direct && h(UI.Button, { size: 'sm', onClick: errObj.direct }, t('忽略摘要，直接用当前输入新开')))
      ),
      typeof onDismiss === 'function' && h('button', {
        type: 'button',
        className: 'asub-action-error-close',
        'data-testid': 'agysub-action-error-close',
        'aria-label': t('关闭错误提示'),
        onClick: () => onDismiss()
      }, h(UI.Icon, { name: 'close', size: 12 }))
    );
  }

  const memo = typeof R.memo === 'function' ? R.memo : (component => component);

  /** Host Markdown is the most expensive node of a turn: never re-render it for an unchanged text. */
  const MarkdownBlock = memo(function MarkdownBlock({ text, onCopy }) {
    return h(Widgets.NativeMarkdownView, { markdown: text, onCopy });
  }, (prev, next) => prev.text === next.text && prev.onCopy === next.onCopy);

  /**
   * Isolated leaf timer: holds its own 1s interval solely while `running === true` so header `用时`
   * ticks live without re-rendering `SubagentWorkspaceView`.
   */
  function LiveElapsed({ startedAt = 0, baseMs = 0, running = false }) {
    const [now, setNow] = R.useState(() => Date.now());
    R.useEffect(() => {
      if (!running) return undefined;
      setNow(Date.now());
      const timer = setInterval(() => setNow(Date.now()), 1000);
      return () => clearInterval(timer);
    }, [running, startedAt]);
    const activeDelta = running && startedAt ? Math.max(0, now - Number(startedAt)) : 0;
    const total = Math.max(0, Number(baseMs) || 0) + activeDelta;
    return fmtDuration(total) || (running ? '<1s' : '');
  }


  const renderTraceToolDetail = (ev, disp, toolKey, rawTarget, relTarget, view) => {
    const { run, copiedKey, ctx } = view;
    const copyScope = `${run?.runId || ''}:${toolKey}`;
    const p = ev.payload || {};
    const input = p.inputPreview ?? formatToolArgs(p.args);
    const output = p.outputPreview ?? (typeof p.output === 'string' ? p.output : '');
    const errorText = String(p.errorSummary || '').trim() || formatToolError(p.error);
    const showFullTarget = Boolean(rawTarget && relTarget && relTarget !== rawTarget);
    const descText = typeof p.description === 'string' ? p.description.trim() : '';
    const showDesc = Boolean(descText && descText !== rawTarget && descText !== relTarget);
    const attachments = Array.isArray(p.attachments) ? p.attachments.filter(a => typeof a === 'string' && a.trim()) : [];
    const meta = [
      [t('退出码'), p.exitCode], [t('匹配数'), p.matchCount], [t('后台任务 ID'), p.jobId], [t('状态'), p.status]
    ].filter(([, value]) => value != null && value !== '');
    const hasDetail = Boolean(showFullTarget || showDesc || attachments.length > 0 || input || output || errorText || disp.diagnostic || meta.length > 0);
    return h('div', { className: 'asub-tool-detail' },
      showFullTarget && h('div', { className: 'asub-trace-full-target', title: rawTarget }, rawTarget),
      showDesc && h('div', { className: 'asub-trace-full-target', title: descText }, descText),
      (meta.length > 0 || attachments.length > 0) && h('div', { className: 'asub-tool-structured' },
        ...meta.map(([label, value], index) => h('span', { key: index, className: 'asub-chip' }, `${label} ${value}`)),
        ...attachments.map((att, idx) => h('span', { key: `att-${idx}`, className: 'asub-chip' }, t`附件 ${att}`))
      ),
      disp.diagnostic && h('div', { className: 'asub-alert', 'data-tone': 'warn', style: { padding: '5px 8px', fontSize: 12 } }, renderStatusMark(h, 'warn', { decorative: true }), h('span', null, t.group('toolDiagnostic', disp.diagnostic))),
      input && h('div', null,
        h('div', { className: 'asub-form-label', style: { marginBottom: 3 } }, p.argsTruncated ? t('参数 / 输入（已截断）') : t('参数 / 输入')),
        h('div', { className: 'asub-pre-wrap' },
          h('button', {
            type: 'button',
            className: 'asub-pre-copy',
            'data-testid': 'agysub-pre-copy',
            'data-copied': copiedKey === `pre-in-${copyScope}` ? 'true' : undefined,
            'aria-label': copiedKey === `pre-in-${copyScope}` ? t('已复制参数') : t('复制参数'),
            onClick: () => { void ctx.copyText(String(input), `pre-in-${copyScope}`); }
          }, h(UI.Icon, { name: copiedKey === `pre-in-${copyScope}` ? 'check' : 'content_copy', size: 11 }), copiedKey === `pre-in-${copyScope}` ? t('已复制') : t('复制')),
          h('pre', { className: 'asub-pre' }, String(input))
        )
      ),
      output && h('div', null,
        h('div', { className: 'asub-form-label', style: { marginBottom: 3 } }, p.truncated ? t('输出 / 结果（已头尾截断）') : t('输出 / 结果')),
        h('div', { className: 'asub-pre-wrap' },
          h('button', {
            type: 'button',
            className: 'asub-pre-copy',
            'data-testid': 'agysub-pre-copy',
            'data-copied': copiedKey === `pre-out-${copyScope}` ? 'true' : undefined,
            'aria-label': copiedKey === `pre-out-${copyScope}` ? t('已复制输出') : t('复制输出'),
            onClick: () => { void ctx.copyText(String(output), `pre-out-${copyScope}`); }
          }, h(UI.Icon, { name: copiedKey === `pre-out-${copyScope}` ? 'check' : 'content_copy', size: 11 }), copiedKey === `pre-out-${copyScope}` ? t('已复制') : t('复制')),
          h('pre', { className: 'asub-pre' }, String(output))
        )
      ),
      errorText && h('div', null,
        h('div', { className: 'asub-form-label', style: { marginBottom: 3 } }, t('错误信息')),
        h('div', { className: 'asub-pre-wrap' },
          h('button', {
            type: 'button',
            className: 'asub-pre-copy',
            'data-testid': 'agysub-pre-copy',
            'data-copied': copiedKey === `pre-err-${copyScope}` ? 'true' : undefined,
            'aria-label': copiedKey === `pre-err-${copyScope}` ? t('已复制错误信息') : t('复制错误信息'),
            onClick: () => { void ctx.copyText(errorText, `pre-err-${copyScope}`); }
          }, h(UI.Icon, { name: copiedKey === `pre-err-${copyScope}` ? 'check' : 'content_copy', size: 11 }), copiedKey === `pre-err-${copyScope}` ? t('已复制') : t('复制')),
          h('pre', { className: 'asub-pre', role: 'alert' }, errorText)
        )
      ),
      !hasDetail && h('div', { className: 'asub-form-label' }, t('无更多详情'))
    );
  };

  const renderActivityTraceSeg = (seg, view) => {
    const { run, cwd, expandedThinking, expandedTools, traceFilters, traceLimits, ctx } = view;
    const traceKey = `${run.runId}:${seg.key}`;
    const manual = ctx.traceOpenMap?.has(traceKey) ? ctx.traceOpenMap.get(traceKey) : undefined;
    const counts = seg.counts || {
      total: 0, read: 0, search: 0, edit: 0, command: 0, web: 0, other: 0, error: 0,
      stageCount: 0, thinkingCount: 0, thinkingChars: 0
    };
    const isThinkingOnly = Boolean(seg.thinkingOnly) || (counts.total === 0 && counts.stageCount === 0 && counts.thinkingCount > 0);
    const defaultOpen = seg.isRunning
      ? true
      : seg.axOnly
        ? counts.stageCount <= 7
        : isThinkingOnly
          ? (counts.thinkingCount === 1 && counts.thinkingChars <= 200 && (seg.entries[0]?.lineCount || 1) <= 3)
          : (counts.total === 1 && seg.entries.length === 1);
    const open = manual !== undefined ? manual : defaultOpen;

    let summaryText = '';
    if (seg.isRunning) {
      if (counts.total > 0) {
        const lead = seg.latestNote || t('正在执行任务');
        summaryText = t`${lead} · ${counts.total} 项操作`;
      } else if (counts.stageCount > 0) {
        const lead = seg.latestNote || t('正在执行任务');
        summaryText = t`${lead} · ${counts.stageCount} 步`;
      } else if (counts.thinkingCount > 0) {
        summaryText = t('正在思考…');
      } else {
        summaryText = t('正在执行任务…');
      }
    } else if (seg.axOnly) {
      summaryText = t`执行过程 · ${counts.stageCount} 步`;
    } else if (isThinkingOnly) {
      summaryText = t`思考过程 · ${counts.thinkingChars} 字`;
    } else if (counts.total === 0) {
      summaryText = counts.stageCount > 0
        ? t`执行过程 · ${counts.stageCount} 步`
        : t`思考过程 · ${counts.thinkingChars} 字`;
    } else {
      const parts = [];
      if (counts.read > 0) parts.push(t`读 ${counts.read}`);
      if (counts.search > 0) parts.push(t`搜 ${counts.search}`);
      if (counts.edit > 0) parts.push(t`改 ${counts.edit}`);
      if (counts.command > 0) parts.push(t`命令 ${counts.command}`);
      if (counts.web > 0) parts.push(t`联网 ${counts.web}`);
      summaryText = t`已完成 ${counts.total} 项操作${parts.length ? t`（${parts.join(' · ')}）` : ''}`;
    }

    const editCmdCount = counts.edit + counts.command;
    const showFilters = open && counts.total >= 10;
    const requestedFilter = showFilters ? (traceFilters?.[seg.key] || 'all') : 'all';
    const activeFilter = (requestedFilter === 'error' && counts.error === 0)
      || (requestedFilter === 'edit_cmd' && editCmdCount === 0)
      ? 'all'
      : requestedFilter;
    const entries = activeFilter === 'edit_cmd'
      ? seg.entries.filter(e => e.kind === 'tool' && (e.kindTag === 'edit' || e.kindTag === 'command'))
      : activeFilter === 'error'
        ? seg.entries.filter(e => e.kind === 'tool' && e.isError)
        : seg.entries;

    const RUNNING_TRACE_WINDOW = 16;
    const DONE_TRACE_WINDOW = 40;
    const customLimit = Number(traceLimits?.[seg.key] || 0);
    let visibleEntries = entries;
    let hiddenEarlierCount = 0;
    let hiddenMoreCount = 0;
    if (seg.isRunning) {
      if (!customLimit && entries.length > RUNNING_TRACE_WINDOW) {
        hiddenEarlierCount = entries.length - RUNNING_TRACE_WINDOW;
        visibleEntries = entries.slice(-RUNNING_TRACE_WINDOW);
      }
    } else {
      const doneLimit = customLimit > 0 ? customLimit : DONE_TRACE_WINDOW;
      if (entries.length > doneLimit) {
        hiddenMoreCount = entries.length - doneLimit;
        visibleEntries = entries.slice(0, doneLimit);
      }
    }

    return h('details', {
      key: seg.key,
      className: 'asub-details asub-trace',
      'data-running': seg.isRunning ? 'true' : undefined,
      'data-ax-only': seg.axOnly ? 'true' : undefined,
      'data-thinking-only': isThinkingOnly ? 'true' : undefined,
      'data-testid': 'agysub-activity-trace',
      open: open || undefined
    },
      h('summary', {
        className: 'asub-trace-head',
        'aria-expanded': open,
        title: summaryText,
        onClick: e => { e.preventDefault(); ctx.toggleTraceOpen(traceKey, !open); }
      },
        h('span', { className: seg.isRunning ? 'asub-trace-title animate-shimmer-text' : 'asub-trace-title' }, summaryText),
        counts.error > 0 && h('span', { className: 'asub-trace-err' }, t`${counts.error} 项异常`),
        h(UI.Icon, { name: 'chevron_right', size: 14, className: 'asub-chev', style: { marginLeft: 'auto' } })
      ),
      open && h('div', { className: 'asub-trace-panel' },
        showFilters && h('div', { className: 'asub-trace-filters', role: 'group', 'aria-label': t('筛选操作记录') },
          h('button', {
            type: 'button',
            className: 'asub-trace-filter',
            'data-filter': 'all',
            'aria-pressed': activeFilter === 'all',
            onClick: () => ctx.setTraceFilter(run.runId, seg.key, 'all')
          }, t`全部(${seg.entries.length})`),
          editCmdCount > 0 && h('button', {
            type: 'button',
            className: 'asub-trace-filter',
            'data-filter': 'edit_cmd',
            'aria-pressed': activeFilter === 'edit_cmd',
            onClick: () => ctx.setTraceFilter(run.runId, seg.key, 'edit_cmd')
          }, t`变更与命令(${editCmdCount})`),
          counts.error > 0 && h('button', {
            type: 'button',
            className: 'asub-trace-filter',
            'data-filter': 'error',
            'aria-pressed': activeFilter === 'error',
            onClick: () => ctx.setTraceFilter(run.runId, seg.key, 'error')
          }, t`异常(${counts.error})`)
        ),
        h('div', {
          className: 'asub-trace-body',
          'data-running': seg.isRunning ? 'true' : undefined
        },
          hiddenEarlierCount > 0 && h('button', {
            type: 'button',
            className: 'asub-trace-expand-more',
            'data-testid': 'agysub-trace-expand-earlier',
            onClick: () => ctx.setTraceLimit(run.runId, seg.key, Number.MAX_SAFE_INTEGER)
          }, t`展开更早的 ${hiddenEarlierCount} 项操作`),
          seg.isRunning && customLimit > 0 && entries.length > RUNNING_TRACE_WINDOW && h('button', {
            type: 'button',
            className: 'asub-trace-expand-more',
            'data-testid': 'agysub-trace-collapse-earlier',
            onClick: () => ctx.setTraceLimit(run.runId, seg.key, 0)
          }, t`收起较早的 ${entries.length - RUNNING_TRACE_WINDOW} 项操作`),
          ...visibleEntries.map((entry, idx) => {
            if (entry.kind === 'note') {
              const isFinalActive = Boolean(seg.isRunning) && idx === visibleEntries.length - 1;
              return h('div', {
                key: entry.key,
                className: 'asub-trace-note',
                'data-active': isFinalActive ? 'true' : undefined
              }, entry.text);
            }
            if (entry.kind === 'thinking') {
              const thinkKey = `${seg.key}:${entry.key}`;
              const charCount = entry.charCount || String(entry.text || '').length;
              const lineCount = entry.lineCount || String(entry.text || '').split('\n').length;
              const isLong = !seg.isRunning && !entry.isActive && (charCount > 400 || lineCount > 6);
              const thinkExpanded = Boolean(expandedThinking?.[thinkKey]);
              const clamped = isLong && !thinkExpanded;
              const { titles, body } = splitThinkingTitles(entry.text);
              const isFinalActive = Boolean(seg.isRunning) && (Boolean(entry.isActive) || idx === visibleEntries.length - 1);
              return h('div', {
                key: entry.key,
                className: 'asub-trace-thinking',
                'data-active': isFinalActive ? 'true' : undefined,
                'data-clamped': clamped ? 'true' : undefined
              },
                h('div', { className: 'asub-trace-thinking-body' },
                  ...titles.map((title, i) => h('div', { key: `title-${i}`, className: 'asub-trace-thinking-title' }, title)),
                  body && h(MarkdownBlock, { text: body })
                ),
                isLong && h('button', {
                  type: 'button',
                  className: 'asub-trace-thinking-toggle',
                  'aria-expanded': thinkExpanded,
                  onClick: () => ctx.toggleExpandedThinking(run.runId, thinkKey, !thinkExpanded)
                }, thinkExpanded ? t('收起思考') : t`展开完整思考（${charCount} 字）`)
              );
            }
            const ev = entry.event;
            const disp = resolveStepDisplay(ev);
            const p = ev.payload || {};
            const toolKey = `${seg.key}-${entry.key}`;
            const toolOpen = Boolean(expandedTools[toolKey]);
            const actionLabel = (typeof p.actionLabel === 'string' && p.actionLabel.trim()) || shortToolAction(disp.name);
            const rawTarget = disp.target || '';
            const relTarget = formatRelativeTarget(rawTarget, cwd || '');
            const metrics = formatToolMetrics(p, ev.status || '');
            const rawDur = p.durationMs ?? p.elapsedMs ?? null;
            const durText = rawDur != null && Number.isFinite(Number(rawDur)) ? formatToolDuration(Number(rawDur)) : '';
            const tone = disp.badgeCls === 'pill-err' || entry.isError
              ? 'err'
              : disp.badgeCls === 'pill-running'
                ? 'running'
                : disp.badgeCls === 'pill-ok'
                  ? 'ok'
                  : 'muted';
            return h('div', { key: toolKey, className: 'asub-tool asub-trace-tool', 'data-state': tone },
              h('button', {
                type: 'button',
                className: 'asub-tool-btn',
                'data-trace-row': 'true',
                'aria-expanded': toolOpen,
                onClick: () => ctx.toggleExpandedTool(run.runId, toolKey, !toolOpen)
              },
                h(UI.Icon, { name: toolIconName(disp.name, p.toolKind), size: 12, className: 'asub-tool-ico' }),
                h('span', { className: 'asub-trace-act' }, t.group('toolAction', actionLabel)),
                relTarget && h('span', { className: 'asub-trace-target', title: rawTarget || undefined }, relTarget),
                h('span', { className: 'asub-tool-meta' },
                  metrics.matchText && h('span', { className: 'asub-trace-metric' }, t`${p.matchCount} 处`),
                  durText && h('span', { className: 'asub-tool-dur' }, durText),
                  tone === 'muted' && disp.badgeText && h('span', { className: 'asub-pill', 'data-tone': 'muted' }, displayToolBadge(disp.badgeText, t)),
                  tone === 'err' && (metrics.exitText || metrics.errorTag) && h('span', { className: 'asub-trace-err-tag' }, metrics.exitText ? t`退出 ${p.exitCode}` : t.group('toolBadge', metrics.errorTag)),
                  tone === 'running' && h('span', { className: 'asub-pill', 'data-tone': 'running' }, t('运行中')),
                  h(UI.Icon, { name: 'chevron_right', size: 12, className: 'asub-chev' })
                )
              ),
              toolOpen && renderTraceToolDetail(ev, disp, toolKey, rawTarget, relTarget, view)
            );
          }),
          hiddenMoreCount > 0 && h('button', {
            type: 'button',
            className: 'asub-trace-expand-more',
            'data-testid': 'agysub-trace-expand-more',
            onClick: () => ctx.setTraceLimit(run.runId, seg.key, (customLimit > 0 ? customLimit : DONE_TRACE_WINDOW) + DONE_TRACE_WINDOW)
          }, t`显示其余 ${hiddenMoreCount} 项`)
        )
      )
    );
  };

  /**
   * One conversation turn. Memoized: while the latest turn streams, history turns skip
   * `buildRunSegments` and their Markdown entirely (see `sameTurnProps`).
   */
  const TurnView = memo(function TurnView(view) {
    useUiLocale(R);
    const { run, backend, turnIndex, isLatest = false, hideQuotaEnd = false, events, eventsGeneration = null, expandedPrompts, copiedKey, promptState, ctx } = view;
    const turnRunning = isRunningStatus(run.status);
    const effBackend = backend || run.backend || '';
    const failure = explainFailure({ ...run, backend: effBackend }, events?.length ? events : null);
    const segs = getCachedRunSegments(run.runId, events || EMPTY_EVENTS, {
      backend: effBackend,
      isRunning: turnRunning,
      eventsGeneration
    });
    const preview = String(run.promptSummary || '').trim();
    const pKey = `${run.runId}-p`;
    const pOpen = Boolean(expandedPrompts[pKey]);
    const canLoadFull = Boolean(run.promptTruncated);
    const fullPrompt = pOpen && canLoadFull && promptState?.status === 'ok' ? String(promptState.prompt || '').trim() : '';
    const promptText = fullPrompt || preview;
    const longPrompt = canLoadFull || preview.length > 260 || preview.split('\n').length > 4;
    const promptLoading = pOpen && canLoadFull && promptState?.status === 'loading';
    const promptFailed = pOpen && canLoadFull && promptState?.status === 'error';
    const finalText = String(run.finalText || '').trim();
    let fallbackText = '';
    if (!finalText) {
      for (let i = segs.length - 1; i >= 0; i--) {
        if (segs[i].type === 'text' && String(segs[i].text || '').trim()) {
          fallbackText = String(segs[i].text).trim();
          break;
        }
      }
    }
    const replyText = finalText || fallbackText;
    const hasFinalInStream = Boolean(finalText && segs.some(s => {
      if (s.type !== 'text') return false;
      const text = s.text.trim();
      return text === finalText
        || text.startsWith(`${finalText}\n`)
        || text.endsWith(`\n${finalText}`)
        || text.includes(`\n${finalText}\n`);
    }));
    const isSubmissionUnknownBoilerplate = Boolean(
      run.errorCode === 'submission-unknown'
      && /^(?:投递结果待核实|没能确认这条消息是否已发到 Gemini 桌面端)/.test(finalText)
    );
    const showFinal = Boolean(finalText && !hasFinalInStream && !isSubmissionUnknownBoilerplate);
    const showGeminiResultSource = shouldShowGeminiResultSource({ backend, run, showFinal });
    const turnDur = run.endedAt && run.startedAt ? fmtDuration(run.endedAt - run.startedAt) : '';
    const stMeta = turnRunning && run.executionPhase === 'verifying' ? STATUS_META.verifying : STATUS_META[run.status] || { label: run.status };
    const copied = copiedKey === `copy-${run.runId}`;
    const copyLabel = copied ? t('已复制') : t('复制回复');

    return h('div', { key: run.runId, className: 'asub-ws-turn asub-turn', 'data-run-id': run.runId },
      h('div', { className: 'asub-turn-meta' },
        h('span', { className: 'asub-turn-chip', title: [run.model, run.effort].filter(Boolean).join(' · ') }, t`第 ${run.turn || turnIndex + 1} 轮`),
        run.permission && h('span', {
          className: 'asub-turn-perm',
          'data-testid': 'agysub-turn-perm',
          title: t`本轮权限：${permissionBadge(run.permission)}`
        }, permissionBadge(run.permission)),
        // The header already has the turning ring.
        h('span', { className: 'asub-turn-state', 'data-tone': statusTone(run.status) }, stMeta !== STATUS_META.running && renderStatusMark(h, { status: run.status, tone: statusTone(run.status) }, { decorative: true }), h('span', null, STATUS_META[run.status] ? t.group('status', stMeta.label) : stMeta.label)),
        turnDur && h('span', { className: 'asub-turn-dur' }, turnDur),
        h('span', { className: 'asub-turn-rule', 'aria-hidden': true }),
        h('div', { className: 'asub-turn-actions' },
          replyText && h(UI.Button, {
            variant: 'ghost',
            size: 'sm',
            className: 'asub-turn-copy',
            ...hoverTipEvents,
            'data-copied': copied ? 'true' : undefined,
            'aria-label': copyLabel,
            style: { height: 22, padding: '0 6px', fontSize: 11 },
            onClick: () => { void ctx.copyText(replyText, `copy-${run.runId}`); }
          },
            h(UI.Icon, { name: copied ? 'check' : 'content_copy', size: 12 }),
            h('span', { className: 'asub-turn-copy-label' }, copyLabel),
            renderHoverTip(h, copyLabel)
          ),
        )
      ),
      events?.some(ev => ev.type === 'delivery_warning' && ev.payload?.code === 'incomplete-write-proof') &&
        h('div', { role: 'status', className: 'asub-setting-helper' }, t('本轮结果校验不完整，建议核对或重试')),
      events?.some(ev => ev.payload?.folderAccess?.reason === 'memory-isolated') &&
        h('div', { role: 'status', className: 'asub-setting-helper', 'data-testid': 'agysub-memory-isolated-folder' },
          t('已开启记忆隔离：本轮未连接本地文件夹，改用本机工具访问工作区（避免暴露主目录及客户端记忆）。')),
      isLatest && store.supportsMethod?.('gemini.authorizeFolder') === true && events?.filter(ev => ev.payload?.folderAccess?.reason === 'not-authorized'
        && ev.payload.folderAccess.suggest?.length).slice(0, 1).map(ev => {
        const [first, own] = ev.payload.folderAccess.suggest;
        return h(FolderPrompt, { key: 'folder-authorize', visionMode: ev.payload.visionMode, folders: [
          { path: first, label: t`授权 ${shortFolder(first)}` },
          ...(own ? [{ path: own, label: t('只授权这个项目') }] : [])
        ] });
      }),
      events?.filter(ev => ev.type === 'delivery_warning' && ev.payload?.code === 'workspace-changed').slice(0, 1).map(ev => {
        const files = Array.isArray(ev.payload.files) ? ev.payload.files : [];
        return h('div', { key: 'workspace-changes', role: 'status', className: 'asub-setting-helper', 'data-testid': 'agysub-workspace-changes' },
          t`只读任务期间工作区有变化${ev.payload.headChanged ? t('（包括新的提交）') : ''}：${files.slice(0, 5).join(t('、')) || t('仅提交记录')}`
          + (ev.payload.count > 5 ? t` 等 ${ev.payload.count} 个文件` : '') + t('。不一定是本任务造成的。'));
      }),
      promptText && h('div', { className: 'asub-user-bubble-row' },
        h('div', { className: 'asub-user-bubble' },
          h('div', { className: 'asub-user-bubble-inner' },
            h('div', { className: longPrompt && !pOpen ? 'asub-prompt-clamped' : undefined, 'data-full': fullPrompt ? 'true' : undefined }, promptText),
            promptLoading && h('div', { className: 'asub-prompt-status', role: 'status', 'aria-live': 'polite', 'data-testid': 'agysub-prompt-loading' },
              h('span', { className: 'asub-prompt-status-dot', 'aria-hidden': true }),
              t('正在加载完整任务说明…')
            ),
            promptFailed && h('div', { className: 'asub-prompt-status', 'data-tone': 'err', role: 'alert', 'data-testid': 'agysub-prompt-error' },
              t`完整任务说明加载失败，当前显示前 ${preview.length} 字预览。`,
              h('button', { type: 'button', className: 'asub-prompt-retry', onClick: () => ctx.loadPrompt(run.runId) }, t('重试'))
            ),
            fullPrompt && promptState.truncated && h('div', { className: 'asub-prompt-status' },
              t`任务说明超出保存上限，仅保留前 ${promptText.length} / ${promptState.totalChars} 字。`
            ),
            longPrompt && h('button', {
              type: 'button',
              className: 'asub-prompt-toggle',
              'aria-expanded': pOpen,
              'aria-label': pOpen ? t('收起') : t('展开全文'),
              ...hoverTipEvents,
              onClick: () => ctx.togglePrompt(run, pKey, pOpen)
            }, h(UI.Icon, { name: 'chevron_right', size: 14, className: 'asub-prompt-chev' }), renderHoverTip(h, pOpen ? t('收起') : (canLoadFull ? t('展开完整任务说明') : t('展开全文'))))
          )
        )
      ),
      ...segs.flatMap(seg => {
        if (seg.type === 'user_steer') return [h(UserSteer, { key: seg.key, seg })];
        if (seg.type === 'activity_trace') return [renderActivityTraceSeg(seg, view)];
        if (turnRunning && seg.text.length > 1500) {
          const { finalized, tail } = splitStreamingMarkdown(seg.text);
          const nodes = finalized.map((chunk, idx) => h(MarkdownBlock, { key: `${seg.key}-f${idx}`, text: chunk, onCopy: ctx.copyCode }));
          if (tail) nodes.push(h(MarkdownBlock, { key: `${seg.key}-tail`, text: tail, onCopy: ctx.copyCode }));
          return nodes;
        }
        return [h(MarkdownBlock, { key: seg.key, text: seg.text, onCopy: ctx.copyCode })];
      }),
      showGeminiResultSource && h('div', {
        key: `${run.runId}-result-source`,
        className: 'asub-setting-helper',
        'data-testid': 'agysub-gemini-result-source'
      }, t('来自结果文件')),
      showFinal && h(MarkdownBlock, { key: `${run.runId}-final`, text: finalText, onCopy: ctx.copyCode }),
      run.verification && h(VerificationResult, {
        key: run.runId + verificationKey(run.verification), run, expanded: view.expandedVerify, onToggle: ctx.toggleVerify
      }),
      !(run.status === 'paused_quota' && hideQuotaEnd) && (run.errorCode || run.errorMessage || view.recovery) && renderError({
        failure, code: run.errorCode, message: run.errorMessage ||
          run.errorCode
          || (view.recovery === 'reply' ? t('待补充输入') : t('本轮执行失败'))
      }, view.recovery, { ...ctx, diagnosticsInMenu: view.diagnosticsInMenu }, run.status === 'paused_quota', null, Boolean(failure) && effBackend === 'gemini-desktop' && failure.sent !== 'not-sent')
    );
  }, sameTurnProps);

  function prepareTurns({ view, state, refs, runs, latestEvents, resumeCwd, copyText, copiedKey, recovery, recover, cleanRetry, blocker, hideQuotaEnd = false }) {
    const { session, latestRun } = view;
    const {
      expandedVerify, setExpandedVerify, expandedThinking, setExpandedThinking,
      expandedTools, setExpandedTools, expandedPrompts, setExpandedPrompts,
      traceOpenRev, setTraceOpenRev, traceFilters, setTraceFilters, traceLimits, setTraceLimits
    } = state;
    const { traceOpenMapRef, turnCtxRef } = refs;

    // Stable action bag for memoized turns: identity never changes, functions are always the latest
    const toggleBucket = (setter, runId, key, val) => {
      setter(prev => ({ ...prev, [runId]: { ...(prev[runId] || {}), [key]: val } }));
    };
    if (!turnCtxRef.current) turnCtxRef.current = {};
    const turnCtx = turnCtxRef.current;
    turnCtx.traceOpenMap = traceOpenMapRef.current;
    turnCtx.copyText = copyText;
    if (!turnCtx.copyCode) {
      turnCtx.copyCode = (code, key) => turnCtx.copyText?.(String(code ?? ''), key || 'md-code');
    }
    turnCtx.cleanRetry = cleanRetry;
    turnCtx.recover = recovery ? recover : null;
    turnCtx.toggleVerify = (runId, open) => setExpandedVerify(prev => ({ ...prev, [runId]: open }));
    turnCtx.toggleExpandedThinking = (runId, key, val) => toggleBucket(setExpandedThinking, runId, key, val);
    turnCtx.toggleExpandedTool = (runId, key, val) => toggleBucket(setExpandedTools, runId, key, val);
    turnCtx.toggleTraceOpen = (traceKey, val) => {
      traceOpenMapRef.current.set(traceKey, Boolean(val));
      setTraceOpenRev(n => n + 1);
    };
    turnCtx.setTraceFilter = (runId, key, val) => toggleBucket(setTraceFilters, runId, key, val);
    turnCtx.setTraceLimit = (runId, key, val) => toggleBucket(setTraceLimits, runId, key, val);
    turnCtx.loadPrompt = runId => {
      if (typeof store.loadRunPrompt === 'function') void store.loadRunPrompt(runId).catch(() => {});
    };
    turnCtx.togglePrompt = (run, pKey, wasOpen) => {
      toggleBucket(setExpandedPrompts, run.runId, pKey, !wasOpen);
      if (wasOpen || !run?.promptTruncated) return;
      const cached = store.state.runPrompts?.get?.(run.runId);
      if (cached?.status !== 'ok' && cached?.status !== 'loading') turnCtx.loadPrompt(run.runId);
    };

    const renderTurns = () => h('div', {
      className: 'asub-ws-turns',
      'data-testid': 'agysub-ws-turns',
      role: 'log',
      'aria-live': 'off'
    },
      ...runs.map((run, ti) => {
        const events = store.state.runEvents.get(run.runId) || (run === latestRun ? latestEvents : EMPTY_EVENTS);
        return h(TurnView, {
          key: run.runId,
          run,
          backend: run.backend || session?.backend || '',
          cwd: resumeCwd,
          turnIndex: ti,
          isLatest: run === latestRun,
          diagnosticsInMenu: view.diagnosticsInMenu,
          hideQuotaEnd: run === latestRun && Boolean(hideQuotaEnd),
          recovery: run === latestRun && !blocker ? recovery : '',
          events,
          eventsVersion: typeof store.getRunVersion === 'function' ? store.getRunVersion(run.runId) : 0,
          eventsGeneration: typeof store.getRunEventsGeneration === 'function' ? store.getRunEventsGeneration(run.runId) : null,
          expandedVerify: expandedVerify[run.runId],
          expandedThinking: expandedThinking[run.runId] || EMPTY_MAP,
          expandedTools: expandedTools[run.runId] || EMPTY_MAP,
          expandedPrompts: expandedPrompts[run.runId] || EMPTY_MAP,
          traceOpenRev,
          traceFilters: traceFilters[run.runId] || EMPTY_MAP,
          traceLimits: traceLimits[run.runId] || EMPTY_MAP,
          copiedKey,
          promptState: store.state.runPrompts?.get?.(run.runId) || null,
          ctx: turnCtx
        });
      })
    );
    return renderTurns;
  }

  return { renderError, LiveElapsed, prepareTurns };
}
