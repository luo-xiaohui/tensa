/**
 * Native Antigravity Host Integration Surfaces (modeled directly on Powertools):
 * 1. `SidebarNavLink`: Dynamically measured left sidebar entry right below Powertools (or Plugins)
 *    that navigates natively to `/subagents` via TanStack Router (zero overlay!).
 * 2. `OverviewSubagents`: Native collapsible section inside Antigravity's `[data-testid="overview-panel"]`
 *    matching `概览 / 后台任务 / Skills Used` identically. Strictly scoped to the current main
 *    conversation (plus active tasks and unread results), auto-hidden when empty,
 *    with a reversible local sweep of finished rows.
 * 3. `AuxSubagentTab` & `DockedSubagentPane`: Native tab pill inside Antigravity's right Aux Pane
 *    tab strip + docked `SubagentWorkspaceView` (zero iframe, zero double header, drag sash).
 */

import {
  BACKEND_LABEL,
  computeContextPercentages, contextColor, fmtPct,
  formatModelLabel,
  getEffectiveStatus,
  isWaitingApproval
} from '../shared.mjs';
import { createLiveIdleBadge } from './live-idle-badge.mjs';
import { createIsolatedSlotsNotice } from './isolated-slots.mjs';
import { useStoreSlices } from '../rpc-store.mjs';
import {
  countRunningSessions, formatQuotaHealthPills, isCancelUnconfirmed, isInboxRunning
} from '../../shared/attention-inbox.mjs';

const COLLAPSED_LIMIT = 6;
const OVERVIEW_CLEARED_KEY = 'agysub:overview-cleared-v1';
const OVERVIEW_CLEARED_MAX_CONVS = 60;
const NON_SWEEPABLE_STATUSES = new Set(['queued', 'starting', 'running', 'cancelling', 'cancel_unconfirmed', 'archived']);
const ATTENTION_LABELS = new Map([
  ['waiting_approval', '等待审批'],
  ['approval_required', '等待审批'],
  ['input_required', '需要输入'],
  ['auth_required', '需要登录'],
  ['paused_quota', '限额暂停']
]);

