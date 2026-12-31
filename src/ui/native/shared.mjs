/**
 * Shared native React visual widgets & formatters modeled on Powertools' native UI:
 * - Context Window Ring (`SubagentContextRing`)
 * - Generation Speed Dial (`SubagentSpeedDial`)
 * - Status icon & pill helpers (using shared `status-meta.mjs`)
 * - Native Antigravity Markdown renderer (`NativeMarkdownView`) with safe pure-React fallback
 * - Turn event segment builder (grouping consecutive tool calls into collapsible tool groups)
 */

import { isReservedSystemEvent } from '../../shared/handoff-contract.mjs';
import {
  STATUS_META as sharedStatusMeta,
  BACKEND_LABEL,
  BACKEND_FULL_LABEL,
  BACKEND_COLOR_FAMILY,
  getEffectiveStatus,
  resolveStepDisplay,
  stripMarkdownInline,
  shortToolAction,
  isPatchToolName,
  formatToolMetrics
} from '../shared/status-meta.mjs';
import { MODEL_CATALOG, formatModelLabel } from '../../shared/model-catalog.mjs';
import { fmtMetric } from '../shared/usage-insights-model.mjs';
import { buildActivityTrace } from './activity-trace.mjs';

const STATUS_META = Object.freeze({
  ...sharedStatusMeta,
  cancel_unconfirmed: { ...sharedStatusMeta.cancel_unconfirmed, label: '停止未响应' }
});

export {
  STATUS_META,
  BACKEND_LABEL,
  BACKEND_FULL_LABEL,
  BACKEND_COLOR_FAMILY,
  MODEL_CATALOG,
  formatModelLabel,
  getEffectiveStatus,
  resolveStepDisplay,
  stripMarkdownInline,
  shortToolAction,
  formatToolMetrics
};

export function backendIconName() {
  return '';
}

export function backendShortLabel(backend) {
  return BACKEND_LABEL[backend] || backend || '';
}

export function backendFullLabel(backend) {
  return BACKEND_FULL_LABEL[backend] || BACKEND_LABEL[backend] || backend || '';
}

export const PERMISSION_OPTIONS = [
  { value: 'read-only', icon: 'visibility', title: '只读', subtitle: '仅读取、搜索与审查，不修改文件。' },
  { value: 'workspace-write', icon: 'edit', title: '编辑代码', subtitle: '允许在工作区内读写文件，不运行命令（Codex 不支持）。' },
  { value: 'workspace-exec', icon: 'shield', title: '编辑与命令', subtitle: '允许修改工作区代码并运行终端命令。' },
  { value: 'full-access', icon: 'warning', title: '完全访问', subtitle: '允许跳过沙箱/权限提示、访问主机文件与网络并执行命令。' }
];

export const PERMISSION_ORDER = ['read-only', 'workspace-write', 'workspace-exec', 'full-access'];

export function permissionBadge(perm) {
  return PERMISSION_OPTIONS.find(o => o.value === perm)?.title || perm || '只读';
}

/**
 * Browser-safe mirror of `checkResumePermissionTransition` from `src/shared/profiles.mjs`.
 */
export function checkResumePermissionTransition(backend, previousPermission, nextPermission) {
  if (backend === 'codex' && nextPermission === 'workspace-write') {
    return {
      allowed: false,
      code: 'permission-unsupported',
      message: 'Codex 仅支持只读、编辑与命令或完全访问。'
    };
  }
  if (!previousPermission || previousPermission === nextPermission) {
    return { allowed: true };
  }
  if (backend === 'agy') {
    return {
      allowed: false,
      code: 'permission-transition-requires-new-session',
      message: 'Antigravity CLI 权限在启动时锁定；如需变更请新建会话。'
    };
  }
  if (backend === 'claude') {
    const nonRestricted = new Set(['workspace-exec', 'full-access']);
    const crossesRestricted = !(nonRestricted.has(previousPermission) && nonRestricted.has(nextPermission));
    return {
      allowed: true,
      ...(crossesRestricted ? { hint: '切换工具权限范围，本轮可能重建缓存' } : {})
    };
  }
  if (backend === 'codex') {
    return {
      allowed: true,
      hint: '切换权限范围，本轮可能重建缓存'
    };
  }
  return { allowed: true };
}

export function minPermission(...levels) {
  let minIdx = Infinity;
  let best = '';
  for (const lvl of levels) {
    const idx = PERMISSION_ORDER.indexOf(lvl);
    if (idx >= 0 && idx < minIdx) {
      minIdx = idx;
      best = lvl;
    }
  }
  return best;
}

