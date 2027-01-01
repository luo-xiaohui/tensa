import { displayStatusLine } from '../../../i18n/legacy.mjs';
import { t } from '../../../i18n/ui.mjs';
import { geminiStatusText } from '../gemini-display.mjs';
import { computeContextPercentages, STATUS_META, isRunningStatus, resolveApprovalStatus } from '../shared.mjs';
import { getCachedRunSegments } from './workspace-helpers.mjs';

export function describeLiveStatus(input, maybeLatestEvents, maybeLiveBackend, maybeEventsGeneration = null) {
  const isPositional = Array.isArray(maybeLatestEvents);
  const {
    currentEvents = isPositional ? maybeLatestEvents : [],
    latestEvents = isPositional ? maybeLatestEvents : [],
    summaryRow = null,
    session = null,
    latestRun = isPositional ? input : null,
    isRunning = isPositional ? isRunningStatus(input?.status) : false,
    eventsGeneration = isPositional ? maybeEventsGeneration : null
  } = isPositional ? {} : (input || {});
  const liveStatus = currentEvents.find(e => e.itemId === 'status_line')?.payload;
  const livePhase = liveStatus?.phase || summaryRow?.latestStatusPhase || latestRun?.statusPhase || session?.latestStatusPhase || '';
  const liveUsage = isRunning ? currentEvents.find(e => e.itemId === 'usage_summary')?.payload : null;
  if (livePhase === 'compacting') {
    // The list may already point at a new turn while detail still ends with the previous one.
    const sameRun = !summaryRow?.latestRunId || summaryRow.latestRunId === latestRun?.runId;
    const status = [summaryRow?.latestRunStatus || summaryRow?.status, sameRun && latestRun?.status,
      !summaryRow && (session?.latestRunStatus || session?.status)].find(value => value && !isRunningStatus(value));
    if (!isRunning || status) {
      return { showLiveBanner: false, isPaused: false, isWaitingApprovalLive: false,
        liveStatusLine: STATUS_META[status] ? t.group('status', STATUS_META[status].label) : '', liveUsage: null };
    }
    return {
      showLiveBanner: true, liveTone: undefined, isPaused: false, isWaitingApprovalLive: false, isCompacting: true,
      liveStatusLine: t('正在整理上下文…'), liveUsage
    };
  }
  const rawLiveStatusLine = String(liveStatus?.text || summaryRow?.latestStatusLine || latestRun?.statusLine || session?.latestStatusLine || '');
  const approval = resolveApprovalStatus({
    backend: session?.backend, running: isRunning, liveStatus, summaryRow, session, rawLine: rawLiveStatusLine
  });
  const isWaitingApprovalLive = approval.waiting;
  const liveStatusLine = session?.backend === 'gemini-desktop' && !isWaitingApprovalLive
    ? geminiStatusText(approval.text) : approval.text;
  const isPaused = liveStatus?.phase === 'paused';
  const liveTone = isWaitingApprovalLive ? 'warn' : isPaused ? 'muted' : undefined;
  const liveBackend = isPositional
    ? (maybeLiveBackend || latestRun?.backend || '')
    : (latestRun?.backend || session?.backend || '');
  const hasActiveTrace = Boolean(
    isRunning
    && latestRun
    && isRunningStatus(latestRun.status)
    && getCachedRunSegments(latestRun.runId, latestEvents, {
      backend: liveBackend,
      isRunning: true,
      eventsGeneration
    }).some(seg => seg.type === 'activity_trace' && seg.isRunning)
  );
  const isDiagnosticPhase = /^(?:retrying|input_required|auth_required|cancel_unconfirmed|cancelling|waiting_approval|error|warning)$/.test(livePhase);
  const isDiagnosticLiveStatus = /(?:权限拦截|重试|待核实|停止自动|等待补充|失败|异常|错误|拒绝|报错|警告|无法读取|已隐藏|已锁定|补交|未确认|未能确认|校验|超时|中断|阻断|denied|error|fail|timeout|locked)/i.test(
    `${rawLiveStatusLine} ${liveStatusLine}`
  );
  const showLiveBanner = isRunning && (
    !hasActiveTrace
    || isWaitingApprovalLive
    || isPaused
    || isDiagnosticPhase
    || isDiagnosticLiveStatus
    || liveStatusLine.startsWith('Gemini 仍在运行')
    || liveTone === 'warn'
    || liveTone === 'err'
  );
  return { showLiveBanner, liveTone, isPaused, isWaitingApprovalLive, liveStatusLine: displayStatusLine(liveStatusLine, t, liveBackend), liveUsage };
}

