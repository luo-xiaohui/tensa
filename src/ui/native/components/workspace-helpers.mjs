import { t } from '../../../i18n/ui.mjs';
import { geminiDisplayEvents } from '../gemini-display.mjs';
import {
  BACKEND_FULL_LABEL, BACKEND_LABEL, STATUS_META, buildRunSegments, fmtDuration, getEffectiveStatus, isWaitingApproval, statusTone
} from '../shared.mjs';

const RUN_SEGMENTS_CACHE_MAX = 32;
const runSegmentsCache = new Map();

/**
 * Bounded LRU cache (max 32) for `buildRunSegments` shared across live status + TurnView in one frame.
 * Keyed by `${runId}|${eventsGeneration}|${backend}|${isRunning ? 1 : 0}` when `runId` is non-empty
 * and `eventsGeneration != null`; bypasses cache safely when `eventsGeneration == null`.
 */
export function getCachedRunSegments(
  runId,
  events,
  { backend = '', isRunning = false, eventsGeneration = null } = {}
) {
  const list = Array.isArray(events) ? events : [];
  const effBackend = String(backend || '');
  const running = Boolean(isRunning);
  const useCache = Boolean(runId) && eventsGeneration != null;
  const cacheKey = useCache ? `${runId}|${eventsGeneration}|${effBackend}|${running ? 1 : 0}` : '';
  if (useCache && runSegmentsCache.has(cacheKey)) {
    const hit = runSegmentsCache.get(cacheKey);
    if (hit && hit.eventsRef === list) {
      runSegmentsCache.delete(cacheKey);
      runSegmentsCache.set(cacheKey, hit);
      return hit.segs;
    }
  }
  const visible = effBackend === 'gemini-desktop' ? geminiDisplayEvents(list) : list;
  const segs = buildRunSegments(visible, { backend: effBackend, isRunning: running });
  if (useCache) {
    runSegmentsCache.set(cacheKey, { eventsRef: list, segs });
    while (runSegmentsCache.size > RUN_SEGMENTS_CACHE_MAX) {
      runSegmentsCache.delete(runSegmentsCache.keys().next().value);
    }
  }
  return segs;
}

/** Build compact, secret-free runtime diagnostics for the current session / latest run. */
export function buildRunDiagnostics({ session, latestRun, status, modelCatalog, liveIdleMs = Infinity } = {}) {
  const backendKey = session?.backend || latestRun?.backend || '';
  const backendLabel = BACKEND_FULL_LABEL[backendKey] || BACKEND_LABEL[backendKey] || backendKey || t('未知');
  const model = latestRun?.model || session?.model || t('默认模型');
  const catEntry = modelCatalog && backendKey ? modelCatalog[backendKey] : null;
  const catalogSource = catEntry?.source
    ? (catEntry.source === 'static' ? t('静态回退') : t`目录(${catEntry.source})`)
    : (modelCatalog ? t('实时目录') : t('静态回退'));
  const phase = latestRun?.statusPhase || session?.latestStatusPhase || latestRun?.status || session?.status || 'idle';
  const idleLabel = Number.isFinite(liveIdleMs) && liveIdleMs >= 0 ? fmtDuration(liveIdleMs) : t('暂无事件');
  const webSearchVal = latestRun?.allowWebSearch ?? session?.allowWebSearch ?? session?.startFingerprint?.allowWebSearch;
  const allowWebSearch = webSearchVal ? t('已允许') : t('未开启');

  const usage = latestRun?.usage || session?.usage || null;
  const explicitSource = usage?.cacheHitProvenance || usage?.usageSource || '';
  let cacheProvenance = t('暂缺');
  if (backendKey === 'gemini-desktop' || explicitSource === 'unsupported') {
    cacheProvenance = t('不支持');
  } else if (explicitSource === 'estimated') {
    cacheProvenance = t('估算');
  } else if (explicitSource === 'exact' || explicitSource === 'reported') {
    cacheProvenance = t('精确报告');
  } else if (usage?.cacheReadTokens != null && usage?.inputTokens != null) {
    cacheProvenance = t('精确报告');
  }

  const isolatedList = Array.isArray(status?.slots?.isolated) ? status.slots.isolated : [];
  const holdingIsolatedSlot = isolatedList.some(
    slot => (session?.sessionId && slot?.sessionId === session.sessionId)
      || (latestRun?.runId && slot?.runId === latestRun.runId)
  );

  const safeDiagVal = v => String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/(?:\/Users\/|\/home\/|[A-Za-z]:\\)[^\s|,;]+/g, '<path>').slice(0, 120);
  const sidTail = session?.sessionId ? String(session.sessionId).slice(-8) : 'none';
  const runTail = latestRun?.runId ? String(latestRun.runId).slice(-8) : 'none';
  const redactedText = [
    t('[Tensa 运行诊断]'),
    `session: …${sidTail} | run: …${runTail}`,
    `backend: ${safeDiagVal(backendLabel)} (${safeDiagVal(backendKey || 'unknown')})`,
    `model: ${safeDiagVal(model)} | catalog: ${safeDiagVal(catalogSource)}`,
    `phase: ${safeDiagVal(phase)} | idle: ${safeDiagVal(idleLabel)}`,
    `allowWebSearch: ${allowWebSearch} | cacheProvenance: ${cacheProvenance}`,
    `isolatedSlot: ${holdingIsolatedSlot ? t('是（停止未响应，正占用并发名额）') : t('否')}`
  ].join('\n');

  return {
    backendKey,
    backendLabel,
    model,
    catalogSource,
    phase,
    idleLabel,
    allowWebSearch,
    cacheProvenance,
    holdingIsolatedSlot,
    redactedText
  };
}