export function evaluateTurnPermissionOption({ backend, savedPermission, nextPermission, ceiling = '', running = false }) {
  if (backend === 'codex' && nextPermission === 'workspace-write') {
    return {
      allowed: false,
      code: 'permission-unsupported',
      message: 'Codex 不支持仅编辑代码（无命令）模式。'
    };
  }
  if (ceiling) {
    const nextIdx = PERMISSION_ORDER.indexOf(nextPermission);
    const ceilIdx = PERMISSION_ORDER.indexOf(ceiling);
    if (ceilIdx >= 0 && nextIdx > ceilIdx) {
      return {
        allowed: false,
        code: 'permission-exceeds-ceiling',
        message: nextPermission === savedPermission
          ? `已超出当前权限上限（${permissionBadge(ceiling)}），续跑将被钳制或拒绝。`
          : `超出当前权限上限（${permissionBadge(ceiling)}）。`
      };
    }
  }
  if (running && savedPermission && nextPermission !== savedPermission) {
    return {
      allowed: false,
      code: 'permission-locked-while-running',
      message: '运行中排队追问沿用当前权限，待本轮结束后可切换。'
    };
  }
  return checkResumePermissionTransition(backend, savedPermission, nextPermission);
}

const TERMINAL_APPROVAL_STATUSES = new Set([
  'completed', 'failed', 'cancelled', 'canceled', 'interrupted',
  'input_required', 'auth_required', 'cancel_unconfirmed', 'paused_quota', 'archived'
]);
const APPROVAL_STATES = new Set(['waiting_approval', 'approval_required']);

export function isArchived(session) {
  return Boolean(session?.archived === true || session?.status === 'archived');
}

export function isWaitingApproval(session) {
  if (!session || session.archived === true) return false;
  const eff = getEffectiveStatus(session);
  if (TERMINAL_APPROVAL_STATUSES.has(eff)) return false;
  if (APPROVAL_STATES.has(session.status) || APPROVAL_STATES.has(session.latestRunStatus)) return true;
  return APPROVAL_STATES.has(session.latestStatusPhase);
}

export const GEMINI_APPROVAL_TEXT = '等待 Gemini Desktop 审批…';

/**
 * Approval banner for the open workspace. Sources are ranked by freshness instead of OR-ed:
 * the latest run's live `status_line` event wins, then the live-patched summary row, and only
 * then the (possibly stale) loaded session detail. A terminal / idle run never shows approval.
 */
export function resolveApprovalStatus({ backend = '', running = false, liveStatus = null, summaryRow = null, session = null, rawLine = '' } = {}) {
  const text = String(rawLine || '');
  if (!running) return { waiting: false, text };
  const phase = liveStatus && typeof liveStatus.phase === 'string' && liveStatus.phase
    ? liveStatus.phase
    : summaryRow ? summaryRow.latestStatusPhase : session?.latestStatusPhase;
  if (phase !== 'waiting_approval') return { waiting: false, text };
  if (backend !== 'gemini-desktop') return { waiting: true, text };
  return { waiting: true, text: text.includes('Gemini Desktop') && text.includes('审批') ? text : GEMINI_APPROVAL_TEXT };
}

export function formatWindowSourceLabel(source) {
  switch (source) {
    case 'observed': return '实测上报';
    case 'persisted': return '历史记录';
    case 'family-table': return '模型规格表';
    case 'fallback': return '默认估算';
    default: return '未上报';
  }
}

export function computeRunCacheHitRate(usage) {
  const cacheRead = Math.max(0, Number(usage?.cacheReadTokens ?? usage?.cacheRead) || 0);
  const cacheCreate = Math.max(0, Number(usage?.cacheCreateTokens ?? usage?.cacheCreate) || 0);
  const input = Math.max(0, Number(usage?.inputTokens ?? usage?.input) || 0);
  const denom = cacheRead + cacheCreate + input;
  return {
    pct: denom > 0 ? (cacheRead / denom) * 100 : null,
    denom,
    cacheRead,
    cacheCreate,
    input
  };
}

