import { renderSideBrand } from '../../shared/settings-index.mjs';
import { renderQuotaStrip } from './quota-strip.mjs';
import { isPlainEscape } from '../../web/dispatch-form.mjs';
import { lineIcon } from '../../shared/line-icon.mjs';
import { renderStatusMark } from '../../shared/status-mark.mjs';
import { createLiveIdleBadge, confirmedIdleBadge } from './live-idle-badge.mjs';
import { STATUS_META, fmtRelTime, formatModelLabel, isClearableSession, isWaitingApproval } from '../shared.mjs';
import {
  HISTORY_HOST_NAMES, HISTORY_OVERLAY_MAX, describeSessionOrigin, describeHistoryStatus
} from './workspace-helpers.mjs';
import { isInboxRunning } from '../../shared/attention-inbox.mjs';

let historyPanelSeq = 0;

const EMBEDDED_SWEEP_STORAGE_KEY = 'agysub:embedded-sweep-v1';
const EMBEDDED_SWEEP_ACTIVE_STATUSES = new Set(['queued', 'starting', 'running', 'cancelling', 'cancel_unconfirmed', 'archived']);
const embeddedSweepMemory = new Map();
const EMBEDDED_DISMISSED_STORAGE_KEY = 'agysub:embedded-attention-v1';
let embeddedDismissed = null;

export function isEmbeddedSweepableRow(s, dismissed) {
  if (!s) return false;
  if (s.hasActiveRun === true) return false;
  if (EMBEDDED_SWEEP_ACTIVE_STATUSES.has(s.status) || EMBEDDED_SWEEP_ACTIVE_STATUSES.has(s.latestRunStatus)) return false;
  if (isInboxRunning(s)) return false;
  if (isWaitingApproval(s)) return false;
  // The attention group has a broom of its own.
  if (needsUser(s, dismissed)) return false;
  return true;
}

export function isEmbeddedSweptRow(s, sweepCutoff, dismissed) {
  if (!isEmbeddedSweepableRow(s, dismissed)) return false;
  if (s.latestRunId && dismissed?.[s.sessionId] === s.latestRunId) return true;
  if (!sweepCutoff) return false;
  const ts = Number(s.updatedAt || 0);
  return ts <= sweepCutoff;
}

export function readEmbeddedSweepCutoff(key) {
  if (!key) return 0;
  if (embeddedSweepMemory.has(key)) return embeddedSweepMemory.get(key) || 0;
  try {
    const raw = globalThis.localStorage?.getItem(EMBEDDED_SWEEP_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      const val = Number(parsed?.[key] || 0);
      if (Number.isFinite(val) && val > 0) {
        embeddedSweepMemory.set(key, val);
        return val;
      }
    }
  } catch {}
  return 0;
}