/* ---------- History sidebar: origin / status info structure (shared by rows + header) ---------- */
export const HISTORY_HOST_NAMES = Object.freeze({ get workbench() { return t('工作台'); }, antigravity: 'Antigravity', claude: 'Claude', codex: 'Codex' });
// Below this .asub-ws width the history list becomes a left overlay drawer (matches the CSS container query).
export const HISTORY_OVERLAY_MAX = 700;
// Calm statuses are implied by the group heading (已完成) and stay silent in the row meta line.
const HISTORY_CALM_STATUS = new Set(['completed', 'idle']);

/** Executor label: the agy backend is the real Antigravity CLI; other backends keep their short brand. */
export function historyExecLabel(backend) {
  if (backend === 'agy') return BACKEND_FULL_LABEL.agy || 'Antigravity CLI';
  return BACKEND_LABEL[backend] || backend || '';
}

/**
 * Source host → executor for one session, de-duplicated:
 * - same family (Claude→Claude, Antigravity→Antigravity CLI) or host already implied by an active
 *   host filter → executor only;
 * - otherwise `Host → Executor` rendered as three non-breaking parts.
 * `label` is the spoken / tooltip form ("来源 Codex · 执行端 Claude").
 */
export function describeSessionOrigin(session, { hideHost = false } = {}) {
  const hostKind = session?.hostKind || 'antigravity';
  const host = HISTORY_HOST_NAMES[hostKind] || hostKind;
  const exec = historyExecLabel(session?.backend);
  const same = !exec || exec === host || exec.startsWith(`${host} `);
  const showHost = Boolean(host) && !same && !hideHost;
  return {
    host,
    exec: exec || host,
    showHost,
    text: showHost ? `${host} → ${exec}` : (exec || host),
    label: exec ? t`来源 ${host} · 执行端 ${exec}` : t`来源 ${host}`
  };
}

/** The main agent that merges the changes of this session, or '' when only the user can. */
export function mergingAgent(session) {
  const host = session?.hostKind;
  // Rows without an owner count as Antigravity. Without a conversation there may be no agent behind them.
  if (host === 'claude' || host === 'codex' || (host === 'antigravity' && session.conversationId)) return HISTORY_HOST_NAMES[host];
  return '';
}

export function isVerifying(session) {
  return session?.latestVerificationStatus === 'running' ||
    [session?.latestExecutionPhase, session?.latestStatusPhase, session?.statusPhase, session?.executionPhase].includes('verifying');
}

/** Row status chip: silent for calm states, explicit for running / attention / failures. */
export function describeHistoryStatus(session) {
  const st = getEffectiveStatus(session);
  if (st === 'running' && isVerifying(session)) {
    return { status: st, label: t.group('status', STATUS_META.verifying.label), tone: statusTone(st) };
  }
  if (st === 'failed') {
    const code = session.latestErrorCode || session.latestRunErrorCode || session.errorCode;
    const result = session.latestVerificationStatus || session.latestVerification?.status || session.verification?.status;
    if (code === 'verify-timeout' || result === 'timed_out') return { status: st, label: t('验证超时'), tone: statusTone(st) };
    if (String(code).startsWith('verify-') || code === 'sandbox-unavailable' || ['failed', 'permission_denied'].includes(result)) return { status: st, label: t('验证未通过'), tone: statusTone(st) };
  }
  if (isWaitingApproval(session)) return { status: st, label: t('待审批'), tone: 'warn' };
  if (HISTORY_CALM_STATUS.has(st)) return { status: st, label: '', tone: '' };
  return { status: st, label: STATUS_META[st] ? t.group('status', STATUS_META[st].label) : st, tone: statusTone(st) };
}