export function useStreamTracking(R, { store, view, latestEvents, scroll, seenItemIdsRef, snapToBottom }) {
  const { selectedId, latestRun, isRunning } = view;
  const { stickRef, setUnseenCount } = scroll;
  const curRunId = latestRun?.runId || '';
  const hasFinal = Boolean(latestRun?.finalText);
  const itemIdsKey = `${curRunId}:${latestEvents.length}:${hasFinal ? 1 : 0}`;
  // updatedSeq is scoped to a run. An older run's sequence must not mask the current stream.
  const updatedSeq = latestRun && typeof store.getRunVersion === 'function'
    ? store.getRunVersion(latestRun.runId)
    : latestEvents.reduce((max, ev) => Math.max(max, ev.updatedSeq ?? ev.seq ?? 0), 0);
  const eventsGen = latestRun && typeof store.getRunEventsGeneration === 'function'
    ? store.getRunEventsGeneration(latestRun.runId)
    : updatedSeq;
  const finalTextLength = latestRun?.finalText?.length || 0;

  const eventIdOf = ev => `${curRunId}:${ev.itemId || ev.seq}`;

  R.useLayoutEffect(() => {
    const tracker = seenItemIdsRef.current;
    const len = latestEvents.length;
    const lastKey = len > 0 && curRunId ? eventIdOf(latestEvents[len - 1]) : '';
    const finalId = curRunId && hasFinal ? `${curRunId}:__final__` : '';

    if (tracker.selectedId !== selectedId) {
      const ids = new Set();
      if (curRunId) {
        for (let i = 0; i < len; i++) ids.add(eventIdOf(latestEvents[i]));
        if (finalId) ids.add(finalId);
      }
      seenItemIdsRef.current = {
        selectedId,
        runId: curRunId,
        ids,
        eventsRef: latestEvents,
        scannedLen: len,
        lastScannedKey: lastKey,
        eventsGen,
        hasFinal
      };
      if (stickRef.current) {
        snapToBottom();
        setUnseenCount(0);
      }
      return;
    }

    const canScanIncremental = Boolean(
      curRunId
      && tracker.runId === curRunId
      && tracker.eventsRef === latestEvents
      && typeof tracker.scannedLen === 'number'
      && len >= tracker.scannedLen
      && (tracker.scannedLen === 0 || eventIdOf(latestEvents[tracker.scannedLen - 1]) === tracker.lastScannedKey)
    );
    const startIdx = canScanIncremental ? tracker.scannedLen : 0;

    if (stickRef.current) {
      if (curRunId) {
        for (let i = startIdx; i < len; i++) tracker.ids.add(eventIdOf(latestEvents[i]));
        if (finalId) tracker.ids.add(finalId);
      }
      snapToBottom();
      setUnseenCount(0);
    } else {
      let newlyAdded = 0;
      if (curRunId) {
        for (let i = startIdx; i < len; i++) {
          const id = eventIdOf(latestEvents[i]);
          if (!tracker.ids.has(id)) {
            tracker.ids.add(id);
            newlyAdded += 1;
          }
        }
        if (finalId && !tracker.ids.has(finalId)) {
          tracker.ids.add(finalId);
          newlyAdded += 1;
        }
      }
      if (newlyAdded > 0) setUnseenCount(c => c + newlyAdded);
    }

    tracker.runId = curRunId;
    tracker.eventsRef = latestEvents;
    tracker.scannedLen = len;
    tracker.lastScannedKey = lastKey;
    tracker.eventsGen = eventsGen;
    tracker.hasFinal = hasFinal;
  }, [selectedId, curRunId, itemIdsKey, updatedSeq, eventsGen, finalTextLength, isRunning]);
}