export function writeEmbeddedSweepCutoff(key, cutoff) {
  if (!key) return;
  const val = Number.isFinite(cutoff) && cutoff > 0 ? cutoff : 0;
  embeddedSweepMemory.set(key, val);
  try {
    const raw = globalThis.localStorage?.getItem(EMBEDDED_SWEEP_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    const next = parsed && typeof parsed === 'object' ? { ...parsed, [key]: val } : { [key]: val };
    globalThis.localStorage?.setItem(EMBEDDED_SWEEP_STORAGE_KEY, JSON.stringify(next));
  } catch {}
}

/** The panel can only read from the daemon, so it keeps the runs it swept out of the attention group itself. */
export function readEmbeddedDismissed() {
  if (embeddedDismissed) return embeddedDismissed;
  try {
    const parsed = JSON.parse(globalThis.localStorage?.getItem(EMBEDDED_DISMISSED_STORAGE_KEY) || '{}');
    embeddedDismissed = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { embeddedDismissed = {}; }
  return embeddedDismissed;
}

export function writeEmbeddedDismissed(items) {
  const added = Object.fromEntries(items.map(item => [item.sessionId, item.runId]));
  const kept = Object.entries(readEmbeddedDismissed()).filter(([id]) => !Object.hasOwn(added, id));
  embeddedDismissed = Object.fromEntries([...kept, ...Object.entries(added)].slice(-500));
  try { globalThis.localStorage?.setItem(EMBEDDED_DISMISSED_STORAGE_KEY, JSON.stringify(embeddedDismissed)); } catch {}
  return embeddedDismissed;
}

export function _resetEmbeddedSweepMemoryForTest() {
  embeddedSweepMemory.clear();
  embeddedDismissed = null;
}

export function useHistoryDrawerState(R, { isDocked, containerWidth }) {
  const histOverlay = containerWidth > 0 && containerWidth <= HISTORY_OVERLAY_MAX;
  const [sidebarOpen, setSidebarOpen] = R.useState(() => !isDocked && !histOverlay);
  const histToggleRef = R.useRef(null);
  const histSideRef = R.useRef(null);
  const histPanelIdRef = R.useRef('');
  if (!histPanelIdRef.current) histPanelIdRef.current = `asub-hist-panel-${++historyPanelSeq}`;
  const histFocusRef = R.useRef('');
  R.useEffect(() => {
    setSidebarOpen(!isDocked && !histOverlay);
  }, [isDocked, histOverlay]);
  return { sidebarOpen, setSidebarOpen, histOverlay, histToggleRef, histSideRef, histPanelIdRef, histFocusRef };
}

export function useHistoryDrawerEffects(R, { isDocked, drawer }) {
  const { sidebarOpen, setSidebarOpen, histOverlay, histToggleRef, histSideRef, histFocusRef } = drawer;
  const focusHistToggle = () => {
    const run = () => { try { histToggleRef.current?.focus?.({ preventScroll: true }); } catch {} };
    if (typeof globalThis.requestAnimationFrame === 'function') globalThis.requestAnimationFrame(run); else run();
  };
  const closeHistory = ({ restoreFocus = false } = {}) => {
    setSidebarOpen(false);
    if (restoreFocus) focusHistToggle();
  };
  const toggleHistory = () => {
    const next = !sidebarOpen;
    setSidebarOpen(next);
    // Search owns keyboard focus while navigating the overlay.
    if (next && histOverlay) histFocusRef.current = 'enter';
  };

  // Overlay drawer: Esc closes and returns focus to the toggle (popovers that handle Esc first call preventDefault).
  R.useEffect(() => {
    if (!sidebarOpen || !histOverlay || isDocked) return undefined;
    const doc = globalThis.document;
    if (!doc?.addEventListener) return undefined;
    const onKey = e => {
      if (!isPlainEscape(e)) return;
      if (e.target?.isConnected && e.target !== doc.body && !histSideRef.current?.contains?.(e.target)) return;
      e.preventDefault();
      closeHistory({ restoreFocus: true });
    };
    doc.addEventListener('keydown', onKey);
    return () => doc.removeEventListener('keydown', onKey);
  }, [sidebarOpen, histOverlay, isDocked]);

  R.useEffect(() => {
    if (!sidebarOpen || histFocusRef.current !== 'enter') return;
    histFocusRef.current = '';
    const side = histSideRef.current;
    const target = side?.querySelector?.('.asub-search-input');
    try { target?.focus?.({ preventScroll: false }); } catch {}
  }, [sidebarOpen]);
  return { closeHistory, toggleHistory };
}

function countClearable(rows, sessionScoped) {
  return rows.filter(s => (!sessionScoped || s.conversationId) && isClearableSession(s)).length;
}

// Older requests stay in history, so an abandoned one never sits on top of the list for good.
const NEEDS_USER_WINDOW_MS = 24 * 60 * 60_000;
const NEEDS_USER_STATUSES = new Set(['input_required', 'auth_required', 'paused_quota']);
const needsUser = (s, dismissed) => NEEDS_USER_STATUSES.has(s.status) && Date.now() - Number(s.updatedAt || 0) < NEEDS_USER_WINDOW_MS
  // A dismissal covers one run. If the session runs again and stops again, it needs attention again.
  && !(s.latestRunId && [s.attentionDismissedRunId, dismissed?.[s.sessionId]].includes(s.latestRunId));

/** A run waiting for approval is still live, so it cannot be cleared away. */
export const dismissibleAttention = sessions => sessions
  .filter(s => s.latestRunId && !isWaitingApproval(s))
  .map(s => ({ sessionId: s.sessionId, runId: s.latestRunId }));

export function groupHistory(filteredSessions, sessionScoped, _inbox, dismissed) {
  const groups = { attentionSessions: [], activeSessions: [], unattributedSessions: [], finishedSessions: [], archivedSessions: [], clearableCount: countClearable(filteredSessions, sessionScoped) };
  const sorted = [...filteredSessions].sort((a, b) => Number(b?.updatedAt || 0) - Number(a?.updatedAt || 0));
  for (const s of sorted) {
    const unattributed = sessionScoped && !s.conversationId;
    if (s.status === 'archived' || s.archived === true) groups.archivedSessions.push(s);
    else if (isWaitingApproval(s)) groups.attentionSessions.push(s);
    else if (isInboxRunning(s) || s.status === 'cancel_unconfirmed' || s.latestRunStatus === 'cancel_unconfirmed') groups.activeSessions.push(s);
    else if (needsUser(s, dismissed)) groups.attentionSessions.push(s);
    else if (unattributed) groups.unattributedSessions.push(s);
    else groups.finishedSessions.push(s);
  }
  return groups;
}

/** Split finished sessions by the day they ended, newest first. */
export function splitByDay(sessions, now = Date.now()) {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const day = 86_400_000;
  const buckets = [['今天', []], ['昨天', []], ['近 7 天', []], ['更早', []]];
  for (const s of sessions) {
    const at = Number(s.updatedAt || 0);
    buckets[at >= midnight ? 0 : at >= midnight - day ? 1 : at >= midnight - 6 * day ? 2 : 3][1].push(s);
  }
  return buckets.filter(([, list]) => list.length);
}

export function useHistoryGroups(R, { filteredSessions, sessionScoped, inbox, dismissed, byDay = false }) {
  return R.useMemo(() => {
    const status = groupHistory(filteredSessions, sessionScoped, inbox, dismissed);
    const sections = [
      ['需处理', status.attentionSessions], ['进行中', status.activeSessions],
      ['未归属', status.unattributedSessions],
      ...(byDay ? splitByDay(status.finishedSessions) : [['已结束', status.finishedSessions]]),
      ['已归档', status.archivedSessions]
    ].filter(([, list]) => list.length).map(([title, list]) => ({ key: title, title, list }));
    return { sections, clearableCount: status.clearableCount, dismissible: dismissibleAttention(status.attentionSessions) };
  }, [filteredSessions, sessionScoped, inbox, dismissed, byDay]);
}

// Keep the visible order and the keyboard order identical, including archived search results.
export function useHistoryKeyboard(R, { sections, drawer, searchInputRef }) {
  const ids = R.useMemo(() => sections.flatMap(g => g.list.map(s => s.sessionId)), [sections]);
  const [kbdActiveId, setKbdActiveId] = R.useState('');
  const [kbdNav, setKbdNav] = R.useState(false);
  const activeId = ids.includes(kbdActiveId) ? kbdActiveId : ids[0] || '';
  const activeRef = R.useRef(null);
  R.useEffect(() => {
    if (kbdActiveId !== activeId) setKbdActiveId(activeId);
    if (kbdNav && searchInputRef.current && globalThis.document?.activeElement === searchInputRef.current) {
      activeRef.current?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [activeId, kbdActiveId, kbdNav, drawer.sidebarOpen, searchInputRef]);
  return { sections, ids, activeId, activeRef, setKbdActiveId, kbdNav, setKbdNav };
}

export function createWorkspaceSidebar({ UI, store, adapter }) {
  const { h } = UI;
  const LiveIdleBadge = createLiveIdleBadge({ UI, store });
  const hostNames = HISTORY_HOST_NAMES;
  let hoverPrefetchTimer = null;
  let hoverPrefetchInFlight = false;
  const cancelHoverPrefetch = () => {
    if (hoverPrefetchTimer) {
      clearTimeout(hoverPrefetchTimer);
      hoverPrefetchTimer = null;
    }
  };

  /** Model only adds what the executor name does not already say ("Claude Opus 5.5" → "Opus 5.5"). */
  function sessionNames(s, hideHost) {
    const origin = describeSessionOrigin(s, { hideHost: hideHost || Boolean(adapter?.embedded) });
    const modelLabel = formatModelLabel(s.backend, s.model);
    const modelText = !modelLabel || modelLabel === origin.exec ? ''
      : (modelLabel.startsWith(`${origin.exec} `) ? modelLabel.slice(origin.exec.length + 1) : modelLabel);
    return { origin, modelText };
  }

  /** Title, then executor · model … status. The list and the head of the host panel show a session the same way. */
  function renderSessionLines(s, { hideHost = false, timed = false, heading = false } = {}) {
    const isHostNative = s.origin === 'host-native';
    // The embedded panel only ever lists one host's sessions, so naming it on every row says nothing.
    const { origin, modelText } = sessionNames(s, hideHost);
    const status = describeHistoryStatus(s);
    const running = isInboxRunning(s);
    return h('div', { className: 'asub-ov-row-copy asub-hist-copy' },
      // Line 1: title owns the full row width.
      h('span', { className: 'asub-hist-top' },
        h(heading ? 'h2' : 'span', { className: 'asub-ov-row-title' }, s.title || s.role || s.sessionId),
        renderStatusMark(h, status)),
      // [executor dot] Host → Executor · model ……… status
      h('span', { className: 'asub-hist-meta', 'aria-hidden': heading ? undefined : true },
        h('span', { className: 'asub-backend-dot', 'aria-hidden': true, 'data-backend': s.backend }),
        h('span', { className: 'asub-hist-origin' },
          origin.showHost && h('span', { className: 'asub-hist-host' }, origin.host),
          origin.showHost && h('span', { className: 'asub-hist-arrow' }, '→'),
          h('span', { className: 'asub-hist-exec' }, origin.exec)
        ),
        s.forkedFromSessionId && h('span', {
          className: 'asub-fork-badge',
          'data-testid': 'agysub-hist-fork-badge',
          title: `分叉自：${s.forkedFromTitle || s.forkedFromSessionId}`
        }, '分叉'),
        isHostNative && h('span', { className: 'asub-native-badge', 'data-testid': 'agysub-hist-native-badge' }, '内置'),
        modelText && h('span', { className: 'asub-hist-model' }, modelText),
        running && h(LiveIdleBadge, { session: s }),
        !running && h('span', { className: 'asub-hist-time' }, fmtRelTime(s.updatedAt))
      )
    );
  }

  function renderHistoryToggle({ isDocked, drawer, toggleHistory, onBack }) {
    // The host panel is too narrow for list and session side by side, so a session leads back to the list.
    if (onBack) return h('button', {
      type: 'button', className: 'asub-hist-toggle', 'data-testid': 'agysub-ws-back',
      title: '返回会话列表', 'aria-label': '返回会话列表', onClick: onBack
    }, lineIcon(h, 'back', 18));
    const { histToggleRef, sidebarOpen, histPanelIdRef } = drawer;
    const histPanelId = histPanelIdRef.current;
    // Fixed top-left history toggle (macOS-style): same spot whether the drawer is open or closed,
    // never moves to the right; open = filled left pane, closed = outline only.
    return !isDocked && h('button', {
      ref: histToggleRef,
      type: 'button',
      className: 'asub-hist-toggle',
      'data-testid': 'agysub-ws-history-toggle',
      'data-open': sidebarOpen ? 'true' : 'false',
      title: '切换会话列表侧栏',
      'aria-label': sidebarOpen ? '收起左侧会话记录' : '展开左侧会话记录',
      'aria-expanded': sidebarOpen,
      'aria-controls': histPanelId,
      onClick: toggleHistory
    }, h('svg', { width: 18, height: 18, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.35, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, focusable: 'false' },
      h('rect', { x: 2.5, y: 4, width: 15, height: 12, rx: 2.5 }),
      // Open: the left pane is filled (drawer shown). Closed: outline + divider only.
      sidebarOpen && h('path', { className: 'asub-hist-toggle-pane', d: 'M5 4h2.75v12H5A2.5 2.5 0 0 1 2.5 13.5v-7A2.5 2.5 0 0 1 5 4Z', fill: 'currentColor', stroke: 'none', opacity: 0.55 }),
      h('path', { d: 'M7.75 4.5v11' })
    ));
  }

  function HistoryFilters({ listId, backendFilter, setBackendFilter, count }) {
    const [tabStop, setTabStop] = UI.R.useState(0);

    function navigate(e) {
      if (e.altKey || e.metaKey || e.ctrlKey || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      const items = [...e.currentTarget.querySelectorAll('button')];
      const from = items.indexOf(e.target);
      if (from < 0) return;
      e.preventDefault();
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
        : (from + (e.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length;
      setTabStop(next);
      items[next].focus();
    }

    function group(label, options, active, select, offset) {
      return h('div', { role: 'group', 'aria-label': label },
        ...options.map(([id, text], i) => h('button', {
          type: 'button', key: id, 'aria-pressed': id === active, onClick: () => select(id),
          tabIndex: tabStop === offset + i ? 0 : -1, onFocus: () => setTabStop(offset + i)
        }, text)));
    }
    return h('div', {
      role: 'toolbar', 'aria-label': '筛选会话', 'aria-controls': listId,
      className: 'asub-hist-filters', 'data-testid': 'agysub-hist-filters',
      onKeyDown: navigate
    },
      group('后端筛选', [['', '全部'], ['codex', 'Codex'], ['claude', 'Claude'], ['gemini-desktop', 'Gemini'], ['agy', 'AGY']],
        backendFilter, setBackendFilter, 0),
      backendFilter && h('span', { role: 'status' }, `已显示 ${count} 个会话`)
    );
  }

  function renderSidebar({
    listHome = false, shell = null, filtersOpen = false, setFiltersOpen, drawer, closeHistory, selectedId, selectSession, setWtView, scroll, keyboard, focusBody,
    filters: { backendFilter, setBackendFilter,
      hostFilter, setHostFilter, setScopeMode, searchInputRef, search, setSearch, searchHidden, onSearchOpen, onOpenHealth, showArchived, setShowArchived },
    pages: { filteredSessions, needPage, recent, archive, listLoaded = true },
    groups: { clearableCount, dismissible = [] },
    onDismissAttention,
    archiveAction: { batch, clearing, sessionScoped, handleClearFinished, renderArchiveError },
    embeddedSweep,
    quotaNow
  }) {
    const { histSideRef, histPanelIdRef, histOverlay } = drawer;
    const histPanelId = histPanelIdRef.current;
    const { stickRef, setStickToBottom, setUnseenCount } = scroll;
    const clearArmed = batch.count>0;
    const archiveScope = sessionScoped ? '当前对话' : store.hostScoped ? '本宿主全部对话' : '全部对话';

    const { sections, ids, activeId, activeRef, setKbdActiveId, kbdNav, setKbdNav } = keyboard;
    const listId = histPanelId + '-results';
    const optionId = id => listId + '-' + encodeURIComponent(id);

    function pick(id, fromSearch = false) {
      setKbdActiveId(id);
      setKbdNav(false);
      selectSession(id);
      if (histOverlay) closeHistory({ restoreFocus: !fromSearch });
      setWtView(false);
      stickRef.current = true;
      setStickToBottom(true);
      setUnseenCount(0);
      if (fromSearch) focusBody();
    }

    function onSearchKeyDown(e) {
      if (e.defaultPrevented || e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229
          || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!ids.length) return;
        setKbdNav(true);
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setKbdActiveId(ids[(ids.indexOf(activeId) + step + ids.length) % ids.length]);
      } else if (e.key === 'Enter' && activeId) {
        e.preventDefault();
        pick(activeId, true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setKbdNav(false);
        if (search) setSearch('');
        else if (onSearchOpen) onSearchOpen(false);
        else {
          searchInputRef.current?.blur?.();
          if (histOverlay) closeHistory();
          focusBody();
        }
      }
    }

    function renderMore(page, label) {
      if (page.error || page.cursor) return h('button', {
        type:'button',className:'asub-ov-more', disabled:!!page.pending, title:page.error||undefined, onClick:page.more
      }, page.error ? label+'读取失败，重试' : page.pending ? '读取中…' : '加载更多'+label);
      return page.pending && !page.rows && h('div',{role:'status',className:'asub-scope'},'正在查找…');
    }

    // Broom and swept-history toggle sit on the finished group they act on. With that group empty
    // (all swept) they keep a line of their own so the history stays reachable.
    const allSwept = !search && filteredSessions.length === 0 && embeddedSweep?.sweptCount > 0 && !embeddedSweep.showAllHistory;
    const hasFinished = sections.some(g => g.title === '已结束');
    const renderSweepTools = () => adapter?.embedded && embeddedSweep && h('div', {
      className: 'asub-embedded-side-tools',
      'data-testid': 'agysub-embedded-side-tools'
    },
      (embeddedSweep.sweptCount > 0 || embeddedSweep.showAllHistory) && h('button', {
        type: 'button',
        className: 'asub-ov-swept',
        'data-testid': 'agysub-embedded-history-toggle',
        'aria-expanded': embeddedSweep.showAllHistory,
        title: embeddedSweep.showAllHistory ? '收起历史会话' : `显示收起的 ${embeddedSweep.sweptCount} 个历史会话`,
        onClick: embeddedSweep.onToggleHistory
      }, embeddedSweep.showAllHistory ? '收起' : '显示历史'),
      hasFinished && embeddedSweep.canSweep && h('button', {
        type: 'button',
        className: 'asub-ov-icon-act asub-ov-clear',
        'data-testid': 'agysub-embedded-sweep',
        title: '收起所有已结束的会话，不会删除',
        'aria-label': '收起所有已结束的会话',
        onClick: embeddedSweep.onSweep
      }, h(UI.Icon, { name: 'cleaning_services', size: 14 }))
    );

    const renderGroup = ({ key, title, list }) => h('div', {
      key, className: 'asub-ws-side-group', role: 'group', 'aria-label': title
    },
      h('div', { className: 'asub-ws-side-head' },
        h('span', { className: 'asub-ov-group-head', 'aria-hidden': true }, !shell || title === '需处理' || title === '进行中' ? `${title} (${list.length})` : title),
        title === '需处理' && onDismissAttention && dismissible.length > 0 && h('button', {
          type: 'button',
          className: 'asub-ov-icon-act asub-ov-clear',
          'data-testid': 'agysub-ws-dismiss-attention',
          title: adapter?.embedded
            ? `收起这 ${dismissible.length} 个需处理的会话。不会删除，之后有新的运行才会再提醒`
            : `把这 ${dismissible.length} 个会话移到「已结束」。不会删除，之后有新的运行才会再提醒`,
          'aria-label': `清理需处理的 ${dismissible.length} 个会话`,
          onClick: () => { void onDismissAttention(dismissible); }
        }, h(UI.Icon, { name: 'cleaning_services', size: 14 })),
        title === '已结束' && renderSweepTools()
      ),
      list.map(renderSidebarRow)
    );

    const renderSidebarRow = (s) => {
      const isActive = s.sessionId === selectedId;
      const isHostNative = s.origin === 'host-native';
      const title = s.title || s.role || s.sessionId;
      const { origin, modelText } = sessionNames(s, Boolean(hostFilter || shell));
      const status = describeHistoryStatus(s);
      const cacheStr = s.cacheHitRatio != null ? `缓存命中 ${Math.round(s.cacheHitRatio * 100)}%` : '';
      const running = isInboxRunning(s);
      const idleBadge = running ? confirmedIdleBadge(s, store) : null;
      const prefetchNow = () => {
        cancelHoverPrefetch();
        if (!store.state.details.has(s.sessionId) && !store.isDetailLoading?.(s.sessionId)) {
          hoverPrefetchInFlight = true;
          void Promise.resolve(store.loadSessionDetail(s.sessionId))
            .catch(() => {})
            .finally(() => { hoverPrefetchInFlight = false; });
        }
      };
      const schedulePrefetch = () => {
        if (store.state.details.has(s.sessionId) || store.isDetailLoading?.(s.sessionId) || hoverPrefetchInFlight) {
          return;
        }
        cancelHoverPrefetch();
        hoverPrefetchTimer = setTimeout(() => {
          hoverPrefetchTimer = null;
          if (!hoverPrefetchInFlight) prefetchNow();
        }, 160);
        hoverPrefetchTimer?.unref?.();
      };
      return h('div', {
        key: s.sessionId,
        className: 'asub-ov-row-wrap asub-hist-row asub-hist-item',
        role: 'presentation',
        'data-kbd-active': s.sessionId === activeId ? 'true' : undefined,
        'data-active': isActive ? 'true' : undefined,
        'data-running': running ? 'true' : undefined,
        'data-tone': status.tone || undefined,
        'data-origin': isHostNative ? 'host-native' : undefined
      },
        h('button', {
          type: 'button',
          className: 'asub-ov-row',
          id: optionId(s.sessionId), role: 'option', tabIndex: -1, 'aria-selected': isActive,
          ref: s.sessionId === activeId ? activeRef : undefined,
          'aria-current': isActive ? 'true' : undefined,
          'aria-label': [title, s.forkedFromSessionId ? `分叉自 ${s.forkedFromTitle || s.forkedFromSessionId.slice(-8)}` : '', isHostNative ? '内置' : '', origin.label, modelText, idleBadge?.text || '', status.label || STATUS_META[status.status]?.label].filter(Boolean).join('，'),
          title: [title, s.forkedFromSessionId ? `分叉自：${s.forkedFromTitle || s.forkedFromSessionId}` : '', origin.label, [isHostNative ? '宿主内置（只读）' : '', modelText, cacheStr].filter(Boolean).join(' · ')].filter(Boolean).join('\n'),
          onPointerEnter: schedulePrefetch,
          onPointerLeave: cancelHoverPrefetch,
          onPointerDown: prefetchNow,
          onClick: () => pick(s.sessionId)
        },
          renderSessionLines(s, { hideHost: Boolean(hostFilter || shell), timed: listHome || (shell && !status.label) })
        )
      );
    };

    const hostFilterBar = () => !adapter?.embedded && h('div', { className: 'asub-scope asub-hist-hosts', role: 'group', 'aria-label': '来源宿主' },
        ...Object.entries({ '': '全部', ...hostNames }).map(([id, name]) =>
          h('button', { type: 'button', key: id, className: 'asub-scope-btn',
            'aria-pressed': hostFilter === id, onClick: () => { setHostFilter(id); setScopeMode('all'); } }, name)));
    const backendFilterBar = () => h(HistoryFilters, {
        listId, backendFilter, setBackendFilter, count: filteredSessions.length
      });
    const historyFooter = () => h('div', { className: 'asub-hist-footer', 'data-testid': 'agysub-hist-footer' },
        h('button', {
          type: 'button',
          className: 'asub-ov-more',
          onClick: () => {
            const next = !showArchived;
            setShowArchived(next);
          }
        }, showArchived ? '隐藏已归档会话' : '显示已归档会话'),
        (!store.hostScoped || (store.supportsMethod?.('sessions.previewArchive') && store.supportsMethod?.('sessions.clearFinished'))) && !search && !backendFilter && clearableCount > 0 && h('button', {
          type: 'button',
          className: 'asub-ws-side-clear',
          'data-testid': 'agysub-ws-clear',
          'data-armed': clearArmed ? 'true' : undefined,
          disabled: clearing,
          title: clearArmed
            ? (hostFilter
                ? `再次点击确认归档 ${hostNames[hostFilter] || hostFilter} ${batch.count} 条已结束会话（可恢复）`
                : `再次点击确认归档${archiveScope} ${batch.count} 条已结束会话（可恢复）`)
            : '归档'+archiveScope+'已结束的会话，保留运行、排队及未清理工作树的会话',
          onClick: () => { void handleClearFinished(); }
        }, clearing ? '核对中…' : clearArmed ? (hostFilter ? `确认归档 ${hostNames[hostFilter] || hostFilter} ${batch.count} 条` : `确认归档${store.hostScoped ? archiveScope : '全部'} ${batch.count} 条`) : '归档已结束')
      );
    const filtering = Boolean(hostFilter || backendFilter || showArchived);
    const renderShellTop = () => h(UI.R.Fragment, null,
      renderSideBrand(h, {
        brandIcon: h(UI.Icon, { name: 'subagents', size: 18 }),
        onHome: shell.onHome, onReturnHost: shell.onBack, backLabel: shell.backLabel
      }),
      shell.onNew && h('button', {
        type: 'button', className: 'asub-side-item asub-side-new', 'data-testid': 'agysub-new-run-btn',
        'aria-current': selectedId ? undefined : 'page', onClick: shell.onNew
      }, lineIcon(h, 'plus', 17), '新建任务'));
    // Stays in the tree while folded so the filters keep their place in the accessibility order.
    const renderFilterPanel = () => h('div', { className: 'asub-side-filters', hidden: !filtersOpen },
      h('span', { className: 'asub-side-label' }, '归属平台'), hostFilterBar(),
      h('span', { className: 'asub-side-label' }, '执行后端'), backendFilterBar(),
      historyFooter());
    const renderShellFoot = () => (shell.onSettings || shell.status) && h('div', { className: 'asub-side-foot' },
      shell.onSettings && h('button', { type: 'button', className: 'asub-side-item', onClick: shell.onSettings }, lineIcon(h, 'gear', 17), '设置'),
      shell.status && h('span', { className: 'asub-side-status', role: 'status', title: shell.status.text, 'data-online': shell.status.ok ? 'true' : 'false' },
        shell.status.ok ? '' : shell.status.text,
        !shell.status.ok && renderStatusMark(h, shell.status.text.startsWith('正在') ? 'run' : 'warn', { decorative: true })));

    return h('aside', {
      ref: histSideRef,
      id: histPanelId,
      className: 'asub-ws-side asub-hist-side',
      'data-testid': 'agysub-ws-side',
      'data-overlay': histOverlay && !listHome ? 'true' : undefined,
      'data-kbd-nav': kbdNav ? 'true' : undefined,
      'aria-label': '会话记录'
    },
      shell ? renderShellTop() : hostFilterBar(),
      h('div', { className: 'asub-search', hidden: searchHidden || undefined },
        h(UI.Icon, { name: 'search', size: 14, className: 'asub-search-ico' }),
        h('input', {
          ref: searchInputRef,
          type: 'search',
          className: 'asub-search-input',
          role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': ids.length > 0,
          'aria-controls': listId, 'aria-activedescendant': activeId ? optionId(activeId) : undefined,
          onKeyDown: onSearchKeyDown,
          onPointerDown: () => setKbdNav(false),
          onBlur: () => setKbdNav(false),
          onFocus: () => { if (kbdNav) activeRef.current?.scrollIntoView?.({ block: 'nearest' }); },
          value: search,
          placeholder: shell ? '搜索会话' : '搜索会话、摘要或模型…', maxLength:256,
          'aria-label': '筛选会话',
          onChange: e => setSearch(e.target.value)
        }),
        shell && h('button', {
          type: 'button', className: 'asub-side-filter', 'data-testid': 'agysub-side-filter', title: '筛选与归档', 'aria-label': '筛选与归档',
          'aria-expanded': filtersOpen, 'data-active': filtering ? 'true' : undefined, onClick: () => setFiltersOpen(v => !v)
        }, lineIcon(h, 'filter', 16))
      ),
      shell ? renderFilterPanel() : (!searchHidden || backendFilter) && backendFilterBar(),
      adapter?.embedded && searchHidden && renderQuotaStrip(h, { backendHealth: store.state.status?.quotaOverview, displayMode: store.state.settings?.global?.quotaDisplayMode || store.state.status?.quotaDisplayMode, now: quotaNow, onOpen: onOpenHealth }),
      h('div', { className: 'asub-hist-scroll' },
        h('div', { id: listId, role: 'listbox', 'aria-label': '会话搜索结果', className: 'asub-hist-results' },
          ...sections.map(renderGroup),
          // The same row as a group heading, so the switch does not move when the history opens.
          !hasFinished && adapter?.embedded && (embeddedSweep?.sweptCount > 0 || embeddedSweep?.showAllHistory) && h('div', { className: 'asub-ws-side-group', role: 'presentation' },
            h('div', { className: 'asub-ws-side-head' }, h('span', { className: 'asub-ov-group-head', 'aria-hidden': true }, '\u00a0'), renderSweepTools()))
        ),
        renderArchiveError(),
        needPage && !allSwept && renderMore(recent, '会话'),
        showArchived && renderMore(archive, '归档'),
        !recent.pending && !archive.pending && !(needPage && recent.error) && !(showArchived && archive.error) && filteredSessions.length === 0 && h('div', { style: { padding: '16px 8px', fontSize: 12, color: 'var(--muted-foreground)', textAlign: 'center' } },
          !listLoaded ? '正在读取会话…' : search ? '没有匹配的会话' : allSwept ? '没有新的会话' : '还没有会话')
      ),
      shell?.onDock && h('button', {
        type: 'button', className: 'asub-side-item', 'data-testid': 'agysub-page-dock',
        title: '收回到当前对话的右侧侧栏', onClick: shell.onDock
      }, h(UI.Icon, { name: 'close_fullscreen', size: 17 }), '收回到侧栏'),
      // Archiving lives in the workbench's filters; a sidebar stays a plain list.
      shell ? renderShellFoot() : !adapter?.embedded && historyFooter()
    );
  }

  return { renderHistoryToggle, renderSidebar, renderSessionLines, cancelHoverPrefetch };
}
