import { msg } from '../../../i18n/core.mjs';
import { catalog, getUiLocale, t, useUiLocale } from '../../../i18n/ui.mjs';
import { coolsModel } from '../../../shared/gemini-models.mjs';
import { QUOTA_PAUSE_CODES } from '../../../shared/status-phase.mjs';
import { quoteForFollowUp, normalizeLineBreaks } from '../../../shared/handoff-contract.mjs';
/**
 * Upgraded Native Subagent Workspace View (reusing Powertools' acclaimed `SubagentWorkspaceView`
 * UX + adding agy-subagents' real-time push, `thinking_done`/Gemini milestones, `command-classifier`
 * badges, queue-while-running follow-up, Fork, Archive/Restore, in-place embedded Worktree Diff
 * review, conversation-scoped session switcher, and jump-to-bottom counter).
 */

import { compareAttentionFirst, isInboxRunning, isUnreadCompleted } from '../../shared/attention-inbox.mjs';
import { describeRecoverableError } from '../../shared/diagnostics-model.mjs';
import { matchesHistoryFilters, useArchivePreview, useHistory } from '../history.mjs';
import { BACKEND_LABEL, getEffectiveStatus, isArchived, isRunningStatus, isWaitingApproval, permissionBadge,
  fmtRelTime
} from '../shared.mjs';
import { backendProfile } from '../../web/dispatch-form.mjs';
import { useStoreSlices } from '../rpc-store.mjs';
import { createLiveIdleBadge } from './live-idle-badge.mjs';
import { createWorktreeInspector } from './worktree-inspector.mjs';
import { createReceiptLedger, createWebReceiptLedger, freezeReceipt, sendWithReceipt } from '../../shared/receipt.mjs';
import { resizeDraft, mergingAgent, CONFIRM_WINDOW_MS, SESSION_DRAFT_CACHE_MAX, createSessionDraftStore, describeHistoryStatus, isVerifying } from './workspace-helpers.mjs';
import { createTurnViews, turnRecoveryKind, useTurnState, useTurnRefs } from './workspace-turn.mjs';
import { describeLiveStatus, useStreamTracking, useWorkspaceQuotes, useUsageSummary } from './workspace-stream.mjs';
import { useQuotaRecovery, canCleanRetry, getQuotaState, isAccountResumeError } from './workspace-quota.mjs';
import {
  createWorkspaceSidebar, groupHistory, useHistoryGroups, useHistoryKeyboard, useHistoryDrawerState, useHistoryDrawerEffects,
  isEmbeddedSweepableRow, isEmbeddedSweptRow, readEmbeddedSweepCutoff, writeEmbeddedSweepCutoff,
  readEmbeddedDismissed, writeEmbeddedDismissed
} from './workspace-sidebar.mjs';
import { createWorkspaceHeader, useDockedMenu } from './workspace-header.mjs';
import { clearBlockerDrafts, getBlockerQuestion } from './blocker-question-card.mjs';
import { workspaceRoute } from '../../shared/unified-model-picker.mjs';
import { handoffParams, buildFreshSessionParams, freshSourceParams } from './handoff-params.mjs';
import { reviewedHash } from './workspace-handoff.mjs';
import { useContextHandoff } from './context-handoff.mjs';
import { createWorkspaceComposer } from './workspace-composer.mjs';
import { renderStatusMark } from '../../shared/status-mark.mjs';

export {
  buildRunDiagnostics, HISTORY_HOST_NAMES, HISTORY_OVERLAY_MAX, historyExecLabel, describeSessionOrigin,
  describeHistoryStatus, splitStreamingMarkdown, shouldShowGeminiResultSource, sameTurnProps,
  SESSION_DRAFT_CACHE_MAX, createSessionDraftStore
} from './workspace-helpers.mjs';

// Push keep-alive: while live pushes keep flowing nothing is polled. After this much silence the
// running turn is caught up incrementally (`runs.events{ sinceSeq }`) ...
const LIVE_KEEPALIVE_MS = 8000;
// ... and a full detail reload only happens when the cached detail is older than this (or disagrees
// with the summary row), so a long silent tool call never degrades into 4s full reloads again.
const FULL_RESYNC_MS = 30000;
const STICK_THRESHOLD_PX = 64;
const SCROLL_INTENT_MS = 300;

// Only generated, parameter-free text has two possible receipt identities.
function localizedVersions(message) {
  const versions = [message.source, catalog.messages[message.source]];
  return getUiLocale().language === 'en' ? versions.reverse() : versions;
}

function trialRun() {
  const [title, otherTitle] = localizedVersions(msg('只读试跑'));
  const [prompt, otherPrompt] = localizedVersions(msg('只读自检：列出当前目录的顶层文件，用 3 句话说明这个项目做什么。不要修改任何文件，也不要运行命令。'));
  return Object.freeze({
    title, prompt,
    alternateTrial: { title: otherTitle, prompt: otherPrompt },
    ephemeral: true,
    permission: 'read-only',
    lockPermission: true
  });
}

