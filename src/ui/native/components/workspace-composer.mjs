import { t } from '../../../i18n/ui.mjs';
import { geminiModel, geminiModelLabel, otherGeminiModel } from '../../../shared/gemini-models.mjs';
import { lineIcon } from '../../shared/line-icon.mjs';
import { hoverTipEvents, renderHoverTip } from '../../shared/hover-tip.mjs';
import { renderStatusMark } from '../../shared/status-mark.mjs';
import { createUnifiedModelPicker } from '../../shared/unified-model-picker.mjs';
import { createBlockerQuestionCard } from './blocker-question-card.mjs';
import { resizeDraft } from './workspace-helpers.mjs';
import { renderSummaryDialog } from './handoff-dialog.mjs';
import { renderWorkspaceHandoff } from './workspace-handoff.mjs';
import { renderContextHandoff } from './context-handoff.mjs';
import { createQuotaReminder } from './quota-reminder.mjs';
import {
  BACKEND_LABEL, PERMISSION_OPTIONS, permissionBadge, minPermission, evaluateTurnPermissionOption,
  computeCacheDiagnostics, fmtUsageMetric, fmtCompactNum, fmtPct, contextColor, speedColor
} from '../shared.mjs';

function isCompactDisabled(usage) {
  return usage.compactSource === 'disabled' || usage.compactEnabled === false;
}

export function queueItemState(item, index) {
  const code = item.error?.code;
  const paused = code === 'stopped-by-user';
  const unknown = code === 'delivery-unknown';
  const failed = Boolean(item.error || (!item.itemId && (item.status === 'failed' || item.dispatchError)));
  const label = paused ? t('已暂停') : code === 'paused_quota' ? t('暂停') : unknown ? t('待核实') : failed ? t('失败')
    : item.dispatching ? t('发送中') : item.mode === 'steer' ? t('切入') : String(index + 1);
  return { label, failed, paused, unknown, retryLabel: paused ? t('继续') : t('重试') };
}

