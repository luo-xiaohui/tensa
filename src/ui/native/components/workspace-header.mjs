import { t } from '../../../i18n/ui.mjs';
import {
  BACKEND_FULL_LABEL, BACKEND_LABEL, STATUS_META, fmtCompactNum, fmtPct, getEffectiveStatus, isRunningStatus, statusTone
} from '../shared.mjs';
import { buildRunDiagnostics, CONFIRM_WINDOW_MS, describeSessionOrigin } from './workspace-helpers.mjs';
import { ownedWorktreeState } from './worktree-inspector.mjs';
import { renderStatusMark } from '../../shared/status-mark.mjs';
import { hoverTipEvents, renderHoverTip } from '../../shared/hover-tip.mjs';

export function useDockedMenu(R, { moreOpen, setMoreOpen, setMoreArchiveArmed, moreBtnRef, moreRef }) {
  R.useEffect(() => {
    if (!moreOpen) {
      setMoreArchiveArmed(false);
      return undefined;
    }
    const onKey = e => {
      if (e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        setMoreOpen(false);
        moreBtnRef.current?.focus?.();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
        const root = moreRef.current;
        if (!root || typeof root.querySelectorAll !== 'function') return;
        const items = Array.from(root.querySelectorAll('[role="menuitem"]:not([disabled])'));
        if (!items.length) return;
        e.preventDefault();
        const curIdx = items.indexOf(document.activeElement);
        let nextIdx = 0;
        if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = items.length - 1;
        else if (e.key === 'ArrowDown') nextIdx = curIdx >= 0 ? (curIdx + 1) % items.length : 0;
        else if (e.key === 'ArrowUp') nextIdx = curIdx >= 0 ? (curIdx - 1 + items.length) % items.length : items.length - 1;
        items[nextIdx]?.focus?.();
      }
    };
    const onDown = e => {
      const root = moreRef.current;
      if (root && !root.contains(e.target)) setMoreOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [moreOpen]);
}

export function createWorkspaceHeader({ UI, Widgets, store, adapter, LiveElapsed }) {
  const { R, h } = UI;

  function getSessionLabels({ session, summaryRow, effectiveStatus }) {
    const headOrigin = session ? describeSessionOrigin({ hostKind: summaryRow?.hostKind || session.hostKind, backend: session.backend }) : null;
    const titleText = session?.title || session?.role || (session ? `${BACKEND_LABEL[session.backend] || session.backend}` : t('Tensa 工作台'));
    const stMeta = STATUS_META[effectiveStatus]
      ? { ...STATUS_META[effectiveStatus], label: t.group('status', STATUS_META[effectiveStatus].label) }
      : { label: effectiveStatus };
    return { headOrigin, titleText, stMeta };
  }

  function prepareHeader({
    panel,
    view, scroll, effectiveStatus, resumeCwd, usageSummary, copyText, copiedKey,
    labels: { headOrigin, titleText, stMeta },
    nativeTab, onClose, onToggleFullscreen, onSelectionChange, selectSession, loadDetailSafe,
    menu: { moreRef, moreBtnRef, moreOpen, setMoreOpen, moreArchiveArmed, setMoreArchiveArmed, dockedSwitchSessions },
    worktree: { hasWorktree, wtView, setWtView, wtStatus, wtOwner, wtLanding, renderWorktreeButton },
    diagnostics: { diagOpen, setDiagOpen, diagTick },
    fork: { forkDisabledReason, forkArmed, handleFork },
    archive: { archived, archiving, archiveArmed, archiveKey, isCancelUnconfirmed, setArmedAction, handleArchiveToggle }
  }) {
    const { session, latestRun, selectedId, isDocked, isReadOnlyNative, isRunning, sending } = view;
    const { stickRef, setStickToBottom, setUnseenCount } = scroll;

    const cleanupLabel = archiving ? (archived ? t('恢复会话中…') : t('归档中…'))
      : archived ? t('恢复会话') : archiveArmed ? t('再次点击确认归档') : t('归档');

    const canArchive = !isRunning && (!store.hostScoped || (!isReadOnlyNative && !isCancelUnconfirmed
      && store.supportsMethod?.('sessions.archive')));
    const dockedMoreMenu = (isDocked || panel) && selectedId && h('div', { ref: moreRef, className: 'asub-more-wrap' },
      h('button', {
        ref: moreBtnRef,
        type: 'button',
        className: 'asub-more-btn no-focus-ring',
        'data-testid': 'agysub-ws-more',
        'aria-haspopup': 'menu',
        'aria-expanded': moreOpen,
        'aria-label': t('更多会话操作'),
        ...hoverTipEvents,
        onClick: () => setMoreOpen(v => !v)
      }, UI.NativeIcon ? h(UI.Icon, { name: 'more_horiz', size: 15 }) : h('span', { className: 'asub-more-dots', 'aria-hidden': true }, '⋯'), renderHoverTip(h, t('更多会话操作'))),
      moreOpen && h('div', {
        className: 'asub-more-menu',
        role: 'menu',
        'data-testid': 'agysub-ws-more-menu',
        'aria-label': t('会话更多操作')
      },
        hasWorktree && h('button', {
          type: 'button',
          role: 'menuitem',
          className: 'asub-more-item',
          'data-testid': 'agysub-ws-more-worktree',
          onClick: () => {
            setWtView(v => !v);
            setMoreOpen(false);
          }
        },
          h('span', { className: 'asub-more-item-label' }, wtView ? t('返回对话流') : wtOwner ? t('看改动') : t('审阅独立工作区')),
          h('span', { className: 'asub-more-item-sub' }, session?.readonlyReview
            ? (isRunning ? t('只读复核中') : t('只读复核完成，可清理临时副本'))
            : wtOwner
            ? ownedWorktreeState({ owner: wtOwner, status: wtStatus, landing: wtLanding, files: session?.worktreeReview?.files,
              current: Boolean(wtLanding), running: isRunning }).label
            : wtStatus === 'active' ? t('待审阅') : wtStatus === 'applied' ? t('已应用') : wtStatus === 'merged' ? t('已合并') : wtStatus)
        ),
        h('button', {
          type: 'button',
          role: 'menuitem',
          className: 'asub-more-item',
          'data-testid': 'agysub-ws-more-diagnostics',
          onClick: () => {
            setDiagOpen(v => !v);
            setMoreOpen(false);
          }
        }, h('span', { className: 'asub-more-item-label' }, diagOpen ? t('收起运行诊断') : t('运行诊断'))),
        !isReadOnlyNative && h('button', {
          type: 'button',
          role: 'menuitem',
          className: 'asub-more-item',
          'data-testid': 'agysub-ws-more-fork',
          disabled: sending || Boolean(forkDisabledReason),
          title: forkDisabledReason || t('复制当前上下文开一个新会话，原会话不受影响'),
          onClick: async () => {
            setMoreOpen(false);
            await handleFork();
          }
        },
          h('span', { className: 'asub-more-item-label' }, forkArmed ? t('再次点击确认分叉') : t('分叉')),
          forkDisabledReason && h('span', { className: 'asub-more-item-sub' }, forkDisabledReason)
        ),
        canArchive && h('button', {
          type: 'button',
          role: 'menuitem',
          className: 'asub-more-item asub-confirm-action',
          'data-testid': 'agysub-ws-more-archive',
          'data-armed': moreArchiveArmed ? 'true' : undefined,
          disabled: Boolean(archiving),
          onClick: async () => {
            if (archiving) return;
            if (!moreArchiveArmed) {
              setMoreArchiveArmed(true);
              return;
            }
            setMoreArchiveArmed(false);
            setMoreOpen(false);
            await handleArchiveToggle();
          }
        },
          h('span', { className: 'asub-more-item-label' },
            archiving
              ? (archived ? t('恢复会话中…') : t('归档中…'))
              : moreArchiveArmed
                ? (archived ? t('再次点击确认恢复会话') : t('再次点击确认归档'))
                : (archived ? t('恢复会话') : t('归档'))
          )
        ),
        panel?.actions.map(({ id, label, onClick }) => h('button', {
          key: id, type: 'button', role: 'menuitem', className: 'asub-more-item', 'data-testid': `agysub-ws-more-${id}`,
          onClick: () => { setMoreOpen(false); onClick(); }
        }, h('span', { className: 'asub-more-item-label' }, label))),
        isDocked && dockedSwitchSessions.length > 0 && h(R.Fragment, null,
          h('div', { className: 'asub-more-divider', role: 'separator' }),
          h('div', { className: 'asub-more-sec-title' }, t('切换会话')),
          h('div', { className: 'asub-more-sessions' },
            ...dockedSwitchSessions.map(s => {
              const active = s.sessionId === selectedId;
              const rowRunning = isRunningStatus(getEffectiveStatus(s)) || Boolean(s.hasActiveRun);
              const rowWaitingApproval = rowRunning && s.latestStatusPhase === 'waiting_approval';
              const rowTitle = s.title || s.role || BACKEND_LABEL[s.backend] || s.sessionId;
              return h('button', {
                key: s.sessionId,
                type: 'button',
                role: 'menuitem',
                className: 'asub-more-session-item',
                'data-active': active ? 'true' : undefined,
                'aria-current': active ? 'true' : undefined,
                'data-running': rowRunning ? 'true' : undefined,
                'data-testid': `agysub-ws-more-switch-${s.sessionId}`,
                title: rowTitle,
                onClick: () => {
                  setMoreOpen(false);
                  if (!active) {
                    selectSession(s.sessionId);
                    setWtView(false);
                    stickRef.current = true;
                    setStickToBottom(true);
                    setUnseenCount(0);
                  }
                }
              },
                Widgets.BackendMark
                  ? h(Widgets.BackendMark, { backend: s.backend, size: 12, running: rowRunning })
                  : h('span', {
                      className: 'asub-backend-dot',
                      role: 'img',
                      'data-backend': s.backend,
                      'data-running': rowRunning ? 'true' : undefined,
                      'aria-label': BACKEND_FULL_LABEL[s.backend] || BACKEND_LABEL[s.backend] || s.backend
                    }),
                h('span', { className: 'asub-more-session-title' }, rowTitle),
                rowRunning && h('span', {
                  className: 'asub-more-session-status',
                  'data-tone': rowWaitingApproval ? 'warn' : 'running'
                }, rowWaitingApproval ? t('待审批') : t('运行中')),
                active && h(UI.Icon, { name: 'check', size: 13, className: 'asub-more-session-check' })
              );
            })
          )
        )
      )
    );

    // Header — docked (Aux Pane): title + status on the left, only [Worktree pill] on the right when
    // active (Antigravity's native Aux Pane header already provides a fullscreen maximize button).
    const showHeaderOrigin = Boolean(adapter?.web && session && headOrigin);
    const renderHeader = () => panel ? h('header', { className: 'asub-ws-header', 'data-testid': 'agysub-ws-header' },
      panel.lines, dockedMoreMenu
    ) : h('header', {
      className: 'asub-ws-header',
      'data-testid': 'agysub-ws-header',
      'data-has-origin': showHeaderOrigin ? 'true' : undefined
    },
      h('div', { className: 'asub-ws-head-left' },
        isDocked && !nativeTab && onClose && h(UI.Button, {
          variant: 'ghost',
          size: 'icon',
          'aria-label': t('关闭面板'),
          ...hoverTipEvents,
          onClick: onClose
        }, h(UI.Icon, { name: 'close', size: 16 }), renderHoverTip(h, t('关闭面板'))),
        session && (Widgets.BackendMark
          ? h(Widgets.BackendMark, { backend: session.backend, size: 14 })
          : h('span', {
              className: 'asub-backend-dot',
              role: 'img',
              'data-backend': session.backend,
              'aria-label': BACKEND_FULL_LABEL[session.backend] || BACKEND_LABEL[session.backend] || session.backend
            })),
        h('h2', { className: 'asub-ws-title', title: titleText }, titleText),
        isReadOnlyNative && h('span', { className: 'asub-native-badge', 'data-testid': 'agysub-ws-native-badge' }, t('内置')),
        session && h('span', { className: 'asub-pill asub-status-pill', 'data-tone': statusTone(effectiveStatus) },
          renderStatusMark(h, { status: isRunning ? 'running' : effectiveStatus, tone: statusTone(effectiveStatus) }, { decorative: true }),
          stMeta.label)
      ),
      showHeaderOrigin && h('div', { className: 'asub-ws-head-origin', 'data-testid': 'agysub-ws-head-origin' },
        h('span', { className: 'origin asub-hist-origin', title: headOrigin.label, 'aria-label': headOrigin.label },
          headOrigin.showHost && h('span', { className: 'asub-hist-host' }, headOrigin.host),
          headOrigin.showHost && h('span', { className: 'asub-hist-arrow', 'aria-hidden': true }, '→'),
          h('span', { className: 'asub-hist-exec' }, headOrigin.exec)
        )
      ),
      isDocked
        ? (dockedMoreMenu && h('div', { className: 'asub-ws-head-right' }, dockedMoreMenu))
        : h('div', { className: 'asub-ws-head-right' },
            // Group 1: session actions (Worktree / Diagnostics / Fork / Archive)
            selectedId && h('div', { className: 'asub-ws-head-group', role: 'group', 'aria-label': t('会话操作') },
              hasWorktree && renderWorktreeButton(),
              h(UI.Button, {
                variant: 'ghost',
                size: 'sm',
                'data-testid': 'agysub-ws-diagnostics-toggle',
                'aria-pressed': diagOpen,
                title: diagOpen ? t('收起运行诊断') : t('查看运行诊断'),
                onClick: () => setDiagOpen(v => !v)
              }, t('诊断')),
              !isReadOnlyNative && h(UI.Button, {
                variant: 'ghost',
                size: 'sm',
                disabled: sending || Boolean(forkDisabledReason),
                className: 'asub-confirm-action',
                'data-armed': forkArmed ? 'true' : undefined,
                title: forkDisabledReason || (forkArmed ? t('再次点击沿用上下文分叉') : t('复制当前上下文开一个新会话，原会话不受影响')),
                'aria-label': forkArmed ? t('再次点击沿用上下文分叉') : t('分叉'),
                onClick: () => { void handleFork(); }
              }, h(UI.Icon, { name: 'fork_right', size: 14 }), h('span', { className: 'asub-fork-label' },
                h('span', { className: 'is-full' }, forkArmed ? t('再次点击沿用上下文分叉') : t('分叉')),
                forkArmed && h('span', { className: 'is-short' }, t('确认分叉')))),
              canArchive && h(UI.Button, {
                variant: 'ghost',
                size: archiveArmed || archived ? 'sm' : 'icon',
                className: 'asub-confirm-action',
                'data-armed': archiveArmed ? 'true' : undefined,
                disabled: Boolean(archiving),
                title: cleanupLabel,
                'aria-label': cleanupLabel,
                onClick: () => {
                  if (archiving) return;
                  if (!archived && !archiveArmed) {
                    setArmedAction({ key: archiveKey, until: Date.now() + CONFIRM_WINDOW_MS });
                    return;
                  }
                  setArmedAction(null);
                  void handleArchiveToggle();
                }
              }, h(UI.Icon, { name: archived ? 'unarchive' : 'archive', size: 15 }), archived ? t('恢复会话') : archiveArmed && t('确认归档'))
            ),
            selectedId && onToggleFullscreen && h('span', { className: 'asub-ws-head-sep', 'aria-hidden': true }),
            // Group 2: view controls (dock back). The history toggle lives at the fixed top-left instead.
            onToggleFullscreen && h('div', { className: 'asub-ws-head-group', role: 'group', 'aria-label': t('视图') },
              h(UI.Button, {
                variant: 'ghost',
                size: 'sm',
                'data-testid': 'agysub-ws-dock',
                title: t('收回到右侧侧栏'),
                onClick: () => onToggleFullscreen(selectedId)
              }, h(UI.Icon, { name: 'close_fullscreen', size: 14 }), t('收回到侧栏'))
            )
          )
    );

    const renderSummary = () => h('div', { className: 'asub-ws-summary' },
      h('div', { className: 'asub-ws-ident' },
        ...[
          resumeCwd && h('span', { key: 'cwd', className: 'asub-chip asub-cwd-chip', title: resumeCwd }, resumeCwd.split(/[\\/]+/).filter(Boolean).at(-1) || resumeCwd),
          (() => {
            const forkedFromId = session?.forkedFromSessionId || session?.startFingerprint?.forkedFrom || '';
            if (!forkedFromId) return null;
            const parentInStore = store.state.sessions?.find?.(item => item.sessionId === forkedFromId);
            const forkedFromTitle = session?.forkedFromTitle
              || parentInStore?.title
              || parentInStore?.role
              || forkedFromId.slice(-8);
            const canJump = typeof selectSession === 'function';
            return h('button', {
              key: 'fork-lineage',
              type: 'button',
              className: 'asub-chip asub-fork-chip',
              'data-testid': 'agysub-ws-fork-lineage',
              disabled: !canJump,
              title: t`分叉自：${forkedFromTitle}（${forkedFromId}），点击跳转源会话`,
              onClick: () => {
                if (canJump) selectSession(forkedFromId);
              }
            },
              h(UI.Icon, { name: 'fork_right', size: 12 }),
              h('span', { className: 'asub-fork-chip-txt' }, t`分叉自 ${forkedFromTitle}`)
            );
          })(),
          h('button', {
            key: 'sid',
            type: 'button',
            className: 'asub-chip asub-session-id',
            title: t`复制会话 ID · ${selectedId}`,
            onClick: () => { void copyText(selectedId, `sid-${selectedId}`); }
          }, copiedKey === `sid-${selectedId}` ? t('已复制') : selectedId.slice(-8))
        ].filter(Boolean).flatMap((item, idx) => (idx > 0 ? [h('span', { key: `sep-${idx}`, className: 'asub-meta-sep', 'aria-hidden': true }, '·'), item] : [item]))
      ),
      (usageSummary.totalMs > 0 || isRunning || usageSummary.totalTokens > 0 || usageSummary.cachePct != null) && h('span', { className: 'asub-meta-metrics' },
        (usageSummary.totalMs > 0 || isRunning) && h('span', { className: 'asub-meta-metric', title: t('累计用时') }, t('用时'), h('b', { 'data-testid': 'agysub-live-elapsed' }, h(LiveElapsed, { startedAt: usageSummary.activeRunStartedAt, baseMs: usageSummary.completedMs, running: isRunning }))),
        usageSummary.totalTokens > 0 && h('span', { className: 'asub-meta-metric', title: t('累计 Token') }, h('b', null, fmtCompactNum(usageSummary.totalTokens)), 'tok'),
        usageSummary.cachePct != null && h('span', { className: 'asub-meta-metric', title: t('缓存命中率') }, t('缓存'), h('b', null, fmtPct(usageSummary.cachePct)))
      )
    );

    const renderDiagnostics = () => diagOpen && session && (() => {
      void diagTick;
      const diag = buildRunDiagnostics({
        session,
        latestRun,
        status: store.state.status,
        modelCatalog: store.state.modelCatalog,
        liveIdleMs: latestRun?.runId && typeof store.liveIdleMs === 'function' ? store.liveIdleMs(latestRun.runId) : Infinity
      });
      return h('section', {
        className: 'asub-diag-card',
        'data-testid': 'agysub-ws-diagnostics-card',
        'aria-label': t('运行诊断')
      },
        h('div', { className: 'asub-diag-head' },
          h('strong', { className: 'asub-diag-title' }, t('运行诊断')),
          h('div', { className: 'asub-diag-actions' },
            h('button', {
              type: 'button',
              className: 'asub-diag-btn',
              'data-testid': 'agysub-ws-diag-copy',
              onClick: () => { void copyText(diag.redactedText, `diag-${selectedId}`); }
            }, copiedKey === `diag-${selectedId}` ? t('已复制诊断') : t('复制脱敏诊断')),
            h('button', {
              type: 'button',
              className: 'asub-diag-close',
              'aria-label': t('关闭运行诊断'),
              onClick: () => setDiagOpen(false)
            }, h(UI.Icon, { name: 'close', size: 12 }))
          )
        ),
        h('div', { className: 'asub-diag-grid' },
          h('div', { className: 'asub-diag-item' }, h('span', { className: 'asub-diag-k' }, t('执行后端')), h('span', { className: 'asub-diag-v' }, diag.backendLabel)),
          h('div', { className: 'asub-diag-item' }, h('span', { className: 'asub-diag-k' }, t('模型与目录')), h('span', { className: 'asub-diag-v' }, `${diag.model} · ${diag.catalogSource}`)),
          h('div', { className: 'asub-diag-item' }, h('span', { className: 'asub-diag-k' }, t('当前阶段')), h('span', { className: 'asub-diag-v' }, diag.phase)),
          h('div', { className: 'asub-diag-item' }, h('span', { className: 'asub-diag-k' }, t('最近事件间隔')), h('span', { className: 'asub-diag-v' }, diag.idleLabel)),
          h('div', { className: 'asub-diag-item' }, h('span', { className: 'asub-diag-k' }, t('联网检索')), h('span', { className: 'asub-diag-v' }, diag.allowWebSearch)),
          h('div', { className: 'asub-diag-item' }, h('span', { className: 'asub-diag-k' }, t('缓存命中来源')), h('span', { className: 'asub-diag-v' }, diag.cacheProvenance)),
          h('div', { className: 'asub-diag-item' }, h('span', { className: 'asub-diag-k' }, t('并发名额状态')), h('span', { className: 'asub-diag-v', 'data-tone': diag.holdingIsolatedSlot ? 'warn' : undefined }, diag.holdingIsolatedSlot ? t('正占用并发名额（需手动清理）') : t('正常')))
        )
      );
    })();

    return { renderHeader, renderSummary, renderDiagnostics };
  }

  return { getSessionLabels, prepareHeader };
}