export function createWorkspaceView({ UI, Widgets, store, adapter }) {
  const { R, h } = UI;
  const LiveIdleBadge = createLiveIdleBadge({ UI, store });
  const { WorktreeInspector } = createWorktreeInspector({ UI, store });
  const queuedBySession = store.state.queuedBySession;
  const draftStore = createSessionDraftStore(SESSION_DRAFT_CACHE_MAX);
  // Unqueued follow-ups and forks keep an unconfirmed idempotency key until a
  // receipt arrives; only an identical manual resend reuses it. Web: same-tab
  // sessionStorage (digest only); native: memory.
  const receipts = adapter?.web
    ? createWebReceiptLedger({ embedded: Boolean(adapter.embedded) })
    : createReceiptLedger({ scope: 'native-workspace' });

  function setQueuedItem(sessionId, item) {
    if (item) queuedBySession.set(sessionId, item);
    else queuedBySession.delete(sessionId);
    store.emit();
  }

  const { renderError, LiveElapsed, prepareTurns } = createTurnViews({ UI, Widgets, store });
  const { renderHistoryToggle, renderEmbeddedQuota, renderSidebar, renderRowMenu, renderSessionLines, cancelHoverPrefetch } = createWorkspaceSidebar({ UI, store, adapter });
  const { getSessionLabels, prepareHeader } = createWorkspaceHeader({ UI, Widgets, store, adapter, LiveElapsed });
  const { preparePopovers, getTurnPermission, renderComposer } = createWorkspaceComposer({
    UI, Widgets, store, adapter, LiveElapsed, renderError
  });

  /**
   * Stick-to-bottom that survives asynchronous growth (host Markdown, code blocks, images): a
   * ResizeObserver on the content column re-pins while stuck, and only a real upward user scroll
   * (scrollTop decreased / wheel-up / touch / keyboard) releases the pin — programmatic growth never does.
   */
  function useStickToBottom({ scrollRef, stickRef, onStickChange, enabled }) {
    const contentRef = R.useRef(null);
    const lastTopRef = R.useRef(0);
    const intentRef = R.useRef(0);
    const snap = () => {
      const el = scrollRef.current;
      if (!el) return;
      el.scrollTop = el.scrollHeight;
      lastTopRef.current = el.scrollTop;
    };
    const onScroll = e => {
      const el = e.currentTarget;
      const top = el.scrollTop;
      const atBottom = (el.scrollHeight - top - el.clientHeight) <= STICK_THRESHOLD_PX;
      const userUp = top < lastTopRef.current - 1 || Date.now() < intentRef.current;
      lastTopRef.current = top;
      if (atBottom) {
        if (!stickRef.current) {
          stickRef.current = true;
          onStickChange(true);
        }
      } else if (userUp) {
        if (stickRef.current) {
          stickRef.current = false;
          onStickChange(false);
        }
      }
    };
    R.useEffect(() => {
      const el = scrollRef.current;
      if (!enabled || !el || typeof el.addEventListener !== 'function') return undefined;
      const markIntent = e => {
        const up = e.type === 'wheel' ? e.deltaY < 0
          : e.type === 'keydown' ? ['ArrowUp', 'PageUp', 'Home'].includes(e.key)
          : true;
        if (up) intentRef.current = Date.now() + SCROLL_INTENT_MS;
      };
      el.addEventListener('wheel', markIntent, { passive: true });
      el.addEventListener('touchmove', markIntent, { passive: true });
      el.addEventListener('keydown', markIntent);
      let ro = null;
      const col = contentRef.current;
      if (col && typeof globalThis.ResizeObserver === 'function') {
        ro = new globalThis.ResizeObserver(() => {
          if (stickRef.current) snap();
        });
        try { ro.observe(col); } catch {}
      }
      return () => {
        el.removeEventListener('wheel', markIntent);
        el.removeEventListener('touchmove', markIntent);
        el.removeEventListener('keydown', markIntent);
        if (ro) {
          try { ro.disconnect(); } catch {}
        }
      };
    }, [enabled]);
    return { contentRef, onScroll, snap };
  }

  function SubagentWorkspaceView({
    initialSessionId = '',
    homeSignal = 0,
    renderHome = null,
    shellNav = null,
    conversationId = '',
    embeddedScope,
    embeddedBound = false,
    embeddedHostKind = '',
    onEmbeddedScopeChange,
    mode = 'fullscreen',
    nativeTab = false,
    dialogOpen = false,
    visible = true,
    onClose,
    onToggleFullscreen,
    onOpenNewRunDraft,
    onSelectionChange,
    panelActions = [],
    searchOpen,
    onSearchOpen,
    onOpenHealth
  }) {
    useUiLocale(R);
    const isDocked = mode === 'docked';
    const isEmbedded = Boolean(adapter?.embedded);
    const wsRef = R.useRef(null);
    const [containerWidth, setContainerWidth] = R.useState(() => globalThis.innerWidth || 0);
    const wideScreen = !isDocked && containerWidth >= 1280;
    // Subagents belong to the main conversation: docked uses the live route, fullscreen inherits the aux pane's conversation.
    const activeConvId = conversationId || (isDocked ? adapter.currentConversationId() : '');
    const [scopeMode, setScopeMode] = R.useState(() => (isEmbedded && embeddedScope === 'session' && activeConvId ? 'session' : 'all'));
    const effectiveScopeMode = isEmbedded
      ? (embeddedScope === 'session' && activeConvId ? 'session' : 'all')
      : scopeMode;
    R.useEffect(() => {
      if (isEmbedded && scopeMode !== effectiveScopeMode) setScopeMode(effectiveScopeMode);
    }, [isEmbedded, scopeMode, effectiveScopeMode]);
    const embeddedSweepKey = isEmbedded ? `${embeddedHostKind || ''}:${effectiveScopeMode}:${activeConvId || ''}` : '';
    const [sweepCutoff, setSweepCutoff] = R.useState(() => (isEmbedded ? readEmbeddedSweepCutoff(embeddedSweepKey) : 0));
    const [showAllHistory, setShowAllHistory] = R.useState(false);
    // In the workbench this covers the moment before refreshed rows carry the saved dismissal. The panel keeps it itself.
    const [dismissed, setDismissed] = R.useState(() => (isEmbedded ? readEmbeddedDismissed() : {}));
    const prevSweepKeyRef = R.useRef(embeddedSweepKey);
    R.useEffect(() => {
      if (!isEmbedded || prevSweepKeyRef.current === embeddedSweepKey) return;
      prevSweepKeyRef.current = embeddedSweepKey;
      setSweepCutoff(readEmbeddedSweepCutoff(embeddedSweepKey));
      setShowAllHistory(false);
    }, [isEmbedded, embeddedSweepKey]);
    const [search, setSearch] = R.useState('');
    // The host panel folds the search field away. Folding it also ends the search, or the list would stay short for no visible reason.
    R.useEffect(() => {
      if (searchOpen) searchInputRef.current?.focus?.();
      else if (searchOpen === false) setSearch('');
    }, [searchOpen]);
    const [showArchived, setShowArchived] = R.useState(false);
    const [archivedView, setArchivedViewState] = R.useState(false);
    const [rowMenu, setRowMenu] = R.useState(null);
    const menuTriggerRef = R.useRef(null);
    const [renaming, setRenaming] = R.useState(null);
    const [undoToast, setUndoToast] = R.useState(null);
    const undoTimerRef = R.useRef(null);
    const [pendingForkSessionId, setPendingForkSessionId] = R.useState('');
    const [composerFor, setComposerFor] = R.useState([]);
    R.useEffect(() => () => {
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    }, []);
    const showUndoToast = toast => {
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
      setUndoToast(toast);
      undoTimerRef.current = setTimeout(() => {
        undoTimerRef.current = null;
        setUndoToast(null);
      }, 6000);
      undoTimerRef.current?.unref?.();
    };
    const [selectedId, setSelectedId] = R.useState(() => initialSessionId || '');
    const drawer = useHistoryDrawerState(R, { isDocked, containerWidth });
    const { sidebarOpen, setSidebarOpen, histOverlay } = drawer;
    const [quotaNow, setQuotaNow] = R.useState(Date.now);
    R.useEffect(() => {
      if (!adapter?.embedded) return undefined;
      const timer = setInterval(() => setQuotaNow(Date.now()), 60_000);
      timer?.unref?.();
      return () => clearInterval(timer);
    }, []);
    R.useEffect(() => cancelHoverPrefetch, []);
    R.useEffect(() => {
      if (isDocked || (!sidebarOpen && selectedId)) cancelHoverPrefetch();
    }, [isDocked, sidebarOpen, selectedId]);
    const [draft, setDraft] = R.useState(() => (initialSessionId ? draftStore.get(initialSessionId).draft : ''));
    const [quotes, setQuotes] = R.useState(() => (initialSessionId ? draftStore.get(initialSessionId).quotes : []));
    const [selectionQuote, setSelectionQuote] = R.useState(null);
    const [routes, setRoutes] = R.useState({});
    const [sending, setSending] = R.useState(false);
    const enqueueCommand = R.useRef(null);
    const sentPrompts = R.useRef(new Map()); // item and revision -> what the user typed; the service only shows a redacted copy
    const steerCommands = R.useRef(new Map());
    const [aborting, setAborting] = R.useState(false);
    const [actionError, setActionError] = R.useState(null);
    const [armedAction, setArmedAction] = R.useState(null);
    const [copiedKey, setCopiedKey] = R.useState('');
    const turnState = useTurnState(R);
    const [ctxOpen, setCtxOpen] = R.useState(false);
    const [speedOpen, setSpeedOpen] = R.useState(false);
    const [permOpen, setPermOpen] = R.useState(false);
    const permTriggerRef = R.useRef(null);
    const [moreOpen, setMoreOpen] = R.useState(false);
    const [moreArchiveArmed, setMoreArchiveArmed] = R.useState(false);
    const [diagOpen, setDiagOpen] = R.useState(false);
    const [diagTick, setDiagTick] = R.useState(0);
    const [archiving, setArchiving] = R.useState(false);
    const archivingRef = R.useRef(false);
    R.useEffect(() => {
      if (!diagOpen) return undefined;
      const timer = setInterval(() => setDiagTick(n => n + 1), 1000);
      timer?.unref?.();
      return () => clearInterval(timer);
    }, [diagOpen]);
    const [wakeParentOverrideBySession, setWakeParentOverrideBySession] = R.useState({});
    const [queueEdit, setQueueEdit] = R.useState(null);
    const [pendingPermBySession, setPendingPermBySession] = R.useState({});
    const [ttlTick, setTtlTick] = R.useState(0);
    const [stickToBottom, setStickToBottom] = R.useState(true);
    const [unseenCount, setUnseenCount] = R.useState(0);
    const [wtView, setWtView] = R.useState(false);
    const [wsNotice, setWsNotice] = R.useState('');
    const [clearing, setClearing] = R.useState(false);
    const [historyEpoch, setHistoryEpoch] = R.useState(0);
    const [clearError, setClearError] = R.useState('');
    const [detailError, setDetailError] = R.useState(null);
    const [exampleCopied, setExampleCopied] = R.useState(false);
    const copiedTimerRef = R.useRef(null);
    const exampleCopiedTimerRef = R.useRef(null);
    R.useEffect(() => () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      if (exampleCopiedTimerRef.current) clearTimeout(exampleCopiedTimerRef.current);
    }, []);
    const [detailRetrying, setDetailRetrying] = R.useState(false);
    const moreRef = R.useRef(null);
    const moreBtnRef = R.useRef(null);
    const searchInputRef = R.useRef(null);
    const selectedIdRef = R.useRef(selectedId);
    selectedIdRef.current = selectedId;
    const draftRef = R.useRef(draft);
    draftRef.current = draft;
    const quotesRef = R.useRef(quotes);
    quotesRef.current = quotes;

    const transferRevision = R.useRef(0);
    const answerRevision = R.useRef(0);
    // Keep the receipt ticket with its source draft or explicit answer across re-renders and session switches.
    const pendingFresh = R.useRef(new Map());
    const freshSlot = (sid, explicitSlot = '') => (explicitSlot ? `answer:${sid}:${explicitSlot}` : `draft:${sid}`);
    function frozenDispatch(sid, revision, explicitSlot = '') {
      if (revision === undefined) return null;
      const entry = pendingFresh.current.get(freshSlot(sid, explicitSlot));
      return entry && entry.revision === revision ? entry.dispatch : null;
    }
    function clearPendingFresh(sid, onlyDraft = false) {
      if (!sid) return;
      pendingFresh.current.delete(freshSlot(sid));
      if (onlyDraft) return;
      const prefix = `answer:${sid}:`;
      for (const key of pendingFresh.current.keys()) {
        if (key.startsWith(prefix)) pendingFresh.current.delete(key);
      }
    }
    function saveDraft(sid, value) {
      draftStore.set(sid, value);
      if (!frozenDispatch(sid, draftStore.getRev(sid))) pendingFresh.current.delete(freshSlot(sid));
    }
    function invalidateTransfer() {
      transferRevision.current++;
      setActionError(prev => prev?.retry || prev?.direct ? null : prev);
    }
    function invalidateAnswer() {
      answerRevision.current++;
      setActionError(prev => prev?.retry || prev?.direct ? null : prev);
    }
    const updateDraft = next => {
      invalidateTransfer();
      const value = typeof next === 'function' ? next(draftRef.current) : next;
      draftRef.current = value;
      setDraft(value);
      if (selectedIdRef.current) {
        saveDraft(selectedIdRef.current, { draft: value, quotes: quotesRef.current });
      }
    };

    const updateQuotes = next => {
      invalidateTransfer();
      const value = typeof next === 'function' ? next(quotesRef.current) : next;
      quotesRef.current = value;
      setQuotes(value);
      if (selectedIdRef.current) {
        saveDraft(selectedIdRef.current, { draft: draftRef.current, quotes: value });
      }
    };

    const clearSessionDraft = (sid, expectedRev) => {
      if (!sid) return;
      if (expectedRev !== undefined && !draftStore.clearIfRev(sid, expectedRev)) return;
      if (expectedRev === undefined) draftStore.delete(sid);
      clearPendingFresh(sid, true);
      if (selectedIdRef.current === sid) {
        draftRef.current = '';
        quotesRef.current = [];
        setDraft('');
        setQuotes([]);
      }
    };

    const selectSession = nextSid => {
      const normalized = nextSid || '';
      const prevSid = selectedIdRef.current;
      if (normalized === prevSid) return;
      closeTransfer();
      if (prevSid) {
        saveDraft(prevSid, { draft: draftRef.current, quotes: quotesRef.current });
      }
      selectedIdRef.current = normalized;
      if (prevSid && !normalized) onSelectionChange?.('');
      const restored = normalized ? draftStore.get(normalized) : { draft: '', quotes: [] };
      draftRef.current = restored.draft;
      quotesRef.current = restored.quotes;
      setSelectedId(normalized);
      setDraft(restored.draft);
      setQuotes(restored.quotes);
      setSelectionQuote(null);
    };

    // Data-sliced subscription: a streamed delta of another session (or the settings page) never
    // re-renders this workspace; only the selected session's summary row, detail and turns do.
    const subDetail = selectedId ? store.state.details.get(selectedId) : null;
    const subLatestRunId = selectedId ? (store.state.sessions || []).find(s => s.sessionId === selectedId)?.latestRunId : '';
    const subRunIds = (Array.isArray(subDetail?.runs) ? subDetail.runs : []).map(r => r?.runId).filter(Boolean);
    useStoreSlices(R, store, [
      'sessions',
      'settings',
      'status',
      selectedId && `session:${selectedId}`,
      selectedId && `detail:${selectedId}`,
      subLatestRunId && `run:${subLatestRunId}`,
      subLatestRunId && `prompt:${subLatestRunId}`,
      ...subRunIds.map(id => `run:${id}`),
      ...subRunIds.map(id => `prompt:${id}`)
    ]);

    const { closeHistory, toggleHistory } = useHistoryDrawerEffects(R, { isDocked, drawer });

    const scrollRef = R.useRef(null);
    const inputRef = R.useRef(null);
    const stickRef = R.useRef(true);
    const focusComposerRef = R.useRef(false);
    const focusBody = () => {
      const focus = () => {
        const input = inputRef.current;
        const target = input && !input.disabled ? input : scrollRef.current || wsRef.current;
        target?.focus?.({ preventScroll: true });
      };
      if (globalThis.requestAnimationFrame) globalThis.requestAnimationFrame(focus);
      else setTimeout(focus, 0);
    };
    const seenItemIdsRef = R.useRef({ selectedId: '', ids: new Set() });
    const turnRefs = useTurnRefs(R);
    const scroll = { stickToBottom, unseenCount, stickRef, setStickToBottom, setUnseenCount, scrollRef };
    const { contentRef: colRef, onScroll: onStreamScroll, snap: snapToBottom } = useStickToBottom({
      scrollRef,
      stickRef,
      enabled: (isDocked || Boolean(selectedId)) && (!wtView || wideScreen),
      onStickChange: atBottom => {
        setStickToBottom(atBottom);
        if (atBottom) setUnseenCount(0);
      }
    });

    // Sync external initialSessionId prop changes
    R.useEffect(() => {
      if (initialSessionId && initialSessionId !== selectedIdRef.current) {
        selectSession(initialSessionId);
        setActionError(null);
        stickRef.current = true;
        setStickToBottom(true);
        setUnseenCount(0);
      }
    }, [initialSessionId]);

    // The session list is the home page. The surrounding page asks for it by bumping `homeSignal`.
    const homeSignalRef = R.useRef(homeSignal);
    R.useEffect(() => {
      if (homeSignalRef.current === homeSignal) return;
      homeSignalRef.current = homeSignal;
      setWtView(false);
      setActionError(null);
      selectSession('');
    }, [homeSignal]);
    const onboardingReopenSeq = store.state.onboardingReopenSeq || 0;
    const onboardingReopenRef = R.useRef(onboardingReopenSeq);
    R.useEffect(() => {
      if (onboardingReopenRef.current === onboardingReopenSeq) return;
      onboardingReopenRef.current = onboardingReopenSeq;
      setWtView(false);
      setActionError(null);
      selectSession('');
    }, [onboardingReopenSeq]);
    const noSelection = !isDocked && !selectedId;
    // Pages that can start work get a permanent sidebar and a composer as their home page.
    const hasShell = !isDocked && !isEmbedded && typeof renderHome === 'function';
    const [homeFocus, setHomeFocus] = R.useState(0);
    const [filtersOpen, setFiltersOpen] = R.useState(false);

    const [hostFilter, setHostFilter] = R.useState('');
    const [backendFilter, setBackendFilter] = R.useState('');
    const allSessions = store.state.sessions || [];
    const listLoaded = store.state.sessionsLoaded !== false;
    const lastViewedMap = store.getLastViewed?.();
    const inboxRevision = store.getSliceVersion?.(['sessions']);
    const inbox = R.useMemo(() => ({ lastViewedMap, now: Date.now() }), [allSessions, lastViewedMap, inboxRevision]);
    const sessionScoped = effectiveScopeMode === 'session' && Boolean(activeConvId);
    const query = search.trim();
    const scopeId = sessionScoped ? activeConvId : '';
    const embeddedScopeSig = isEmbedded ? `${effectiveScopeMode}:${scopeId}` : '';
    const prevEmbeddedScopeSigRef = R.useRef(embeddedScopeSig);
    R.useEffect(() => {
      if (!isEmbedded || prevEmbeddedScopeSigRef.current === embeddedScopeSig) return;
      prevEmbeddedScopeSigRef.current = embeddedScopeSig;
      setHistoryEpoch(n => n + 1);
      if (typeof store.refreshSessions === 'function') {
        void store.refreshSessions({ conversationId: scopeId }).catch(() => {});
      }
    }, [isEmbedded, embeddedScopeSig, scopeId]);
    const revision = R.useMemo(() => JSON.stringify([historyEpoch, store.state.reconnecting,
      allSessions.map(s=>[s.sessionId,s.latestRunId,s.status,s.latestRunStatus,s.latestStatusPhase,s.latestExecutionPhase,s.latestVerificationStatus,s.turnCount,s.title,s.pinned,s.pinnedAt])]),
      [historyEpoch,allSessions,store.state.reconnecting]);
    const effectiveArchivedView = hasShell && archivedView;
    const options = {query, hostKind:hostFilter, conversationId:scopeId, revision, backend:backendFilter};
    const needPage = !!(query || hostFilter || backendFilter || allSessions.length>=50);
    const recent = useHistory(R,store,{...options,enabled:(sidebarOpen || noSelection) && needPage && !effectiveArchivedView,archived:false});
    const archive = useHistory(R,store,{...options,enabled:(sidebarOpen || noSelection) && (showArchived || effectiveArchivedView),archived:true});
    const setArchivedView = next => {
      const val = Boolean(next);
      if (!val) archive.reset?.();
      setRowMenu(null);
      setRenaming(null);
      setArchivedViewState(val);
    };
    const showHostNative = store.state.settings?.global?.showHostNativeSubagents !== false;
    const filteredSessions = R.useMemo(() => {
      const live = new Map(allSessions.map(s=>[s.sessionId,s]));
      const rows = new Map();
      function add(s, pageHit) {
        if (!s || store.isDeletedLocally?.(s.sessionId)) return;
        if (!matchesHistoryFilters(s, backendFilter, '', pageHit)) return;
        if (!showHostNative && s?.origin === 'host-native') return;
        if (hostFilter && (s.hostKind || 'antigravity') !== hostFilter) return;
        if (isEmbedded) {
          if (scopeId && s.conversationId !== scopeId) return;
        } else if (scopeId && scopeId !== s.conversationId && (s.conversationId || (s.hostKind && s.hostKind !== 'antigravity') || !isRunningStatus(getEffectiveStatus(s)))) {
          return;
        }
        if (effectiveArchivedView) {
          if (s.status === 'archived' || s.archived === true) rows.set(s.sessionId, s);
          return;
        }
        if (s.status !== 'archived' || showArchived) rows.set(s.sessionId,s);
      }
      if (effectiveArchivedView) {
        for (const s of archive.rows || []) add(live.get(s.sessionId) || s, s);
        if (!query) for (const s of allSessions) {
          if (s.status === 'archived' || s.archived === true) add(s);
        }
        return [...rows.values()];
      }
      // Preserve active sessions outside the first page; a server search must
      // never be filtered again by the smaller local set of text fields.
      if (!query) for (const s of allSessions) {
        if (s.status !== 'archived' && (!needPage || !recent.rows || isInboxRunning(s))) add(s);
      }
      if (needPage) for (const s of recent.rows || []) add(live.get(s.sessionId) || s, s);
      if (showArchived) for (const s of archive.rows || []) add(live.get(s.sessionId) || s);
      return [...rows.values()];
    }, [allSessions, showHostNative, hostFilter, backendFilter, query, showArchived, effectiveArchivedView, scopeId, needPage, recent.rows, archive.rows, isEmbedded]);

    const embeddedSweepStats = R.useMemo(() => {
      if (!isEmbedded) return { visibleSessions: filteredSessions, canSweep: false, sweptCount: 0 };
      let sweptCount = 0;
      let sweepableVisible = 0;
      const visible = [];
      for (const s of filteredSessions) {
        const swept = isEmbeddedSweptRow(s, sweepCutoff, dismissed);
        if (swept) {
          sweptCount++;
          if (showAllHistory || query || showArchived) visible.push(s);
        } else {
          visible.push(s);
          if (isEmbeddedSweepableRow(s)) sweepableVisible++;
        }
      }
      // Pages run from new to old. Once one reaches the swept rows, the next holds nothing that would show.
      const restSwept = !showAllHistory && !query && !showArchived && sweepCutoff > 0
        && (recent.rows || []).some(s => Number(s.updatedAt || 0) <= sweepCutoff);
      return { visibleSessions: visible, canSweep: sweepableVisible > 0, sweptCount, restSwept };
    }, [isEmbedded, filteredSessions, sweepCutoff, dismissed, showAllHistory, query, showArchived, recent.rows]);

    // How many have finished in all. The rows of the page and the total are from the same moment. Unknown until they arrive.
    const finishedTotal = R.useMemo(() => {
      const finished = groupHistory(filteredSessions, sessionScoped, inbox, dismissed).finishedSessions.length;
      if (!needPage) return finished;
      if (!recent.rows) return null;
      if (!recent.cursor || !Number.isInteger(recent.total)) return finished;
      const loaded = recent.rows.filter(s => s.status !== 'archived');
      return recent.total - loaded.length + groupHistory(loaded, sessionScoped, inbox, dismissed).finishedSessions.length;
    }, [filteredSessions, sessionScoped, inbox, dismissed, needPage, recent.rows, recent.cursor, recent.total]);

    const rawSelectedRow = selectedId
      ? (allSessions.find(s => s.sessionId === selectedId) || store.state.details.get(selectedId)?.session || null)
      : null;
    // What the same app runs in its other conversations. Opening one of these keeps the list on this conversation.
    const otherSessions = R.useMemo(() => (isEmbedded && sessionScoped && !query && !backendFilter
      ? allSessions.filter(s => s.conversationId !== scopeId && isInboxRunning(s) && (showHostNative || s.origin !== 'host-native'))
        .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
      : []), [isEmbedded, sessionScoped, scopeId, query, backendFilter, allSessions, showHostNative]);
    const otherOpenRef = R.useRef({});
    if (selectedId && otherSessions.some(s => s.sessionId === selectedId)) otherOpenRef.current = { id: selectedId, from: scopeId };
    const otherSelected = Boolean(selectedId && sessionScoped && otherOpenRef.current.id === selectedId && otherOpenRef.current.from === scopeId);
    const outOfScopeSelected = !otherSelected && Boolean(
      isEmbedded && sessionScoped && selectedId
      && (rawSelectedRow ? rawSelectedRow.conversationId !== scopeId : !filteredSessions.some(s => s.sessionId === selectedId))
    );
    const activeSelectedId = outOfScopeSelected ? '' : selectedId;

    // Embedded scope/conversation change: immediately clear out-of-scope selection (even while paging/searching)
    R.useEffect(() => {
      if (!isEmbedded || !selectedId) return;
      if (outOfScopeSelected) {
        selectSession('');
        return;
      }
      if (otherSelected || recent.pending || archive.pending) return;
      if (!filteredSessions.some(s => s.sessionId === selectedId)) {
        selectSession('');
      }
    }, [isEmbedded, selectedId, otherSelected, outOfScopeSelected, filteredSessions, recent.pending, archive.pending]);

    // The docked pane has no list of its own, so it opens the first session in the list's visual order.
    // Everywhere else an empty selection means the home page.
    R.useEffect(() => {
      if (!isDocked) return;
      const candidates = isEmbedded ? embeddedSweepStats.visibleSessions : filteredSessions;
      if (!activeSelectedId && candidates.length > 0) {
        const grouped = groupHistory(candidates, sessionScoped);
        const firstVisible = [
          grouped.attentionSessions,
          grouped.activeSessions,
          grouped.unattributedSessions,
          grouped.finishedSessions,
          grouped.archivedSessions
        ].find(list => list.length > 0)?.[0] || candidates[0];
        if (firstVisible?.sessionId) selectSession(firstVisible.sessionId);
      }
    }, [isDocked, activeSelectedId, isEmbedded, embeddedSweepStats.visibleSessions, filteredSessions, sessionScoped]);

    // Explicit, non-silent detail loading: failures surface as `detailError` with a retry button
    const loadDetailSafe = async sid => {
      if (!sid) return null;
      try {
        const res = await store.loadSessionDetail(sid);
        if (selectedIdRef.current === sid) setDetailError(null);
        return res;
      } catch (err) {
        if (selectedIdRef.current===sid && err?.code==='session-not-found' && adapter?.web && !adapter.embedded) {
          selectSession('');
          setActionError({ message: msg('上次会话已不存在，请从历史列表中选择。') });
          return null;
        }
        if (selectedIdRef.current === sid && err?.code !== 'cdp-reconnected') {
          setDetailError({
            cause: err, message: msg('加载会话记录失败'),
            code: typeof err?.code === 'string' ? err.code : '',
            status: Number(err?.status) || 0
          });
        }
        return null;
      }
    };

    const retryDetail = async () => {
      if (!selectedId || detailRetrying) return;
      setDetailRetrying(true);
      try {
        await loadDetailSafe(selectedId);
      } finally {
        setDetailRetrying(false);
      }
    };

    // Load full session detail when selectedId changes (and report it to the host: aux tab / fullscreen dock)
    R.useEffect(() => {
      if (!selectedId || selectedIdRef.current !== selectedId) return;
      setActionError(null);
      setDetailError(null);
      onSelectionChange?.(selectedId);
      void loadDetailSafe(selectedId);
    }, [selectedId]);

    // Subscribe to live events for the active run & load older turns' events on demand
    const detail = activeSelectedId ? store.state.details.get(activeSelectedId) : null;
    const summaryRow = activeSelectedId ? (allSessions.find(s => s.sessionId === activeSelectedId) || null) : null;
    const session = detail?.session || summaryRow || null;
    const selectedRow = summaryRow || (activeSelectedId ? filteredSessions.find(s => s.sessionId === activeSelectedId) : null) || session;
    const viewedEnd = selectedRow && !isInboxRunning(selectedRow)
      ? selectedRow.latestEndedAt || selectedRow.updatedAt : null;
    R.useEffect(() => {
      if (!visible || dialogOpen || !selectedId || selectedRow?.origin === 'host-native') return;
      const markVisible = () => {
        if (!globalThis.document?.hidden) store.markSessionViewed?.(selectedId);
      };
      markVisible();
      globalThis.document?.addEventListener?.('visibilitychange', markVisible);
      return () => globalThis.document?.removeEventListener?.('visibilitychange', markVisible);
    }, [visible, dialogOpen, selectedId, viewedEnd, selectedRow?.origin]);
    const runs = Array.isArray(detail?.runs) ? detail.runs : [];
    const latestRun = runs[runs.length - 1] || null;
    // The list reads a host's own subagents without their turns.
    const latestRunId = (summaryRow?.origin === 'host-native' && latestRun?.runId) || summaryRow?.latestRunId || latestRun?.runId || '';
    // A new run may already be in the list while the detail still ends with the one before it.
    const currentPermission = (latestRun?.runId === latestRunId && latestRun?.permission)
      || summaryRow?.permission || session?.permission || '';
    const latestEvents = latestRun ? (store.state.runEvents.get(latestRun.runId) || detail?.latestRunEvents || []) : [];
    const currentEvents = latestRunId === latestRun?.runId
      ? latestEvents
      : store.state.runEvents.get(latestRunId) || [];
    const effectiveStatus = getEffectiveStatus(summaryRow || session);
    const isRunning = isRunningStatus(effectiveStatus);
    const detailRunning = isRunningStatus(latestRun?.status);
    const liveEventsVersion = latestRun?.runId
      ? (store.getRunEventsGeneration?.(latestRun.runId) ?? store.getRunVersion?.(latestRun.runId) ?? null)
      : null;
    const { showLiveBanner, liveTone, isPaused, isCompacting, isWaitingApprovalLive, liveStatusLine: agentLine, liveUsage } = describeLiveStatus({
      currentEvents, latestEvents, summaryRow, session, latestRun, isRunning, eventsGeneration: liveEventsVersion
    });

    const liveStatusLine = isRunning && !isCompacting && (isVerifying(summaryRow) ||
      (latestRun?.runId === latestRunId && latestRun?.executionPhase === 'verifying'))
      ? t('正在验证改动') : agentLine;

    // Lightweight safety net against transient CDP push loss: while the selected session has no loaded
    // turns (every 2s) it re-syncs its detail. While running, the 4s tick is only a push keep-alive
    // check: nothing is fetched as long as live pushes arrived within LIVE_KEEPALIVE_MS; after that the
    // running turn is caught up incrementally, and a full detail reload only happens when the summary
    // disagrees with the detail or the detail is older than FULL_RESYNC_MS. Stops once terminal.
    const isReadOnlyNative = session?.origin === 'host-native' || selectedRow?.origin === 'host-native';
    const basePollMs = selectedId && (!detail || runs.length === 0)
      ? 2000
      : (selectedId && (isRunning || detailRunning) ? 4000 : 0);
    const pollMs = isReadOnlyNative && basePollMs === 4000 ? 2500 : basePollMs;
    const pollStateRef = R.useRef({ isRunning, detailRunning, liveRunId: '', hasTurns: false, isReadOnlyNative: false });
    pollStateRef.current = { isRunning, detailRunning, liveRunId: latestRunId, hasTurns: runs.length > 0, isReadOnlyNative };
    R.useEffect(() => {
      if (!selectedId || !pollMs) return undefined;
      const sid = selectedId;
      const timer = setInterval(() => {
        if (globalThis.document?.hidden) return;
        if (store.isDetailLoading?.(sid)) return;
        const st = pollStateRef.current;
        if (!st.isReadOnlyNative && st.hasTurns && st.liveRunId && typeof store.liveIdleMs === 'function') {
          const consistent = st.isRunning === st.detailRunning;
          if (consistent && store.liveIdleMs(st.liveRunId) < LIVE_KEEPALIVE_MS) return;
          const detailAge = typeof store.detailAgeMs === 'function' ? store.detailAgeMs(sid) : Infinity;
          if (consistent && typeof store.syncRunEvents === 'function' && detailAge < FULL_RESYNC_MS) {
            void store.syncRunEvents(st.liveRunId).catch(() => {});
            return;
          }
        }
        void loadDetailSafe(sid).then(() => {
          // Summary row stuck "running" while the detail already reached a terminal state -> resync list once
          const st = pollStateRef.current;
          if (st.isRunning && !st.detailRunning) void store.refreshSessions().catch(() => {});
        });
      }, pollMs);
      return () => clearInterval(timer);
    }, [selectedId, pollMs]);
    // listSessions exposes `worktreeStatus`; getSession exposes the raw `worktree` row (`status`).
    const wtStatus = summaryRow?.worktreeStatus || detail?.session?.worktree?.status || session?.worktreeStatus || '';
    const wtLanding = (summaryRow || detail?.session || session)?.worktreeLanding || null;
    const wtOwner = mergingAgent(session);
    // A merge can still be looked at after its worktree is gone.
    const hasWorktree = !isReadOnlyNative && Boolean(session?.worktreePath && wtStatus && (wtStatus !== 'cleaned' || wtLanding?.commit));
    const archived = (summaryRow || session)?.status === 'archived';
    const isCancelUnconfirmed = effectiveStatus === 'cancel_unconfirmed' || latestRun?.status === 'cancel_unconfirmed';
    const composerDisabledReason = isReadOnlyNative ? t('宿主内置子代理 · 只读观测')
      : adapter?.readOnly ? t('当前宿主仅支持查看')
      : wtStatus === 'cleaned' ? t('独立工作区已清理，无法续聊')
      : archived ? t('该会话已清理，请先恢复会话后再继续追问')
      : isCancelUnconfirmed ? t('等待进程回收，暂不可发送追问') : '';
    const localQueue = selectedId ? queuedBySession.get(selectedId) : null;
    const daemonQueue = detail?.queuedFollowUps?.[0] || detail?.queuedFollowUp;
    const queueItems = detail?.queuedFollowUps?.length ? detail.queuedFollowUps : [daemonQueue || localQueue].filter(Boolean);
    const supportsQueueUpdate = store.supportsMethod?.('runs.queue.update') === true;
    const queueTarget = item => ({ sessionId: selectedId, ...(item.itemId ? { itemId: item.itemId } : {}), expectedRevision: item.revision });
    const canEnqueueFollowUp = Boolean(store.canEnqueueFollowUp?.());
    const supportsSteer = typeof store.supportsMethod === 'function' ? store.supportsMethod('runs.steer') : true;
    // Too narrow for the list beside it: the session keeps the look of its row and moves to the top.
    const panelHead = isEmbedded && histOverlay && Boolean(activeSelectedId);
    const view = { selectedId, session, latestRun, currentPermission, isDocked, isRunning, isReadOnlyNative, sending,
      composerDisabledReason, diagnosticsInMenu: isDocked || panelHead };
    const supportsClearCooldown = typeof store.supportsMethod === 'function' ? store.supportsMethod('backend.clearCooldown') : true;
    const backendHealth = session?.backend ? store.state.status?.backendHealth?.[session.backend] : null;
    // The limit of another Gemini model does not concern this session.
    const sessionBackendHealth = backendHealth?.state === 'cooldown' && !coolsModel(backendHealth, session.backend, session.model)
      ? { ...backendHealth, state: 'ok' } : backendHealth;
    const [quotaWakeRunId, setQuotaWakeRunId] = R.useState('');
    const [quotaResume, setQuotaResume] = R.useState(null);
    const switches = store.state.status?.quotaSwitches;
    const failedResume = latestRun && ['failed', 'auth_required'].includes(latestRun.status) && isAccountResumeError(latestRun)
      ? (quotaResume?.sessionId === selectedId && quotaResume.runId === latestRun.runId ? quotaResume
        : Object.values(switches || {}).find(row => row.targetRunId === latestRun.runId && row.sessionId === selectedId))
      : null;
    const isSessionQuotaFailed = Boolean(failedResume || latestRun?.status === 'paused_quota'
      || QUOTA_PAUSE_CODES.includes(latestRun?.errorCode));
    const hostKind = session?.hostKind || summaryRow?.hostKind || 'antigravity';
    const showWakeParent = !isReadOnlyNative && !adapter?.readOnly && !adapter?.embedded
      && hostKind === 'antigravity' && Boolean(session?.conversationId)
      && store.state.status?.wakeupCapability?.nativePushAvailable !== false;
    const retryWakeParent = showWakeParent && (wakeParentOverrideBySession[selectedId] ?? true);
    const resumeWakeParent = showWakeParent && (wakeParentOverrideBySession[selectedId]
      ?? (session.conversationId === activeConvId || isSessionQuotaFailed));
    const quota = getQuotaState({
      view, runs, supportsClearCooldown, sessionBackendHealth, isSessionQuotaFailed,
      sessions: allSessions, failedResume, supportsHandoffSummary: store.supportsMethod?.('sessions.handoffSummary') === true
        && (!store.hostScoped || store.supportsMethod('handoff.start'))
    });
    quota.hintId = drawer.histPanelIdRef.current + '-quota-hint';
    if (['codex', 'claude', 'agy', 'gemini-desktop'].includes(session?.backend) && latestRun?.status === 'paused_quota' && latestRun.runId === latestRunId
        && store.supportsMethod?.('quota.awaitSwitch') && store.supportsMethod?.('quota.cancelAwaitSwitch')) {
      quota.accountSwitch = switches?.[latestRunId] || { state: 'idle' };
    }
    const { nativeSid } = quota;
    const cleanRetry = !isRunning && latestRun?.runId === latestRunId && canCleanRetry({
      session, runs, latestRun, latestEvents, nativeSid, isSessionQuotaFailed, isCancelUnconfirmed
    });
    const canResume = Boolean(!session?.startFingerprint?.ephemeral && (nativeSid || isRunning || detailRunning));
    const confirmed = latestRun?.status === 'completed' && latestRun.runId === latestRunId;
    const route = session && workspaceRoute(store.state, confirmed ? {
      ...session, effort: latestRun.effort ?? session.effort, model: latestRun.model ?? session.model
    } : session, routes[selectedId], next => {
      clearPendingFresh(selectedId);
      setRoutes(prev => ({ ...prev, [selectedId]: next }));
      if (selectedIdRef.current === selectedId) {
        setActionError(null);
        closeTransfer();
      }
    }, canResume, pendingPermBySession[selectedId] || currentPermission || 'read-only', sending || Boolean(composerDisabledReason), cleanRetry);
    const effectiveWakeParent = route?.fresh ? retryWakeParent : resumeWakeParent;
    const sourceRun = isRunning || detailRunning
      ? runs.findLast(run => run.status === 'completed') : latestRun;
    const forkDisabledReason = adapter?.readOnly ? t('当前宿主仅支持查看')
      : session?.backend === 'gemini-desktop' ? t('Gemini Desktop 会话暂不支持分叉')
      : archived ? t('请先恢复会话再创建分叉')
      : isRunning || detailRunning || effectiveStatus === 'cancel_unconfirmed' ? t('请等当前任务结束后再创建分叉')
      : session?.worktreePath ? t('带独立工作区的会话暂不支持分叉')
      : !canResume ? t('后端会话 ID 就绪后可创建分叉') : '';
    const forkPermission = session?.backend === 'agy' ? currentPermission : route?.fresh
      ? (backendProfile(store.state.settings, session.backend).options.includes(route.permission) ? route.permission : 'read-only')
      : pendingPermBySession[selectedId] || currentPermission;
    const forkKey = JSON.stringify(['fork', selectedId, latestRunId, draftStore.getRev(selectedId), forkPermission, retryWakeParent]);
    const stopKey = `stop:${selectedId}:${latestRunId}`;
    const archiveKey = `archive:${selectedId}:${latestRunId}`;
    const forkArmed = armedAction?.key === forkKey && armedAction.until > Date.now();
    const stopArmed = armedAction?.key === stopKey && armedAction.until > Date.now();
    const archiveArmed = armedAction?.key === archiveKey && armedAction.until > Date.now();

    R.useEffect(() => {
      if (!armedAction) return;
      const timer = setTimeout(() => {
        setArmedAction(current => current === armedAction ? null : current);
      }, Math.max(0, armedAction.until - Date.now()));
      return () => clearTimeout(timer);
    }, [armedAction]);
    R.useEffect(() => { setArmedAction(null); }, [selectedId, latestRunId]);
    R.useEffect(() => {
      const root = wsRef.current;
      let prevWidth = 0;
      const measure = width => {
        if (width === prevWidth) return;
        prevWidth = width;
        if (width > 0) {
          setContainerWidth(width);
          resizeDraft(inputRef.current, draftRef.current);
        }
      };
      const resize = () => measure(root?.clientWidth ?? globalThis.innerWidth ?? 0);
      resize();
      if (root && typeof globalThis.ResizeObserver === 'function') {
        const observer = new globalThis.ResizeObserver(entries => {
          const width = entries[0]?.contentRect?.width ?? root.clientWidth;
          measure(width);
        });
        observer.observe(root);
        return () => observer.disconnect();
      }
      if (isDocked) return;
      globalThis.addEventListener?.('resize', resize);
      return () => globalThis.removeEventListener?.('resize', resize);
    }, [isDocked]);
    R.useLayoutEffect(() => {
      if (visible) resizeDraft(inputRef.current, draft);
    }, [selectedId, draft, containerWidth, visible]);
    R.useEffect(() => {
      if (!visible) return;
      const doc = globalThis.document;
      const restoreHeight = () => {
        if (!doc?.hidden) resizeDraft(inputRef.current, draftRef.current);
      };
      doc?.addEventListener?.('visibilitychange', restoreHeight);
      return () => doc?.removeEventListener?.('visibilitychange', restoreHeight);
    }, [visible]);

    // Leave the embedded Worktree review whenever the selection changes or its worktree is gone
    R.useEffect(() => {
      setWtView(false);
      setWsNotice('');
      setMoreOpen(false);
      setMoreArchiveArmed(false);
      setDiagOpen(false);
      setQueueEdit(null);
    }, [selectedId]);
    useDockedMenu(R, { moreOpen, setMoreOpen, setMoreArchiveArmed, moreBtnRef, moreRef });
    R.useEffect(() => {
      if (isDocked || dialogOpen || !visible) return undefined;
      const onSearchShortcut = e => {
        if (e.defaultPrevented || e.shiftKey || e.repeat) return;
        if (!adapter?.web && e.target?.isConnected && e.target !== globalThis.document?.body
            && !wsRef.current?.contains?.(e.target)) return;
        if (typeof document !== 'undefined' && document.querySelector?.('[role="dialog"][aria-modal="true"]')) return;
        if (e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229) return;
        const isCmdK = (e.metaKey || e.ctrlKey) && !e.altKey && String(e.key || '').toLowerCase() === 'k';
        const tag = String(e.target?.tagName || '').toLowerCase();
        const isEditable = tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(e.target?.isContentEditable);
        const isSlash = e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !isEditable;
        if (!isCmdK && !isSlash) return;
        e.preventDefault();
        if (!sidebarOpen) setSidebarOpen(true);
        onSearchOpen?.(true);
        setTimeout(() => { searchInputRef.current?.focus?.(); }, 0);
      };
      const target = typeof window !== 'undefined' && typeof window.addEventListener === 'function' ? window : globalThis;
      if (typeof target?.addEventListener !== 'function') return undefined;
      target.addEventListener('keydown', onSearchShortcut);
      return () => target.removeEventListener('keydown', onSearchShortcut);
    }, [isDocked, dialogOpen, sidebarOpen, visible]);
    R.useEffect(() => {
      if (!ctxOpen) return undefined;
      setTtlTick(n => n + 1);
      const timer = setInterval(() => setTtlTick(n => n + 1), 1000);
      return () => clearInterval(timer);
    }, [ctxOpen]);
    R.useEffect(() => {
      if (!hasWorktree) setWtView(false);
    }, [hasWorktree]);

    // Load events for all turns in session if not cached (or only assembled from live pushes)
    R.useEffect(() => {
      for (let i = 0; i < runs.length; i++) {
        const r = runs[i];
        if (!r?.runId) continue;
        const partialHistory = i < runs.length - 1 && store.isRunPartial?.(r.runId);
        if (!store.state.runEvents.has(r.runId) || partialHistory) {
          void store.loadRunEvents(r.runId).catch(() => {});
        }
      }
    }, [runs.map(r => r.runId).join(',')]);

    // Update aux tab metadata when docked
    R.useEffect(() => {
      if (!isDocked || !selectedId || !session) return;
      const nextRole = session.title || session.role || BACKEND_LABEL[session.backend] || selectedId;
      if (store.state.auxRole !== nextRole || store.state.auxStatus !== effectiveStatus) {
        store.state.auxRole = nextRole;
        store.state.auxStatus = effectiveStatus;
        store.emit();
      }
    }, [isDocked, selectedId, session?.title, session?.role, effectiveStatus]);

    useStreamTracking(R, { store, view, latestEvents, scroll, seenItemIdsRef, snapToBottom });
    const quoteDiffLine = useWorkspaceQuotes(R, {
      wtView, setWtView, wsRef, inputRef, focusComposerRef, scroll, snapToBottom,
      composerDisabledReason, updateQuotes, setSelectionQuote
    });

    const flashCopied = key => {
      setCopiedKey(key);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        setCopiedKey(k => (k === key ? '' : k));
      }, 1600);
      copiedTimerRef.current?.unref?.();
    };

    const copyText = async (txt, key) => {
      try {
        await navigator.clipboard.writeText(txt);
        flashCopied(key);
      } catch {
        void store.request('clipboard.copy', { text: txt }).then(() => flashCopied(key)).catch(() => {});
      }
    };

    const composeWithQuotes = (rawDraft) => {
      const parts = [];
      for (const q of quotes) {
        parts.push(quoteForFollowUp(q.text));
      }
      const body = normalizeLineBreaks(String(rawDraft || '')).trim();
      if (body) parts.push(body);
      return parts.join('\n\n');
    };

    const failAction = (err, fallback) => {
      const conflict = err?.conflict && typeof err.conflict === 'object' ? err.conflict : undefined;
      const conflictLabel = conflict?.title || conflict?.sessionId || '';
      let message = fallback;
      if (err?.code === 'cwd-write-conflict') {
        message = conflictLabel
          ? msg`工作目录写入冲突：会话「${conflictLabel}」正在写入同一目录，请等待其完成或前往查看。`
          : msg('工作目录写入冲突：已有其他写任务正在同一目录运行，请稍后重试。');
      } else if (err?.code === 'quota-retry-conflict') {
        message = conflictLabel
          ? msg`限额恢复冲突：该任务已在会话「${conflictLabel}」中恢复或正在恢复，请勿重复派发。`
          : msg('限额恢复冲突：该任务已有正在进行的恢复请求，请勿重复派发。');
      }
      return { code: err?.code, conflict, message, cause: conflictLabel ? null : err, receiptPending: err?.receiptPending };
    };

    function clearPendingPermission(targetSessionId) {
      setPendingPermBySession(prev => {
        if (!prev[targetSessionId]) return prev;
        const next = { ...prev };
        delete next[targetSessionId];
        return next;
      });
    }

    function transferError(err) {
      return failAction(err, msg('交接失败。请核对原会话和目录，再点「重试」。'));
    }

    async function sendFresh(text, revision, direct = false, explicitSlot = '') {
      if (sendingTransfer.current || selectedIdRef.current !== selectedId || !text.trim()) return false;
      closeTransfer();
      sendingTransfer.current = true;
      setSending(true);
      setActionError(null);
      const slot = freshSlot(selectedId, explicitSlot);
      const version = transferRevision.current;
      const answerVer = answerRevision.current;
      const current = () => version === transferRevision.current && selectedIdRef.current === selectedId
        && (explicitSlot ? answerVer === answerRevision.current : draftStore.getRev(selectedId) === revision);
      let frozen = frozenDispatch(selectedId, revision, explicitSlot);
      const skipSummary = direct || cleanRetry;
      if (!skipSummary && adapter?.embedded && !store.supportsMethod?.('handoff.start')) {
        sendingTransfer.current = false;
        setSending(false);
        setActionError({ message: msg('宿主未提供摘要交接，请打开工作台切换后端。') });
        return false;
      }
      let reading = !skipSummary && !frozen;
      try {
        const summary = reading ? await readSummary(sourceRun, 'handoff') : null;
        if (!current()) return false;
        reading = false;
        frozen ??= await freezeReceipt(receipts, 'runs.start', Object.freeze({
          ...buildFreshSessionParams(session, {
            backend: route.form.backend, ...route.params, previousPath: summary?.result.worktreePath,
            text: skipSummary ? text : summary.text + '\n\n本轮指令：\n' + text
          }, resumeCwd, route.permission, retryWakeParent),
          ...(summary && { handoffSourceRunId: sourceRun.runId })
        }));
        if (!current()) return false;
        pendingFresh.current.set(slot, { revision, dispatch: frozen });
        const accepted = await frozen(
          request => store.request('runs.start', request),
          reply => Boolean(reply?.runId && reply.sessionId && reply.sessionId !== selectedId));
        pendingFresh.current.delete(slot);
        if (!explicitSlot) clearSessionDraft(selectedId, revision);
        clearPendingPermission(selectedId);
        setRoutes(prev => ({ ...prev, [selectedId]: null }));
        if (selectedIdRef.current === selectedId) selectSession(accepted.sessionId);
        void loadDetailSafe(accepted.sessionId);
        void store.refreshSessions().catch(() => {});
        return true;
      } catch (err) {
        if (err?.receiptPending === false && frozenDispatch(selectedId, revision, explicitSlot) === frozen) {
          pendingFresh.current.delete(slot);
        }
        if (current()) setActionError({ ...transferError(err),
          retry: () => current() && sendFresh(text, revision, direct, explicitSlot),
          direct: reading ? () => current() && sendFresh(text, revision, true, explicitSlot) : null });
        return false;
      } finally {
        sendingTransfer.current = false;
        setSending(false);
      }
    }

    async function sendPrompt(explicitText, { targetSessionId = activeSelectedId, queued = null } = {}) {
      if (!session || !targetSessionId || outOfScopeSelected || sending || composerDisabledReason) return;
      if (queued && queuedBySession.get(targetSessionId) !== queued) return;
      const finalPrompt = explicitText !== undefined ? explicitText : composeWithQuotes(draft);
      if (!finalPrompt) return;
      const isExplicit = explicitText !== undefined;
      const explicitSlot = isExplicit ? (latestRunId || 'active') : '';
      const submittedRev = isExplicit ? finalPrompt : draftStore.getRev(targetSessionId);
      if (!queued && frozenDispatch(targetSessionId, submittedRev, explicitSlot)) {
        return sendFresh(finalPrompt, submittedRev, false, explicitSlot);
      }
      if (!queued && route.invalid) return setActionError({ message: msg('请填写模型名称。') });
      if (!queued && route.fresh) return sendFresh(finalPrompt, submittedRev, false, explicitSlot);
      const modelChange = queued ? queued.modelChange : route.changed ? route.params : null;
      // The reply to a queued message can get lost. Sending the same text again asks about that very message,
      // also after the run has ended, so it can never go out twice.
      const signature = JSON.stringify([targetSessionId, finalPrompt, modelChange]);
      const unconfirmed = enqueueCommand.current?.signature === signature ? enqueueCommand.current : null;
      if ((isRunning || detailRunning || unconfirmed) && explicitText === undefined) {
        if (canEnqueueFollowUp) {
          setSending(true);
          setActionError(null);
          try {
            // The permission on screen goes along: something else may change that of the session before this starts.
            const chosen = pendingPermBySession[targetSessionId];
            const permission = chosen || currentPermission;
            const command = unconfirmed || {
              signature,
              params: { sessionId: targetSessionId, ...modelChange, prompt: finalPrompt, commandId: globalThis.crypto.randomUUID(),
                notifyOnComplete: effectiveWakeParent, ...(permission ? { permission } : {}),
                // What was meant to follow this run must not start after the user stopped it.
                ...(latestRunId ? { expectedRunId: latestRunId } : {}) }
            };
            enqueueCommand.current = command;
            const accepted = await store.enqueueFollowUp(command.params);
            const queuedItem = accepted?.queued?.item || accepted?.queued;
            if (!accepted?.queued?.revision && !queuedItem?.revision && !accepted?.runId) throw new Error(t('守护进程未确认追问入队'));
            enqueueCommand.current = null;
            // After a lost reply this may be a version that was edited elsewhere, not what was typed here.
            if (!unconfirmed && queuedItem?.itemId) {
              sentPrompts.current.set(`${queuedItem.itemId}:${queuedItem.revision}`, finalPrompt);
              if (sentPrompts.current.size > SESSION_DRAFT_CACHE_MAX) {
                sentPrompts.current.delete(sentPrompts.current.keys().next().value);
              }
            }
            if (modelChange) route.reset();
            if (chosen) clearPendingPermission(targetSessionId);
            clearSessionDraft(targetSessionId, submittedRev);
            return;
          } catch (err) {
            if (err?.code === 'run-mismatch') {
              // Only an answer that names it proves that nothing was queued.
              enqueueCommand.current = null;
              if (selectedIdRef.current === targetSessionId) {
                setActionError({ code: err.code, message: msg('刚才那个任务已经结束，这条还没有发出。请看一下现在的进度，再发一次。') });
              }
              await Promise.allSettled([store.refreshSessions(), loadDetailSafe(targetSessionId)]);
              return;
            }
            // Fall back only when the bridge explicitly reports an unsupported endpoint.
            if (err?.code !== 'method-not-found' && !String(err?.message).startsWith('Unsupported RPC method: runs.enqueue')) {
              if (selectedIdRef.current === targetSessionId) setActionError(failAction(err, msg('追问入队失败')));
              return;
            }
          } finally {
            setSending(false);
          }
        }
        if (queuedBySession.has(targetSessionId)) return;
        setQueuedItem(targetSessionId, {
          text: finalPrompt, modelChange, permission: pendingPermBySession[targetSessionId] || currentPermission,
          sourceRunId: latestRunId,
          notifyParent: effectiveWakeParent,
          idempotencyKey: `queued_${globalThis.crypto.randomUUID()}`
        });
        if (modelChange) route.reset();
        clearSessionDraft(targetSessionId, submittedRev);
        return;
      }
      setSending(true);
      setActionError(null);
      const submitting = queued && { ...queued, dispatching: true, error: null };
      if (submitting) setQueuedItem(targetSessionId, submitting);
      const savedPerm = currentPermission;
      const pendingPerm = queued?.permission || pendingPermBySession[targetSessionId] || '';
      const passPermission = pendingPerm && pendingPerm !== savedPerm ? pendingPerm : '';
      try {
        const startParams = {
          sessionId: targetSessionId,
          prompt: finalPrompt,
          ...modelChange,
          notifyOnComplete: queued?.notifyParent ?? effectiveWakeParent,
          ...(passPermission ? { permission: passPermission } : {})
        };
        const isReceipt = res => Boolean(res?.runId && res.sessionId === targetSessionId);
        const accepted = queued
          ? await store.request('runs.start', { ...startParams, idempotencyKey: queued.idempotencyKey })
          : await sendWithReceipt(receipts, 'runs.start', startParams, params => store.request('runs.start', params), isReceipt);
        if (!isReceipt(accepted)) throw new Error(t('守护进程未确认接受追问'));
        if (modelChange && !queued) route.reset();
        if (passPermission && (!queued || pendingPermBySession[targetSessionId] === pendingPerm)) clearPendingPermission(targetSessionId);
        if (submitting && queuedBySession.get(targetSessionId) === submitting) setQueuedItem(targetSessionId, null);
        if (explicitText === undefined) {
          clearSessionDraft(targetSessionId, submittedRev);
        }
        if (selectedIdRef.current === targetSessionId) {
          stickRef.current = true;
          setStickToBottom(true);
          setUnseenCount(0);
        }
        await loadDetailSafe(targetSessionId);
        void store.refreshSessions().catch(() => {});
        return true;
      } catch (err) {
        const error = failAction(err, msg('发送追问失败'));
        if (submitting && queuedBySession.get(targetSessionId) === submitting) {
          setQueuedItem(targetSessionId, { ...queued, dispatching: false, error });
        } else if (selectedIdRef.current === targetSessionId) {
          setActionError(error);
        }
      } finally {
        setSending(false);
      }
    }

    R.useEffect(() => {
      if (!selectedId || !localQueue || localQueue.dispatching || localQueue.error
          || queuedBySession.get(selectedId) !== localQueue) return;
      // Keep the legacy local queue parked even after the cooldown expires or a later turn succeeds.
      if (quota.isQuotaCooldown || effectiveStatus === 'paused_quota') {
        setQueuedItem(selectedId, { ...localQueue, error: { code: 'paused_quota', message: msg('额度用完，排队追问需手动重试。') } });
        return;
      }
      if (!isRunning && !detailRunning && latestRun && !sending && !composerDisabledReason) {
        void sendPrompt(localQueue.text, { targetSessionId: selectedId, queued: localQueue });
      }
    }, [isRunning, detailRunning, latestRun, quota.isQuotaCooldown, effectiveStatus, selectedId, sending, localQueue, composerDisabledReason]);

    function restoreDraftForSession(targetSessionId, text) {
      const restored = String(text || '');
      if (!targetSessionId || !restored) return;
      if (selectedIdRef.current === targetSessionId) {
        const current = String(draftRef.current || '');
        const merged = current.trim() ? `${current}\n\n${restored}` : restored;
        updateDraft(merged);
        try { inputRef.current?.focus?.(); } catch {}
      } else {
        const saved = draftStore.get(targetSessionId);
        const current = String(saved?.draft || '');
        const merged = current.trim() ? `${current}\n\n${restored}` : restored;
        saveDraft(targetSessionId, { draft: merged, quotes: saved?.quotes || [] });
      }
    }

    async function retryFollowUp(item) {
      const targetSessionId = selectedId;
      if (!targetSessionId || !daemonQueue || typeof store.retryQueuedFollowUp !== 'function') return;
      setActionError(null);
      try {
        await store.retryQueuedFollowUp(queueTarget(item));
      } catch (err) {
        if (selectedIdRef.current === targetSessionId) setActionError(failAction(err, msg('重试排队追问失败')));
      }
    }

    async function steerPrompt(item = null) {
      const promoteQueued = Boolean(item);
      const targetSessionId = selectedId;
      if (!session || !targetSessionId || sending || composerDisabledReason) return;
      if (typeof store.steerFollowUp !== 'function') return;
      if (!supportsSteer) {
        setActionError({ code: 'method-unsupported', message: msg('后台守护进程尚在旧版本，空闲自动重启或重启后台后即可使用立即切入（已保留草稿）。') });
        return;
      }
      const finalPrompt = promoteQueued ? '' : composeWithQuotes(draft);
      if (!promoteQueued && !finalPrompt) return;
      if (promoteQueued && (!daemonQueue || item.dispatching)) return;
      const submittedRev = promoteQueued ? undefined : draftStore.getRev(targetSessionId);
      const savedPerm = currentPermission;
      const pendingPerm = pendingPermBySession[targetSessionId] || '';
      const passPermission = !promoteQueued && pendingPerm && pendingPerm !== savedPerm ? pendingPerm : '';
      setSending(true);
      setActionError(null);
      try {
        const key = targetSessionId + ':' + (item?.itemId || 'draft');
        const revision = item?.revision ?? submittedRev;
        const wakeKey = Boolean(effectiveWakeParent);
        const permKey = passPermission || '';
        let pending = steerCommands.current.get(key);
        if (!pending || pending.revision !== revision || pending.prompt !== finalPrompt
            || pending.wake !== wakeKey || pending.permission !== permKey) {
          pending = { revision, expectedRunId: latestRunId, prompt: finalPrompt, wake: wakeKey, permission: permKey, id: globalThis.crypto.randomUUID() };
          steerCommands.current.set(key, pending);
          if (steerCommands.current.size > SESSION_DRAFT_CACHE_MAX) {
            steerCommands.current.delete(steerCommands.current.keys().next().value);
          }
        }
        const res = await store.steerFollowUp({
          ...(promoteQueued ? queueTarget(item) : { sessionId: targetSessionId, prompt: finalPrompt }),
          ...(typeof store.supportsMethod === 'function' ? {
            notifyOnComplete: effectiveWakeParent,
            ...(pending.expectedRunId && { expectedRunId: pending.expectedRunId }),
            commandId: pending.id
          } : {}),
          ...(passPermission ? { permission: passPermission } : {})
        });
        if (res?.mode === 'delivery-unknown' || res?.mode === 'rejected') {
          if (res.mode === 'rejected') steerCommands.current.delete(key);
          store.scheduleDetailRefresh?.(targetSessionId);
          if (selectedIdRef.current === targetSessionId) {
            setActionError({ code: res.mode, message: res.mode === 'rejected'
              ? msg('插话被拒绝，草稿已保留。') : msg('插话投递待核实，已保留草稿，未自动重发。') });
          }
          return;
        }
        steerCommands.current.delete(key);
        if (res?.status === 'cancel_unconfirmed') {
          if (selectedIdRef.current === targetSessionId) {
            setActionError({ code: 'cancel-unconfirmed', message: msg('旧进程尚未确认退出，切入指令已暂存待发队列，待进程回收后会自动发送。') });
          }
          if (!promoteQueued) clearSessionDraft(targetSessionId, submittedRev);
          return;
        }
        if (passPermission) clearPendingPermission(targetSessionId);
        if (!promoteQueued) clearSessionDraft(targetSessionId, submittedRev);
        if (selectedIdRef.current === targetSessionId) {
          stickRef.current = true;
          setStickToBottom(true);
          setUnseenCount(0);
        }
      } catch (err) {
        const rawMsg = String(err?.message || '');
        if (err?.code === 'method-not-found' || rawMsg.startsWith('Unsupported RPC method: runs.steer')) {
          if (selectedIdRef.current === targetSessionId) {
            setActionError({ code: 'method-unsupported', message: msg('后台守护进程尚在旧版本，空闲自动重启或重启后台后即可使用立即切入（已保留草稿）。') });
          }
        } else if (selectedIdRef.current === targetSessionId) {
          setActionError(failAction(err, msg('立即切入失败')));
        }
      } finally {
        setSending(false);
      }
    }

    const [cancellingQueue, setCancellingQueue] = R.useState(false);
    const queueCancelInFlightRef = R.useRef(false);

    async function saveQueueEdit() {
      if (!queueEdit?.prompt.trim() || sending) return;
      setSending(true);
      setActionError(null);
      try {
        await store.updateQueuedFollowUp(queueEdit);
        setQueueEdit(null);
      } catch (err) {
        if (selectedIdRef.current === selectedId) setActionError(failAction(err, msg('编辑排队追问失败')));
      } finally {
        setSending(false);
      }
    }

    async function cancelFollowUp(item, restoreToDraft = false) {
      if (queueCancelInFlightRef.current) return;
      const targetSessionId = selectedId;
      const canceledText = sentPrompts.current.get(`${item.itemId}:${item.revision}`) || String(item.text || '');
      if (!daemonQueue) {
        if (!localQueue || queuedBySession.get(targetSessionId) !== localQueue) return;
        setQueuedItem(targetSessionId, null);
        if (restoreToDraft && canceledText) restoreDraftForSession(targetSessionId, canceledText);
        return;
      }
      queueCancelInFlightRef.current = true;
      setCancellingQueue(true);
      try {
        const res = await store.cancelQueuedFollowUp({
          ...queueTarget(item), ...(!item.itemId ? { revision: item.revision } : {})
        });
        if (res?.cancelled === true) {
          sentPrompts.current.delete(`${item.itemId}:${item.revision}`);
          if (restoreToDraft && canceledText) restoreDraftForSession(targetSessionId, canceledText);
          if (restoreToDraft && canceledText.includes('<redacted') && selectedIdRef.current === targetSessionId) {
            setActionError({ code: 'prompt-redacted', message: msg('放回输入框的是脱敏后的内容，请补全再发。') });
          }
        } else if (selectedIdRef.current === targetSessionId) {
          setActionError({ code: 'queue-changed', message: msg('这条追问已经发出或被改过，没有撤回。请核对最新内容。') });
          void loadDetailSafe(targetSessionId);
        }
      } catch (err) {
        if (selectedIdRef.current === targetSessionId) setActionError(failAction(err, msg('取消排队追问失败')));
      } finally {
        queueCancelInFlightRef.current = false;
        setCancellingQueue(false);
      }
    }

    async function handleAbort() {
      if (adapter?.readOnly || !isRunning || !latestRunId || aborting) return;
      if (!stopArmed) {
        setArmedAction({ key: stopKey, until: Date.now() + CONFIRM_WINDOW_MS });
        return;
      }
      setArmedAction(null);
      setAborting(true);
      setActionError(null);
      try {
        const stopped = await store.request('runs.abort', { runId: latestRunId });
        if (stopped?.queueNotPaused) {
          setActionError({ code: 'queue-not-paused', message: msg('任务已停止，但应用里连着的还是旧版 Tensa，停止时没能暂停排队的追问。如果有，可能已经开始。重启这个应用后恢复正常。') });
        }
        await loadDetailSafe(selectedId);
        void store.refreshSessions().catch(() => {});
      } catch (err) {
        if (selectedIdRef.current === selectedId) setActionError(failAction(err, msg('中止任务失败')));
      } finally {
        setAborting(false);
      }
    }

    async function handleFork() {
      const sourceSessionId = selectedId;
      if (!sourceSessionId || sending || forkDisabledReason) return;
      const customPrompt = composeWithQuotes(draft);
      if (!forkArmed) {
        const base = { sessionId: sourceSessionId, permission: forkPermission, notifyOnComplete: retryWakeParent };
        let params = { ...base, prompt: customPrompt };
        if (!customPrompt) {
          const candidates = localizedVersions(msg('请基于当前上下文继续独立分析并给出改进建议。'))
            .map(prompt => ({ ...base, prompt }));
          try {
            const pending = receipts.findPending('runs.fork', candidates);
            params = (receipts.persistent ? await pending : pending) || candidates[0];
          } catch (err) {
            setActionError(failAction(err, msg('创建分叉失败')));
            return;
          }
        }
        if (selectedIdRef.current === sourceSessionId) setArmedAction({ key: forkKey, params, until: Date.now() + CONFIRM_WINDOW_MS });
        return;
      }
      const submittedRev = customPrompt ? draftStore.getRev(sourceSessionId) : undefined;
      setArmedAction(null);
      setSending(true);
      setActionError(null);
      try {
        const res = await sendWithReceipt(receipts, 'runs.fork', armedAction.params, params => store.request('runs.fork', params), r => Boolean(r?.sessionId && r?.runId));
        clearPendingPermission(sourceSessionId);
        if (customPrompt) {
          clearSessionDraft(sourceSessionId, submittedRev);
        }
        try {
          await store.refreshSessions();
          if (selectedIdRef.current === sourceSessionId) {
            selectSession(res.sessionId);
            await store.loadSessionDetail(res.sessionId);
          }
        } catch {
          setActionError({ message: msg('分叉已创建，会话暂时无法刷新。请勿重复创建。') });
        }
      } catch (err) {
        if (selectedIdRef.current === sourceSessionId) setActionError(failAction(err, msg('创建分叉失败')));
      } finally {
        setSending(false);
      }
    }

    async function handleArchiveToggle() {
      if (!selectedId || !session || archivingRef.current) return;
      archivingRef.current = true;
      setArchiving(true);
      const nextArchived = !archived;
      try {
        await store.request('sessions.archive', { sessionId: selectedId, archived: nextArchived });
        if (nextArchived) {
          clearBlockerDrafts(selectedId);
          if (hasShell) showUndoToast({ kind: 'single', sessionIds: [selectedId], title: session.title || session.role || selectedId });
        }
        store.applyArchiveLocal?.([selectedId], nextArchived);
        setHistoryEpoch(n=>n+1);
        void store.refreshSessions().catch(()=>{});
        if (!nextArchived) void store.loadSessionDetail(selectedId).catch(()=>{});
        // An archived session is put away: back to the list, unless another one was opened meanwhile.
        else if (selectedIdRef.current === selectedId) selectSession('');
      } catch (err) {
        if (selectedIdRef.current === selectedId) setActionError(failAction(err, nextArchived ? msg('归档会话失败') : msg('恢复会话失败')));
      } finally {
        archivingRef.current = false;
        setArchiving(false);
      }
    }

    R.useEffect(() => {
      if (!pendingForkSessionId || pendingForkSessionId !== selectedId || session?.sessionId !== selectedId) return;
      setPendingForkSessionId('');
      if (!forkDisabledReason && !forkArmed) void handleFork();
    }, [pendingForkSessionId, selectedId, session?.sessionId, forkDisabledReason, forkArmed]);

    R.useEffect(() => {
      if (hasShell && selectedId && store.isDeletedLocally?.(selectedId)) {
        selectSession('');
      }
    }, [hasShell, selectedId, inboxRevision]);

    const usageSummary = useUsageSummary(R, { runs, liveUsage, session, summaryRow });
    const resumeCwd = session?.effectiveCwd || session?.cwd || '';
    const unified = store.supportsMethod?.('runs.handoff') === true && (!store.hostScoped || store.supportsMethod('handoff.start'));
    const [transfer, setTransfer] = R.useState(null);
    const pendingTransfer = R.useRef(null);
    const sendingTransfer = R.useRef(false);
    R.useEffect(() => {
      setTransfer(null);
      return () => { pendingTransfer.current = null; };
    }, [selectedId, unified]);
    const { resumeAfterQuota, handoff, quotaRetryBusy } = useQuotaRecovery(R, {
      latestRunId, setQuotaResume, setQuotaWakeRunId, openHandoff: unified ? openHandoff : null,
      store, adapter, receipts, view, quota, scroll, resumeCwd, selectedIdRef, effectiveWakeParent,
      setSending, setActionError, failAction, setWsNotice, pendingPermBySession, clearPendingPermission,
      selectSession, loadDetailSafe
    });
    const isLatestRun = latestRun && latestRun.runId === latestRunId;
    const interactive = !isReadOnlyNative && !adapter?.readOnly && (!store.hostScoped || store.supportsMethod?.('runs.start'));
    const canAct = Boolean(interactive && isLatestRun && !isRunning && !detailRunning
      && !isInboxRunning(selectedRow) && !composerDisabledReason);
    const blocker = canAct ? getBlockerQuestion(latestRun, latestEvents, selectedRow) : null;
    const blockerKey = blocker ? JSON.stringify([selectedId, latestRunId, blocker.questionId]) : '';
    // The question has fields of its own. Keep the box for follow-ups away until somebody asks for it or has text in it.
    const opened = composerFor.includes(blockerKey);
    const answering = Boolean(blocker) && !opened && !draft.trim() && quotes.length === 0 && !forkArmed;
    const keepComposer = () => setComposerFor(prev => prev.includes(blockerKey) ? prev : [...prev, blockerKey].slice(-32));
    // Once it is there it stays, also when its text is deleted again.
    R.useEffect(() => { if (blocker && !answering && !opened) keepComposer(); });
    function openComposer(text) {
      keepComposer();
      if (text) restoreDraftForSession(selectedId, text);
      setTimeout(() => inputRef.current?.focus?.(), 0);
    }
    const contextHandoff = useContextHandoff(R, {
      openHandoff: unified ? openHandoff : null,
      eligible: canAct && quota.supportsHandoffSummary && !isSessionQuotaFailed,
      view, latestRunId, selectedIdRef, store, receipts, resumeCwd, effectiveWakeParent: retryWakeParent,
      setSending, setActionError, failAction, selectSession, loadDetailSafe, setCtxOpen, onOpenNewRunDraft
    });
    const activeTransfer = interactive && transfer && transfer.sessionId === selectedId
      && runs.some(run => run.runId === transfer.runId) ? transfer : null;
    const transferBusy = sending || quotaRetryBusy;
    function closeTransfer() {
      invalidateTransfer();
      pendingTransfer.current = null;
      setTransfer(null);
    }
    async function readSummary(run, mode) {
      if (!run) throw Object.assign(new Error(t('还没有已完成的轮次，请等当前轮结束后重试。')), { code: 'handoff-source-busy' });
      const targetRunId = run.runId;
      const result = await store.loadHandoffPackage({ sessionId: selectedId, runId: targetRunId, mode });
      const pkg = { ...result, ...(result.handoffPackage ?? result.handoff) };
      const text = result.summaryPrompt ?? pkg.summaryPrompt ?? pkg.text;
      if (typeof text !== 'string' || !text.trim() || (pkg.mode && mode !== pkg.mode) || (pkg.backend && pkg.backend !== session.backend)
          || [result.sessionId, pkg.sessionId, pkg.sourceSessionId, pkg.source?.sessionId].some(id => id && id !== selectedId)
          || [result.runId, pkg.runId, pkg.sourceRunId, pkg.source?.runId].some(id => id && id !== targetRunId)) {
        throw new Error(t('交接信息与当前轮次不匹配。'));
      }
      return { result, pkg, text };
    }
    async function openHandoff(run, mode = 'handoff', bypass = {}) {
      if (!interactive || transferBusy || !session || selectedIdRef.current !== selectedId) return;
      const targetRunId = run.runId;
      invalidateTransfer();
      const key = selectedId + ':' + targetRunId;
      const ticket = { key, sessionId: selectedId, runId: targetRunId, turn: runs.indexOf(run) + 1, mode, bypass };
      pendingTransfer.current = ticket;
      const current = () => pendingTransfer.current === ticket && selectedIdRef.current === selectedId
        && ticket.key === selectedIdRef.current + ':' + targetRunId;
      handoff?.cancel();
      contextHandoff?.cancel();
      setCtxOpen(false);
      setActionError(null);
      setTransfer({ ...ticket, loading: true });
      try {
        const { result, pkg, text } = await readSummary(run, mode);
        if (!current()) return;
        const isolated = Boolean(session.worktreePath || session.worktree || session.startFingerprint?.worktree
          || session.startFingerprint?.worktreePath || session.startFingerprint?.worktreeBase || pkg.worktreePath || pkg.worktree ||
          result.hasWorktree || pkg.hasWorktree || pkg.scope === 'worktree' || pkg.canInheritWorktree || pkg.continuation?.canInheritWorktree);
        const source = { ...handoffParams(session, { text, isolated, model: run.model ?? pkg.model, effort: run.effort ?? pkg.effort, previousPath: result.worktreePath }, resumeCwd, run.permission),
          isolated, sessionId: selectedId, runId: targetRunId, expectedSnapshotHash: reviewedHash(pkg) };
        setTransfer({ ...ticket, pkg, source, text, targetBackend: mode === 'handoff' ? route.form.backend : session.backend, inheritWorktree: false });
      } catch (err) {
        if (!current()) return;
        closeTransfer();
        const version = transferRevision.current;
        setActionError({ ...transferError(err), retry: () => version === transferRevision.current && openHandoff(run, mode, bypass),
          direct: mode === 'handoff' && route.fresh && composeWithQuotes(draft)
            ? () => version === transferRevision.current && sendFresh(composeWithQuotes(draftRef.current), draftStore.getRev(selectedId), true) : null });
      }
    }

    async function startTransfer({ inheritWorktree, ...params }, dialog = false) {
      if (!activeTransfer || transferBusy || sendingTransfer.current || selectedIdRef.current !== selectedId
          || pendingTransfer.current?.key !== activeTransfer.key) return;
      if (activeTransfer.mode === 'handoff' && route.changed && route.form.backend === params.backend) {
        Object.assign(params, route.params);
      }
      const isQuota = activeTransfer.mode === 'quota';
      const retry = isQuota ? { retryMode: 'handoff', retryOfSessionId: selectedId,
        retryOfRunId: activeTransfer.runId, quotaOriginRunId: quota.failedResume?.sourceRunId || activeTransfer.runId } : {};
      if (!isQuota && !inheritWorktree) Object.assign(params, freshSourceParams(session, retryWakeParent));
      Object.assign(params, retry, { handoffSourceRunId: activeTransfer.runId, notifyOnComplete: retryWakeParent });
      if (dialog) {
        if (isQuota) {
          params.hostKind = activeTransfer.source.hostKind;
          params.conversationId = activeTransfer.source.conversationId;
          params.quotaSnapshot = { backend: session.backend, fields: activeTransfer.bypass };
        }
        onOpenNewRunDraft(params);
        closeTransfer();
        return;
      }
      const version = transferRevision.current;
      const lockKey = retry.quotaOriginRunId;
      if (lockKey && store.beginQuotaRetry && !store.beginQuotaRetry(lockKey)) return;
      sendingTransfer.current = true;
      setSending(true);
      setActionError(null);
      try {
        // Include the source turn and mode in the receipt digest even for identical summary prompts.
        const sameQuota = activeTransfer.mode === 'quota' && params.backend === session.backend;
        const identity = { ...params, targetBackend: params.backend, inheritWorktree,
          sourceTurn: activeTransfer.key, mode: activeTransfer.mode };
        const accepted = await sendWithReceipt(receipts, 'runs.start', identity,
          ({ idempotencyKey }) => store.request('runs.start', {
            ...params,
            ...(sameQuota ? activeTransfer.bypass : {}),
            idempotencyKey
          }),
          reply => Boolean(reply?.runId && reply.sessionId && reply.sessionId !== selectedId));
        if (selectedIdRef.current === selectedId) {
          if (isQuota && retryWakeParent && accepted.wakeArmed && !accepted.deduplicated) setQuotaWakeRunId(accepted.runId);
          closeTransfer();
          selectSession(accepted.sessionId);
        }
        await loadDetailSafe(accepted.sessionId);
        void store.refreshSessions().catch(() => {});
      } catch (err) {
        if (selectedIdRef.current === selectedId && version === transferRevision.current) {
          setActionError({ ...transferError(err),
            retry: () => version === transferRevision.current && startTransfer({ inheritWorktree, ...params }) });
        }
      } finally {
        if (lockKey) store.endQuotaRetry?.(lockKey);
        sendingTransfer.current = false;
        setSending(false);
      }
    }
    const savedPermission = latestRun?.permission || session?.permission || 'read-only';
    const recoveryKind = canAct && !failedResume && !sending
      ? turnRecoveryKind(latestRun, savedPermission, Boolean(onOpenNewRunDraft)) : '';
    const recovery = store.hostScoped && recoveryKind === 'elevate' ? 'retry' : recoveryKind;
    const pendingRecovery = R.useRef(null);
    R.useEffect(() => () => { pendingRecovery.current = null; }, [selectedId, latestRunId, recovery, dialogOpen, visible]);

    async function recover(action) {
      if (!recovery || pendingRecovery.current || dialogOpen || !visible) return;
      if (action === 'reply') {
        inputRef.current?.focus?.();
        return;
      }
      const request = {};
      pendingRecovery.current = request;
      const current = () => pendingRecovery.current === request && selectedIdRef.current === selectedId;
      try {
        let composition;
        let prompt = latestRun.prompt || latestRun.promptSummary;
        if (latestRun.requiresOriginal || latestRun.legacy || latestRun.truncated || /<redacted(?:-[^>]*)?>/i.test(prompt || ''))
          throw Error(t('原任务说明不完整或已脱敏，请手动填写完整指令。'));
        if (latestRun.promptTruncated || !prompt) {
          const result = await store.loadRunPrompt(latestRunId);
          if (!current()) return;
          if (result?.requiresOriginal) throw Error(t('原任务包含已脱敏的内容，请手动填写完整指令。'));
          if (result?.truncated || result?.legacy) throw Error(t('仅保存了部分任务说明，请手动补充完整内容。'));
          composition = result?.composition;
          prompt = composition?.prompt ?? result?.prompt;
        }
        if (!prompt?.trim()) throw Error(t('原任务说明为空，请手动填写。'));
        setActionError(null);
        if (action === 'fill') {
          restoreDraftForSession(selectedId, prompt);
        } else {
          const targetBackend = latestRun.backend || session.backend;
          let nextPermission = savedPermission;
          if (action === 'elevate') {
            const stepped = savedPermission === 'workspace-exec' ? 'full-access' : 'workspace-exec';
            if (!store.state.settings && typeof store.loadSettings === 'function') {
              await store.loadSettings().catch(() => {});
              if (!current()) return;
            }
            if (store.state.settings) {
              const prof = backendProfile(store.state.settings, targetBackend);
              if (!prof.options.includes(stepped)) {
                const curLabel = permissionBadge(savedPermission);
                const targetLabel = permissionBadge(stepped);
                setActionError({
                  message: t`当前后端权限上限为「${permissionBadge(prof.ceiling || savedPermission)}」，无法从「${curLabel}」提权至「${targetLabel}」，请前往设置调高权限上限。`
                });
                return;
              }
            }
            nextPermission = stepped;
          }
          onOpenNewRunDraft?.({
            ...buildFreshSessionParams(session, {
              backend: targetBackend, text: prompt, model: latestRun.model ?? session.model ?? '',
              effort: latestRun.effort ?? session.effort ?? '', isolated: Boolean(session.worktreePath)
            }, latestRun.cwd || resumeCwd, nextPermission, retryWakeParent),
            ...(composition?.templateId && { activeTemplate: {
              id: composition.templateId, instructions: composition.instructions,
              isolateMemory: session.memoryIsolated
            } }),
            linkConversation: Boolean(session.conversationId)
          });
        }
      } catch (err) {
        if (current()) setActionError(failAction(err, msg('读取原任务说明失败，请手动填写。')));
      } finally {
        if (pendingRecovery.current === request) pendingRecovery.current = null;
      }
    }

    const renderTurns = prepareTurns({
      view, state: turnState, refs: turnRefs, runs, latestEvents, resumeCwd, copyText, copiedKey, recovery, recover, cleanRetry,
      blocker, hideQuotaEnd: Boolean(quota.isQuotaCooldown && !adapter?.readOnly)
    });
    const labels = getSessionLabels({ session, summaryRow, effectiveStatus });
    const popovers = preparePopovers({ view, runs, usageSummary, ttlTick, speedOpen, contextHandoff: activeTransfer ? null : contextHandoff });

    const handleEmbeddedSweep = () => {
      if (!isEmbedded) return;
      const candidates = filteredSessions.filter(s => isEmbeddedSweepableRow(s, dismissed) && !isEmbeddedSweptRow(s, sweepCutoff, dismissed));
      if (!candidates.length) return;
      const maxUpdated = candidates.reduce((m, s) => Math.max(m, Number(s.updatedAt || 0)), 0);
      const nextCutoff = Math.max(sweepCutoff, maxUpdated || Date.now());
      setSweepCutoff(nextCutoff);
      writeEmbeddedSweepCutoff(embeddedSweepKey, nextCutoff);
      setShowAllHistory(false);
      recent.reset();
    };
    const groups = useHistoryGroups(R, {
      filteredSessions: embeddedSweepStats.visibleSessions, otherSessions, sessionScoped, inbox, dismissed, byDay: hasShell,
      keepFinished: isEmbedded && !search && (embeddedSweepStats.sweptCount > 0 || showAllHistory),
      archivedOnly: effectiveArchivedView
    });
    const canDismissAttention = isEmbedded || (!adapter?.readOnly && Boolean(store.supportsMethod?.('sessions.dismissAttention')));
    async function handleDismissAttention(items) {
      setClearError('');
      if (isEmbedded) {
        setDismissed(writeEmbeddedDismissed(items));
        setShowAllHistory(false);
        return;
      }
      const patch = Object.fromEntries(items.map(item => [item.sessionId, item.runId]));
      setDismissed(prev => ({ ...prev, ...patch }));
      try {
        await store.request('sessions.dismissAttention', { items });
        void store.refreshSessions().catch(() => {});
      } catch (err) {
        setDismissed(prev => Object.fromEntries(Object.entries(prev).filter(([id, runId]) => patch[id] !== runId)));
        setClearError(err?.message || msg('清除失败，请重试。'));
      }
    }
    const keyboard = useHistoryKeyboard(R, { sections: groups.sections, drawer, searchInputRef });
    const { clearableCount } = groups;
    const batch = useArchivePreview(R,store,scopeId,JSON.stringify([query,hostFilter,sidebarOpen]),hostFilter);
    async function handleClearFinished() {
      if (clearing || clearableCount === 0) return;
      setClearing(true);
      setClearError('');
      try {
        const result=await batch.activate();
        if (result) {
          setHistoryEpoch(n=>n+1);
          const ids = Array.isArray(result.clearedSessionIds) ? result.clearedSessionIds : [];
          for (const id of ids) clearBlockerDrafts(id);
          if (hasShell && ids.length > 0) {
            showUndoToast({ kind: 'batch', sessionIds: ids, count: ids.length });
          }
          if (ids.includes(selectedId)) {
            if (hasShell) selectSession('');
            else await loadDetailSafe(selectedId);
          }
        }
      } catch (err) {
        setClearError(err?.code === 'no-archivable-sessions'
          ? msg('暂无可归档会话。运行、排队和使用独立工作区的会话已保留。')
          : err?.message || msg('清理失败，请刷新后核对。'));
      } finally {
        setClearing(false);
      }
    }

    async function handlePinSession(target, pinned) {
      if (!target?.sessionId) return;
      setClearError('');
      const prevPinned = Boolean(target.pinned);
      const prevPinnedAt = Number(target.pinnedAt || 0);
      store.applyPinLocal?.(target.sessionId, pinned, pinned ? Date.now() : 0);
      try {
        await store.request('sessions.pin', { sessionId: target.sessionId, pinned });
        void store.refreshSessions().catch(() => {});
      } catch (err) {
        store.applyPinLocal?.(target.sessionId, prevPinned, prevPinnedAt);
        setClearError(err?.message || msg('置顶操作失败，请重试。'));
      }
    }

    async function handleRenameSession(sessionId, nextTitle) {
      setRenaming(null);
      const trimmed = String(nextTitle || '').trim();
      if (!sessionId || !trimmed) return;
      setClearError('');
      store.applyRenameLocal?.(sessionId, trimmed);
      try {
        await store.request('sessions.rename', { sessionId, title: trimmed });
        setHistoryEpoch(n => n + 1);
        void store.refreshSessions().catch(() => {});
      } catch (err) {
        setClearError(err?.message || msg('重命名失败，请重试。'));
        void store.refreshSessions().catch(() => {});
      }
    }

    async function handleRowArchiveSession(target, nextArchived) {
      if (!target?.sessionId) return;
      setClearError('');
      try {
        await store.request('sessions.archive', { sessionId: target.sessionId, archived: nextArchived });
        if (nextArchived) {
          clearBlockerDrafts(target.sessionId);
          showUndoToast({ kind: 'single', sessionIds: [target.sessionId], title: target.title || target.role || target.sessionId });
          if (selectedIdRef.current === target.sessionId) selectSession('');
        }
        store.applyArchiveLocal?.([target.sessionId], nextArchived);
        setHistoryEpoch(n => n + 1);
        void store.refreshSessions().catch(() => {});
        if (!nextArchived && selectedIdRef.current === target.sessionId) void store.loadSessionDetail(target.sessionId).catch(() => {});
      } catch (err) {
        setClearError(err?.message || (nextArchived ? msg('归档会话失败') : msg('恢复会话失败')));
      }
    }

    async function handleUndoArchive() {
      const toast = undoToast;
      if (!toast?.sessionIds?.length) return;
      if (undoTimerRef.current) { clearTimeout(undoTimerRef.current); undoTimerRef.current = null; }
      setUndoToast(null);
      setClearError('');
      const restored = [];
      await Promise.allSettled(toast.sessionIds.map(async id => {
        await store.request('sessions.archive', { sessionId: id, archived: false });
        restored.push(id);
      }));
      if (restored.length < toast.sessionIds.length) setClearError(msg('恢复会话失败'));
      if (restored.length) {
        store.applyArchiveLocal?.(restored, false);
        setHistoryEpoch(n => n + 1);
        void store.refreshSessions().catch(() => {});
      }
    }

    async function handleDeleteSession(target) {
      if (!target?.sessionId) return;
      setClearError('');
      try {
        await store.request('sessions.delete', { sessionId: target.sessionId });
        clearBlockerDrafts(target.sessionId);
        store.applyDeleteLocal?.(target.sessionId);
        if (selectedIdRef.current === target.sessionId) selectSession('');
        setHistoryEpoch(n => n + 1);
        void store.refreshSessions().catch(() => {});
      } catch (err) {
        setClearError(err?.message || msg('删除会话失败，请重试。'));
      }
    }

    function handleRowForkSession(target) {
      if (!target?.sessionId) return;
      if (selectedIdRef.current === target.sessionId) {
        if (!forkDisabledReason && !forkArmed) void handleFork();
        return;
      }
      selectSession(target.sessionId);
      setPendingForkSessionId(target.sessionId);
    }

    function handleRowCopyCwd(cwd) {
      if (!cwd) return;
      void copyText(cwd, 'row-cwd');
    }

    // Preserve the current selection after a cross-conversation result is marked read.
    const dockedSwitchSessions = R.useMemo(() => {
      if (!isDocked) return [];
      return allSessions.filter(s => {
        if (isArchived(s)) return false;
        if (!showHostNative && s.origin === 'host-native') return false;
        if (activeConvId && s.conversationId === activeConvId) return true;
        if (s.origin === 'host-native') return false;
        if (s.sessionId === selectedId) return true;
        if (!s.conversationId && s.hostKind && s.hostKind !== 'antigravity') return false;
        return isInboxRunning(s) || isWaitingApproval(s) || (s.conversationId && isUnreadCompleted(s, inbox.lastViewedMap, inbox.now));
      }).sort((a, b) => compareAttentionFirst(a, b, inbox));
    }, [isDocked, allSessions, showHostNative, activeConvId, selectedId, inbox]);

    const permission = getTurnPermission({ view, pendingPermBySession });
    if (route?.fresh) Object.assign(permission, { effectivePermission: route.permission,
      permCeiling: route.form.profile.ceiling, permOverridden: route.permission !== currentPermission });
    const renderWorktreeButton = () => h(UI.Button, {
      variant: 'ghost',
      size: 'sm',
      'data-testid': 'agysub-ws-worktree-btn',
      'aria-pressed': wtView,
      title: wtView ? t('返回子代理对话流') : wtOwner ? t('看子代理改了什么') : t('查看独立工作区改动和可用操作'),
      onClick: () => setWtView(v => !v)
    }, h(UI.Icon, { name: 'account_tree', size: 13 }), wtOwner ? t('改动') : t('独立工作区'));
    const { renderHeader, renderSummary, renderDiagnostics } = prepareHeader({
      panel: panelHead ? { actions: panelActions, lines: session
        && renderSessionLines(summaryRow || { ...session, latestRunStatus: latestRun?.status }, { heading: true }) } : null,
      view, scroll, effectiveStatus, labels, resumeCwd, usageSummary, copyText, copiedKey,
      nativeTab, onClose, onToggleFullscreen, onSelectionChange, selectSession, loadDetailSafe,
      menu: { moreRef, moreBtnRef, moreOpen, setMoreOpen, moreArchiveArmed, setMoreArchiveArmed, dockedSwitchSessions },
      worktree: { hasWorktree, wtView, setWtView, wtStatus, wtOwner, wtLanding, renderWorktreeButton },
      diagnostics: { diagOpen, setDiagOpen, diagTick },
      fork: { forkDisabledReason, forkArmed, handleFork },
      archive: { archived, archiving, archiveArmed, archiveKey, isCancelUnconfirmed, setArmedAction, handleArchiveToggle }
    });
    const composeHome = !isDocked && typeof renderHome === 'function' && !activeSelectedId;
    // With nothing to list and no filter that could explain it, the first-run hints below are more useful.
    const listHome = !isDocked && !composeHome && !hasShell && !activeSelectedId && Boolean(
      filteredSessions.length || recent.pending || search || searchOpen || backendFilter || hostFilter || showArchived);
    const home = composeHome || listHome;
    // A panel with nothing to list has no session to open or to continue.
    const nothingYet = isEmbedded && !home && !activeSelectedId;
    // Where the list would be a drawer, an empty one is not worth a button. Its quota bars move above the message.
    const noDrawer = nothingYet && histOverlay;
    const goHome = () => {
      if (histOverlay) closeHistory();
      setWtView(false);
      setActionError(null);
      selectSession('');
      setHomeFocus(n => n + 1);
    };
    const historyToggle = !listHome && !noDrawer && !(composeHome && !hasShell) && renderHistoryToggle({
      isDocked, drawer, toggleHistory, onBack: panelHead ? goHome : null
    });
    const shell = hasShell ? {
      ...shellNav, onHome: goHome, onNew: adapter?.readOnly ? null : goHome
    } : null;
    const homeAttention = () => groupHistory(effectiveArchivedView ? allSessions : filteredSessions, sessionScoped, inbox, dismissed).attentionSessions.map(s => {
      const state = describeHistoryStatus(s);
      return { id: s.sessionId, backend: s.backend, title: s.title || s.role || s.sessionId,
        status: state.label, tone: state.tone, time: fmtRelTime(s.updatedAt), mark: renderStatusMark(h, state) };
    });
    const renderArchiveError = () => clearError && h('div', { role: 'alert', className: 'asub-archive-error' }, t.render(clearError));
    const shellManage = hasShell ? {
      archivedView: effectiveArchivedView, setArchivedView,
      archivedTotal: store.state.archivedTotal || 0,
      rowMenu, setRowMenu, menuTriggerRef, renaming, setRenaming, undoToast,
      onUndoArchive: handleUndoArchive, onPinSession: handlePinSession,
      onRenameSession: handleRenameSession, onArchiveSession: handleRowArchiveSession,
      onDeleteSession: handleDeleteSession, onForkSession: handleRowForkSession,
      onCopyCwd: handleRowCopyCwd
    } : null;

    return h('div', {
      ref: wsRef,
      className: 'asub-ws', tabIndex: -1,
      'data-wide-diff': wideScreen && wtView && hasWorktree ? 'true' : undefined,
      'data-narrow': !isDocked && containerWidth > 0 && containerWidth <= (adapter?.embedded ? 440 : 600) ? 'true' : undefined,
      'data-mode': isDocked ? 'docked' : 'fullscreen',
      'data-home': listHome ? 'list' : composeHome ? 'compose' : undefined,
      'data-shell': hasShell ? 'true' : undefined,
      'data-panel-head': panelHead ? 'true' : undefined,
      'data-history': isDocked || listHome ? undefined : (sidebarOpen ? 'open' : 'closed'),
      'data-history-overlay': !isDocked && histOverlay ? 'true' : undefined
    },
      historyToggle,
      selectionQuote && !composerDisabledReason && h('button', {
        type: 'button',
        className: 'asub-quote-pop',
        style: { left: `${selectionQuote.left}px`, top: `${selectionQuote.top}px` },
        onMouseDown: e => { e.preventDefault(); e.stopPropagation(); },
        onClick: e => {
          e.preventDefault();
          e.stopPropagation();
          updateQuotes(prev => [...prev, { id: `q_${Date.now()}_${Math.random()}`, text: selectionQuote.text }]);
          setSelectionQuote(null);
          try { globalThis.getSelection?.()?.removeAllRanges?.(); } catch {}
        }
      }, t('“ 引用')),
      // The panel inside a host has its own line above, so an empty list needs no second one.
      !home && !(isEmbedded && !activeSelectedId) && renderHeader(),

      // Main Body: [left history drawer] + main (+ wide worktree diff)
      h('div', { className: 'asub-ws-body' },
        // Collapsible LEFT history drawer (first in DOM/focus order). Docked mode never shows it
        // (the Overview panel is the session list there).
        !isDocked && !listHome && !noDrawer && sidebarOpen && histOverlay && h('div', {
          className: 'asub-hist-scrim',
          'data-testid': 'agysub-ws-history-scrim',
          'aria-hidden': true,
          onClick: () => closeHistory({ restoreFocus: true })
        }),
        !isDocked && (!composeHome || hasShell) && !noDrawer && (sidebarOpen || listHome) && renderSidebar({
          listHome, shell, shellManage, filtersOpen, setFiltersOpen, drawer, closeHistory, selectedId, selectSession, setWtView, scroll, groups, keyboard, focusBody,
          filters: { backendFilter, setBackendFilter,
            hostFilter, setHostFilter, setScopeMode, searchInputRef, search, setSearch, searchHidden: searchOpen === false, onSearchOpen, onOpenHealth, showArchived, setShowArchived },
          pages: { filteredSessions: embeddedSweepStats.visibleSessions, needPage, recent, archive, listLoaded, finishedTotal },
          archiveAction: { batch, clearing, sessionScoped, handleClearFinished, renderArchiveError },
          onDismissAttention: canDismissAttention ? handleDismissAttention : null,
          embeddedSweep: isEmbedded ? {
            canSweep: embeddedSweepStats.canSweep,
            sweptCount: embeddedSweepStats.sweptCount,
            restSwept: embeddedSweepStats.restSwept,
            showAllHistory,
            onSweep: handleEmbeddedSweep,
            onToggleHistory: () => {
              setShowAllHistory(!showAllHistory);
              if (showAllHistory) recent.reset();
            }
          } : null,
          quotaNow
        }),
        composeHome && h('div', { className: 'asub-ws-main' }, renderHome({
          isHomeCurrent: () => !selectedIdRef.current,
          attention: homeAttention(), onOpenSession: selectSession, focusSignal: homeSignal + homeFocus,
          firstRun: allSessions.length === 0 && listLoaded && !recent.pending && typeof onOpenNewRunDraft === 'function' && !adapter?.readOnly
            ? () => onOpenNewRunDraft(trialRun()) : null
        })),
        !home && (wideScreen || !wtView || !hasWorktree) && h('div', { className: 'asub-ws-main' },
          noDrawer && renderEmbeddedQuota(quotaNow, onOpenHealth),
          h('div', {
            ref: scrollRef, tabIndex: -1,
            className: 'asub-ws-scroll',
            onScroll: onStreamScroll
          },
            h('div', { ref: colRef, className: 'asub-ws-col' },
              !session
                ? (isEmbedded && sessionScoped && filteredSessions.length === 0 && listLoaded && !recent.pending
                    ? h('div', { className: 'asub-ws-empty', 'data-testid': 'agysub-embedded-empty' },
                        h('span', { className: 'asub-ws-empty-icon' }, h(UI.Icon, { name: 'subagents', size: 34 })),
                        h('div', { className: 'asub-ws-empty-title' }, t('当前对话暂无子代理')),
                        h('div', { className: 'asub-ws-empty-desc' }, t('在这个对话里委派后会显示在这里；其他对话的会话在「全部」里。')),
                        typeof onEmbeddedScopeChange === 'function' && h(UI.Button, {
                          variant: 'secondary',
                          size: 'sm',
                          'data-testid': 'agysub-embedded-empty-show-all',
                          onClick: () => onEmbeddedScopeChange('all')
                        }, t('查看全部'))
                      )
                    : (() => {
                        const hasNoHistory = allSessions.length === 0 && listLoaded && !recent.pending;
                        const canTrialRun = hasNoHistory && !store.state.onboardingFresh && typeof onOpenNewRunDraft === 'function' && !adapter?.readOnly && !isEmbedded;
                        const showNativeExample = !adapter?.web && typeof onOpenNewRunDraft !== 'function';
                        return h('div', { className: 'asub-ws-empty' },
                          h('span', { className: 'asub-ws-empty-icon' }, h(UI.Icon, { name: 'subagents', size: 34 })),
                          h('div', { className: 'asub-ws-empty-title' }, t('暂无选中的子代理会话')),
                          h('div', { className: 'asub-ws-empty-desc' }, adapter?.web
                            ? (adapter.embedded || adapter.readOnly ? t('请在主对话中派发任务，或选择已有会话。') : t('选择已有会话，或点击「新建」委派任务。'))
                            : t('在主对话里说「让子代理只读看看这个项目」即可')),
                          canTrialRun && h(UI.Button, {
                            variant: 'secondary',
                            size: 'sm',
                            'data-testid': 'agysub-ws-trial-run',
                            onClick: () => onOpenNewRunDraft(trialRun())
                          }, t('试跑一次（只读）')),
                          showNativeExample && h(UI.Button, {
                            variant: 'secondary',
                            size: 'sm',
                            'data-testid': 'agysub-ws-copy-example',
                            onClick: () => {
                              void store.request('clipboard.copy', { text: t('让子代理只读看看这个项目') })
                                .then(() => {
                                  setExampleCopied(true);
                                  if (exampleCopiedTimerRef.current) clearTimeout(exampleCopiedTimerRef.current);
                                  exampleCopiedTimerRef.current = setTimeout(() => {
                                    exampleCopiedTimerRef.current = null;
                                    setExampleCopied(false);
                                  }, 1800);
                                  exampleCopiedTimerRef.current?.unref?.();
                                })
                                .catch(() => {});
                            }
                          }, exampleCopied ? t('已复制示例说法') : t('复制示例说法'))
                        );
                      })())
                : h(R.Fragment, null,
                    renderSummary(),
                    renderDiagnostics(),
                    runs.length > 0
                      ? renderTurns()
                      : detailError
                        ? (() => {
                            const card = describeRecoverableError({
                              kind: 'session-detail',
                              ...(typeof detailError === 'object' ? detailError : { message: String(detailError) })
                            });
                            return h('div', {
                              className: 'asub-alert asub-recoverable-error',
                              'data-tone': 'err',
                              role: 'alert',
                              'data-testid': 'agysub-ws-detail-error'
                            },
                              renderStatusMark(h, 'err', { decorative: true }),
                              h('div', { className: 'asub-recoverable-copy' },
                                h('strong', { className: 'asub-recoverable-title' }, card.title),
                                h('div', { className: 'asub-recoverable-cause' }, card.cause),
                                h('div', { className: 'asub-recoverable-next' }, card.nextStep),
                                card.detailCode && h('small', { className: 'asub-recoverable-code' }, t`错误码：${card.detailCode}`)
                              ),
                              h(UI.Button, {
                                variant: 'secondary',
                                size: 'sm',
                                'data-testid': 'agysub-ws-detail-retry',
                                disabled: detailRetrying,
                                onClick: () => { void retryDetail(); }
                              }, h(UI.Icon, { name: 'refresh', size: 13, className: detailRetrying ? 'asub-spin' : '' }), detailRetrying ? t('重试中…') : (card.action?.label || t('重试加载')))
                            );
                          })()
                        : detail
                          ? h('div', { className: 'asub-ws-hint' }, t('该会话暂无轮次记录，正在同步…'))
                          : h('div', { className: 'asub-ws-loading', role: 'status', 'aria-live': 'polite' },
                              h('div', { className: 'asub-ws-loading-row' },
                                h('span', { className: 'asub-ws-loading-dot', 'aria-hidden': true }),
                                h('span', null, t('正在加载会话记录…'))
                              ),
                              h('div', { className: 'asub-ws-loading-bar', style: { width: '72%' } }),
                              h('div', { className: 'asub-ws-loading-bar', style: { width: '48%' } })
                            ),
                    isWaitingApprovalLive && !isReadOnlyNative && session?.backend === 'gemini-desktop'
                      && store.supportsMethod?.('attention.activateTarget') && h(UI.Button, {
                        'data-testid': 'agysub-activate-gemini',
                        variant: 'ghost', size: 'sm',
                        onClick: async () => {
                          try {
                            const result = await store.activateApprovalTarget(selectedId);
                            if (result?.ok === false) throw result;
                          } catch (err) {
                            if (selectedIdRef.current === selectedId) setActionError(failAction(err, msg('未能激活 Gemini 窗口')));
                          }
                        }
                      }, t('切到 Gemini 处理')),
                    showLiveBanner && h('div', { className: 'asub-live', 'data-tone': liveTone, role: 'status', 'aria-live': 'polite' },
                      renderStatusMark(h, liveTone === 'warn' || liveTone === 'err' ? liveTone : 'run', { decorative: true }),
                      h(LiveIdleBadge, { session: {
                        backend: session.backend, latestRunId, latestEventAt: selectedRow?.latestEventAt,
                        latestStartedAt: selectedRow?.latestStartedAt || latestRun?.startedAt, nativeHost: session.nativeHost
                      } }),
                      h('span', { className: isPaused || isWaitingApprovalLive ? 'asub-live-text' : 'asub-live-text animate-shimmer-text', 'data-testid': 'agysub-ws-status-line', title: liveStatusLine || undefined }, liveStatusLine || t('子代理执行中…'))
                    )
                  )
            )
          ),

          !nothingYet && renderComposer({
            transfer: activeTransfer && {
              draft: activeTransfer, settings: store.state.settings, busy: transferBusy,
              running: isRunning || detailRunning || isInboxRunning(selectedRow),
              status: effectiveStatus === 'cancel_unconfirmed' ? effectiveStatus : runs.find(run => run.runId === activeTransfer?.runId)?.status,
              update: patch => {
                clearPendingFresh(selectedId);
                invalidateTransfer();
                setTransfer(prev => prev?.key === activeTransfer.key ? { ...prev, ...patch } : prev);
              },
              cancel: closeTransfer, submit: params => startTransfer(params),
              dialog: onOpenNewRunDraft ? params => startTransfer(params, true) : null
            },
            view, route, preview: interactive && sourceRun && unified ? () => openHandoff(sourceRun) : null,
            forkConfirm: forkArmed ? { handleFork, cancel: () => setArmedAction(null), permission: forkPermission,
              text: armedAction.params.prompt } : null,
            scroll, quota, resumeAfterQuota, handoff: activeTransfer ? null : handoff, quotaRetryBusy, selectSession,
            contextHandoff: activeTransfer ? null : contextHandoff, blocker,
            answering, openComposer, onAnswerChange: invalidateAnswer, usageSummary,
            wakeParent: { showWakeParent, effectiveWakeParent, toggleWakeParent: () => {
              clearPendingFresh(selectedId);
              invalidateTransfer();
              setWakeParentOverrideBySession(prev => ({ ...prev, [selectedId]: !effectiveWakeParent }));
            } },
            input: { inputRef, draft, updateDraft, quotes, updateQuotes },
            notices: {
              wsNotice: wsNotice || (quotaWakeRunId && quotaWakeRunId === latestRunId && isRunning && showWakeParent
                ? t('续跑已开始，完成后会自动唤醒原主对话。') : ''),
              dismissNotice: () => wsNotice ? setWsNotice('') : setQuotaWakeRunId(''),
              setWsNotice, actionError, setActionError
            },
            queue: {
              queueItems, daemonQueue, localQueue, queueTarget, supportsQueueUpdate, canEnqueueFollowUp, supportsSteer,
              queueEdit, setQueueEdit, cancellingQueue, saveQueueEdit, retryFollowUp, cancelFollowUp
            },
            actions: { sendPrompt, steerPrompt, handleAbort, aborting, stopArmed, latestRunId },
            permission, popovers,
            controls: { ctxOpen, setCtxOpen, speedOpen, setSpeedOpen, permOpen, setPermOpen, permTriggerRef, setPendingPermBySession }
          })
        ),
        wtView && hasWorktree && h('div', { className: 'asub-ws-main asub-diff-pane' },
          h(WorktreeInspector, {
            key: selectedId, sessionId: selectedId, owner: wtOwner, title: session?.title || '', onBack: () => setWtView(false),
            onCopy: text => copyText(text, `wt-${selectedId}`), copied: copiedKey === `wt-${selectedId}`,
            onCleaned: msg => { setWtView(false); setWsNotice(msg || t('独立工作区已清理。')); },
            onQuoteLine: composerDisabledReason ? undefined : item => quoteDiffLine({ ...item, stay: wideScreen })
          }))
      ),
      !isDocked && (!composeHome || hasShell) && !noDrawer && (sidebarOpen || listHome) && renderRowMenu({
        shell, shellManage, filteredSessions: embeddedSweepStats.visibleSessions
      })
    );
  }

  return { SubagentWorkspaceView, LiveElapsed };
}