export function computeCacheDiagnostics(runs = [], { now = Date.now(), isRunning = false, windowSource = '' } = {}) {
  const list = Array.isArray(runs) ? runs : [];
  let sumRead = 0;
  let sumCreate = 0;
  let sumInput = 0;
  let latestUsageIdx = -1;
  let latestRate = null;

  for (let i = 0; i < list.length; i++) {
    const rate = computeRunCacheHitRate(list[i]?.usage);
    sumRead += rate.cacheRead;
    sumCreate += rate.cacheCreate;
    sumInput += rate.input;
    if (rate.denom > 0) {
      latestUsageIdx = i;
      latestRate = rate;
    }
  }

  const cumDenom = sumRead + sumCreate + sumInput;
  const cumulativePct = cumDenom > 0 ? (sumRead / cumDenom) * 100 : null;
  const latestPct = latestRate ? latestRate.pct : null;

  let dropPctPoints = 0;
  let dropHint = '';
  if (latestUsageIdx > 0 && latestPct != null) {
    const priorRate = computeRunCacheHitRate(list[latestUsageIdx - 1]?.usage);
    if (priorRate.denom >= 1000 && priorRate.pct != null) {
      const drop = priorRate.pct - latestPct;
      if (drop > 50) {
        dropPctPoints = drop;
        dropHint = `较上轮下降 ${Math.round(drop)}%，可能已重建缓存前缀`;
      }
    }
  }

  const latestRun = list.length ? list[list.length - 1] : null;
  const rawTtl = String(latestRun?.cacheTtl || latestRun?.usage?.cacheTtl || '').trim().toLowerCase();
  const ttlMs = rawTtl === '5m'
    ? 5 * 60_000
    : (rawTtl === '1h' || rawTtl === 'native-1h')
      ? 60 * 60_000
      : 0;

  let ttlStatus = 'unknown';
  let ttlLabel = '';
  let ttlRemainingMs = null;
  if (ttlMs > 0) {
    if (isRunning) {
      ttlStatus = 'active';
      ttlLabel = '本轮活跃中';
      ttlRemainingMs = ttlMs;
    } else {
      const endedAt = Number(latestRun?.endedAt);
      if (Number.isFinite(endedAt) && endedAt > 0) {
        const remaining = endedAt + ttlMs - now;
        if (remaining <= 0) {
          ttlStatus = 'expired';
          ttlLabel = '可能已过期';
          ttlRemainingMs = 0;
        } else {
          ttlStatus = 'warm';
          ttlRemainingMs = remaining;
          const totalSec = Math.max(1, Math.ceil(remaining / 1000));
          const m = Math.floor(totalSec / 60);
          const s = totalSec % 60;
          ttlLabel = m >= 10
            ? `约剩 ${m}m`
            : m > 0
              ? `约剩 ${m}m ${s}s`
              : `约剩 ${s}s`;
        }
      }
    }
  }

  return {
    latestPct,
    cumulativePct,
    dropPctPoints,
    dropHint,
    ttlMs,
    ttlStatus,
    ttlLabel,
    ttlRemainingMs,
    windowSourceLabel: formatWindowSourceLabel(windowSource)
  };
}

export function isRunningStatus(st) {
  return st === 'queued' || st === 'starting' || st === 'running' || st === 'cancelling';
}

const ACTIVE_SESSION_STATUSES = new Set(['queued', 'starting', 'running', 'cancelling', 'cancel_unconfirmed']);
const NON_CLEARABLE_SESSION_STATUSES = new Set(['archived']);
const CLEARABLE_WORKTREE_STATUSES = new Set(['cleaned', 'archived']);

/**
 * Mirrors the daemon's `clearFinishedSessions` eligibility (`db/worker.mjs`): non-archived,
 * neither the session status nor its latest run status is active/unconfirmed (stopped
 * `input_required` / `auth_required` sessions are clearable), and any attached worktree
 * is already cleaned or archived.
 */
export function isClearableSession(s) {
  if (!s || NON_CLEARABLE_SESSION_STATUSES.has(s.status)) return false;
  if (s.hasActiveRun === true) return false;
  if (ACTIVE_SESSION_STATUSES.has(s.status)) return false;
  if (s.latestRunStatus && ACTIVE_SESSION_STATUSES.has(s.latestRunStatus)) return false;
  if (typeof s.worktreePath === 'string' && s.worktreePath.length > 0 && !CLEARABLE_WORKTREE_STATUSES.has(s.worktreeStatus)) {
    return false;
  }
  return true;
}

export function statusTone(st) {
  if (st === 'running' || st === 'starting' || st === 'queued') return 'running';
  if (st === 'completed' || st === 'idle') return 'ok';
  if (st === 'failed' || st === 'cancel_unconfirmed') return 'err';
  if (st === 'paused_quota' || st === 'cancelling' || st === 'cancelled' || st === 'interrupted' || st === 'input_required' || st === 'auth_required') return 'warn';
  return 'muted';
}

export function fmtUsageMetric(metric, value) {
  if (metric === 'cost' && value >= 0.01 && value < 1) return '$' + Number(value).toFixed(3);
  return fmtMetric(metric, value);
}

export function fmtCompactNum(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(num));
}

export function fmtPct(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return '';
  return `${Math.min(100, Math.max(0, num)).toFixed(1).replace(/\.0$/, '')}%`;
}

