import { createBlockerQuestionCard } from './blocker-question-card.mjs';
import { renderContextHandoff } from './context-handoff.mjs';
import { createQuotaReminder } from './quota-reminder.mjs';
import {
  BACKEND_LABEL, PERMISSION_OPTIONS, permissionBadge, minPermission, evaluateTurnPermissionOption,
  computeCacheDiagnostics, fmtCompactNum, fmtPct, contextColor, speedColor
} from '../shared.mjs';

export function queueItemState(item, index) {
  const code = item.error?.code;
  const paused = code === 'stopped-by-user';
  const unknown = code === 'delivery-unknown';
  const failed = Boolean(item.error || (!item.itemId && (item.status === 'failed' || item.dispatchError)));
  const label = paused ? '已暂停' : code === 'paused_quota' ? '暂停' : unknown ? '待核实' : failed ? '失败'
    : item.dispatching ? '发送中' : item.mode === 'steer' ? '切入' : String(index + 1);
  return { label, failed, paused, unknown, retryLabel: paused ? '继续' : '重试' };
}

export function createWorkspaceComposer({ UI, Widgets, store, adapter, LiveElapsed, renderError }) {
  const { R, h } = UI;
  const BlockerQuestionCard = createBlockerQuestionCard(UI);
  const QuotaReminder = createQuotaReminder({ UI, store });

  function preparePopovers({ view, runs, usageSummary, ttlTick, speedOpen, contextHandoff }) {
    const { session, isRunning } = view;
    const permModeTag = session?.backend === 'agy' ? '启动时锁定' : '逐轮可调';
    const permFooterCaption = session?.backend === 'agy'
      ? 'Antigravity CLI 权限在启动时锁定；如需变更请新建会话'
      : session?.backend === 'gemini-desktop'
        ? 'Gemini Desktop 支持逐轮调整权限等级'
        : '支持在当前会话逐轮切换权限（受全局/平台上限约束）；跨只读切换时本轮可能重建缓存';

    // Context Popover Body (G-U4: Prompt Cache diagnostics)
    void ttlTick;
    const cacheDiag = computeCacheDiagnostics(runs, {
      now: Date.now(),
      isRunning,
      compactSource: usageSummary.compactSource
    });
    const ctxCapText = usageSummary.cwPct != null
      ? `${fmtCompactNum(usageSummary.cwUsed)} / ${fmtCompactNum(usageSummary.effMax)} (${fmtPct(usageSummary.cwPct)})`
      : `${fmtCompactNum(usageSummary.totalTokens)} tok`;
    const latestCacheStr = cacheDiag.latestPct != null ? fmtPct(cacheDiag.latestPct) : '-';
    const cumCacheStr = cacheDiag.cumulativePct != null
      ? fmtPct(cacheDiag.cumulativePct)
      : (usageSummary.cachePct != null ? fmtPct(usageSummary.cachePct) : '-');
    const ctxPopBody = h('div', { className: 'asub-tel-pop' },
      h('div', { className: 'asub-tel-head' },
        h('div', { className: 'asub-tel-head-row' },
          h('span', { className: 'asub-tel-title' }, usageSummary.cwPct != null ? '上下文窗口' : '上下文与缓存'),
          h('span', { className: 'asub-tel-big', style: usageSummary.cwPct != null ? { color: contextColor(usageSummary.cwPct) } : undefined },
            usageSummary.cwPct != null ? fmtPct(usageSummary.cwPct) : fmtCompactNum(usageSummary.totalTokens),
            h('small', null, usageSummary.cwPct != null ? `${fmtCompactNum(usageSummary.cwUsed)} / ${fmtCompactNum(usageSummary.effMax)}` : 'tok')
          )
        ),
        usageSummary.cwPct != null && h('div', { className: 'asub-tel-bar' },
          h('span', { style: { width: `${Math.min(100, Math.max(1.5, usageSummary.cwPct))}%`, background: contextColor(usageSummary.cwPct) } })
        )
      ),
      usageSummary.cwCompact > 0 && usageSummary.cwMax > 0 && usageSummary.cwCompact < usageSummary.cwMax && h('div', { className: 'asub-tel-row' },
        h('span', { className: 'asub-tel-label', title: '自动压缩阈值 / 物理窗口' }, '压缩阈值 / 窗口'),
        h('span', { className: 'asub-tel-val' }, `${fmtCompactNum(usageSummary.cwCompact)} / ${fmtCompactNum(usageSummary.cwMax)}`)
      ),
      h('div', { className: 'asub-tel-row' },
        h('span', { className: 'asub-tel-label' }, '窗口来源'),
        h('span', { className: 'asub-tel-val', 'data-testid': 'agysub-window-source' }, cacheDiag.windowSourceLabel)
      ),
      h('div', { className: 'asub-tel-row' },
        h('span', { className: 'asub-tel-label' }, '缓存命中（近轮 / 累计）'),
        h('span', { className: 'asub-tel-val', 'data-testid': 'agysub-cache-hit-pair' }, `${latestCacheStr} / ${cumCacheStr}`)
      ),
      cacheDiag.dropHint && h('div', { className: 'asub-tel-hint', 'data-tone': 'warn', 'data-testid': 'agysub-cache-drop-hint' }, cacheDiag.dropHint),
      cacheDiag.ttlLabel && h('div', { className: 'asub-tel-row' },
        h('span', { className: 'asub-tel-label' }, '缓存 TTL 估算剩余'),
        h('span', {
          className: 'asub-tel-val',
          'data-testid': 'agysub-cache-ttl',
          'data-tone': cacheDiag.ttlStatus === 'expired' ? 'warn' : undefined
        }, cacheDiag.ttlLabel)
      ),
      h('div', { className: 'asub-tel-row' }, h('span', { className: 'asub-tel-label' }, '新输入 Token'), h('span', { className: 'asub-tel-val' }, fmtCompactNum(usageSummary.inputTokens))),
      usageSummary.cacheCreate > 0 && h('div', { className: 'asub-tel-row' }, h('span', { className: 'asub-tel-label' }, '缓存写入'), h('span', { className: 'asub-tel-val' }, fmtCompactNum(usageSummary.cacheCreate))),
      h('div', { className: 'asub-tel-row' }, h('span', { className: 'asub-tel-label' }, '缓存读取'), h('span', { className: 'asub-tel-val' }, `${fmtCompactNum(usageSummary.cacheRead)}${usageSummary.cachePct != null ? ` (${fmtPct(usageSummary.cachePct)})` : ''}`)),
      h('div', { className: 'asub-tel-row' }, h('span', { className: 'asub-tel-label' }, '输出 Token'), h('span', { className: 'asub-tel-val' }, fmtCompactNum(usageSummary.outputTokens))),
      usageSummary.costUsd > 0 && h('div', { className: 'asub-tel-row' }, h('span', { className: 'asub-tel-label' }, '估算费用'), h('span', { className: 'asub-tel-val' }, `$${usageSummary.costUsd.toFixed(4)}`)),
      contextHandoff && h(UI.Button, {
        variant: 'ghost', size: 'sm', 'data-testid': 'agysub-ctx-handoff-btn',
        disabled: view.sending || contextHandoff.loading || Boolean(contextHandoff.draft), onClick: contextHandoff.open
      }, '生成交接草稿（新开会话）')
    );

    // Speed Popover Body
    const speedPopBody = h('div', { className: 'asub-tel-pop' },
      h('div', { className: 'asub-tel-head' },
        h('div', { className: 'asub-tel-head-row' },
          h('span', { className: 'asub-tel-title' }, usageSummary.latestTps > 0 ? '生成速度' : '平均输出速率'),
          h('span', { className: 'asub-tel-big', style: { color: speedColor(usageSummary.effectiveTps) } },
            usageSummary.effectiveTps > 0 ? usageSummary.effectiveTps.toFixed(1) : '-',
            usageSummary.effectiveTps > 0 && h('small', null, 'tok/s')
          )
        )
      ),
      h('div', { className: 'asub-tel-row' }, h('span', { className: 'asub-tel-label' }, '累计用时'), h('span', { className: 'asub-tel-val' }, h(LiveElapsed, { startedAt: usageSummary.activeRunStartedAt, baseMs: usageSummary.completedMs, running: isRunning && speedOpen }))),
      h('div', { className: 'asub-tel-row' }, h('span', { className: 'asub-tel-label' }, '总轮次'), h('span', { className: 'asub-tel-val' }, `${runs.length || session?.turnCount || 0} 轮`)),
      usageSummary.outputTokens > 0 && h('div', { className: 'asub-tel-row' }, h('span', { className: 'asub-tel-label' }, '累计输出'), h('span', { className: 'asub-tel-val' }, `${fmtCompactNum(usageSummary.outputTokens)} tok`))
    );
    return { permModeTag, permFooterCaption, ctxCapText, ctxPopBody, speedPopBody };
  }

  function getTurnPermission({ view, pendingPermBySession }) {
    const { session, latestRun, selectedId } = view;
    const savedPermission = latestRun?.permission || session?.permission || '';
    const effectivePermission = (selectedId && pendingPermBySession[selectedId]) || savedPermission;
    const permCeiling = minPermission(
      store.state.settings?.platforms?.[session?.backend]?.permissionCeiling,
      store.state.settings?.global?.permissionCeiling
    );
    const permOverridden = Boolean(effectivePermission && savedPermission && effectivePermission !== savedPermission);
    return { savedPermission, effectivePermission, permCeiling, permOverridden };
  }

  function renderComposer({
    view, scroll, quota, resumeAfterQuota, handoff, quotaRetryBusy = false, selectSession, contextHandoff, blocker, fillReply, sessionModelLabel, usageSummary,
    wakeParent: { showWakeParent, effectiveWakeParent, setWakeParentOverrideBySession },
    input: { inputRef, draft, updateDraft, quotes, updateQuotes },
    notices: { wsNotice, setWsNotice, actionError, setActionError },
    queue: {
      queueItems, daemonQueue, localQueue, queueTarget, supportsQueueUpdate, canEnqueueFollowUp, supportsSteer,
      queueEdit, setQueueEdit, cancellingQueue, saveQueueEdit, retryFollowUp, cancelFollowUp
    },
    actions: { sendPrompt, steerPrompt, handleAbort, aborting, stopArmed, latestRunId },
    permission: { savedPermission, effectivePermission, permCeiling, permOverridden },
    popovers: { permModeTag, permFooterCaption, ctxCapText, ctxPopBody, speedPopBody },
    controls: { ctxOpen, setCtxOpen, speedOpen, setSpeedOpen, permOpen, setPermOpen, setPendingPermBySession }
  }) {
    const { selectedId, session, latestRun, isDocked, isRunning, isReadOnlyNative, sending, composerDisabledReason } = view;
    const { stickToBottom, unseenCount, stickRef, setStickToBottom, setUnseenCount, scrollRef } = scroll;
    const {
      supportsClearCooldown, sessionBackendHealth, isSessionQuotaFailed, isQuotaCooldown, quotaResetLabel,
      nativeSid, sessionFp, wasBlockedBeforeStart, canResumeAfterQuota
    } = quota;

    function quotaMessage() {
      if (quota.failedResume && handoff) return '原会话恢复失败，当前账号可能无法访问原会话。请使用「跨号摘要续跑」审阅草稿后继续。';
      const name = BACKEND_LABEL[session.backend] || session.backend;
      const reset = quotaResetLabel ? `（预计 ${quotaResetLabel} 恢复）` : '';
      if (adapter?.embedded) return `${name} 已触发限额暂停${reset}，请在本机工作台切号并恢复`;
      return isSessionQuotaFailed
        ? `${name} 已触发限额暂停${reset}，等你切号或手动续跑`
        : `${name} 当前处于限额冷却中${reset}，切换账号后可解除冷却`;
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
      return h('div', { key: item.itemId || item.revision || index, className: 'asub-queue-item' },
        h('span', { className: 'asub-queue-index', 'data-error': failed && !paused },
          label),
        editing ? h('textarea', {
          rows: 2,
          className: 'asub-queue-textarea', 'data-testid': 'agysub-queue-input', autoFocus: true,
          'aria-label': '编辑排队追问', value: queueEdit.prompt, disabled, maxLength: 200000,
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
          daemonQueue ? item.text : `${failed ? '追问待重试' : '已排队追问'}：${item.text}`),
        !isReadOnlyNative && !adapter?.readOnly && !adapter?.embedded && h(R.Fragment, null,
          !editing && isRunning && supportsSteer && nativeSid && daemonQueue && !failed
            && typeof store.steerFollowUp === 'function' && action('steer', '立即切入', () => steerPrompt(item), '立即切入', Boolean(composerDisabledReason)),
          !editing && failed && !unknown && action('retry', daemonQueue ? retryLabel : '重试发送', () => daemonQueue
            ? retryFollowUp(item) : sendPrompt(item.text, { targetSessionId: selectedId, queued: item }),
            daemonQueue ? retryLabel : '重试发送', Boolean(composerDisabledReason) || (!daemonQueue && isRunning)),
          !unknown && (canEdit ? editing
            ? h(R.Fragment, null,
                action('save', '保存', saveQueueEdit),
                action('edit-cancel', '取消', () => setQueueEdit(null), '取消编辑')
              )
            : action('edit', '编辑', () => setQueueEdit({ ...queueTarget(item), prompt: item.text }))
            : action('withdraw', '撤回编辑', () => cancelFollowUp(item, true))),
          !editing && action('cancel', '×', () => cancelFollowUp(item), '取消排队追问')
        )
      );
    }

    return h('div', { className: 'asub-composer-wrap' },
      !stickToBottom && h('button', {
        type: 'button',
        className: 'asub-jump-bottom',
        'aria-label': unseenCount > 0 ? `查看 ${unseenCount} 条新动态并回到底部` : '回到底部',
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
              `${unseenCount} 条新动态`,
              h(UI.Icon, { name: 'arrow_downward', size: 13 })
            )
          : '回到底部 ↓'
      ),
      isReadOnlyNative
        ? h('div', {
            className: 'asub-readonly-bar',
            'data-testid': 'agysub-ws-readonly-bar',
            role: 'status'
          },
            h('span', { className: 'asub-readonly-text' }, '宿主内置子智能体 · 只读观测'),
            session.nativeHost === 'antigravity' && typeof adapter?.openNativeSubagent === 'function' && h('button', {
              type: 'button',
              className: 'asub-readonly-open-btn',
              'data-testid': 'agysub-ws-open-native',
              onClick: () => { adapter.openNativeSubagent(session.nativeId, { allowMainNav: true }); }
            }, '跳转原生页面')
          )
        : h('div', { className: 'asub-composer' },
        blocker && h(BlockerQuestionCard, {
          key: JSON.stringify([selectedId, latestRunId, blocker.questionId]),
          blocker, sending, sendPrompt, fill: fillReply
        }),
        wsNotice && h('div', { className: 'asub-alert', 'data-tone': 'ok', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '6px 10px' } },
          h('span', null, wsNotice),
          h('button', { type: 'button', className: 'asub-aux-tab-close', 'aria-label': '关闭提示', onClick: () => setWsNotice('') }, h(UI.Icon, { name: 'close', size: 12 }))
        ),
        renderError(actionError, '', null, false, () => setActionError(null)),
        actionError?.conflict?.sessionId && typeof selectSession === 'function' && h('div', { className: 'asub-conflict-jump' },
          h(UI.Button, {
            variant: 'ghost', size: 'sm', 'data-testid': 'agysub-conflict-jump',
            onClick: () => {
              const sid = actionError.conflict.sessionId;
              setActionError(null);
              selectSession(sid);
            }
          }, `前往冲突会话${actionError.conflict.title ? `（${actionError.conflict.title}）` : ''}`)
        ),
        (() => {
          const queueErr = queueItems.find(item => item.error && item.error.code !== 'stopped-by-user')?.error;
          return queueErr && queueErr !== actionError ? renderError(queueErr) : null;
        })(),
        isQuotaCooldown && !adapter?.readOnly && (quota.isCompletedHistory
          ? h('div', {
              className: 'asub-quota-subtle',
              'data-testid': 'agysub-quota-subtle',
              role: 'status'
            },
              h('span', { className: 'asub-queued-text' }, quotaMessage()),
              !adapter?.embedded && sessionBackendHealth?.state === 'cooldown' && supportsClearCooldown && h(UI.Button, {
                variant: 'ghost', size: 'sm', 'data-testid': 'agysub-quota-clear',
                disabled: sending,
                onClick: () => { void resumeAfterQuota('clear'); }
              }, '解除冷却')
            )
          : h('div', {
          className: 'asub-alert asub-queued-prompt asub-quota-banner',
          'data-tone': 'warn',
          'data-testid': 'agysub-quota-banner',
          role: 'status'
        },
          h('span', { className: 'asub-queued-text' },
            quotaMessage(),
            quota.otherPausedCount > 0 && `（同后端另有 ${quota.otherPausedCount} 个挂起会话）`),
          !adapter?.embedded && h(QuotaReminder, {
            key: selectedId, backend: session.backend, health: sessionBackendHealth, disabled: sending,
            onMessage: ({ tone, text }) => {
              if (tone === 'err') setActionError({ message: text });
              else setWsNotice(text);
            }
          }),
          handoff && !handoff.draft && h(UI.Button, {
            variant: 'ghost', size: 'sm', 'data-testid': 'agysub-quota-handoff',
            disabled: sending || quotaRetryBusy || Boolean(composerDisabledReason), onClick: handoff.open
          }, '跨号摘要续跑'),
          !quota.failedResume && !handoff?.draft && !adapter?.embedded && isSessionQuotaFailed && h(UI.Button, {
            variant: 'ghost', size: 'sm', 'data-testid': 'agysub-quota-resume',
            disabled: sending || quotaRetryBusy || Boolean(composerDisabledReason),
            title: canResumeAfterQuota
              ? (wasBlockedBeforeStart ? '解除该后端限额冷却并重发该轮原始指令' : '解除该后端限额冷却并立即续跑当前会话')
              : (sessionFp.forkedFrom ? '首轮分支尚未建立后端会话，将以原父会话上下文重新创建分支' : '首轮尚未建立后端会话，将以原任务与当前配置重新派发'),
            onClick: () => resumeAfterQuota()
          }, canResumeAfterQuota
            ? (wasBlockedBeforeStart ? '已切号 · 重发原指令' : '已切号 · 恢复并重试')
            : (sessionFp.forkedFrom ? '已切号 · 重新创建分支' : '已切号 · 以原任务重派')),
          !handoff?.draft && !adapter?.embedded && sessionBackendHealth?.state === 'cooldown' && supportsClearCooldown && h(UI.Button, {
            variant: 'ghost', size: 'sm', 'data-testid': 'agysub-quota-clear',
            disabled: sending,
            onClick: () => { void resumeAfterQuota('clear'); }
          }, '解除冷却')
        )),
        handoff?.draft && h('section', {
          className: 'asub-handoff', 'data-testid': 'agysub-quota-handoff-panel', 'aria-label': '跨号摘要续跑'
        },
          h('strong', null, `审阅交接草稿 · 将在 ${BACKEND_LABEL[session.backend] || session.backend} 新建会话`),
          ...handoff.draft.warnings.map((warning, i) => h('div', { key: i, className: 'asub-handoff-warning' }, warning)),
          handoff.draft.isolated && h('div', null, '将创建独立工作树，原工作树中的未提交改动留在原目录。'),
          h('textarea', {
            'data-testid': 'agysub-quota-handoff-input', 'aria-label': '交接草稿', rows: 5,
            value: handoff.draft.text, disabled: sending || quotaRetryBusy, onChange: e => handoff.edit(e.target.value)
          }),
          h('div', { className: 'asub-composer-actions' },
            h(UI.Button, {
              variant: 'default', size: 'sm', 'data-testid': 'agysub-quota-handoff-submit',
              disabled: sending || quotaRetryBusy || Boolean(composerDisabledReason) || !handoff.draft.text.trim(), onClick: handoff.submit
            }, '确认以新会话继续'),
            h(UI.Button, { variant: 'ghost', size: 'sm', disabled: sending || quotaRetryBusy, onClick: handoff.cancel }, '取消')
          )
        ),
        renderContextHandoff(UI, contextHandoff, usageSummary.cwPct, sending),
        queueItems.length > 0 && h('div', { className: 'asub-queue-list', 'aria-label': '排队追问' },
          ...queueItems.map(renderQueueItem)
        ),
        quotes.length > 0 && h('div', { className: 'asub-quote-chips' },
          ...quotes.map(q => h('div', { key: q.id, className: 'asub-quote-chip', title: q.text },
            h('span', { className: 'asub-quote-chip-txt' }, `“ ${q.text.replace(/\s+/g, ' ')}`),
            h('button', {
              type: 'button',
              className: 'asub-aux-tab-close',
              'aria-label': '移除引用',
              onClick: () => updateQuotes(prev => prev.filter(x => x.id !== q.id))
            }, h(UI.Icon, { name: 'close', size: 12 }))
          ))
        ),
        (() => {
          const canSteerNow = Boolean(isRunning && canEnqueueFollowUp && supportsSteer && typeof store.steerFollowUp === 'function' && nativeSid);
          return h('textarea', {
          ref: inputRef,
          className: 'asub-input no-focus-ring',
          rows: 1,
          value: draft,
          disabled: !session || Boolean(composerDisabledReason),
          readOnly: sending,
          'aria-busy': sending ? 'true' : undefined,
          placeholder: composerDisabledReason ? undefined : isRunning ? '运行中，追问将排队…' : '继续追问…',
          title: composerDisabledReason || (isRunning
            ? (canSteerNow ? 'Enter 排队追问 · ⌘Enter 立即切入 · Shift+Enter 换行 · ⌘. 停止' : 'Enter 排队追问 · 当前不支持立即切入 · Shift+Enter 换行 · ⌘. 停止')
            : 'Enter 发送，Shift+Enter 换行'),
          'aria-label': composerDisabledReason ? '追问输入框' : isRunning
            ? (canSteerNow ? '追问（Enter 排队，⌘Enter 立即切入，Shift+Enter 换行，⌘. 停止）' : '追问（Enter 排队，当前不支持立即切入，Shift+Enter 换行，⌘. 停止）')
            : '继续追问（Enter 发送，Shift+Enter 换行）',
          onChange: e => {
            updateDraft(e.target.value);
            if (actionError) setActionError(null);
            const el = e.target;
            el.style.height = 'auto';
            el.style.height = `${Math.min(160, el.scrollHeight)}px`;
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
                if (isRunning) setWsNotice('当前会话不支持立即切入，已加入追问队列。');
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
        h('div', { className: 'asub-composer-bar' },
          h('div', { className: 'asub-composer-meta' },
            showWakeParent && h('button', {
              type: 'button', className: 'asub-perm-btn asub-wake-parent',
              'data-testid': 'agysub-wake-parent-toggle', 'aria-pressed': effectiveWakeParent,
              disabled: sending,
              title: '本次追问完成后唤醒所属主对话',
              onClick: () => setWakeParentOverrideBySession(prev => ({ ...prev, [selectedId]: !effectiveWakeParent }))
            }, effectiveWakeParent ? '唤醒主对话 · 开' : '唤醒主对话 · 关'),
            !isDocked && session && (Widgets.BackendChip
              ? h(Widgets.BackendChip, { backend: session.backend, compact: true })
              : h('span', { className: 'asub-backend-chip', 'data-backend': session.backend, 'data-compact': 'true' }, BACKEND_LABEL[session.backend] || session.backend)),
            !isDocked && sessionModelLabel && h('span', { className: 'asub-model-pill', 'data-backend': session?.backend, title: sessionModelLabel }, h('span', { className: 'asub-model-pill-txt' }, sessionModelLabel)),
            !isDocked && session && (effectivePermission || usageSummary.cwPct != null || usageSummary.totalTokens > 0 || usageSummary.effectiveTps > 0 || usageSummary.totalMs > 0)
              && h('span', { className: 'asub-composer-meta-sep', 'aria-hidden': true }),
            effectivePermission && (() => {
              const permDisabled = Boolean(composerDisabledReason || adapter?.readOnly || sending);
              return h(UI.Popover, {
              open: permOpen && !permDisabled,
              onOpenChange: next => { if (next && permDisabled) return; setPermOpen(next); if (next) { setCtxOpen(false); setSpeedOpen(false); } },
              anchored: 'container',
              contentClassName: 'asub-perm-popover-card',
              ariaLabel: '会话权限',
              trigger: h('button', {
                type: 'button',
                className: 'asub-perm-btn no-focus-ring',
                'data-testid': 'agysub-perm-trigger',
                'data-overridden': permOverridden ? 'true' : undefined,
                'aria-expanded': permOpen && !permDisabled,
                disabled: permDisabled,
                title: permDisabled ? (composerDisabledReason || '当前不可切换权限') : permOverridden ? `下轮将切换为：${permissionBadge(effectivePermission)}` : '当前会话权限等级'
              },
                h(UI.Icon, { name: PERMISSION_OPTIONS.find(o => o.value === effectivePermission)?.icon || 'shield', size: 13 }),
                permissionBadge(effectivePermission),
                permOverridden && h('span', { className: 'asub-perm-override-dot', 'aria-hidden': true })
              ),
              content: h('div', { className: 'asub-perm-pop' },
                h('div', { className: 'asub-perm-head' },
                  h('span', { className: 'asub-perm-head-title' }, '会话权限'),
                  h('span', { className: 'asub-perm-head-tag' }, permModeTag)
                ),
                ...PERMISSION_OPTIONS.map(opt => {
                  const check = evaluateTurnPermissionOption({
                    backend: session?.backend,
                    savedPermission,
                    nextPermission: opt.value,
                    ceiling: permCeiling,
                    running: isRunning
                  });
                  const active = opt.value === effectivePermission;
                  const cleanSub = opt.value === 'workspace-write'
                    ? opt.subtitle.replace(/（Codex 不支持）$/, '')
                    : opt.subtitle;
                  const showInlineReason = !check.allowed && Boolean(check.message)
                    && check.code !== 'permission-transition-requires-new-session';
                  const showInlineHint = check.allowed && Boolean(check.hint) && opt.value !== savedPermission;
                  const compactReason = check.code === 'permission-unsupported'
                    ? `${BACKEND_LABEL[session?.backend] || session?.backend || '当前后端'} 不支持此权限模式`
                    : check.message;
                  return h('button', {
                    key: opt.value,
                    type: 'button',
                    className: 'asub-perm-item',
                    'data-testid': `agysub-perm-opt-${opt.value}`,
                    'data-disabled': !check.allowed ? 'true' : undefined,
                    'aria-current': active ? 'true' : undefined,
                    disabled: !check.allowed,
                    title: check.allowed ? (check.hint ? `${cleanSub}（${check.hint}）` : cleanSub) : check.message,
                    onClick: () => {
                      if (!check.allowed || !selectedId) return;
                      setPendingPermBySession(prev => {
                        const next = { ...prev };
                        if (opt.value === savedPermission) delete next[selectedId];
                        else next[selectedId] = opt.value;
                        return next;
                      });
                      setPermOpen(false);
                    }
                  },
                    h('span', { className: 'asub-perm-ico' }, h(UI.Icon, { name: opt.icon, size: 13 })),
                    h('div', { style: { flex: 1, minWidth: 0 } },
                      h('div', { className: 'asub-perm-title' }, opt.title),
                      h('div', { className: 'asub-perm-sub' }, cleanSub),
                      showInlineReason && h('div', { className: 'asub-perm-reason' }, compactReason),
                      showInlineHint && h('div', { className: 'asub-perm-reason' }, check.hint)
                    ),
                    active && h(UI.Icon, { name: 'check', size: 13, style: { color: 'var(--primary)', marginTop: 2 } })
                  );
                }),
                h('div', { className: 'asub-perm-caption' }, permFooterCaption)
              )
            });
            })(),
            session && (contextHandoff || usageSummary.cwPct != null || usageSummary.totalTokens > 0) && h(UI.Popover, {
              open: ctxOpen,
              onOpenChange: next => { setCtxOpen(next); if (next) { setSpeedOpen(false); setPermOpen(false); } },
              anchored: 'container',
              contentClassName: 'asub-tel-popover-card',
              ariaLabel: '上下文窗口',
              trigger: h('button', {
                type: 'button',
                className: 'asub-metric-btn no-focus-ring',
                'aria-expanded': ctxOpen,
                title: ctxCapText
              },
                h(Widgets.SubagentContextRing, { pct: usageSummary.cwPct ?? 0, size: 14, showLabel: false, muted: true }),
                h('span', null, usageSummary.cwPct != null ? fmtPct(usageSummary.cwPct) : fmtCompactNum(usageSummary.totalTokens))
              ),
              content: ctxPopBody
            }),
            session && (usageSummary.effectiveTps > 0 || usageSummary.totalMs > 0) && h(UI.Popover, {
              open: speedOpen,
              onOpenChange: next => { setSpeedOpen(next); if (next) { setCtxOpen(false); setPermOpen(false); } },
              anchored: 'container',
              contentClassName: 'asub-tel-popover-card',
              ariaLabel: '性能统计',
              trigger: h('button', {
                type: 'button',
                className: 'asub-metric-btn asub-metric-speed no-focus-ring',
                'aria-expanded': speedOpen
              },
                h(Widgets.SubagentSpeedDial, { tps: usageSummary.effectiveTps, size: 14 }),
                h('span', null, usageSummary.effectiveTps > 0 ? `${usageSummary.effectiveTps.toFixed(1)} tok/s` : '统计')
              ),
              content: speedPopBody
            })
          ),
          h('div', { className: 'asub-composer-actions' },
            isRunning && !adapter?.readOnly && h('button', {
              type: 'button',
              className: 'asub-stop-btn no-focus-ring',
              'data-testid': 'agysub-composer-stop',
              'data-armed': stopArmed ? 'true' : undefined,
              'data-aborting': aborting ? 'true' : undefined,
              disabled: aborting || !latestRunId,
              title: aborting ? '正在中止当前运行…' : stopArmed ? '再次点击确认停止' : '停止当前运行',
              'aria-label': aborting ? '正在中止当前运行' : stopArmed ? '确认停止' : '停止当前运行',
              'aria-busy': aborting ? 'true' : undefined,
              onClick: () => { void handleAbort(); }
            },
              aborting
                ? [
                    h(UI.Icon, { key: 'ico', name: 'progress_activity', size: 13, className: 'asub-spin' }),
                    h('span', { key: 'txt', className: 'asub-stop-label' }, '中止中')
                  ]
                : stopArmed
                  ? [
                      h(UI.Icon, { key: 'ico', name: 'stop_circle', size: 12 }),
                      h('span', { key: 'txt', className: 'asub-stop-label' }, '确认停止')
                    ]
                  : h(UI.Icon, { name: 'stop_circle', size: 15 })
            ),
            h('button', {
              type: 'button',
              className: 'asub-send-btn no-focus-ring',
              'data-testid': 'agysub-composer-send',
              disabled: !session || sending || Boolean(composerDisabledReason) || (isRunning && !canEnqueueFollowUp && Boolean(localQueue)) || (!draft.trim() && quotes.length === 0),
              title: composerDisabledReason || (isRunning ? '加入追问队列' : '发送追问'),
              'aria-label': composerDisabledReason || (isRunning ? '加入追问队列' : '发送追问'),
              onClick: () => { void sendPrompt(); }
            }, h(UI.Icon, { name: 'arrow_upward', size: 15 }))
          )
        )
      )
    );
  }

  return { preparePopovers, getTurnPermission, renderComposer };
}