/**
 * Split active streaming Markdown exceeding `threshold` chars on blank lines (`\n\n`) strictly
 * outside fenced code blocks (``` or ~~~) so completed paragraphs reuse memoized `MarkdownBlock` nodes.
 */
function stripEdgeBlankLines(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') start++;
  while (end > start && lines[end - 1].trim() === '') end--;
  return start < end ? lines.slice(start, end).join('\n') : '';
}

export function splitStreamingMarkdown(text, threshold = 1500) {
  const src = String(text ?? '');
  if (src.length <= threshold) return { finalized: [], tail: src };

  const lines = src.split('\n');
  const finalized = [];
  let buf = [];
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const noCr = line.endsWith('\r') ? line.slice(0, -1) : line;
    const trimmed = noCr.trim();

    if (fenceChar) {
      buf.push(line);
      const closeRe = fenceChar === '`' ? /^ {0,3}(`{3,})\s*$/ : /^ {0,3}(~{3,})\s*$/;
      const cm = closeRe.exec(noCr);
      if (cm && cm[1].length >= fenceLen) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }

    const openM = /^ {0,3}(`{3,}|~{3,})/.exec(noCr);
    if (openM) {
      fenceChar = openM[1][0];
      fenceLen = openM[1].length;
      buf.push(line);
      continue;
    }

    if (trimmed === '') {
      // Consume the entire contiguous run of blank lines in a single O(n) pass.
      let j = i + 1;
      while (j < lines.length && lines[j].trim() === '') j++;
      const nextNonBlank = j < lines.length ? lines[j] : '';
      if (/^[ \t]+\S/.test(nextNonBlank)) {
        for (let k = i; k < j; k++) buf.push(lines[k]);
      } else {
        const block = stripEdgeBlankLines(buf);
        if (block) {
          finalized.push(block);
          buf = [];
        }
      }
      i = j - 1;
      continue;
    }

    buf.push(line);
  }

  let tail = stripEdgeBlankLines(buf);
  // If everything was flushed (text ended with blank lines), keep last chunk as tail so tail is active
  if (!tail && finalized.length > 0) {
    tail = finalized.pop();
  }
  return { finalized, tail };
}

// Include only fields displayed by the card. Detailed output is paged separately.
export function verificationKey(v) {
  return v && JSON.stringify([v.status, v.total, v.passed, v.failedIndex, v.reason, v.durationMs,
    v.executionMode, v.workspaceScope, v.freshness, v.freshnessReason, v.evidenceState,
    v.truncated, v.incomplete, v.snapshot?.scope, v.snapshot?.changedDuringVerify]);
}

// Run fields a rendered turn depends on (detail reloads recreate run objects for every turn)
const TURN_RUN_FIELDS = ['model', 'effort', 'executionPhase', 'agentStatus', 'runId', 'turn', 'status', 'promptSummary', 'promptTruncated', 'finalText', 'startedAt', 'endedAt', 'errorCode', 'errorMessage'];
const TURN_VIEW_PROPS = ['expandedVerify', 'isLatest', 'hideQuotaEnd', 'diagnosticsInMenu', 'recovery', 'backend', 'cwd', 'events', 'eventsVersion', 'eventsGeneration', 'turnIndex', 'expandedThinking', 'expandedTools', 'expandedPrompts', 'traceOpenRev', 'traceFilters', 'traceLimits', 'promptState'];

function copiedKeyForRun(copiedKey, runId) {
  if (!copiedKey || !runId) return '';
  const k = String(copiedKey);
  const r = String(runId);
  if (
    k === `copy-${r}`
    || k.startsWith(`${r}:`)
    || k.startsWith(`${r}-`)
    || k.startsWith(`pre-in-${r}:`)
    || k.startsWith(`pre-out-${r}:`)
    || k.startsWith(`pre-err-${r}:`)
  ) {
    return k;
  }
  return '';
}

export function shouldShowGeminiResultSource({ backend, run, showFinal }) {
  if (!showFinal || (backend || run?.backend) !== 'gemini-desktop') return false;
  if (run?.status === 'completed') {
    return !run?.errorCode && !run?.errorMessage;
  }
  return Boolean(
    run?.status === 'failed'
    && run?.errorCode === 'worker-reported-failure'
    && String(run?.finalText || '').trim()
  );
}