export function useWorkspaceQuotes(R, {
  wtView, setWtView, wsRef, inputRef, focusComposerRef, scroll, snapToBottom,
  composerDisabledReason, updateQuotes, setSelectionQuote
}) {
  const { stickRef, setStickToBottom, setUnseenCount } = scroll;
  const focus = () => {
    const input = inputRef.current;
    if (!input || typeof input.focus !== 'function') return;
    try { input.focus({ preventScroll: true }); } catch { input.focus(); }
    const len = String(input.value || '').length;
    try { input.setSelectionRange?.(len, len); } catch {}
  };
  // Returning from the embedded Worktree review remounts the stream: snap back to the latest turn
  // (and focus the composer when the user just quoted a diff line)
  R.useEffect(() => {
    if (wtView) return undefined;
    stickRef.current = true;
    setStickToBottom(true);
    setUnseenCount(0);
    snapToBottom();
    if (!focusComposerRef.current) return undefined;
    focusComposerRef.current = false;
    if (typeof globalThis.requestAnimationFrame === 'function') {
      const id = globalThis.requestAnimationFrame(focus);
      return () => globalThis.cancelAnimationFrame?.(id);
    }
    focus();
    return undefined;
  }, [wtView]);

  // Worktree diff `+` button: quote `path:L<line>` + the line into the follow-up composer
  const quoteDiffLine = ({ path = '', line = 0, side = 'new', text = '', stay = false } = {}) => {
    if (composerDisabledReason) return;
    const base = `${path || 'diff'}${line ? `:L${line}` : ''}`;
    const label = side === 'old' ? t`${base}（改动前）` : base;
    const body = String(text || '').replace(/\s+$/, '');
    updateQuotes(prev => [...prev, { id: `q_${Date.now()}_${Math.random()}`, text: body ? `${label}\n${body}` : label, source: 'diff' }]);
    setSelectionQuote(null);
    if (stay) focus();
    else {
      focusComposerRef.current = true;
      setWtView(false);
    }
  };

  // Selection quote handler (Powertools signature feature)
  R.useEffect(() => {
    const onMouseUp = () => {
      const sel = globalThis.getSelection?.();
      const txt = String(sel?.toString() || '').trim();
      const root = wsRef.current;
      if (!txt || txt.length < 3 || !root || !sel?.rangeCount) {
        setSelectionQuote(null);
        return;
      }
      const range = sel.getRangeAt(0);
      const anchorNode = range.commonAncestorContainer;
      const anchorEl = anchorNode?.nodeType === 1 ? anchorNode : anchorNode?.parentElement;
      if (!anchorEl || !root.contains(anchorEl)) { setSelectionQuote(null); return; }
      if (anchorEl.closest?.('textarea,input,button,.asub-composer-wrap,.asub-ws-side,.asub-ws-header')) {
        setSelectionQuote(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      const rootRect = root.getBoundingClientRect();
      if (!rect || rect.width <= 0) { setSelectionQuote(null); return; }
      setSelectionQuote({
        text: txt.slice(0, 3000),
        left: Math.max(56, Math.min(rootRect.width - 56, rect.left - rootRect.left + rect.width / 2)),
        top: Math.max(48, rect.top - rootRect.top - 34)
      });
    };
    document.addEventListener('mouseup', onMouseUp);
    return () => document.removeEventListener('mouseup', onMouseUp);
  }, []);
  return quoteDiffLine;
}

function validCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

// A speed-only event says nothing about context. Zero usage and an explicit
// null trigger, on the other hand, replace the previous snapshot.
function contextSnapshot(usage, fallback = {}) {
  if (!usage) return fallback;
  // Missing fields are deltas. Explicit null clears only the reported field.
  const usedTokens = usage.contextTokens === undefined ? usage.usedTokens : usage.contextTokens;
  const maxTokens = usage.contextWindow === undefined ? usage.maxTokens : usage.contextWindow;
  const hasTokens = usedTokens !== undefined;
  const hasWindow = maxTokens !== undefined;
  const compactSource = usage.compactSource || fallback.compactSource;
  const compactEnabled = usage.compactEnabled ?? (usage.compactWindow > 0 ? true : fallback.compactEnabled);
  const cleared = usage.compactSource === 'none' && usage.compactWindow == null;
  const limit = usage.compactWindow === undefined ? fallback.compactWindow : usage.compactWindow;
  return {
    usedTokens: hasTokens ? usedTokens : fallback.usedTokens,
    usedPercent: hasTokens || hasWindow ? usage.usedPercent : usage.usedPercent ?? fallback.usedPercent,
    maxTokens: hasWindow ? maxTokens : fallback.maxTokens,
    windowSource: hasWindow ? (maxTokens > 0 ? usage.windowSource : undefined) : fallback.windowSource,
    compactSource, compactEnabled,
    compactWindow: cleared || compactSource === 'disabled' || compactEnabled === false ? null : limit
  };
}

export function useUsageSummary(R, { runs, liveUsage, session, summaryRow }) {
  // Aggregate telemetry across turns (matching exact DB normalizeUsageRow field names)
  return R.useMemo(() => {
    let inputTokens = 0, cacheRead = 0, cacheCreate = 0, outputTokens = 0, costUsd = 0, totalMs = 0, completedMs = 0;
    let latestTps = 0, activeRunStartedAt = 0;
    let contextRun;
    const latestRun = runs.at(-1);
    const ahead = summaryRow?.latestRunId && latestRun?.runId && summaryRow.latestRunId !== latestRun.runId;
    for (const r of runs) {
      const u = r.usage;
      if (u) {
        inputTokens += Number(u.inputTokens || 0);
        cacheRead += Number(u.cacheReadTokens || 0);
        cacheCreate += Number(u.cacheCreateTokens || 0);
        outputTokens += Number(u.outputTokens || 0);
        costUsd += Number(u.costUsd || 0);
        if (Number(u.speedTps) > 0) latestTps = Number(u.speedTps);
        if (u.contextCleared || u.contextTokens != null || u.usedTokens != null || u.contextWindow != null || u.maxTokens != null
            || u.compactSource === 'disabled' || u.compactWindow != null || u.compactEnabled === false) {
          contextRun = r;
        }
      }
      const startedAt = r.startedAt || r.createdAt;
      if (isRunningStatus(r.status) && startedAt) {
        activeRunStartedAt = startedAt;
        const now = Date.now();
        if (now > startedAt) totalMs += now - startedAt;
      } else {
        const endedAt = r.endedAt || startedAt;
        if (startedAt && endedAt > startedAt) {
          const dur = endedAt - startedAt;
          completedMs += dur;
          totalMs += dur;
        }
      }
    }
    const detail = session?.contextWindow;
    const list = summaryRow?.contextWindow;
    // Stored turns are independent snapshots. Only patch a live sample onto its own turn.
    const contextModel = contextRun?.model || contextRun?.usage?.model;
    const model = latestRun?.model || liveUsage?.model || latestRun?.usage?.model;
    const changedModel = contextModel && model && contextModel !== model;
    const newSample = liveUsage && (liveUsage.contextTokens !== undefined || liveUsage.usedTokens !== undefined
      || liveUsage.contextWindow !== undefined || liveUsage.maxTokens !== undefined);
    const priorTurn = contextRun && contextRun !== latestRun;
    let snapshot = ahead || !contextRun ? contextSnapshot(list ?? detail) : contextSnapshot(contextRun.usage);
    if (!ahead && (changedModel || (priorTurn && newSample))) snapshot = {};
    const cw = contextSnapshot(liveUsage, snapshot);
    const cwUsed = cw.usedTokens ?? null;
    const cwMax = Number(cw.maxTokens) || 0;
    const cwCompact = Number(cw.compactWindow) || 0;
    const compactSource = cw.compactSource || '';
    // Session totals already deduplicate UUIDs replayed across turns.
    const totals = [detail?.compactCount, list?.compactCount, liveUsage?.compactCount].filter(validCount);
    const compactCount = totals.length ? Math.max(...totals)
      : runs.reduce((sum, run) => sum + (validCount(run.compactCount) ? run.compactCount : 0), 0);
    if (!latestTps && Number(summaryRow?.speedTps) > 0) latestTps = Number(summaryRow.speedTps);

    const hasLiveSpeed = liveUsage && Object.hasOwn(liveUsage, 'speedTps');
    if (hasLiveSpeed) latestTps = Number(liveUsage.speedTps) || 0;

    const totalIn = inputTokens + cacheRead + cacheCreate;
    const cachePct = totalIn > 0
      ? (cacheRead / totalIn) * 100
      : (session?.cacheHitRatio != null ? session.cacheHitRatio * 100 : null);
    const { effMax, tickPct, warningPct, cwPct } = computeContextPercentages(cw);
    const avgTps = !hasLiveSpeed && !latestTps && outputTokens > 0 && totalMs >= 500
      ? outputTokens / (totalMs / 1000)
      : 0;
    return {
      inputTokens,
      cacheRead,
      cacheCreate,
      outputTokens,
      totalTokens: totalIn + outputTokens,
      costUsd,
      totalMs,
      completedMs,
      activeRunStartedAt,
      compactSource,
      windowSource: cw.windowSource,
      compactEnabled: cw.compactEnabled,
      latestTps,
      avgTps,
      effectiveTps: latestTps || avgTps,
      cachePct,
      cwUsed,
      cwMax,
      cwCompact,
      compactCount,
      tickPct,
      warningPct,
      effMax,
      cwPct
    };
  }, [runs, liveUsage, session?.cacheHitRatio, session?.contextWindow, summaryRow?.contextWindow, summaryRow?.latestRunId, summaryRow?.speedTps]);
}