export function createWorkspaceComposer({ UI, Widgets, store, adapter, LiveElapsed, renderError }) {
  const { R, h } = UI;
  const { UnifiedModelPicker } = createUnifiedModelPicker({ UI, Widgets });
  const BlockerQuestionCard = createBlockerQuestionCard(UI);
  const QuotaReminder = createQuotaReminder({ UI, store });

  function preparePopovers({ view, runs, usageSummary, ttlTick, speedOpen, contextHandoff }) {
    const { session, isRunning } = view;
    const permModeTag = session?.backend === 'agy' ? t('启动时锁定') : t('逐轮可调');
    const permFooterCaption = session?.backend === 'agy'
      ? t('Antigravity CLI 权限在启动时锁定；如需变更请新建会话')
      : session?.backend === 'gemini-desktop'
        ? t('Gemini Desktop 支持逐轮调整权限等级')
        : t('支持在当前会话逐轮切换权限（受全局/平台上限约束）；跨只读切换时本轮可能重建缓存');

    // Context Popover Body (G-U4: Prompt Cache diagnostics)
    void ttlTick;
    const cacheDiag = computeCacheDiagnostics(runs, {
      now: Date.now(),
      isRunning,
      windowSource: usageSummary.windowSource
    });
    const { tickPct, compactCount, cwUsed, cwCompact, compactSource, warningPct, cwPct, costUsd } = usageSummary;
    const disabled = isCompactDisabled(usageSummary);
    const trigger = !disabled && cwCompact > 0 ? fmtCompactNum(cwCompact).toUpperCase() : '';
    const triggerText = disabled
      ? t('已关闭')
      : !trigger
        ? ''
        : compactSource === 'configured'
          ? t`${trigger}（按配置）`
          : compactSource === 'observed'
            ? t`${trigger}（实测）`
            : trigger;
    const showTick = trigger && tickPct >= 4 && tickPct <= 96;
    const warning = trigger && cwPct != null && warningPct >= 60 && cwPct < warningPct;
    const countText = compactCount > 0 ? t`已整理 ${compactCount} 次` : '';
    const capacity = usageSummary.cwPct != null
      ? `${fmtCompactNum(usageSummary.cwUsed)} / ${fmtCompactNum(usageSummary.effMax)} (${fmtPct(usageSummary.cwPct)})`
      : `${fmtCompactNum(usageSummary.totalTokens)} tok`;
    const ctxCapText = [capacity, trigger && t`约 ${trigger} 时自动整理`, countText].filter(Boolean).join(' · ');
    const latestCacheStr = cacheDiag.latestPct != null ? fmtPct(cacheDiag.latestPct) : '-';
    const cumCacheStr = cacheDiag.cumulativePct != null
      ? fmtPct(cacheDiag.cumulativePct)
      : (usageSummary.cachePct != null ? fmtPct(usageSummary.cachePct) : '-');
    const dropHintText = cacheDiag.dropPctPoints > 0
      ? t`较上轮下降 ${Math.round(cacheDiag.dropPctPoints)}%，可能已重建缓存前缀`
      : cacheDiag.dropHint;
    const ttlText = !cacheDiag.ttlLabel ? ''
      : cacheDiag.ttlStatus === 'active' ? t('本轮活跃中')
      : cacheDiag.ttlStatus === 'expired' ? t('可能已过期')
      : cacheDiag.ttlStatus === 'warm' && cacheDiag.ttlRemainingMs != null
        ? (() => {
            const totalSec = Math.max(1, Math.ceil(cacheDiag.ttlRemainingMs / 1000));
            const m = Math.floor(totalSec / 60);
            const s = totalSec % 60;
            return m >= 10 ? t`约剩 ${m}m` : m > 0 ? t`约剩 ${m}m ${s}s` : t`约剩 ${s}s`;
          })()
        : cacheDiag.ttlLabel;
    const details = cwPct == null && usageSummary.totalTokens === 0
      ? h('div', { className: 'asub-tel-note' }, t('当前后端未上报上下文与 Token 用量'))
      : h(R.Fragment, null,
        h('div', { className: 'asub-tel-head' },
          h('div', { className: 'asub-tel-head-row' },
            h('span', { className: 'asub-tel-title' }, usageSummary.cwPct != null ? t('上下文窗口') : t('上下文与缓存')),
            h('span', { className: 'asub-tel-big', style: usageSummary.cwPct != null ? { color: contextColor(usageSummary.warningPct) } : undefined },
              usageSummary.cwPct != null ? fmtPct(usageSummary.cwPct) : fmtCompactNum(usageSummary.totalTokens),
              h('small', null, usageSummary.cwPct != null ? `${fmtCompactNum(usageSummary.cwUsed)} / ${fmtCompactNum(usageSummary.effMax)}` : 'tok')
            )
          ),
          warning && h('div', { className: 'asub-tel-warning', style: { color: contextColor(warningPct) } },
            cwUsed >= cwCompact
              ? t`已达自动整理线（已用 ${fmtCompactNum(cwUsed).toUpperCase()} / 触发线 ${trigger}）`
              : t`接近自动整理线（已用 ${fmtCompactNum(cwUsed).toUpperCase()} / 触发线 ${trigger}）`),
          cwPct != null && h('div', { className: 'asub-tel-bar-wrap' },
            h('div', { className: 'asub-tel-bar' },
              h('span', { style: { width: `${usageSummary.cwPct}%`, background: contextColor(usageSummary.warningPct) } })
            ),
            showTick && h('span', {
              title: t`自动整理触发线：${trigger}`,
              className: 'asub-tel-bar-tick', 'aria-hidden': 'true', style: { left: tickPct + '%' },
              'data-reached': cwUsed >= cwCompact * 0.9 ? 'true' : undefined
            })
          ),
          cwPct != null && showTick && h('div', { className: 'asub-tel-legend' },
            h('span', { title: t`自动整理触发线：${trigger}` }, t`触发线 ${trigger}`),
            h('span', { title: t`上下文窗口上限：${fmtCompactNum(usageSummary.effMax).toUpperCase()}` }, t`窗口上限 ${fmtCompactNum(usageSummary.effMax).toUpperCase()}`))
        ),
        triggerText && h('div', { className: 'asub-tel-row' },
          h('span', { className: 'asub-tel-label' }, t('自动整理触发线')),
          h('span', { className: 'asub-tel-val' }, triggerText)
        ),
        countText && h('div', { className: 'asub-tel-row' },
          h('span', { className: 'asub-tel-label' }, t('自动整理次数')),
          h('span', { className: 'asub-tel-val' }, countText)
        ),
        h('div', { className: 'asub-tel-row' },
          h('span', { className: 'asub-tel-label' }, t('窗口来源')),
          h('span', { className: 'asub-tel-val', 'data-testid': 'agysub-window-source' }, t.group('windowSource', cacheDiag.windowSourceLabel))
        ),
        h('div', { className: 'asub-tel-row' },
          h('span', { className: 'asub-tel-label' }, t('缓存命中（近轮 / 累计）')),
          h('span', { className: 'asub-tel-val', 'data-testid': 'agysub-cache-hit-pair' }, `${latestCacheStr} / ${cumCacheStr}`)
        ),
        dropHintText && h('div', { className: 'asub-tel-hint', 'data-tone': 'warn', 'data-testid': 'agysub-cache-drop-hint' }, dropHintText),
        ttlText && h('div', { className: 'asub-tel-row' },
          h('span', { className: 'asub-tel-label' }, t('缓存 TTL 估算剩余')),
          h('span', {
            className: 'asub-tel-val',
            'data-testid': 'agysub-cache-ttl',
            'data-tone': cacheDiag.ttlStatus === 'expired' ? 'warn' : undefined
          }, ttlText)
        ),
        h('div', { className: 'asub-tel-row' }, h('span', { className: 'asub-tel-label' }, t('新输入 Token')), h('span', { className: 'asub-tel-val' }, fmtCompactNum(usageSummary.inputTokens))),
        usageSummary.cacheCreate > 0 && h('div', { className: 'asub-tel-row' }, h('span', { className: 'asub-tel-label' }, t('缓存写入')), h('span', { className: 'asub-tel-val' }, fmtCompactNum(usageSummary.cacheCreate))),
        h('div', { className: 'asub-tel-row' }, h('span', { className: 'asub-tel-label' }, t('缓存读取')), h('span', { className: 'asub-tel-val' }, `${fmtCompactNum(usageSummary.cacheRead)}${usageSummary.cachePct != null ? ` (${fmtPct(usageSummary.cachePct)})` : ''}`)),
        h('div', { className: 'asub-tel-row' }, h('span', { className: 'asub-tel-label' }, t('输出 Token')), h('span', { className: 'asub-tel-val' }, fmtCompactNum(usageSummary.outputTokens))),
        costUsd > 0 && h('div', { className: 'asub-tel-row' },
          h('span', { className: 'asub-tel-label' }, t('估算费用')),
          h('span', { className: 'asub-tel-val' }, fmtUsageMetric('cost', costUsd),
            h('span', { className: 'asub-tel-label' }, t('（订阅不扣费）'))))
      );
    const ctxPopBody = h('div', { className: 'asub-tel-pop' }, details,
      contextHandoff && h('button', {
        type: 'button', className: 'asub-tel-handoff', 'data-testid': 'agysub-ctx-handoff-btn',
        disabled: view.sending || contextHandoff.loading || Boolean(contextHandoff.draft), onClick: contextHandoff.open
      }, lineIcon(h, 'branch', 15), t('带摘要开新会话'))
    );

    // Speed Popover Body
    const hasSpeed = usageSummary.effectiveTps > 0;
    const stat = (label, value) => h('div', { className: 'asub-stat' },
      h('span', { className: 'asub-tel-label' }, label), h('strong', null, value));
    const speedPopBody = h('div', { className: 'asub-tel-pop' },
      h('div', { className: 'asub-tel-head-row' },
        h('span', { className: 'asub-tel-title' }, !hasSpeed ? t('运行统计') : usageSummary.latestTps > 0 ? t('生成速度') : t('平均输出速率')),
        hasSpeed && h('span', { className: 'asub-tel-big', style: { color: speedColor(usageSummary.effectiveTps) } },
          usageSummary.effectiveTps.toFixed(1), h('small', null, 'tok/s'))
      ),
      h('div', { className: 'asub-stat-grid' },
        stat(t('累计用时'), h(LiveElapsed, { startedAt: usageSummary.activeRunStartedAt, baseMs: usageSummary.completedMs, running: isRunning && speedOpen })),
        stat(t('总轮次'), t`${runs.length || session?.turnCount || 0} 轮`),
        usageSummary.outputTokens > 0 && stat(t('累计输出'), `${fmtCompactNum(usageSummary.outputTokens)} tok`)
      ),
      !hasSpeed && h('div', { className: 'asub-tel-note' }, t('当前后端暂未上报生成速率'))
    );
    return { permModeTag, permFooterCaption, ctxCapText, ctxPopBody, speedPopBody };
  }

  function getTurnPermission({ view, pendingPermBySession }) {
    const { session, currentPermission: savedPermission, selectedId } = view;
    const effectivePermission = (selectedId && pendingPermBySession[selectedId]) || savedPermission;
    const permCeiling = minPermission(
      store.state.settings?.platforms?.[session?.backend]?.permissionCeiling,
      store.state.settings?.global?.permissionCeiling
    );
    const permOverridden = Boolean(effectivePermission && savedPermission && effectivePermission !== savedPermission);
    return { savedPermission, effectivePermission, permCeiling, permOverridden };
  }

  function renderComposer({
    view, route, transfer, preview, forkConfirm, scroll, quota, resumeAfterQuota, handoff, quotaRetryBusy = false, selectSession, contextHandoff, blocker, answering, openComposer, onAnswerChange, usageSummary,
    wakeParent: { showWakeParent, effectiveWakeParent, toggleWakeParent },
    input: { inputRef, draft, updateDraft, quotes, updateQuotes },
    notices: { wsNotice, setWsNotice, dismissNotice, actionError, setActionError },
    queue: {
      queueItems, daemonQueue, localQueue, queueTarget, supportsQueueUpdate, canEnqueueFollowUp, supportsSteer,
      queueEdit, setQueueEdit, cancellingQueue, saveQueueEdit, retryFollowUp, cancelFollowUp
    },
    actions: { sendPrompt, steerPrompt, handleAbort, aborting, stopArmed, latestRunId },
    permission: { savedPermission, effectivePermission, permCeiling, permOverridden },
    popovers: { permModeTag, permFooterCaption, ctxCapText, ctxPopBody, speedPopBody },
    controls: { ctxOpen, setCtxOpen, speedOpen, setSpeedOpen, permOpen, setPermOpen, permTriggerRef, setPendingPermBySession }
  }) {
    const { selectedId, session, latestRun, isDocked, isRunning, isReadOnlyNative, sending, composerDisabledReason } = view;
    const { stickToBottom, unseenCount, stickRef, setStickToBottom, setUnseenCount, scrollRef } = scroll;
    const {
      supportsClearCooldown, sessionBackendHealth, isSessionQuotaFailed, isQuotaCooldown, quotaResetLabel,
      nativeSid, sessionFp, wasBlockedBeforeStart, canResumeAfterQuota
    } = quota;

    const accountSwitch = quota.accountSwitch;
    const full = accountSwitch?.state === 'full';
    const waiting = full || accountSwitch?.state === 'waiting';
    const accepted = accountSwitch?.state === 'accepted';
    const gemini = session?.backend === 'gemini-desktop';
    const limitedModel = gemini && sessionBackendHealth?.state === 'cooldown' ? geminiModelLabel(sessionBackendHealth.model) : '';
    const canResume = !store.hostScoped || store.supportsMethod?.('quota.resume');
    const otherModel = isSessionQuotaFailed && (!store.hostScoped || store.supportsMethod?.('quota.resumeOtherModel')) && geminiModel(session?.model) && sessionBackendHealth?.model === geminiModel(session.model)
      ? otherGeminiModel(session.model) : '';
    const switchDisabled = sending || quotaRetryBusy || Boolean(composerDisabledReason);

    /** What happened and what comes next, each in a few words. */
    function quotaText() {
      const name = BACKEND_LABEL[session.backend] || session.backend;
      const reset = quotaResetLabel ? t`${quotaResetLabel} 恢复` : '';
      if (full) return [t('换到的账号也没有额度'), t('再换一个')];
      if (waiting) return [t('等你切号'), t('切好后自动继续')];
      if (accepted) return [t('切号后已自动继续'), ''];
      if (accountSwitch?.error) return [t('自动继续失败'), accountSwitch.error];
      if (quota.failedResume && handoff) return [t('当前账号打不开原会话'), t('用「带摘要另开」接着做')];
      if (limitedModel) return [t`${limitedModel} 额度用完`, [reset, t`${geminiModelLabel(otherGeminiModel(limitedModel))} 还能用`].filter(Boolean).join(t('，'))];
      return [t`${name} 额度用完`, [reset, !canResume && t('到工作台切号后继续')].filter(Boolean).join(t('，'))];
    }
    const hintParts = [!waiting && !accepted && quota.otherPausedCount > 0 && t`另有 ${quota.otherPausedCount} 个 ${BACKEND_LABEL[session.backend] || session.backend} 会话也停着。`,
      !waiting && !accepted && isSessionQuotaFailed && !quota.failedResume && showWakeParent && effectiveWakeParent
        && t('30 秒内切号并继续不会打扰主对话，做完会自动唤醒它。')].filter(Boolean);
    const hint = hintParts.length === 2 ? t`${hintParts[0]}${hintParts[1]}` : (hintParts[0] || '');
    const hintId = hint ? quota.hintId : undefined;
    function quotaLine() {
      const [title, next] = quotaText();
      return h('span', { className: 'asub-quota-text', title: hint || undefined },
        hint && h('span', { id: hintId, style: { position: 'absolute', clipPath: 'inset(50%)', width: 1, height: 1 } }, hint),
        waiting && !full ? h(Widgets.StatusIcon, { status: 'running', size: 13 }) : !accepted && h('i', { className: 'asub-alert-mark', 'aria-hidden': true }),
        h('b', null, title), next && h('span', null, next));
    }

    function renderQueueItem(item, index) {
      const { label, failed, paused, unknown, retryLabel } = queueItemState(item, index);
      const canEdit = supportsQueueUpdate && item.itemId && typeof store.updateQueuedFollowUp === 'function';
      const editing = canEdit && queueEdit?.sessionId === selectedId && queueEdit.itemId === item.itemId;
      const disabled = sending || cancellingQueue || Boolean(item.dispatching);
      const action = (id, label, onClick, title = label, extraDisabled = false) => h('button', {
        type: 'button', className: 'asub-queue-action', 'data-testid': `agysub-queue-${id}`,
        title, 'aria-label': title, disabled: disabled || extraDisabled, onClick
      }, label);
      return h('div', { key: item.itemId || item.revision || index, className: 'asub-queue-item', 'data-editing': editing || undefined },
        h('span', { className: 'asub-queue-index', 'data-error': failed && !paused },
          label),
        editing ? h('textarea', {
          rows: 2,
          className: 'asub-queue-textarea', 'data-testid': 'agysub-queue-input', autoFocus: true,
          'aria-label': t('编辑排队追问'), value: queueEdit.prompt, disabled, maxLength: 200000,
          onChange: e => {
            setQueueEdit({ ...queueEdit, prompt: e.target.value });
            const el = e.target;
            if (el?.style) {
              el.style.height = 'auto';
              el.style.height = `${Math.min(160, el.scrollHeight || 0)}px`;
            }
          },
          onKeyDown: e => {
            if (e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229) return;
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation?.();
              setQueueEdit(null);
              return;
            }
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              e.stopPropagation?.();
              void saveQueueEdit();
            }
          }
        }) : h('span', { className: 'asub-queued-text', title: item.text },
          item.modelChange && [item.modelChange.model, item.modelChange.effort].filter(Boolean).join(' · ') + ' · ',
          daemonQueue ? item.text : (failed ? t`追问待重试：${item.text}` : t`已排队追问：${item.text}`)),
        !isReadOnlyNative && !adapter?.readOnly && h(R.Fragment, null,
          !editing && !item.modelChange && isRunning && supportsSteer && (!store.hostScoped || store.supportsMethod?.('runs.queue.promote')) && nativeSid && daemonQueue && !failed
            && typeof store.steerFollowUp === 'function' && action('steer', t('立即切入'), () => steerPrompt(item), t('立即切入'), Boolean(composerDisabledReason)),
          !editing && failed && !unknown && (daemonQueue || !adapter?.embedded) && action('retry', daemonQueue ? retryLabel : t('重试发送'), () => daemonQueue
            ? retryFollowUp(item) : sendPrompt(item.text, { targetSessionId: selectedId, queued: item }),
            daemonQueue ? retryLabel : t('重试发送'), Boolean(composerDisabledReason) || (!daemonQueue && isRunning)),
          !unknown && (canEdit ? editing
            ? h('div', { className: 'asub-queue-actions' },
                action('save', t('保存（⌘↵）'), saveQueueEdit),
                action('edit-cancel', t('取消（Esc）'), () => setQueueEdit(null), t('取消编辑（Esc）'))
              )
            : action('edit', t('编辑'), () => setQueueEdit({ ...queueTarget(item), prompt: item.text }))
            : action('withdraw', t('撤回编辑'), () => cancelFollowUp(item, true))),
          !editing && action('cancel', '×', () => cancelFollowUp(item), t('取消排队追问'))
        )
      );
    }

    const error = renderError(actionError, '', view, false, () => setActionError(null));
    const contextPanel = renderContextHandoff(UI, contextHandoff, usageSummary.cwPct, sending,
      usageSummary.warningPct, isCompactDisabled(usageSummary), error);
    const editingContext = contextHandoff?.draft || contextHandoff?.loading;
    const modal = transfer ? renderWorkspaceHandoff(UI, { ...transfer, error })
      : handoff?.draft ? renderSummaryDialog(UI, handoff, {
        quota: true, busy: sending || quotaRetryBusy, disabled: Boolean(composerDisabledReason), error,
        backend: session.backend, permission: handoff.permission
      }) : editingContext && contextPanel;

    return h('div', { className: 'asub-composer-wrap' },
      !isReadOnlyNative && modal,
      !stickToBottom && h('button', {
        type: 'button',
        className: 'asub-jump-bottom',
        'aria-label': unseenCount > 0 ? t`查看 ${unseenCount} 条新动态并回到底部` : t('回到底部'),
        onClick: () => {
          stickRef.current = true;
          setStickToBottom(true);
          setUnseenCount(0);
          const el = scrollRef.current;
          if (el) {
            const reduced = Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
            if (typeof el.scrollTo === 'function') {
              el.scrollTo({ top: el.scrollHeight, behavior: reduced ? 'auto' : 'smooth' });
            } else {
              el.scrollTop = el.scrollHeight;
            }
          }
        }
      },
        unseenCount > 0
          ? h(R.Fragment, null,
              h('span', { className: 'asub-jump-dot', 'aria-hidden': true }),
              t`${unseenCount} 条新动态`,
              h(UI.Icon, { name: 'arrow_downward', size: 13 })
            )
          : t('回到底部 ↓')
      ),
      isReadOnlyNative
        ? h('div', {
            className: 'asub-readonly-bar',
            'data-testid': 'agysub-ws-readonly-bar',
            role: 'status'
          },
            h('span', { className: 'asub-readonly-text' }, t('宿主内置子代理 · 只读观测')),
            session.nativeHost === 'antigravity' && typeof adapter?.openNativeSubagent === 'function' && h('button', {
              type: 'button',
              className: 'asub-readonly-open-btn',
              'data-testid': 'agysub-ws-open-native',
              onClick: () => { adapter.openNativeSubagent(session.nativeId, { allowMainNav: true }); }
            }, t('跳转原生页面'))
          )
        : h('div', { className: 'asub-composer' },
        h('div', { className: 'asub-composer-banners' },
        blocker && h(BlockerQuestionCard, {
          key: JSON.stringify([selectedId, latestRunId, blocker.questionId]),
          sessionId: selectedId, runId: latestRunId, blocker, sending, sendPrompt, openComposer, onChange: onAnswerChange
        }),
        wsNotice && h('div', { className: 'asub-alert', 'data-tone': 'ok', style: { padding: '6px 10px' } },
          renderStatusMark(h, 'ok', { decorative: true }),
          h('span', null, wsNotice),
          h('button', { type: 'button', className: 'asub-aux-tab-close', 'aria-label': t('关闭提示'), onClick: dismissNotice }, h(UI.Icon, { name: 'close', size: 12 }))
        ),
        !modal && error,
        actionError?.conflict?.sessionId && typeof selectSession === 'function' && h('button', { className: 'asub-conflict-jump', type: 'button', 'data-testid': 'agysub-conflict-jump',
            onClick: () => {
              const sid = actionError.conflict.sessionId;
              setActionError(null);
              selectSession(sid);
            }
          }, actionError.conflict.title ? t`前往冲突会话（${actionError.conflict.title}）` : t('前往冲突会话')),
        (() => {
          const queueErr = queueItems.find(item => item.error && item.error.code !== 'stopped-by-user')?.error;
          return queueErr && queueErr !== actionError ? renderError(queueErr, '', view) : null;
        })(),
        isQuotaCooldown && !adapter?.readOnly && (quota.isCompletedHistory
          ? h('div', {
              className: 'asub-quota-banner',
              'data-testid': 'agysub-quota-subtle',
              role: 'status'
            },
              quotaLine(),
              sessionBackendHealth?.state === 'cooldown' && supportsClearCooldown && h(UI.Button, {
                variant: 'ghost', size: 'sm', 'data-testid': 'agysub-quota-clear',
                disabled: sending,
                onClick: () => { void resumeAfterQuota('clear'); }
              }, t('解除冷却'))
            )
          : h('div', {
          className: 'asub-quota-banner',
          'data-testid': 'agysub-quota-banner',
          role: 'status'
        },
          quotaLine(),
          h('span', { className: 'asub-quota-actions' },
          otherModel && !waiting && !accepted && !handoff?.draft && h(UI.Button, {
            variant: 'secondary', size: 'sm', 'data-testid': 'agysub-quota-model',
            disabled: switchDisabled, onClick: () => resumeAfterQuota('model')
          }, t`换 ${geminiModelLabel(otherModel)} 继续`),
          accountSwitch && !accepted && !handoff?.draft && (!waiting || full) && h(UI.Button, {
            variant: otherModel ? 'ghost' : 'secondary', size: 'sm', 'data-testid': 'agysub-quota-switch', 'aria-describedby': hintId,
            disabled: switchDisabled, onClick: () => resumeAfterQuota('switch')
          }, full ? t('再去切号') : t('去切号')),
          waiting && h(UI.Button, {
            variant: 'ghost', size: 'sm', 'data-testid': 'agysub-quota-cancel-switch',
            disabled: sending || quotaRetryBusy, onClick: () => resumeAfterQuota('cancelSwitch')
          }, t('撤销')),
          accepted && h(UI.Button, {
            variant: 'secondary', size: 'sm', onClick: () => selectSession(accountSwitch.targetSessionId)
          }, t('查看续跑任务')),
          !waiting && !accepted && h(QuotaReminder, {
            key: selectedId, backend: session.backend, health: sessionBackendHealth, disabled: sending,
            onMessage: ({ tone, text }) => {
              if (tone === 'err') setActionError({ message: text });
              else setWsNotice(text);
            }
          }),
          (!waiting || full) && !accepted && handoff && !handoff.draft && h(UI.Button, {
            variant: 'ghost', size: 'sm', 'data-testid': 'agysub-quota-handoff',
            disabled: sending || quotaRetryBusy || Boolean(composerDisabledReason), onClick: handoff.open
          }, t('带摘要另开')),
          // Another Gemini account cannot open this conversation, so there is nothing to resume while this one is limited.
          !(gemini && sessionBackendHealth?.state === 'cooldown') && !full && !accepted && !quota.failedResume && !handoff?.draft && canResume && isSessionQuotaFailed && h(UI.Button, {
            variant: 'ghost', size: 'sm', 'data-testid': 'agysub-quota-resume', 'aria-describedby': hintId,
            disabled: sending || quotaRetryBusy || Boolean(composerDisabledReason),
            title: canResumeAfterQuota
              ? (wasBlockedBeforeStart ? t('解除该后端限额冷却并重发该轮原始指令') : t('解除该后端限额冷却并立即续跑当前会话'))
              : (sessionFp.forkedFrom ? t('首轮分叉尚未建立后端会话，将以原父会话上下文重新创建分叉') : t('首轮尚未建立后端会话，将以原任务与当前配置重新派发')),
            onClick: () => resumeAfterQuota()
          }, gemini ? t('继续') : accountSwitch ? t('已切号，继续') : canResumeAfterQuota
            ? (wasBlockedBeforeStart ? t('已切号 · 重发原指令') : t('已切号，继续'))
            : (sessionFp.forkedFrom ? t('已切号 · 重新创建分叉') : t('已切号 · 以原任务重派'))),
          !accountSwitch && !handoff?.draft && sessionBackendHealth?.state === 'cooldown' && supportsClearCooldown && h(UI.Button, {
            variant: 'ghost', size: 'sm', 'data-testid': 'agysub-quota-clear',
            disabled: sending,
            onClick: () => { void resumeAfterQuota('clear'); }
          }, t('解除冷却')))
        )),
        !modal && contextPanel,
        queueItems.length > 0 && h('div', { className: 'asub-queue-list', 'aria-label': t('排队追问') },
          ...queueItems.map(renderQueueItem)
        ),
        quotes.length > 0 && h('div', { className: 'asub-quote-chips' },
          ...quotes.map(q => h('div', { key: q.id, className: 'asub-quote-chip', title: q.text },
            h('span', { className: 'asub-quote-chip-txt' }, `“ ${q.text.replace(/\s+/g, ' ')}`),
            h('button', {
              type: 'button',
              className: 'asub-aux-tab-close',
              'aria-label': t('移除引用'),
              onClick: () => updateQuotes(prev => prev.filter(x => x.id !== q.id))
            }, h(UI.Icon, { name: 'close', size: 12 }))
          ))
        ),
        forkConfirm && h('div', { className: 'asub-route-note' },
          h('span', null, t('分叉'), ' · ', permissionBadge(forkConfirm.permission), ' · ', forkConfirm.text.split(/[\n。！？]/)[0]),
          h(UI.Button, { size: 'sm', onClick: forkConfirm.handleFork }, t('确认分叉')),
          h(UI.Button, { size: 'sm', onClick: forkConfirm.cancel }, t('取消'))),
        route?.hint && !composerDisabledReason && h('div', { className: 'asub-route-note' },
          h('span', { title: route.hint },
            (isRunning || queueItems.length > 0) && (route.fresh ? t('最近完成轮另开，不打断当前轮 · ') : t('仅用于新追问 · ')),
            route.adapted && t('权限已适配 · '), route.hint),
          route.fresh && !route.cleanRetry && preview && h(UI.Button, { size: 'sm', disabled: sending, 'data-testid': 'agysub-route-preview', onClick: preview }, t('查看摘要')),
          route.selection && h(UI.Button, { size: 'sm', disabled: sending, onClick: route.reset }, t('还原')))
        ),
        !answering && (() => {
          const canSteerNow = Boolean(!route?.fresh && !route?.changed && isRunning && canEnqueueFollowUp && supportsSteer && typeof store.steerFollowUp === 'function' && nativeSid);
          return h('textarea', {
          ref: inputRef,
          className: 'asub-input no-focus-ring',
          rows: 1,
          value: draft,
          disabled: !session || Boolean(composerDisabledReason),
          readOnly: sending,
          'aria-busy': sending ? 'true' : undefined,
          placeholder: composerDisabledReason ? undefined : route?.cleanRetry ? route.hint : route?.fresh ? t('发送时将带摘要新开会话') : isRunning ? t('运行中，追问将排队…') : t('继续追问…'),
          title: composerDisabledReason || (route?.cleanRetry ? route.hint : route?.fresh ? t('发送时将带摘要新开会话') : isRunning
            ? (canSteerNow ? t('Enter 排队追问 · ⌘Enter 立即切入 · Shift+Enter 换行 · ⌘. 停止') : t('Enter 排队追问 · 当前不支持立即切入 · Shift+Enter 换行 · ⌘. 停止'))
            : t('Enter 发送，Shift+Enter 换行')),
          'aria-label': composerDisabledReason ? t('追问输入框') : route?.cleanRetry ? route.hint : route?.fresh ? t('发送时将带摘要新开会话') : isRunning
            ? (canSteerNow ? t('追问（Enter 排队，⌘Enter 立即切入，Shift+Enter 换行，⌘. 停止）') : t('追问（Enter 排队，当前不支持立即切入，Shift+Enter 换行，⌘. 停止）'))
            : t('继续追问（Enter 发送，Shift+Enter 换行）'),
          onChange: e => {
            resizeDraft(e.target, e.target.value);
            updateDraft(e.target.value);
            if (actionError) setActionError(null);
          },
          onKeyDown: e => {
            if ((e.metaKey || e.ctrlKey) && e.key === '.') {
              e.preventDefault();
              if (isRunning && !e.repeat) void handleAbort();
              return;
            }
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.isComposing && !e.nativeEvent?.isComposing) {
              e.preventDefault();
              if (canSteerNow) {
                void steerPrompt();
              } else {
                if (isRunning && !route?.fresh) setWsNotice(t('当前会话不支持立即切入，已加入追问队列。'));
                void sendPrompt();
              }
              return;
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !e.nativeEvent?.isComposing) {
              e.preventDefault();
              void sendPrompt();
            }
          }
        });
        })(),
        composerDisabledReason && h('div', { className: 'asub-composer-notice' }, composerDisabledReason),
        !answering && h('div', { className: 'asub-composer-bar' },
          h('div', { className: 'asub-composer-meta' },
            route && h(UnifiedModelPicker, { key: selectedId, form: route.form, workspace: true }),
            effectivePermission && (() => {
              const permDisabled = Boolean(composerDisabledReason || adapter?.readOnly || sending);
              const effPermText = permissionBadge(effectivePermission);
              return h(UI.Popover, {
              open: permOpen && !permDisabled,
              onOpenChange: next => { if (next && permDisabled) return; setPermOpen(next); if (next) { setCtxOpen(false); setSpeedOpen(false); } },
              anchored: 'trigger',
              contentClassName: 'asub-perm-popover-card',
              ariaLabel: t('会话权限'),
              trigger: h('button', {
                type: 'button',
                ref: permTriggerRef,
                className: 'asub-perm-btn no-focus-ring',
                'data-testid': 'agysub-perm-trigger',
                'aria-label': effPermText,
                'data-overridden': permOverridden ? 'true' : undefined,
                'aria-expanded': permOpen && !permDisabled,
                disabled: permDisabled,
                title: permDisabled ? (composerDisabledReason || t('当前不可切换权限')) : permOverridden ? t`下轮将切换为：${effPermText}` : t`当前会话权限等级：${effPermText}`
              },
                h(UI.Icon, { name: PERMISSION_OPTIONS.find(o => o.value === effectivePermission)?.icon || 'shield', size: 13 }),
                h('span', { className: 'asub-perm-label' }, effPermText),
                lineIcon(h, 'chevron', 13),
                permOverridden && h('span', { className: 'asub-perm-override-dot', 'aria-hidden': true })
              ),
              content: h('div', { className: 'asub-perm-pop' },
                h('div', { className: 'asub-perm-head' },
                  h('span', { className: 'asub-perm-head-title' }, t('会话权限')),
                  h('span', { className: 'asub-perm-head-tag' }, route?.fresh ? t('新会话') : permModeTag)
                ),
                ...PERMISSION_OPTIONS.map(opt => {
                  const check = route?.fresh ? { allowed: route.form.profile.options.includes(opt.value),
                    message: t('目标后端或权限上限不支持此选项') } : evaluateTurnPermissionOption({
                    backend: session?.backend,
                    savedPermission,
                    nextPermission: opt.value,
                    ceiling: permCeiling,
                    running: isRunning
                  });
                  const active = opt.value === effectivePermission;
                  const cleanSub = opt.brief ?? opt.subtitle;
                  const checkMsg = check.message;
                  const checkHint = check.hint || '';
                  const showInlineReason = !check.allowed && Boolean(checkMsg)
                    && check.code !== 'permission-transition-requires-new-session';
                  const showInlineHint = check.allowed && Boolean(checkHint) && opt.value !== savedPermission;
                  const compactReason = check.code === 'permission-unsupported'
                    ? t`${BACKEND_LABEL[session?.backend] || session?.backend || t('当前后端')} 不支持此权限模式`
                    : checkMsg;
                  return h('button', {
                    key: opt.value,
                    type: 'button',
                    className: 'asub-perm-item',
                    'data-testid': `agysub-perm-opt-${opt.value}`,
                    'data-disabled': !check.allowed ? 'true' : undefined,
                    'aria-current': active ? 'true' : undefined,
                    disabled: !check.allowed,
                    title: check.allowed ? (checkHint ? t`${cleanSub}（${checkHint}）` : cleanSub) : checkMsg,
                    onClick: () => {
                      if (!check.allowed || !selectedId) return;
                      if (route?.fresh) route.choosePermission(opt.value);
                      else setPendingPermBySession(prev => {
                        const next = { ...prev };
                        if (opt.value === savedPermission) delete next[selectedId];
                        else next[selectedId] = opt.value;
                        return next;
                      });
                      permTriggerRef?.current?.focus?.({ preventScroll: true });
                      setPermOpen(false);
                    }
                  },
                    h('span', { className: 'asub-perm-ico' }, h(UI.Icon, { name: opt.icon, size: 15 })),
                    h('div', { style: { flex: 1, minWidth: 0 } },
                      h('div', { className: 'asub-perm-title' }, opt.title),
                      h('div', { className: 'asub-perm-sub' }, cleanSub),
                      showInlineReason && h('div', { className: 'asub-perm-reason' }, compactReason),
                      showInlineHint && h('div', { className: 'asub-perm-reason' }, checkHint)
                    ),
                    active && lineIcon(h, 'check', 15)
                  );
                }),
                h('div', { className: 'asub-perm-caption' }, route?.fresh ? t('可选权限受目标后端和全局上限约束。') : permFooterCaption)
              )
            });
            })(),
            session && (contextHandoff || usageSummary.cwPct != null || usageSummary.totalTokens > 0) && h(UI.Popover, {
              open: ctxOpen,
              onOpenChange: next => { setCtxOpen(next); if (next) { setSpeedOpen(false); setPermOpen(false); } },
              anchored: 'trigger',
              contentClassName: 'asub-tel-popover-card',
              ariaLabel: t('上下文窗口'),
              trigger: h('button', {
                type: 'button',
                className: 'asub-metric-btn no-focus-ring',
                'aria-expanded': ctxOpen,
                'aria-label': t`上下文窗口 · ${ctxCapText}`,
                title: ctxCapText
              },
                h(Widgets.SubagentContextRing, { pct: usageSummary.cwPct, warningPct: usageSummary.warningPct, color: contextColor(usageSummary.warningPct), size: 14, showLabel: false, muted: true }),
                h('span', null, usageSummary.cwPct != null ? fmtPct(usageSummary.cwPct) : fmtCompactNum(usageSummary.totalTokens))
              ),
              content: ctxPopBody
            }),
            session && (usageSummary.effectiveTps > 0 || usageSummary.totalMs > 0) && h(UI.Popover, {
              open: speedOpen,
              onOpenChange: next => { setSpeedOpen(next); if (next) { setCtxOpen(false); setPermOpen(false); } },
              anchored: 'trigger',
              contentClassName: 'asub-tel-popover-card asub-speed-card',
              ariaLabel: t('性能统计'),
              trigger: h('button', {
                type: 'button',
                className: 'asub-metric-btn asub-metric-speed no-focus-ring',
                'aria-label': usageSummary.effectiveTps > 0 ? t`性能统计 · ${usageSummary.effectiveTps.toFixed(1)} tok/s` : t('性能统计'),
                'aria-expanded': speedOpen
              },
                h(Widgets.SubagentSpeedDial, { tps: usageSummary.effectiveTps, size: 14 }),
                h('span', null, usageSummary.effectiveTps > 0 ? `${usageSummary.effectiveTps.toFixed(1)} tok/s` : t('统计'))
              ),
              content: speedPopBody
            })
          ),
          h('div', { className: 'asub-composer-actions' },
            showWakeParent && h('button', {
              type: 'button',
              className: 'asub-wake-parent no-focus-ring',
              'data-testid': 'agysub-wake-parent-toggle',
              'aria-pressed': effectiveWakeParent,
              'aria-label': effectiveWakeParent ? t('完成后唤醒主对话：已开启') : t('完成后唤醒主对话：已关闭'),
              disabled: sending,
              ...hoverTipEvents,
              onClick: toggleWakeParent
            }, lineIcon(h, effectiveWakeParent ? 'bell' : 'bellOff', 15), renderHoverTip(h, effectiveWakeParent ? t('完成后唤醒主对话：已开启（点击关闭）') : t('完成后唤醒主对话：已关闭（点击开启）'))),
            isRunning && !adapter?.readOnly && h('button', {
              type: 'button',
              className: 'asub-stop-btn no-focus-ring',
              'data-testid': 'agysub-composer-stop',
              'data-armed': stopArmed ? 'true' : undefined,
              'data-aborting': aborting ? 'true' : undefined,
              disabled: aborting || !latestRunId,
              'aria-label': aborting ? t('正在中止当前运行') : stopArmed ? t('确认停止') : t('停止当前运行'),
              'aria-busy': aborting ? 'true' : undefined,
              ...hoverTipEvents,
              onClick: () => { void handleAbort(); }
            },
              aborting
                ? [
                    h(UI.Icon, { key: 'ico', name: 'progress_activity', size: 13, className: 'asub-spin' }),
                    h('span', { key: 'txt', className: 'asub-stop-label' }, t('中止中'))
                  ]
                : stopArmed
                  ? [
                      h(UI.Icon, { key: 'ico', name: 'stop_circle', size: 12 }),
                      h('span', { key: 'txt', className: 'asub-stop-label' }, t('确认停止'))
                    ]
                  : h(UI.Icon, { name: 'stop_circle', size: 15 }),
              !stopArmed && !aborting && renderHoverTip(h, t('停止当前运行'))
            ),
            h('button', {
              type: 'button',
              className: 'asub-send-btn no-focus-ring',
              'data-testid': 'agysub-composer-send',
              disabled: !session || sending || Boolean(composerDisabledReason) || (isRunning && !route?.fresh && !canEnqueueFollowUp && Boolean(localQueue)) || (!draft.trim() && quotes.length === 0),
              'aria-label': composerDisabledReason || (route?.cleanRetry ? route.hint : route?.fresh ? t('带摘要新开会话') : isRunning ? t('加入追问队列') : t('发送追问')),
              ...hoverTipEvents,
              onClick: () => { void sendPrompt(); }
            }, h(UI.Icon, { name: 'arrow_upward', size: 15 }), renderHoverTip(h, composerDisabledReason || (route?.cleanRetry ? route.hint : route?.fresh ? t('带摘要新开会话') : isRunning ? t('加入追问队列') : t('发送追问'))))
          )
        )
      )
    );
  }

  return { preparePopovers, getTurnPermission, renderComposer };
}