/**
 * `TurnView` memo comparator: a history turn re-renders only when its own timeline (array identity or
 * in-place version), its run fields, the expansion maps or its full-prompt state changed. `ctx` is a
 * stable ref-backed action bag and is intentionally ignored.
 */
export function sameTurnProps(prev, next) {
  for (const key of TURN_VIEW_PROPS) {
    if (!Object.is(prev[key], next[key])) return false;
  }
  const prevCopied = copiedKeyForRun(prev.copiedKey, prev.run?.runId);
  const nextCopied = copiedKeyForRun(next.copiedKey, next.run?.runId);
  if (prevCopied !== nextCopied) return false;
  if (prev.run === next.run) return true;
  if (prev.run?.verification !== next.run?.verification &&
      verificationKey(prev.run?.verification) !== verificationKey(next.run?.verification)) return false;
  for (const field of TURN_RUN_FIELDS) {
    if (!Object.is(prev.run?.[field], next.run?.[field])) return false;
  }
  return true;
}

export function formatToolArgs(args) {
  return args && typeof args === 'object' && Object.keys(args).length
    ? JSON.stringify(args, null, 2)
    : '';
}

export function formatToolError(err) {
  if (err == null || err === '') return '';
  if (typeof err === 'string') return err.trim();
  if (typeof err === 'object') {
    if (typeof err.message === 'string' && err.message.trim()) return err.message.trim();
    try { return JSON.stringify(err, null, 2); } catch { return String(err); }
  }
  return String(err).trim();
}

export const SESSION_DRAFT_CACHE_MAX = 30;

export function resizeDraft(el, draft) {
  if (!el?.style || el.isConnected === false) return;
  if (!draft) {
    el.style.height = '';
    return;
  }
  if (!('scrollHeight' in el)) return;
  const previous = el.style.height;
  el.style.height = 'auto';
  const height = el.scrollHeight;
  el.style.height = Number.isFinite(height) && height > 0 ? `${Math.min(160, height)}px` : previous;
}

/**
 * Bounded per-session LRU store for unsent composer `{ draft, quotes }`.
 * Refreshes insertion order on read/write, deletes empty entries, and evicts the oldest
 * entry when exceeding `maxEntries` (default 30).
 */
export function createSessionDraftStore(maxEntries = SESSION_DRAFT_CACHE_MAX) {
  const cap = Math.max(1, Number(maxEntries) || SESSION_DRAFT_CACHE_MAX);
  const map = new Map();
  const revs = new Map();
  let seq = 0;
  const bump = sid => {
    const next = ++seq;
    revs.delete(sid);
    revs.set(sid, next);
    while (revs.size > cap * 4) {
      let deleted = false;
      for (const oldest of revs.keys()) {
        if (!map.has(oldest)) {
          revs.delete(oldest);
          deleted = true;
          break;
        }
      }
      if (!deleted) break;
    }
    return next;
  };
  const sameQuotes = (a, b) => a.length === b.length && a.every((item, i) => item === b[i]);
  return {
    get(sessionId) {
      if (!sessionId || !map.has(sessionId)) return { draft: '', quotes: [] };
      const entry = map.get(sessionId);
      map.delete(sessionId);
      map.set(sessionId, entry);
      return { draft: entry.draft, quotes: [...entry.quotes] };
    },
    getRev(sessionId) {
      return sessionId ? (revs.get(sessionId) || 0) : 0;
    },
    set(sessionId, { draft = '', quotes = [] } = {}) {
      if (!sessionId) return;
      const text = typeof draft === 'string' ? draft : String(draft || '');
      const list = Array.isArray(quotes) ? [...quotes] : [];
      const prev = map.get(sessionId);
      if (!text && list.length === 0) {
        if (prev) {
          bump(sessionId);
          map.delete(sessionId);
        }
        return;
      }
      const unchanged = Boolean(prev && prev.draft === text && sameQuotes(prev.quotes, list));
      if (!unchanged) bump(sessionId);
      map.delete(sessionId);
      map.set(sessionId, { draft: text, quotes: list });
      while (map.size > cap) map.delete(map.keys().next().value);
    },
    delete(sessionId) {
      if (!sessionId) return;
      bump(sessionId);
      map.delete(sessionId);
    },
    clearIfRev(sessionId, expectedRev) {
      if (!sessionId) return false;
      if ((revs.get(sessionId) || 0) !== expectedRev) return false;
      bump(sessionId);
      map.delete(sessionId);
      return true;
    },
    has(sessionId) {
      return Boolean(sessionId && map.has(sessionId));
    },
    keys() {
      return [...map.keys()];
    },
    get size() {
      return map.size;
    }
  };
}

export const CONFIRM_WINDOW_MS = 3500;