export function fmtDuration(ms) {
  const v = Number(ms);
  if (!Number.isFinite(v) || v <= 0) return '';
  if (v < 1000) return '<1s';
  if (v < 60_000) return `${(v / 1000).toFixed(v < 10_000 ? 1 : 0)}s`;
  const sec = Math.floor(v / 1000);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return `${m}m ${s}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function formatToolDuration(ms) {
  if (ms == null || ms === '') return '';
  const v = Number(ms);
  if (!Number.isFinite(v) || v < 0) return '';
  if (v < 1000) return `${Math.round(v)}ms`;
  return fmtDuration(v);
}

export function fmtRelTime(ts) {
  const v = Number(ts);
  if (!Number.isFinite(v) || v <= 0) return '';
  const diff = Math.max(0, Date.now() - v);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

// Keep the physical fill separate from the (possibly earlier) automatic compaction threshold.
export function computeContextPercentages({ usedTokens, maxTokens, compactWindow, compactEnabled, usedPercent } = {}) {
  const hasUsage = Number.isFinite(usedTokens) && usedTokens >= 0;
  const compact = compactEnabled !== false && compactWindow > 0 ? compactWindow : 0;
  const effMax = maxTokens > 0 ? maxTokens : compact;
  const tickPct = compact > 0 && compact < maxTokens ? compact / maxTokens * 100 : null;
  const reported = usedTokens !== null && Number.isFinite(usedPercent) && usedPercent >= 0 ? Math.min(100, usedPercent) : null;
  const cwPct = hasUsage && maxTokens > 0 ? Math.min(100, usedTokens / maxTokens * 100)
    : reported ?? (hasUsage && compact ? Math.min(100, usedTokens / compact * 100) : null);
  const warningPct = hasUsage && compact && (!maxTokens || compact < maxTokens)
    ? Math.min(100, usedTokens / compact * 100) : cwPct;
  return { cwPct, warningPct, tickPct, effMax };
}

export function contextColor(pct) {
  const v = Number(pct);
  if (!Number.isFinite(v)) return 'var(--primary)';
  if (v >= 80) return 'var(--asub-ctx-danger,#9b2c2c)';
  if (v >= 60) return 'var(--warning,#d97706)';
  return 'var(--primary)';
}

export function speedColor(tps) {
  const v = Number(tps);
  if (!Number.isFinite(v) || v <= 0) return 'var(--muted-foreground)';
  if (v >= 60) return 'var(--success,#16a34a)';
  if (v < 25) return 'var(--warning,#d97706)';
  return 'var(--foreground)';
}

const ICON_BY_TOOL_KIND = Object.freeze({
  read: 'description',
  search: 'search',
  edit: 'edit',
  command: 'terminal',
  web: 'web'
});

export function toolIconName(name, toolKind = '') {
  if (toolKind && Object.hasOwn(ICON_BY_TOOL_KIND, toolKind)) return ICON_BY_TOOL_KIND[toolKind];
  const k = String(name || '').toLowerCase();
  if (/(?:^|[:/._-])job_(?:start|status|kill|list)\b/.test(k)) return 'terminal';
  if (isPatchToolName(name)) return 'edit';
  if (/read|view|cat|file/.test(k)) return 'description';
  if (/grep|search|glob|find|list/.test(k)) return 'search';
  if (/web|fetch|url|http/.test(k)) return 'web';
  if (/edit|write|create|delete/.test(k)) return 'edit';
  if (/bash|shell|exec|cmd|run_command|terminal/.test(k)) return 'terminal';
  return 'build';
}

export function classifyToolKind(name) {
  const k = String(name || '').toLowerCase();
  if (/edit|write|create|delete/.test(k) || isPatchToolName(name)) return 'edit';
  if (/bash|shell|exec|cmd|run_command|terminal|(?:^|[:/._-])job_(?:start|status|kill|list)\b/.test(k)) return 'terminal';
  if (/web|fetch|url/.test(k)) return 'web';
  return 'explore';
}

export function formatToolGroupTitle(calls, isActive) {
  if (!calls.length) return isActive ? '正在执行…' : '工具调用';
  if (isActive) {
    const lastKind = classifyToolKind(calls[calls.length - 1]?.payload?.name || calls[calls.length - 1]?.type);
    if (lastKind === 'terminal') return `正在运行命令 (${calls.length})`;
    if (lastKind === 'edit') return `正在编辑文件 (${calls.length})`;
    if (lastKind === 'web') return `正在联网搜索 (${calls.length})`;
    return `正在探索代码 (${calls.length})`;
  }
  let explore = 0, terminal = 0, edit = 0, web = 0;
  for (const ev of calls) {
    const kind = classifyToolKind(ev?.payload?.name || ev?.type);
    if (kind === 'terminal') terminal += 1;
    else if (kind === 'edit') edit += 1;
    else if (kind === 'web') web += 1;
    else explore += 1;
  }
  const parts = [];
  if (explore > 0) parts.push(`探索 ${explore} 项`);
  if (web > 0) parts.push(`搜索 ${web} 项`);
  if (terminal > 0) parts.push(`运行命令 ${terminal} 次`);
  if (edit > 0) parts.push(`编辑 ${edit} 项`);
  return parts.join('，') || `已完成 ${calls.length} 项工具调用`;
}

/**
 * Group chronological run events into clean visual segments matching Powertools' timeline:
 * - `thinking`: thinking_delta / thinking_done / Gemini milestones
 * - `toolGroup`: consecutive tool_call / tool_call_update events
 * - `text`: assistant text_delta / final markdown chunks
 */
export function buildRunSegments(events = [], opts = false) {
  const isRunActive = typeof opts === 'boolean' ? opts : Boolean(opts?.isRunning);
  const backend = typeof opts === 'object' && opts ? String(opts.backend || '') : '';
  const segments = [];
  let openTools = null;

  const flushTools = () => {
    if (openTools && openTools.events.length > 0) {
      segments.push(openTools);
    }
    openTools = null;
  };

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!ev || isReservedSystemEvent(ev) || isReservedSystemEvent(ev.itemId) || ev.type === 'usage_update' || ev.type === 'status_line') continue;

    if (ev.type === 'user_steer') {
      flushTools();
      segments.push({ type: 'user_steer', key: ev.itemId, text: String(ev.payload?.text || ''),
        delivery: ev.payload?.delivery });
      continue;
    }
    if (ev.type === 'thinking_delta' || ev.type === 'thinking_done') {
      const text = String(ev.payload?.text || '').trim();
      if (!text) continue;
      const disp = resolveStepDisplay(ev);
      flushTools();
      segments.push({
        type: 'thinking',
        key: ev.itemId || `th-${i}`,
        ev,
        disp,
        isActive: isRunActive && ev.type === 'thinking_delta' && ev.status !== 'done'
      });
      continue;
    }

    if (
      ev.type === 'tool_call'
      || ev.type === 'tool_call_start'
      || ev.type === 'tool_call_update'
      || ev.type === 'tool_call_done'
    ) {
      if (!openTools) {
        openTools = {
          type: 'toolGroup',
          key: `tg-${ev.itemId || i}`,
          events: [],
          isActive: false
        };
      }
      openTools.events.push(ev);
      if (ev.status === 'running') openTools.isActive = true;
      continue;
    }

    // `text_done` is the finalized form of a streamed `text_delta` item (same itemId, replaced in place)
    if (ev.type === 'text_delta' || ev.type === 'text_done' || ev.type === 'assistant_text') {
      const text = String(ev.payload?.text || '').trim();
      if (!text) continue;
      flushTools();
      const prev = segments[segments.length - 1];
      if (prev && prev.type === 'text') {
        prev.text = `${prev.text}\n\n${text}`;
      } else {
        segments.push({ type: 'text', key: ev.itemId || `tx-${i}`, text });
      }
      continue;
    }
  }
  flushTools();

  if (isRunActive && segments.length > 0) {
    const last = segments[segments.length - 1];
    if (last.type === 'toolGroup') last.isActive = true;
  }
  return buildActivityTrace(segments, { isRunning: isRunActive, backend });
}

const MAX_MD_LIST_DEPTH = 8;
const MD_LIST_RE = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(\S.*)$/;
// Backticks later on the same line make it inline code, not a fence.
const MD_FENCE_RE = /^\s*(`{3,}(?!.*`)|~{3,})/;
const mdIndent = line => {
  let width = 0;
  for (const ch of line) {
    if (ch === ' ') width += 1;
    else if (ch === '\t') width += 4 - (width % 4);
    else break;
  }
  return width;
};
const mdDedent = (line, width) => {
  const own = mdIndent(line);
  return ' '.repeat(Math.max(0, own - width)) + line.trimStart();
};

/**
 * Read one list starting at `from`. Returns `{ ordered, start, items, end }`, where each item is its own
 * dedented source lines. Children may be indented by as little as two columns, because models often do so.
 */
export function readMdList(lines, from) {
  const head = MD_LIST_RE.exec(lines[from] || '');
  if (!head) return null;
  const ordered = /\d/.test(head[2][0]);
  const base = mdIndent(lines[from]);
  const items = [];
  let content = 0, fence = '', blanks = 0, i = from;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      items.at(-1).push(mdDedent(line, content));
      const t = line.trim();
      if (t.length >= fence.length && t === t[0].repeat(t.length) && t[0] === fence[0]) fence = '';
      continue;
    }
    if (!line.trim()) { blanks += 1; continue; }
    const indent = mdIndent(line);
    const marker = MD_LIST_RE.exec(line);
    const sibling = marker && indent < base + 2 && /\d/.test(marker[2][0]) === ordered;
    if (sibling) {
      content = indent + marker[2].length + Math.min(marker[3].length, 4);
      items.push([marker[4]]);
      fence = MD_FENCE_RE.exec(marker[4])?.[1] || '';
      blanks = 0;
      continue;
    }
    if (indent < base + 2) break;
    const item = items.at(-1);
    while (blanks > 0) { item.push(''); blanks -= 1; }
    item.push(mdDedent(line, Math.min(indent, content)));
    fence = MD_FENCE_RE.exec(line)?.[1] || '';
  }
  return { ordered, start: ordered ? parseInt(head[2], 10) : 1, items, end: i - blanks };
}

export function createSharedWidgets(UI) {
  const { h } = UI;

  function StatusIcon({ status, size = 14, phase = '' }) {
    if (isRunningStatus(status) && phase === 'waiting_approval') {
      return h(UI.Icon, { name: 'warning', size, style: { color: 'var(--warning,#d97706)', flexShrink: 0 } });
    }
    if (isRunningStatus(status) || (!status && phase === 'compacting')) {
      return h(UI.Icon, {
        name: 'progress_activity',
        size,
        className: 'asub-spin',
        style: { color: 'var(--primary)', flexShrink: 0 }
      });
    }
    if (status === 'failed' || status === 'cancel_unconfirmed') {
      return h(UI.Icon, { name: 'error', size, style: { color: 'var(--error,#dc2626)', flexShrink: 0 } });
    }
    if (status === 'cancelled' || status === 'interrupted') {
      return h(UI.Icon, { name: 'block', size, style: { color: 'var(--muted-foreground)', flexShrink: 0, opacity: 0.78 } });
    }
    if (status === 'paused_quota' || status === 'input_required' || status === 'auth_required') {
      return h(UI.Icon, { name: 'warning', size, style: { color: 'var(--warning,#d97706)', flexShrink: 0 } });
    }
    return h(UI.Icon, { name: 'check_circle', size, style: { color: 'var(--muted-foreground)', flexShrink: 0 } });
  }

  function SubagentContextRing({ pct, warningPct, size = 14, showLabel = true, title, muted = false, color: colorOverride }) {
    if (pct == null && showLabel) return null;
    const clamped = Math.min(100, Math.max(0, Number(pct) || 0));
    const color = colorOverride || (muted && warningPct == null ? 'currentColor' : contextColor(warningPct ?? clamped));
    const circ = 40.84;
    const dashOffset = Number((circ * (1 - clamped / 100)).toFixed(2));
    const svg = h('svg', {
      width: size,
      height: size,
      viewBox: '0 0 18 18',
      style: { display: 'block', flexShrink: 0 },
      'aria-hidden': true
    },
      h('circle', {
        cx: 9, cy: 9, r: 6.5, fill: 'none',
        stroke: muted ? 'color-mix(in srgb, currentColor 24%, transparent)' : 'color-mix(in srgb, var(--foreground) 12%, transparent)',
        strokeWidth: 2.1
      }),
      clamped > 0 && h('circle', {
        cx: 9, cy: 9, r: 6.5, fill: 'none', stroke: color, strokeWidth: 2.1,
        strokeLinecap: 'round', strokeDasharray: circ, strokeDashoffset: dashOffset,
        transform: 'rotate(-90 9 9)',
        style: { transition: 'stroke-dashoffset 320ms cubic-bezier(0.2, 0.8, 0.2, 1)' }
      })
    );
    if (!showLabel) return svg;
    return h('span', {
      title, className: 'asub-context-ring',
      style: { display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, fontWeight: 500, lineHeight: 1, letterSpacing: '-0.01em', color, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }
    }, svg, h('span', null, fmtPct(clamped)));
  }

  function SubagentSpeedDial({ tps, size = 15 }) {
    const val = Number(tps);
    const deg = !Number.isFinite(val) || val <= 0 ? -80 : Math.round(Math.max(-105, Math.min(105, (val - 45) * 2.2)));
    return h('svg', {
      width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeLinecap: 'round', strokeLinejoin: 'round', style: { display: 'block', flexShrink: 0 }, 'aria-hidden': true
    },
      h('circle', { cx: 12, cy: 12, r: 9.1, strokeWidth: 2.1 }),
      h('path', { d: 'M7.7 16.3a6.1 6.1 0 1 1 8.6 0', strokeWidth: 1.5, strokeOpacity: 0.35 }),
      h('line', { x1: 12, y1: 12.2, x2: 12, y2: 6.4, strokeWidth: 2, style: { transformOrigin: '12px 12.2px', transform: `rotate(${deg}deg)` } }),
      h('circle', { cx: 12, cy: 12.2, r: 1.5, fill: 'currentColor', stroke: 'none' })
    );
  }

  function validLinkUrl(url) {
    try {
      const u = new URL(url);
      return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password;
    } catch {
      return false;
    }
  }

  const CJK_RE = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af\uff00-\uffef]/;
  function joinParagraphLines(lines) {
    let out = '';
    for (const part of lines) {
      if (!part) continue;
      if (!out) { out = part; continue; }
      const lastCh = out[out.length - 1];
      const nextCh = part[0];
      out += (CJK_RE.test(lastCh) && CJK_RE.test(nextCh)) ? part : ` ${part}`;
    }
    return out;
  }

  function parseTableCells(row) {
    let s = String(row || '').trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    const cells = [];
    let cur = '';
    let inCode = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '\\' && s[i + 1] === '|') {
        cur += '|';
        i += 1;
        continue;
      }
      if (ch === '`') {
        inCode = !inCode;
        cur += ch;
        continue;
      }
      if (ch === '|' && !inCode) {
        cells.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  }

  function parseTableAlign(sepRow) {
    return parseTableCells(sepRow).map(cell => {
      const t = cell.trim();
      if (t.startsWith(':') && t.endsWith(':')) return 'center';
      if (t.endsWith(':')) return 'right';
      return 'left';
    });
  }

  function FallbackCodeBlock({ lang, code, onCopy: copyCallback }) {
    const [copyState, setCopyState] = UI.R.useState('idle'); // 'idle' | 'copied' | 'failed'
    const timerRef = UI.R.useRef(null);
    UI.R.useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
    const isDiff = lang === 'diff';
    const onCopy = () => {
      const flash = state => {
        setCopyState(state);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => { setCopyState('idle'); timerRef.current = null; }, 1200);
      };
      try {
        if (typeof copyCallback === 'function') {
          Promise.resolve(copyCallback(code))
            .then(res => flash(res === false ? 'failed' : 'copied'), () => flash('failed'));
          return;
        }
        const writeText = globalThis.navigator?.clipboard?.writeText;
        if (typeof writeText !== 'function') { flash('failed'); return; }
        Promise.resolve(writeText.call(globalThis.navigator.clipboard, code))
          .then(() => flash('copied'), () => flash('failed'));
      } catch {
        flash('failed');
      }
    };
    const copied = copyState === 'copied';
    const copyLabel = copied ? '已复制' : copyState === 'failed' ? '请手动复制' : '复制';
    const body = isDiff
      ? h('div', { className: 'asub-md-code-diff' },
          ...code.split('\n').map((ln, li) => {
            const kind = ln.startsWith('@@') ? 'hunk'
              : (ln.startsWith('+') && !ln.startsWith('+++')) ? 'add'
              : (ln.startsWith('-') && !ln.startsWith('---')) ? 'del'
              : undefined;
            return h('div', { key: li, className: 'asub-diff-line', 'data-kind': kind }, ln || ' ');
          })
        )
      : h('pre', null, h('code', null, code));
    return h('div', { className: 'asub-md-code' },
      h('div', { className: 'asub-md-code-head' },
        h('span', { className: 'asub-md-lang' }, lang || 'text'),
        h('button', {
          type: 'button',
          className: 'asub-pre-copy',
          'data-copied': copied ? 'true' : undefined,
          'aria-label': copied ? '已复制代码' : '复制代码',
          onClick: onCopy
        }, copyLabel)
      ),
      body
    );
  }

  function renderInlineMd(src, prefix) {
    const nodes = [];
    // Bold may contain code spans that themselves contain `*`. The plain alternative keeps a lone backtick working.
    const re = /`([^`\n]+)`|\*\*((?:`[^`\n]+`|[^*`\n])+|[^*\n]+)\*\*|~~(?=[^\s~])([^~\n]*?[^\s~])~~|(?<![\w*/\\])\*(?=[^\s*.])([^*\n]*?[^\s*/\\])\*(?![\w*./\\])|\[([^\]]+)\]\(([^)\s]+)\)/g;
    let last = 0, match, i = 0;
    while ((match = re.exec(src))) {
      if (match.index > last) nodes.push(src.slice(last, match.index));
      if (match[1] != null) nodes.push(h('code', { key: `${prefix}-c${i++}` }, match[1]));
      else if (match[2] != null) nodes.push(h('strong', { key: `${prefix}-b${i++}` }, ...renderInlineMd(match[2], `${prefix}-b${i}`)));
      else if (match[3] != null) nodes.push(h('del', { key: `${prefix}-d${i++}` }, ...renderInlineMd(match[3], `${prefix}-d${i}`)));
      else if (match[4] != null) nodes.push(h('em', { key: `${prefix}-e${i++}` }, ...renderInlineMd(match[4], `${prefix}-e${i}`)));
      else if (match[5] != null) {
        if (validLinkUrl(match[6])) nodes.push(h('a', { key: `${prefix}-a${i++}`, href: match[6], target: '_blank', rel: 'noopener noreferrer' }, match[5]));
        else nodes.push(match[5]);
      }
      last = re.lastIndex;
    }
    if (last < src.length) nodes.push(src.slice(last));
    return nodes.length ? nodes : [src];
  }

  function renderFallbackMarkdown(raw, onCopy = null) {
    const lines = String(raw || '').replace(/\r\n?/g, '\n').split('\n');
    return h('div', { className: 'asub-md' }, ...renderMdBlocks(lines, onCopy, { idx: 0 }, 0));
  }

  function renderMdBlocks(lines, onCopy, seq, depth) {
    const blocks = [];
    let inCode = false, fenceChar = '', fenceLen = 0, codeLang = '', codeLines = [], paraLines = [], quoteLines = [];

    const flushPara = () => {
      if (!paraLines.length) return;
      const text = joinParagraphLines(paraLines);
      blocks.push(h('p', { key: `p-${seq.idx++}` }, ...renderInlineMd(text, `p-${seq.idx}`)));
      paraLines = [];
    };
    const flushQuote = () => {
      if (!quoteLines.length) return;
      const text = joinParagraphLines(quoteLines);
      blocks.push(h('blockquote', { key: `q-${seq.idx++}` }, h('p', null, ...renderInlineMd(text, `q-${seq.idx}`))));
      quoteLines = [];
    };
    const flushTextBlocks = () => { flushPara(); flushQuote(); };
    const flushCode = () => {
      if (!inCode) return;
      blocks.push(h(FallbackCodeBlock, { key: `pre-${seq.idx++}`, lang: codeLang, code: codeLines.join('\n'), onCopy }));
      inCode = false;
      fenceChar = '';
      fenceLen = 0;
      codeLang = '';
      codeLines = [];
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (inCode) {
        const t = line.trim();
        if (t.length >= fenceLen && t[0] === fenceChar && new RegExp(`^\\${fenceChar}{${fenceLen},}$`).test(t)) {
          flushCode();
          continue;
        }
        codeLines.push(line);
        continue;
      }
      const trimmed = line.trim();
      const fence = trimmed.match(/^(`{3,}(?!.*`)|~{3,})([A-Za-z0-9_+#.-]*)/);
      if (fence) {
        flushTextBlocks();
        inCode = true;
        fenceChar = fence[1][0];
        fenceLen = fence[1].length;
        codeLang = (fence[2] || '').toLowerCase();
        codeLines = [];
        continue;
      }
      if (!trimmed) { flushTextBlocks(); continue; }
      if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        flushTextBlocks();
        blocks.push(h('hr', { key: `hr-${seq.idx++}` }));
        continue;
      }
      const bq = line.match(/^\s*>\s?(.*)$/);
      if (bq) {
        flushPara();
        if (bq[1].trim()) quoteLines.push(bq[1].trim());
        continue;
      }
      // Simple Markdown table support with alignment
      if (trimmed.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
        flushTextBlocks();
        const headers = parseTableCells(trimmed);
        const aligns = parseTableAlign(lines[i + 1]);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim().includes('|')) {
          rows.push(parseTableCells(lines[i]));
          i += 1;
        }
        i -= 1;
        blocks.push(h('div', { key: `tbl-${seq.idx++}`, className: 'asub-md-table-wrap' },
          h('table', null,
            h('thead', null, h('tr', null, ...headers.map((c, ci) => h('th', { key: ci, style: aligns[ci] && aligns[ci] !== 'left' ? { textAlign: aligns[ci] } : undefined }, ...renderInlineMd(c, `th-${seq.idx}-${ci}`))))),
            h('tbody', null, ...rows.map((r, ri) => h('tr', { key: ri }, ...r.map((c, ci) => h('td', { key: ci, style: aligns[ci] && aligns[ci] !== 'left' ? { textAlign: aligns[ci] } : undefined }, ...renderInlineMd(c, `td-${seq.idx}-${ri}-${ci}`))))))
          )
        ));
        continue;
      }
      const head = trimmed.match(/^(#{1,6})\s+(.+)$/);
      if (head) {
        flushTextBlocks();
        const tag = head[1].length <= 2 ? 'h3' : head[1].length === 3 ? 'h4' : head[1].length === 4 ? 'h5' : 'h6';
        blocks.push(h(tag, { key: `h-${seq.idx++}` }, ...renderInlineMd(head[2], `h-${seq.idx}`)));
        continue;
      }
      const list = depth < MAX_MD_LIST_DEPTH ? readMdList(lines, i) : null;
      if (list) {
        flushTextBlocks();
        const key = `l-${seq.idx++}`;
        blocks.push(h(list.ordered ? 'ol' : 'ul', { key, ...(list.ordered && list.start !== 1 ? { start: list.start } : {}) },
          ...list.items.map((item, li) => h('li', { key: `${key}-${li}` }, ...renderMdItem(item, onCopy, seq, depth + 1)))));
        i = list.end - 1;
        continue;
      }
      flushQuote();
      paraLines.push(trimmed);
    }
    flushCode();
    flushTextBlocks();
    return blocks;
  }

  // The first paragraph of an item is inlined so tight lists stay compact.
  function renderMdItem(itemLines, onCopy, seq, depth) {
    const [first, ...rest] = renderMdBlocks(itemLines, onCopy, seq, depth);
    if (!first) return [];
    return first.type === 'p' ? [].concat(first.props?.children ?? first.children ?? [], rest) : [first, ...rest];
  }

  function NativeMarkdownView({ markdown, onCopy }) {
    const mdStr = String(markdown || '');
    const fallback = () => renderFallbackMarkdown(mdStr, onCopy);
    if (!UI.NativeMarkdown) return fallback();
    const node = h('div', { className: 'asub-md-host' },
      h(UI.NativeMarkdown, { markdown: mdStr, animate: false, disableBrowserPreview: true, className: 'asub-md-host' })
    );
    return UI.ErrorBoundary
      ? h(UI.ErrorBoundary, { text: mdStr, fallback }, node)
      : node;
  }

  function BackendMark({ backend, size = 13, running = false }) {
    const iconName = backendIconName(backend);
    if (iconName) {
      return h('span', {
        className: 'asub-backend-icon',
        'data-backend': backend,
        'aria-hidden': true
      }, h(UI.Icon, { name: iconName, size }));
    }
    return h('span', {
      className: 'asub-backend-dot',
      'data-backend': backend || undefined,
      'data-running': running ? 'true' : undefined,
      'aria-hidden': true
    });
  }

  function BackendChip({ backend, compact = false, full = false, title }) {
    const iconName = backendIconName(backend);
    const label = full ? backendFullLabel(backend) : backendShortLabel(backend);
    return h('span', {
      className: 'asub-backend-chip',
      'data-backend': backend || undefined,
      'data-has-icon': iconName ? 'true' : undefined,
      'data-compact': compact ? 'true' : undefined,
      title: title || backendFullLabel(backend) || undefined
    },
      iconName && h(UI.Icon, { name: iconName, size: compact ? 12 : 13, className: 'asub-backend-icon' }),
      label
    );
  }

  return { StatusIcon, BackendMark, BackendChip, SubagentContextRing, SubagentSpeedDial, NativeMarkdownView };
}