function readOverviewCleared() {
  try {
    const raw = globalThis.localStorage?.getItem?.(OVERVIEW_CLEARED_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeOverviewCleared(map) {
  try {
    const entries = Object.entries(map || {}).slice(-OVERVIEW_CLEARED_MAX_CONVS);
    globalThis.localStorage?.setItem?.(OVERVIEW_CLEARED_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {}
}

function overviewPriority(s) {
  if (isWaitingApproval(s)) return 0;
  if (isInboxRunning(s)) return 1;
  if (isCancelUnconfirmed(s)) return 2;
  return 3;
}

function compareOverviewRows(a, b) {
  return overviewPriority(a) - overviewPriority(b)
    || Number(b?.updatedAt || 0) - Number(a?.updatedAt || 0);
}

function selectCollapsedOverviewRows(primaryList, limit) {
  if (primaryList.length <= limit) return primaryList;
  const urgent = [];
  const rest = [];
  for (const row of primaryList) {
    if (isWaitingApproval(row.s) || isInboxRunning(row.s) || isCancelUnconfirmed(row.s)) urgent.push(row);
    else rest.push(row);
  }
  const picked = urgent.length >= limit
    ? urgent
    : [...urgent, ...rest.slice(0, limit - urgent.length)];
  const byGroup = { conv: [], unattributed: [], other: [] };
  for (const row of picked) {
    (byGroup[row.group] || byGroup.other).push(row);
  }
  return [...byGroup.conv, ...byGroup.unattributed, ...byGroup.other];
}

export function isSweepableOverviewRow(s) {
  if (!s || s.hasActiveRun === true || isInboxRunning(s) || isWaitingApproval(s)) return false;
  const isArchivedRow = s.status === 'archived' || s.archived === true;
  if (isArchivedRow) {
    if (s.worktreeStatus !== 'cleaned') return false;
    return !(s.latestRunStatus && s.latestRunStatus !== 'archived' && NON_SWEEPABLE_STATUSES.has(s.latestRunStatus));
  }
  return !NON_SWEEPABLE_STATUSES.has(s.status)
    && !(s.latestRunStatus && NON_SWEEPABLE_STATUSES.has(s.latestRunStatus));
}

export function isSweptRow(row, entry) {
  if (!isSweepableOverviewRow(row)) return false;
  const updatedAt = Number(row.updatedAt || 0);
  if (Number.isFinite(entry?.cutoff) && entry.cutoff > 0) return updatedAt <= entry.cutoff;
  return typeof entry?.[row.sessionId] === 'number' && updatedAt <= entry[row.sessionId];
}

export function createHostSurfaces({ UI, Widgets, store, adapter, SubagentWorkspaceView, actions }) {
  const { R, h } = UI;
  const LiveIdleBadge = createLiveIdleBadge({ UI, store });
  const IsolatedSlotsNotice = createIsolatedSlotsNotice({ UI, store });

  function SidebarNavLink({ container }) {
    useStoreSlices(R, store, ['status']);
    const linkRef = R.useRef(null);
    const [metrics, setMetrics] = R.useState(null);
    const activeRuns = typeof store.state.activeRuns === 'number' && Number.isFinite(store.state.activeRuns)
      ? store.state.activeRuns
      : countRunningSessions(store.state.sessions, { includeHostNative: false });
    const isCurrent = location.pathname === '/subagents';

    (R.useLayoutEffect || R.useEffect)(() => {
      let disposed = false;
      const measure = () => {
        const link = linkRef.current;
        const anchor = container?.querySelector?.('a[href="/customizations"],a[href="/automations"]')
          || container?.querySelector?.('a[href]:not([href="/subagents"])');
        if (disposed || !link?.isConnected || !anchor?.isConnected) return;
        const linkRect = link.getBoundingClientRect();
        const anchorRect = anchor.getBoundingClientRect();
        if (linkRect.width <= 0 || anchorRect.width <= 0) return;
        const cs = getComputedStyle(anchor);
        const nativeIcon = anchor.querySelector('svg,[role="img"],i,span[class*="material"],span[class*="google-symbols"]');
        const iconRect = nativeIcon?.getBoundingClientRect();
        const hasIcon = Boolean(iconRect && iconRect.width >= 10 && iconRect.width <= 28);
        const next = {
          paddingLeft: hasIcon ? Math.max(0, iconRect.left - linkRect.left) : parseFloat(cs.paddingLeft) || 8,
          iconWidth: hasIcon ? iconRect.width : 16,
          iconSize: hasIcon && iconRect.height >= 12 && iconRect.height <= 24 ? Math.round(iconRect.height) : 16,
          gap: parseFloat(cs.columnGap) || 6,
          height: anchorRect.height,
          fontSize: cs.fontSize,
          lineHeight: cs.lineHeight
        };
        setMetrics(prev => (prev && Object.keys(next).every(k => prev[k] === next[k]) ? prev : next));
      };
      const raf = requestAnimationFrame(measure);
      const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
      if (container && ro) try { ro.observe(container); } catch {}
      window.addEventListener('resize', measure);
      return () => {
        disposed = true;
        cancelAnimationFrame(raf);
        ro?.disconnect?.();
        window.removeEventListener('resize', measure);
      };
    }, [container]);

    const linkStyle = metrics ? {
      paddingLeft: metrics.paddingLeft,
      gap: metrics.gap,
      height: metrics.height,
      fontSize: metrics.fontSize,
      lineHeight: metrics.lineHeight
    } : undefined;

    return h('a', {
      ref: linkRef,
      href: '/subagents',
      style: linkStyle,
      'data-testid': 'agysub-sidebar-trigger',
      'aria-current': isCurrent ? 'page' : undefined,
      className: `flex w-full items-center justify-start h-8 min-w-0 gap-1.5 px-2 py-1 rounded-lg text-secondary-foreground hover:bg-sidebar-muted transition-colors duration-150 ${isCurrent ? 'bg-sidebar-muted text-foreground font-medium' : ''}`,
      onClick: e => {
        if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
          e.preventDefault();
          if (location.pathname === '/subagents') {
            if (typeof actions.requestExitFullPage === 'function') actions.requestExitFullPage();
            else actions.exitFullPage();
          } else {
            actions.openFullPage();
          }
        }
      }
    },
      h('span', { className: 'inline-flex shrink-0 items-center justify-center', style: metrics ? { width: metrics.iconWidth } : undefined },
        h(UI.Icon, { name: 'subagents', size: metrics?.iconSize || 16 })
      ),
      h('span', { className: 'truncate' }, 'Tensa'),
      activeRuns > 0 && h('span', {
        className: 'asub-nav-badge',
        title: `${activeRuns} 个子智能体运行中`,
        'aria-label': `${activeRuns} 个子智能体运行中`
      },
        h('span', { className: 'asub-nav-dot', 'aria-hidden': true }),
        String(activeRuns)
      )
    );
  }

  function OverviewSubagents() {
    useStoreSlices(R, store, ['sessions', 'sessions:live', 'status']);
    const convId = adapter.currentConversationId();
    const uiKey = convId || '__root__';
    const readSavedUi = key => {
      if (!(store.state.overviewUiByConv instanceof Map)) {
        store.state.overviewUiByConv = new Map();
      }
      return store.state.overviewUiByConv.get(key) || null;
    };
    const writeSavedUi = (key, patch) => {
      if (!(store.state.overviewUiByConv instanceof Map)) {
        store.state.overviewUiByConv = new Map();
      }
      const prev = store.state.overviewUiByConv.get(key) || {
        open: true,
        expandedAll: false,
        showSwept: false,
        historyExtra: { convId: '', rows: [], cursor: '', pending: false }
      };
      const next = { ...prev, ...patch };
      store.state.overviewUiByConv.delete(key);
      store.state.overviewUiByConv.set(key, next);
      while (store.state.overviewUiByConv.size > OVERVIEW_CLEARED_MAX_CONVS) {
        store.state.overviewUiByConv.delete(store.state.overviewUiByConv.keys().next().value);
      }
      return next;
    };

    const [open, setOpenState] = R.useState(() => {
      const saved = readSavedUi(uiKey);
      return saved ? saved.open !== false : true;
    });
    const [expandedAll, setExpandedAllState] = R.useState(() => Boolean(readSavedUi(uiKey)?.expandedAll));
    const [approvalError, setApprovalError] = R.useState('');
    const [abortError, setAbortError] = R.useState('');
    const [armedAbort, setArmedAbort] = R.useState({}); // runId -> expiryMs
    const [armedRelease, setArmedRelease] = R.useState({}); // releaseKey -> expiryMs
    const [releasingKey, setReleasingKey] = R.useState('');
    const [armedBroomUntil, setArmedBroomUntil] = R.useState(0);
    const [broomBusy, setBroomBusy] = R.useState(false);
    const abortTimersRef = R.useRef(new Map());
    const releaseTimersRef = R.useRef(new Map());
    const broomTimerRef = R.useRef(null);
    const prefetchTimerRef = R.useRef(null);
    const prefetchInFlightRef = R.useRef(false);
    const [sweep, setSweepState] = R.useState(() => ({
      convId,
      dismissedMap: readOverviewCleared(),
      showSwept: Boolean(readSavedUi(uiKey)?.showSwept)
    }));
    const [historyExtra, setHistoryExtraState] = R.useState(() => {
      const hx = readSavedUi(uiKey)?.historyExtra;
      return hx && hx.convId === convId
        ? { convId: hx.convId, rows: Array.isArray(hx.rows) ? hx.rows : [], cursor: String(hx.cursor || ''), pending: false }
        : { convId: '', rows: [], cursor: '', pending: false };
    });
    const historyReqRef = R.useRef(0);
    const [quotaNow, setQuotaNow] = R.useState(Date.now);
    const prevConvRef = R.useRef(convId);

    const setOpen = next => {
      setOpenState(prev => {
        const val = typeof next === 'function' ? next(prev) : next;
        writeSavedUi(uiKey, { open: Boolean(val) });
        return val;
      });
    };
    const setExpandedAll = next => {
      setExpandedAllState(prev => {
        const val = typeof next === 'function' ? next(prev) : next;
        writeSavedUi(uiKey, { expandedAll: Boolean(val) });
        return val;
      });
    };
    const setSweep = next => {
      setSweepState(prev => {
        const val = typeof next === 'function' ? next(prev) : next;
        writeSavedUi(val.convId || '__root__', { showSwept: Boolean(val.showSwept) });
        return val;
      });
    };
    const setHistoryExtra = next => {
      setHistoryExtraState(prev => {
        const val = typeof next === 'function' ? next(prev) : next;
        writeSavedUi(val.convId || uiKey, {
          historyExtra: {
            convId: String(val.convId || ''),
            rows: Array.isArray(val.rows) ? val.rows : [],
            cursor: String(val.cursor || ''),
            pending: false
          }
        });
        return val;
      });
    };

    // On the first render after a switch the previous conversation's effect is still in force.
    const sameConv = sweep.convId === convId;
    const savedForConv = readSavedUi(uiKey);
    const dismissedMap = sameConv ? sweep.dismissedMap : readOverviewCleared();
    const effectiveOpen = sameConv ? open : (savedForConv ? savedForConv.open !== false : true);
    const effectiveExpandedAll = sameConv ? expandedAll : Boolean(savedForConv?.expandedAll);

    R.useEffect(() => {
      const timer = setInterval(() => setQuotaNow(Date.now()), 60_000);
      timer?.unref?.();
      return () => clearInterval(timer);
    }, []);

    R.useEffect(() => () => {
      for (const timer of abortTimersRef.current.values()) clearTimeout(timer);
      abortTimersRef.current.clear();
      for (const timer of releaseTimersRef.current.values()) clearTimeout(timer);
      releaseTimersRef.current.clear();
      if (broomTimerRef.current) {
        clearTimeout(broomTimerRef.current);
        broomTimerRef.current = null;
      }
      if (prefetchTimerRef.current) {
        clearTimeout(prefetchTimerRef.current);
        prefetchTimerRef.current = null;
      }
    }, []);

    R.useEffect(() => {
      if (prevConvRef.current === convId) return;
      const previousKey = prevConvRef.current || '__root__';
      prevConvRef.current = convId;
      historyReqRef.current++;
      // Switching conversations resets transient history expansion (remounting the same conv still restores it)
      writeSavedUi(previousKey, { expandedAll: false, showSwept: false });
      const saved = readSavedUi(convId || '__root__');
      setOpenState(saved ? saved.open !== false : true);
      setExpandedAllState(false);
      setApprovalError('');
      setAbortError('');
      for (const timer of abortTimersRef.current.values()) clearTimeout(timer);
      abortTimersRef.current.clear();
      setArmedAbort({});
      for (const timer of releaseTimersRef.current.values()) clearTimeout(timer);
      releaseTimersRef.current.clear();
      setArmedRelease({});
      setReleasingKey('');
      if (broomTimerRef.current) {
        clearTimeout(broomTimerRef.current);
        broomTimerRef.current = null;
      }
      if (prefetchTimerRef.current) {
        clearTimeout(prefetchTimerRef.current);
        prefetchTimerRef.current = null;
      }
      setArmedBroomUntil(0);
      setBroomBusy(false);
      writeSavedUi(convId || '__root__', { expandedAll: false, showSwept: false });
      setSweepState({ convId, dismissedMap: readOverviewCleared(), showSwept: false });
      setHistoryExtraState({ convId, rows: [], cursor: '', pending: false });
    }, [convId]);

    R.useEffect(() => {
      if (!convId || typeof adapter?.nativeSubagents !== 'function' || typeof store?.syncAntigravityNativeSubagents !== 'function') {
        return undefined;
      }
      const sync = () => {
        if (globalThis.document?.hidden) return;
        try {
          const items = adapter.nativeSubagents(convId);
          store.syncAntigravityNativeSubagents(convId, Array.isArray(items) ? items : []);
        } catch {}
      };
      sync();
      const timer = setInterval(sync, 2500);
      timer?.unref?.();
      return () => clearInterval(timer);
    }, [convId]);

    const showHostNative = store.state.settings?.global?.showHostNativeSubagents !== false;
    const isHiddenArchived = s => (s.status === 'archived' || s.archived === true) && s.worktreeStatus !== 'cleaned';
    const sessions = (store.state.sessions || []).filter(s =>
      !isHiddenArchived(s) && (showHostNative || s.origin !== 'host-native'));
    const sortRows = list => list.sort(compareOverviewRows);

    // Locally swept finished rows stay hidden from Overview until they run again or receive newer updates,
    // without archiving them in the global session history.
    const liveConvSessions = convId ? sortRows(sessions.filter(s => s.conversationId === convId)) : [];
    const unsweptConvSessions = [], sweptConvSessions = [];
    for (const s of liveConvSessions) {
      (isSweptRow(s, dismissedMap[convId]) ? sweptConvSessions : unsweptConvSessions).push(s);
    }
    const showSwept = Boolean(sameConv && sweep.showSwept);
    const extraConvRows = showSwept && historyExtra.convId === convId ? historyExtra.rows : [];
    const allConvSessions = (() => {
      if (!extraConvRows.length) return liveConvSessions;
      const merged = new Map(liveConvSessions.map(s => [s.sessionId, s]));
      for (const s of extraConvRows) {
        if (!s?.sessionId) continue;
        if (isHiddenArchived(s)) continue;
        if (!showHostNative && s.origin === 'host-native') continue;
        if (s.conversationId && s.conversationId !== convId) continue;
        if (!merged.has(s.sessionId)) merged.set(s.sessionId, s);
      }
      return sortRows([...merged.values()]);
    })();
    const convSessions = showSwept ? allConvSessions : unsweptConvSessions;

    const loadHistoryPage = (cursor = '', append = false) => {
      if (!convId || typeof store?.request !== 'function') return;
      const reqId = ++historyReqRef.current;
      setHistoryExtra(prev => ({
        convId,
        rows: append && prev.convId === convId ? prev.rows : [],
        cursor: append && prev.convId === convId ? prev.cursor : '',
        pending: true
      }));
      void Promise.resolve(store.request('sessions.list', {
        history: true, conversationId: convId, limit: 60, cursor
      })).then(res => {
        if (historyReqRef.current !== reqId) return;
        const incoming = Array.isArray(res?.sessions) ? res.sessions : [];
        const nextCursor = typeof res?.nextCursor === 'string' && res.nextCursor !== cursor ? res.nextCursor : '';
        setHistoryExtra(prev => {
          const base = append && prev.convId === convId ? prev.rows : [];
          const byIdMap = new Map(base.map(r => [r.sessionId, r]));
          for (const r of incoming) if (r?.sessionId) byIdMap.set(r.sessionId, r);
          return { convId, rows: [...byIdMap.values()], cursor: nextCursor, pending: false };
        });
      }).catch(() => {
        if (historyReqRef.current !== reqId) return;
        setHistoryExtra(prev => ({ ...prev, convId, pending: false }));
      });
    };

    R.useEffect(() => {
      if (!showSwept || !convId) return;
      if (historyExtra.convId === convId && (historyExtra.rows.length > 0 || historyExtra.pending)) return;
      loadHistoryPage('', false);
    }, [showSwept, convId]);
    const unattributedRunning = sortRows(sessions.filter(s =>
      s.origin !== 'host-native' && !s.conversationId && (!s.hostKind || s.hostKind === 'antigravity')
      && (isInboxRunning(s) || isWaitingApproval(s))));
    // Only show other conversations' subagents that are actively running or awaiting approval.
    const otherConversations = sortRows(sessions.filter(s =>
      s.origin !== 'host-native' && s.conversationId && s.conversationId !== convId
      && (isInboxRunning(s) || isWaitingApproval(s))));
    // Group-first ordering: conv -> unattributed -> other, each sorted by [waitingApproval, running, cancelUnconfirmed, updatedAt desc].
    const primaryList = [
      ...convSessions.map(s => ({ s, group: 'conv' })),
      ...unattributedRunning.map(s => ({ s, group: 'unattributed' })),
      ...otherConversations.map(s => ({ s, group: 'other' }))
    ];
    const activeCount = countRunningSessions(primaryList.map(r => r.s), { includeHostNative: showHostNative });
    // Overview broom performs a non-destructive local list sweep (does NOT archive in DB or touch worktrees),
    // so finished sessions with active/uncleaned worktrees are also sweepable here.
    const clearableSessions = unsweptConvSessions.filter(isSweepableOverviewRow);
    const clearableCount = clearableSessions.length;
    const collapsedRows = showSwept ? primaryList : selectCollapsedOverviewRows(primaryList, COLLAPSED_LIMIT);
    const overflow = showSwept ? 0 : Math.max(0, primaryList.length - collapsedRows.length);
    const visible = effectiveExpandedAll || overflow === 0 ? primaryList : collapsedRows;
    const activeAuxId = store.state.auxSelected ? store.state.auxSessionId : '';
    const isolatedSlots = Array.isArray(store.state.status?.slots?.isolated) ? store.state.status.slots.isolated : [];
    const canReleaseIsolated = Boolean(
      typeof store?.supportsMethod === 'function'
      && store.supportsMethod('slots.releaseIsolated')
      && typeof store?.releaseIsolatedSlots === 'function'
    );
    const hasUnresponsive = isolatedSlots.length > 0
      || primaryList.some(r => r.s.origin !== 'host-native' && isCancelUnconfirmed(r.s));
    const canBroomClear = clearableCount > 0 || (hasUnresponsive && canReleaseIsolated);
    const broomArmed = Boolean(hasUnresponsive && canReleaseIsolated && armedBroomUntil > Date.now());

    // Auto-hide: nothing relevant to show for this conversation -> occupy zero vertical space
    if (!approvalError && !showSwept && primaryList.length === 0 && !abortError && sweptConvSessions.length === 0 && isolatedSlots.length === 0) return null;
    const listOpen = effectiveOpen && primaryList.length > 0;
    const quotaDisplayMode = store.state.status?.quotaDisplayMode || store.state.settings?.global?.quotaDisplayMode || 'remaining';
    const pills = listOpen
      ? formatQuotaHealthPills(store.state.status?.backendHealth, quotaNow, { displayMode: quotaDisplayMode }).filter(p => !p.expired)
      : [];

    async function handleApproval(e, s, role, status) {
      e.stopPropagation();
      setApprovalError('');
      try {
        if (s.backend !== 'gemini-desktop' || !store.supportsMethod?.('attention.activateTarget')) {
          actions.openInAuxPane(s.sessionId, { role, status });
          return;
        }
        const result = await store.activateApprovalTarget(s.sessionId);
        if (result?.ok === false) throw result;
      } catch (err) {
        setApprovalError(err?.message || (err?.code === 'gemini-not-running'
          ? 'Gemini 未运行，请先手动打开。' : '未能打开审批窗口，请重试。'));
      }
    }

    const handleAbortClick = (e, runId) => {
      e.stopPropagation();
      const now = Date.now();
      const prevTimer = abortTimersRef.current.get(runId);
      if (prevTimer) {
        clearTimeout(prevTimer);
        abortTimersRef.current.delete(runId);
      }
      if (armedAbort[runId] && armedAbort[runId] > now) {
        setArmedAbort(prev => { const next = { ...prev }; delete next[runId]; return next; });
        setAbortError('');
        void Promise.resolve(store.request('runs.abort', { runId }))
          .then(res => {
            if (res?.ok === false) throw new Error(res.error || '中止子智能体失败，请重试。');
            return store.refreshSessions?.();
          })
          .catch(err => {
            setAbortError(err?.message || '中止子智能体失败，请重试。');
          });
      } else {
        setArmedAbort(prev => ({ ...prev, [runId]: now + 3500 }));
        const timer = setTimeout(() => {
          abortTimersRef.current.delete(runId);
          setArmedAbort(prev => {
            if (!prev[runId] || prev[runId] > Date.now()) return prev;
            const next = { ...prev };
            delete next[runId];
            return next;
          });
        }, 3600);
        abortTimersRef.current.set(runId, timer);
      }
    };

    const handleReleaseRowClick = (e, s) => {
      e?.stopPropagation?.();
      if (!canReleaseIsolated || releasingKey) return;
      const key = String(s.latestRunId || s.sessionId || '');
      if (!key) return;
      const now = Date.now();
      const prevTimer = releaseTimersRef.current.get(key);
      if (prevTimer) {
        clearTimeout(prevTimer);
        releaseTimersRef.current.delete(key);
      }
      if (armedRelease[key] && armedRelease[key] > now) {
        setArmedRelease(prev => { const next = { ...prev }; delete next[key]; return next; });
        setAbortError('');
        setReleasingKey(key);
        const params = s.latestRunId
          ? { runId: s.latestRunId, ...(s.sessionId ? { sessionId: s.sessionId } : {}) }
          : { sessionId: s.sessionId };
        void Promise.resolve(store.releaseIsolatedSlots(params))
          .then(res => {
            if (res?.ok === false) throw new Error(res.error || '移除未响应任务失败，请重试。');
          })
          .catch(err => {
            setAbortError(err?.message || '移除未响应任务失败，请重试。');
          })
          .finally(() => {
            setReleasingKey(prev => (prev === key ? '' : prev));
          });
      } else {
        setArmedRelease(prev => ({ ...prev, [key]: now + 3500 }));
        const timer = setTimeout(() => {
          releaseTimersRef.current.delete(key);
          setArmedRelease(prev => {
            if (!prev[key] || prev[key] > Date.now()) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
        }, 3600);
        timer?.unref?.();
        releaseTimersRef.current.set(key, timer);
      }
    };

    const sweepLocalFinished = rows => {
      if (!convId || !rows.length) return;
      const cutoff = Math.max(Date.now(), ...rows.map(s => Number(s.updatedAt || 0)));
      const next = readOverviewCleared();
      delete next[convId]; // Move to the end before trimming the oldest conversations.
      next[convId] = { cutoff };
      writeOverviewCleared(next);
      setExpandedAll(false);
      setSweep({ convId, dismissedMap: next, showSwept: false });
    };

    const handleClear = e => {
      e?.stopPropagation?.();
      if (broomBusy || !canBroomClear) return;
      if (hasUnresponsive && canReleaseIsolated) {
        const now = Date.now();
        if (broomTimerRef.current) {
          clearTimeout(broomTimerRef.current);
          broomTimerRef.current = null;
        }
        if (armedBroomUntil > now) {
          setArmedBroomUntil(0);
          setAbortError('');
          setBroomBusy(true);
          void Promise.resolve(store.releaseIsolatedSlots({ all: true }))
            .then(res => {
              if (res?.ok === false) throw new Error(res.error || '清理未响应任务失败，请重试。');
              sweepLocalFinished(liveConvSessions.filter(s => isSweepableOverviewRow(s) || isCancelUnconfirmed(s)));
            })
            .catch(err => {
              setAbortError(err?.message || '清理未响应任务失败，请重试。');
            })
            .finally(() => {
              setBroomBusy(false);
            });
          return;
        }
        setArmedBroomUntil(now + 3500);
        broomTimerRef.current = setTimeout(() => {
          broomTimerRef.current = null;
          setArmedBroomUntil(prev => (prev > Date.now() ? prev : 0));
        }, 3600);
        broomTimerRef.current?.unref?.();
        return;
      }
      sweepLocalFinished(clearableSessions);
    };

    const expanded = showSwept || effectiveExpandedAll;
    const toggleSwept = e => {
      e?.stopPropagation?.();
      if (!expanded) setOpen(true);
      setExpandedAll(!expanded);
      setSweep({ convId, dismissedMap, showSwept: !expanded && sweptConvSessions.length > 0 });
    };

    const GROUP_LABEL = { conv: '当前对话', unattributed: '未归属', other: '其他对话' };
    const rowsWithHeads = [];
    let lastGroup = 'conv';
    for (const row of visible) {
      if (row.group !== lastGroup && GROUP_LABEL[row.group]) {
        rowsWithHeads.push(h('div', { key: `head-${row.group}`, className: 'asub-ov-group-head' }, GROUP_LABEL[row.group]));
      }
      lastGroup = row.group;
      rowsWithHeads.push(renderRow(row.s));
    }

    function renderRow(s) {
      const isHostNative = s.origin === 'host-native';
      const st = s.status === 'archived' && s.worktreeStatus === 'cleaned' && s.latestRunStatus
        ? s.latestRunStatus
        : getEffectiveStatus(s);
      const cancelUnconfirmed = !isHostNative && isCancelUnconfirmed(s);
      const running = !cancelUnconfirmed && isInboxRunning(s);
      const armed = Boolean(!isHostNative && running && s.latestRunId && armedAbort[s.latestRunId] > Date.now());
      const releaseKey = String(s.latestRunId || s.sessionId || '');
      const releaseArmed = Boolean(cancelUnconfirmed && releaseKey && armedRelease[releaseKey] > Date.now());
      const title = s.title || s.role || BACKEND_LABEL[s.backend] || s.sessionId;
      const modelLabel = formatModelLabel(s.backend, s.model);
      const waitingApproval = isWaitingApproval(s);
      const needsInput = !s.archived && s.status !== 'archived'
        && (st === 'input_required' || (running && s.latestStatusPhase === 'input_required'));
      const needsAction = waitingApproval || needsInput;
      const actionLabel = s.backend === 'gemini-desktop' && store.supportsMethod?.('attention.activateTarget') ? '切到 Gemini 处理' : '查看并处理';
      const cw = s.contextWindow;
      const { cwPct, warningPct } = computeContextPercentages(cw || {});
      const attention = ATTENTION_LABELS.get(s.latestStatusPhase) || ATTENTION_LABELS.get(st);
      const rawStatusLine = String(s.latestStatusLine || '');
      const tooltipStatusLine = st === 'interrupted' && (!rawStatusLine || /^(?:正在中止|正在停止)/.test(rawStatusLine))
        ? '已停止'
        : rawStatusLine;
      const cachePct = s.cacheHitRatio != null ? `${Math.round(s.cacheHitRatio * 100)}%` : '';
      const cancelPrefetch = () => {
        if (prefetchTimerRef.current) {
          clearTimeout(prefetchTimerRef.current);
          prefetchTimerRef.current = null;
        }
      };
      const prefetchDetailNow = () => {
        cancelPrefetch();
        if (!store.state.details.has(s.sessionId) && !store.isDetailLoading?.(s.sessionId)) {
          prefetchInFlightRef.current = true;
          void Promise.resolve(store.loadSessionDetail(s.sessionId))
            .catch(() => {})
            .finally(() => { prefetchInFlightRef.current = false; });
        }
      };
      const schedulePrefetchDetail = () => {
        if (store.state.details.has(s.sessionId) || store.isDetailLoading?.(s.sessionId) || prefetchInFlightRef.current) {
          return;
        }
        cancelPrefetch();
        prefetchTimerRef.current = setTimeout(() => {
          prefetchTimerRef.current = null;
          if (!prefetchInFlightRef.current) prefetchDetailNow();
        }, 160);
        prefetchTimerRef.current?.unref?.();
      };
      return h('div', {
        key: s.sessionId,
        className: 'asub-ov-row-wrap',
        'data-active': activeAuxId === s.sessionId ? 'true' : undefined,
        'data-running': !isHostNative && running && s.latestRunId ? 'true' : undefined,
        'data-cancel-unconfirmed': cancelUnconfirmed ? 'true' : undefined,
        'data-needs-action': needsAction ? 'true' : undefined,
        'data-waiting-approval': waitingApproval ? 'true' : undefined,
        'data-origin': isHostNative ? 'host-native' : undefined
      },
        h('button', {
          type: 'button',
          className: 'asub-ov-row',
          'aria-label': [title, s.forkedFromSessionId ? `分叉自 ${s.forkedFromTitle || s.forkedFromSessionId.slice(-8)}` : '', cancelUnconfirmed ? '未响应' : attention].filter(Boolean).join('，'),
          title: `${title}${s.forkedFromSessionId ? `\n分叉自：${s.forkedFromTitle || s.forkedFromSessionId}` : ''}\n${BACKEND_LABEL[s.backend] || s.backend}${modelLabel ? ` · ${modelLabel}` : ''}${isHostNative ? ' · 宿主内置（只读）' : ''}${tooltipStatusLine ? `\n${tooltipStatusLine}` : ''}${attention && !tooltipStatusLine.includes(attention) ? `\n${attention}` : ''}`,
          onPointerEnter: schedulePrefetchDetail,
          onPointerLeave: cancelPrefetch,
          onPointerDown: prefetchDetailNow,
          onClick: () => {
            if (!isHostNative) store.markSessionViewed?.(s.sessionId);
            actions.openInAuxPane(s.sessionId, { role: title, status: st });
          }
        },
          h(Widgets.StatusIcon, { status: st, size: 14, phase: s.latestStatusPhase }),
          h('div', { className: 'asub-ov-row-copy' },
            h('span', { className: 'asub-ov-row-title' },
              s.forkedFromSessionId && h('span', {
                className: 'asub-ov-fork-ico',
                'data-testid': 'agysub-ov-fork-badge',
                title: `分叉自：${s.forkedFromTitle || s.forkedFromSessionId}`,
                'aria-hidden': true
              }, h(UI.Icon, { name: 'fork_right', size: 12 })),
              title
            )
          ),
          h('span', { className: 'asub-ov-right' },
            cancelUnconfirmed && h('span', {
              className: 'asub-hist-status asub-ov-unconfirmed-badge',
              'data-tone': 'warn',
              'data-testid': 'agysub-ov-cancel-unconfirmed',
              title: '停止超时未响应，可点击移除或用右上角扫把一并清理'
            }, '未响应'),
            !cancelUnconfirmed && (st === 'paused_quota' || st === 'input_required' || st === 'auth_required') && attention
              && h('span', { className: 'asub-hist-status', 'data-tone': 'warn' }, attention),
            isHostNative && h('span', { className: 'asub-native-badge', 'data-testid': 'agysub-native-badge' }, '内置'),
            running && !needsAction && h(LiveIdleBadge, { session: s }),
            waitingApproval && h('span', {
              className: 'asub-ov-approval',
              'data-tone': 'warn',
              'data-testid': 'agysub-ov-waiting-approval',
              title: s.latestStatusLine || '等待审批',
              'aria-label': '待审批'
            },
              h('span', { className: 'asub-ov-approval-dot', 'aria-hidden': true }),
              '待审批'
            ),
            (cwPct != null
              ? h(Widgets.SubagentContextRing, {
                  pct: cwPct,
                  warningPct,
                  color: contextColor(warningPct),
                  size: 13,
                  title: `上下文 ${fmtPct(cwPct)}`
                })
              : (cachePct && h('span', { className: 'asub-ov-cache', title: '缓存命中率' }, `缓存 ${cachePct}`))),
            !needsAction && modelLabel && h('span', {
              className: 'asub-model-pill',
              'data-backend': s.backend || undefined,
              title: `${BACKEND_LABEL[s.backend] || s.backend || ''} · ${modelLabel}`
            }, h('span', { className: 'asub-model-pill-txt' }, modelLabel))
          )
        ),
        needsAction && !isHostNative && h('button', {
          type: 'button', className: 'asub-ov-approval-btn',
          'aria-label': `${actionLabel} · ${title}`,
          onClick: e => handleApproval(e, s, title, st)
        }, actionLabel),
        cancelUnconfirmed && canReleaseIsolated && h('button', {
          type: 'button',
          className: 'asub-ov-release',
          'data-testid': 'agysub-ov-release-slot',
          'data-armed': releaseArmed ? 'true' : undefined,
          disabled: releasingKey === releaseKey || broomBusy,
          title: releaseArmed ? '再次点击确认移除此未响应任务（保留历史记录）' : '移除此未响应任务（保留历史记录）',
          'aria-label': releaseArmed ? '再次点击确认移除' : '移除未响应任务',
          onClick: e => handleReleaseRowClick(e, s)
        }, releasingKey === releaseKey ? '移除中…' : releaseArmed ? '确认移除?' : '移除'),
        !isHostNative && !cancelUnconfirmed && running && s.latestRunId && h('button', {
          type: 'button',
          className: 'asub-ov-abort',
          'data-armed': armed ? 'true' : undefined,
          title: armed ? '再次点击确认中止' : '中止此子智能体',
          'aria-label': armed ? '再次点击确认中止' : '中止此子智能体',
          onClick: e => handleAbortClick(e, s.latestRunId)
        }, armed ? '确认?' : h(UI.Icon, { name: 'stop_circle', size: 11 }))
      );
    }

    return h('section', { className: 'asub-ov-sec', 'data-testid': 'agysub-overview-panel' },
      h('div', { className: 'asub-ov-header' },
        h('button', {
          type: 'button',
          className: 'asub-ov-toggle',
          'aria-expanded': listOpen,
          onClick: !primaryList.length && (sweptConvSessions.length > 0 || showSwept)
            ? toggleSwept
            : e => { e?.stopPropagation?.(); setOpen(v => !v); }
        },
          h(UI.Icon, { name: 'chevron_right', size: 15, className: 'asub-ov-chev' }),
          h('span', { className: 'asub-ov-title' }, 'Tensa'),
          activeCount > 0 && h('span', {
            className: 'asub-ov-badge',
            'data-tone': 'active',
            title: `${activeCount} 个运行中`
          }, String(activeCount))
        ),
        (sweptConvSessions.length > 0 || expanded || overflow > 0) && h('button', {
          type: 'button', className: 'asub-ov-swept',
          'data-testid': 'agysub-overview-toggle-swept',
          'aria-expanded': expanded,
          title: expanded ? '收起历史会话' : `显示本对话的全部会话，包括收起的 ${overflow + sweptConvSessions.length} 个`,
          onClick: toggleSwept
        }, expanded ? '收起' : overflow ? `显示全部 (${overflow + sweptConvSessions.length})` : '显示历史'),
        canBroomClear && h('button', {
          type: 'button',
          className: broomArmed ? 'asub-ov-icon-act asub-ov-clear asub-ov-clear-armed' : 'asub-ov-icon-act asub-ov-clear',
          'data-testid': 'agysub-overview-clear',
          'aria-busy': broomBusy ? 'true' : undefined,
          disabled: broomBusy,
          title: broomArmed
            ? '再点一次，收起所有不在运行的会话，并清理没有响应的任务（记录保留）'
            : (hasUnresponsive && canReleaseIsolated
              ? '收起所有不在运行的会话，并清理没有响应的任务（记录保留）'
              : '收起所有不在运行的会话，不会删除'),
          'aria-label': broomArmed ? '确认收起并清理未响应任务' : '收起所有不在运行的会话',
          onClick: e => { handleClear(e); }
        }, broomBusy ? '清理中…' : broomArmed ? '确认清理?' : h(UI.Icon, { name: 'cleaning_services', size: 14 }))
      ),
      approvalError && h('div', { className: 'asub-ov-approval-error', role: 'alert' },
        h('span', null, approvalError),
        h('button', { type: 'button', 'aria-label': '关闭审批提示', onClick: () => setApprovalError('') }, '×')
      ),
      abortError && h('div', { className: 'asub-ov-approval-error', role: 'alert', 'data-testid': 'agysub-ov-abort-error' },
        h('span', null, abortError),
        h('button', { type: 'button', 'aria-label': '关闭中止提示', onClick: () => setAbortError('') }, '×')
      ),
      isolatedSlots.length > 0 && h(IsolatedSlotsNotice, {
        slots: isolatedSlots,
        maxItems: 3,
        compact: true,
        testId: 'agysub-isolated-slots-notice',
        jumpTestId: 'agysub-isolated-jump',
        backendLabels: BACKEND_LABEL,
        onJump: (slot, label) => {
          actions.openInAuxPane(slot.sessionId, { role: label, status: 'cancel_unconfirmed' });
        }
      }),
      listOpen && h('div', {
        className: 'asub-ov-list',
        'data-has-running': visible.some(r => r.s.origin !== 'host-native' && !isCancelUnconfirmed(r.s) && isInboxRunning(r.s) && r.s.latestRunId) ? 'true' : undefined
      },
        pills.length > 0 && h('div', { className: 'asub-ov-quota', 'data-testid': 'agysub-overview-quota-pills' },
          ...pills.map(p => h(actions?.openFullPage ? 'button' : 'span', {
            key: p.backend, className: 'asub-daemon-chip' + (actions?.openFullPage ? ' asub-daemon-chip-btn' : ''),
            'data-backend': p.backend, 'data-tone': p.tone, title: p.detail,
            ...(actions?.openFullPage ? { type: 'button', onClick: () => actions.openFullPage({ tab: 'settings', settingsSection: 'health' }) } : {})
          }, p.label))),
        ...rowsWithHeads,
        showSwept && historyExtra.convId === convId && historyExtra.cursor && h('button', {
          type: 'button', className: 'asub-ov-more',
          'data-testid': 'agysub-overview-load-more-history',
          disabled: historyExtra.pending,
          onClick: e => { e?.stopPropagation?.(); loadHistoryPage(historyExtra.cursor, true); }
        }, historyExtra.pending ? '加载中…' : '加载更多历史')
      )
    );
  }

  function AuxSubagentTab({ sessionId }) {
    const sid = store.state.auxSessionId || sessionId;
    useStoreSlices(R, store, ['sessions', sid && `session:${sid}`, 'ui:aux']);
    const selected = Boolean(store.state.auxSelected);
    const matched = (store.state.sessions || []).find(s => s.sessionId === sid) || null;
    const title = matched?.title || matched?.role || store.state.auxRole || 'Tensa';
    const status = matched ? getEffectiveStatus(matched) : (store.state.auxStatus || 'completed');
    const waitingApproval = matched ? isWaitingApproval(matched) : false;

    return h('div', {
      className: 'asub-aux-tab',
      role: 'tab',
      tabIndex: 0,
      'aria-selected': selected,
      'data-active': selected ? 'true' : 'false',
      'data-waiting-approval': waitingApproval ? 'true' : undefined,
      'data-testid': 'agysub-aux-tab',
      title,
      onClick: () => actions.activateAuxTab(),
      onAuxClick: e => {
        if (e.button === 1) {
          e.preventDefault();
          e.stopPropagation();
          actions.closeAuxPane();
        }
      },
      onKeyDown: e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          actions.activateAuxTab();
        }
      }
    },
      h(Widgets.StatusIcon, { status, size: 13, phase: matched?.latestStatusPhase }),
      h('span', { className: 'asub-aux-tab-title' }, title),
      waitingApproval && h('span', {
        className: 'asub-aux-tab-approval',
        'data-tone': 'warn',
        title: matched?.latestStatusLine || '等待审批'
      }, '待审批'),
      h('button', {
        type: 'button',
        className: 'asub-aux-tab-close',
        'aria-label': '关闭子智能体标签页',
        onClick: e => {
          e.preventDefault();
          e.stopPropagation();
          actions.closeAuxPane();
        }
      }, h(UI.Icon, { name: 'close', size: 13 }))
    );
  }

  function DockedSubagentPane({ sessionId, conversationId, nativeTab = false }) {
    const [dragging, setDragging] = R.useState(false);
    const dragCleanup = R.useRef(null);

    R.useEffect(() => () => dragCleanup.current?.(), []);

    const startDrag = e => {
      if (e.button !== 0 || dragCleanup.current) return;
      const target = e.currentTarget;
      const pointerId = e.pointerId;
      try { target.setPointerCapture(pointerId); } catch { return; }
      e.preventDefault();
      const startX = e.clientX;
      const startW = actions.getAuxWidth();
      setDragging(true);
      const bodyStyle = document.body.style;
      const prevSelect = bodyStyle.userSelect;
      const prevCursor = bodyStyle.cursor;
      bodyStyle.userSelect = 'none';
      bodyStyle.cursor = 'col-resize';
      const onMove = ev => {
        if (ev.pointerId === pointerId) actions.setAuxWidth(startW + (startX - ev.clientX));
      };
      const onEnd = ev => {
        if (ev.type === 'blur' || ev.pointerId === pointerId) {
          dragCleanup.current?.();
          setDragging(false);
        }
      };
      dragCleanup.current = () => {
        dragCleanup.current = null;
        bodyStyle.userSelect = prevSelect;
        bodyStyle.cursor = prevCursor;
        target.removeEventListener('pointermove', onMove);
        target.removeEventListener('pointerup', onEnd);
        target.removeEventListener('pointercancel', onEnd);
        target.removeEventListener('lostpointercapture', onEnd);
        window.removeEventListener('blur', onEnd);
        if (target.hasPointerCapture(pointerId)) {
          try { target.releasePointerCapture(pointerId); } catch {}
        }
      };
      target.addEventListener('pointermove', onMove);
      target.addEventListener('pointerup', onEnd);
      target.addEventListener('pointercancel', onEnd);
      target.addEventListener('lostpointercapture', onEnd);
      window.addEventListener('blur', onEnd);
    };

    return h('section', { className: 'asub-aux-shell', 'data-testid': 'agysub-aux-pane' },
      !nativeTab && h('div', {
        role: 'separator',
        'aria-orientation': 'vertical',
        'aria-label': '拖动或使用方向键调整宽度',
        'aria-valuemin': 360,
        'aria-valuenow': actions.getAuxWidth(),
        tabIndex: 0,
        className: 'asub-aux-sash',
        'data-dragging': dragging ? 'true' : undefined,
        onPointerDown: startDrag,
        onKeyDown: e => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          e.preventDefault();
          const step = e.shiftKey ? 64 : 24;
          const delta = e.key === 'ArrowLeft' ? step : -step;
          actions.setAuxWidth(actions.getAuxWidth() + delta);
        }
      }),
      h(SubagentWorkspaceView, {
        initialSessionId: sessionId,
        conversationId,
        mode: 'docked',
        nativeTab,
        onClose: actions.closeAuxPane,
        onToggleFullscreen: sid => actions.openFullPage({ tab: 'workspace', sessionId: sid || sessionId }),
        onOpenNewRunDraft: draft => actions.openFullPage?.({ tab: 'workspace', sessionId: store.state.auxSessionId || sessionId, draft: draft || {} }),
        onSelectionChange: sid => {
          // Keep the native aux tab pill (title/status) and per-conversation auxByConv in sync
          if (sid && store.state.auxSessionId && sid !== store.state.auxSessionId) {
            if (typeof actions.selectAuxSession === 'function') {
              actions.selectAuxSession(sid);
            } else {
              store.state.auxSessionId = sid;
              if (typeof store.notifySlices === 'function') store.notifySlices('ui:aux');
              else store.emit();
            }
          }
        }
      })
    );
  }

  return { SidebarNavLink, OverviewSubagents, AuxSubagentTab, DockedSubagentPane };
}
