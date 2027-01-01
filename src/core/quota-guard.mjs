// Unified backend quota / rate-limit parser and cooldown tracker.
// Detects Claude, Codex, and AGY quota/usage-limit messages, converts reset times into local TZ,
// blocks blind repeat dispatches while cooling down, and lets users clear cooldown immediately
// after switching accounts (e.g. CC Switch for Codex).

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { redactCodexDiagnostic, redactText } from '../shared/redact.mjs';
import { quotaModel } from '../shared/gemini-models.mjs';
import { CODEX_ACCOUNT_SYNC, PERMISSION_LEVELS, QUOTA_SYNC_STATES } from '../shared/constants.mjs';

const DEFAULT_FALLBACK_COOLDOWN_MS = 15 * 60_000;
const MAX_EXPLICIT_RESET_MS = 14 * 24 * 60 * 60_000;
// Match HTTP/API status code 529 or explicit overload identifiers, never arbitrary numbers (e.g. "retry in 529 seconds").
const OVERLOAD_EXCLUSION_RE = /\boverloaded(?:_error)?\b|\b(?:http(?:\/\d(?:\.\d)?)?\s*|status(?:[_ ]code)?\s*[:=]?\s*|api\s+error\s*[:=]?\s*|error(?:[_ ]code)?\s*[:=]?\s*)529\b|^\s*529\s*$/i;
// Shared bilingual quota exhaustion & reset vocabulary (reused by ax-parsers.mjs).
export const SHARED_QUOTA_STRONG_RE = /\b(?:quota[ _-]?(?:exhausted|exceeded)|insufficient[ _-]?quota|exceeded your current quota|reached (?:your|the) (?:usage |daily |hourly |message )?limit|out of (?:usage|quota|messages)|you['’]ve hit your [^\n]{0,40}limit|5[- ]hour limit|limit resets|resource_exhausted|model_capacity_exhausted|credit balance is too low|insufficient (?:AI )?credits|AI credits balance is too low|spend(?:ing)? limit)\b|额度已用完|配额已用完|(?:已达到|已达|达到|超出)(?:您的|你的|当前|本月|今日|每日|每小时|对话)?(?:使用|用量|额度|配额|消息|请求|调用|速率|频率|次数)上限|额度重置|配额重置|限制将于|额度将于|配额将于/i;
export const SHARED_QUOTA_WEAK_RE = /\b(?:usage[ _-]?limit|daily[ _-]?limit|rate[ _-]?limit(?:ed|s)?(?:_error|_exceeded)?)\b|用量上限|使用上限|额度上限|配额上限/i;
export const SHARED_QUOTA_RESET_HINT_RE = /\b(?:limit resets|resets?\s+(?:at|on|in)|try again\s+(?:at|on|in)|retry\s+in)\b|额度重置|配额重置|限制将于|额度将于|配额将于|\d{1,3}\s*(?:天|日|个小时|小时|分钟|分|秒钟|秒)\s*后(?:重试|再试|重置|恢复|解锁)|(?:今天|明天|后天|\d{1,2}月\d{1,2}[日号]).{0,16}(?:重置|恢复|重试|再试|解锁)/i;

// Explicit quota exhaustion phrases that still count as quota errors even when paired with 529/overloaded.
const EXPLICIT_QUOTA_EXHAUSTION_RE = new RegExp(`${SHARED_QUOTA_STRONG_RE.source}|\\busage[ _-]?limit\\b|\\bdaily[ _-]?limit\\b|用量上限`, 'i');
// Match HTTP/API status code 429 or explicit Too Many Requests, never arbitrary path line numbers like "/tmp/a.toml:429:3".
const HTTP_429_RE = /\btoo many requests\b|\b(?:http(?:\/\d(?:\.\d)?)?\s*|status(?:[_ ]code)?\s*[:=]?\s*|api\s+error\s*[:=]?\s*|error(?:[_ ]code)?\s*[:=]?\s*)429\b|^\s*429\s*$/i;

const CLAUDE_STRICT_QUOTA_RE = /\b(?:quota[ _-]?(?:exceeded|exhausted|limit|reached)|spend(?:ing)? limit|limit reached)\b/i;
const CLAUDE_LOOSE_QUOTA_RE = /\b(?:quota|spend(?:ing)? limit|limit reached)\b/i;

const QUOTA_PATTERNS = {
  claude: [
    /\byou['’]ve hit your [^\n]{0,40}limit\b/i,
    /\b5[- ]hour limit\b/i,
    /\blimit resets\b/i,
    /\b(?:usage|rate|daily)[ _-]?limit(?:ed|s)?(?:_error|_exceeded)?\b/i,
    /\bcredit balance is too low\b/i,
    /\binsufficient[ _-]?quota\b|\bexceeded your current quota\b/i,
    HTTP_429_RE,
    CLAUDE_LOOSE_QUOTA_RE
  ],
  codex: [
    /\byou['’]ve hit your usage limit\b/i,
    /\b(?:usage|daily)[ _-]?limit\b/i,
    /\brate[ _-]?limit(?:ed|s)?(?:_error|_exceeded)?\b/i,
    /\binsufficient[ _-]?quota\b|\bexceeded your current quota\b/i,
    /\bquota[ _-]?(?:exceeded|exhausted)\b/i,
    HTTP_429_RE
  ],
  agy: [
    /\bAI credits balance is too low\b/i,
    /\binsufficient (?:AI )?credits\b/i,
    /\binsufficient[ _-]?quota\b|\bexceeded your current quota\b/i,
    /\bquota[ _-]?(?:exceeded|exhausted)\b/i,
    /\b(?:resource_exhausted|model_capacity_exhausted|limit resets|daily[ _-]?limit)\b/i,
    /\brate[ _-]?limit(?:ed|s)?(?:_error|_exceeded)?\b/i,
    /额度已用完|配额已用完|用量上限|额度重置|配额重置|限制将于|(?:已达到|已达|超出)(?:您的|你的|当前|本月|今日|每日|每小时)?(?:使用|用量|额度|配额|消息|请求|调用|速率|频率|次数)上限/,
    HTTP_429_RE
  ],
  'gemini-desktop': [
    SHARED_QUOTA_STRONG_RE,
    SHARED_QUOTA_WEAK_RE,
    /\bquota[ _-]?(?:exceeded|exhausted|limit)\b/i,
    HTTP_429_RE
  ]
};

function getTimeZoneParts(epochMs, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const map = {};
  for (const part of fmt.formatToParts(new Date(epochMs))) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
  }
  return map;
}

function zonedDateTimeToEpochMs({ year, month, day, hour, minute }, timeZone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  // Two-pass fixed-point adjustment handles DST boundaries cleanly without external deps.
  let target = guess;
  for (let i = 0; i < 2; i++) {
    const actual = getTimeZoneParts(target, timeZone);
    const asUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second || 0, 0);
    const desired = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
    const diff = desired - asUtc;
    if (diff === 0) break;
    target += diff;
  }
  return target;
}

function parseClock(hourStr, minStr, ampmStr) {
  let hour = Number(hourStr);
  const minute = minStr ? Number(minStr) : 0;
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  if (ampmStr) {
    const meridiem = ampmStr.toLowerCase();
    if (hour < 1 || hour > 12) return null;
    if (meridiem === 'am') hour = hour === 12 ? 0 : hour;
    else if (meridiem === 'pm') hour = hour === 12 ? 12 : hour + 12;
  } else if (hour < 0 || hour > 23) {
    return null;
  }
  return { hour, minute };
}

function validateTimeZone(tz) {
  if (!tz || typeof tz !== 'string') return '';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date(0));
    return tz;
  } catch {
    return '';
  }
}

/**
 * Formats an epoch timestamp into a concise local-TZ display string (e.g. "16:30" or "明天 00:30").
 */
export function formatResetTimeLocal(resetAtMs, { nowMs = Date.now(), timeZone } = {}) {
  if (!Number.isFinite(resetAtMs) || resetAtMs <= 0) return '';
  const tz = validateTimeZone(timeZone) || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  try {
    const nowP = getTimeZoneParts(nowMs, tz);
    const tgtP = getTimeZoneParts(resetAtMs, tz);
    const hh = String(tgtP.hour).padStart(2, '0');
    const mm = String(tgtP.minute).padStart(2, '0');
    const sameDay = nowP.year === tgtP.year && nowP.month === tgtP.month && nowP.day === tgtP.day;
    if (sameDay) return `${hh}:${mm}`;
    const tomorrowBase = Date.UTC(nowP.year, nowP.month - 1, nowP.day + 1, 12, 0, 0);
    const tomP = getTimeZoneParts(tomorrowBase, tz);
    if (tomP.year === tgtP.year && tomP.month === tgtP.month && tomP.day === tgtP.day) {
      return `明天 ${hh}:${mm}`;
    }
    return `${tgtP.month}/${tgtP.day} ${hh}:${mm}`;
  } catch {
    return new Date(resetAtMs).toISOString().slice(11, 16);
  }
}

function parseZhClock(hourStr, minStr, meridiem) {
  let hour = Number(hourStr);
  const minute = minStr ? Number(minStr) : 0;
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  if (!meridiem) {
    if (hour < 0 || hour > 23) return null;
    return { hour, minute };
  }
  if (meridiem === '凌晨' || meridiem === '清晨' || meridiem === '早上' || meridiem === '上午') {
    if (hour < 0 || hour > 12) return null;
    if (hour === 12) hour = 0;
    return { hour, minute };
  }
  if (meridiem === '中午') {
    if (hour >= 11 && hour <= 13) return { hour, minute };
    if (hour >= 1 && hour <= 2) return { hour: hour + 12, minute };
    return null;
  }
  if (meridiem === '下午' || meridiem === '傍晚' || meridiem === '晚上') {
    if (hour >= 13 && hour <= 23) return { hour, minute }; // Avoid overflowing e.g. "下午 15:30" to 27:30.
    if (hour >= 1 && hour <= 11) return { hour: hour + 12, minute };
    if (hour === 12) return { hour: 12, minute };
    return null;
  }
  return null;
}

const ZH_PREFIX_ANCHOR_RE = /(?:限制将于|额度将于|配额将于|用量将于|重置(?:时间)?(?:为|于|：|:)?|恢复(?:时间)?(?:为|于|：|:)?|重试(?:时间)?(?:为|于|：|:)?|再试(?:时间)?(?:为|于|：|:)?|解锁(?:时间)?(?:为|于|：|:)?)\s*$/;
const ZH_SUFFIX_ANCHOR_RE = /^\s*(?:左右|起|后|前|将)?\s*(?:自动)?(?:重置|恢复|重试|再试|解锁)/;

function parseZhAnchoredDateTime(src, nowMs, defaultSourceTz) {
  const dtRe = /(?:(?:(\d{4})年)?\s*(\d{1,2})月(\d{1,2})[日号]|(今天|明天|后天))?\s*(凌晨|清晨|早上|上午|中午|下午|傍晚|晚上)?\s*(\d{1,2})\s*[:：]\s*(\d{2})(?:\s*\(([A-Za-z0-9_+\-/]+)\))?/g;
  for (const m of src.matchAll(dtRe)) {
    const startIdx = m.index ?? 0;
    const endIdx = startIdx + m[0].length;
    const prefixWin = src.slice(Math.max(0, startIdx - 16), startIdx);
    const suffixWin = src.slice(endIdx, Math.min(src.length, endIdx + 16));
    if (!ZH_PREFIX_ANCHOR_RE.test(prefixWin) && !ZH_SUFFIX_ANCHOR_RE.test(suffixWin)) {
      continue;
    }
    const clock = parseZhClock(m[6], m[7], m[5]);
    if (!clock) continue;
    const tz = validateTimeZone(m[8]) || defaultSourceTz;
    const nowParts = getTimeZoneParts(nowMs, tz);
    let candidate = null;
    if (m[2] && m[3]) {
      const month = Number(m[2]);
      const day = Number(m[3]);
      if (month < 1 || month > 12 || day < 1 || day > 31) continue;
      const year = m[1] ? Number(m[1]) : nowParts.year;
      candidate = zonedDateTimeToEpochMs({ year, month, day, hour: clock.hour, minute: clock.minute }, tz);
      if (!m[1] && candidate <= nowMs) {
        candidate = zonedDateTimeToEpochMs({ year: year + 1, month, day, hour: clock.hour, minute: clock.minute }, tz);
      }
    } else if (m[4]) {
      const offsetDays = m[4] === '今天' ? 0 : m[4] === '明天' ? 1 : 2;
      const cal = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + offsetDays));
      candidate = zonedDateTimeToEpochMs({
        year: cal.getUTCFullYear(),
        month: cal.getUTCMonth() + 1,
        day: cal.getUTCDate(),
        hour: clock.hour,
        minute: clock.minute
      }, tz);
    } else {
      candidate = zonedDateTimeToEpochMs({
        year: nowParts.year,
        month: nowParts.month,
        day: nowParts.day,
        hour: clock.hour,
        minute: clock.minute
      }, tz);
      if (candidate <= nowMs) {
        const nextCal = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + 1));
        candidate = zonedDateTimeToEpochMs({
          year: nextCal.getUTCFullYear(),
          month: nextCal.getUTCMonth() + 1,
          day: nextCal.getUTCDate(),
          hour: clock.hour,
          minute: clock.minute
        }, tz);
      }
    }
    if (Number.isFinite(candidate) && candidate > nowMs && candidate - nowMs <= MAX_EXPLICIT_RESET_MS) {
      return { resetAtMs: candidate, estimated: false };
    }
  }
  return null;
}

/**
 * Extracts reset timestamp from natural-language quota messages like:
 * - "resets 4:30pm (Asia/Shanghai)"
 * - "resets 12:30am (America/Los_Angeles)"
 * - "try again at 6:05 PM"
 * - "try again in 3 hours 20 minutes"
 * - "3 小时 20 分钟后重置" / "限制将于 12月21日 上午4:38 重置"
 */
export function parseQuotaResetAt(text, { nowMs = Date.now(), localTimeZone, sourceTimeZone } = {}) {
  const src = String(text || '');
  const localTz = validateTimeZone(localTimeZone) || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const defaultSourceTz = validateTimeZone(sourceTimeZone) || localTz;

  // Explicit Unix epoch timestamp format (e.g. "Claude AI usage limit reached|1767225600")
  const unixMatch = /\|(\d{10})\b/.exec(src);
  if (unixMatch) {
    const candidate = Number(unixMatch[1]) * 1000;
    if (candidate > nowMs && candidate - nowMs <= MAX_EXPLICIT_RESET_MS) {
      return { resetAtMs: candidate, estimated: false };
    }
  }

  // ISO-8601 timestamp (e.g. "2026-12-20T15:30:00Z" or "2026-12-20T23:30:00+08:00")
  const isoMatch = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2}))\b/i.exec(src);
  if (isoMatch) {
    const normalizedIso = isoMatch[1].replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
    const candidate = Date.parse(normalizedIso);
    if (Number.isFinite(candidate) && candidate > nowMs && candidate - nowMs <= MAX_EXPLICIT_RESET_MS) {
      return { resetAtMs: candidate, estimated: false };
    }
  }

  // Compound & simple English relative duration: "try again in 3 hours 20 minutes" / "resets in 15m"
  const relMatch = /\b(?:try again|retry|resets?|available|wait)\s+in\s+(\d{1,3}\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?:(?:\s*(?:and|,)\s*|\s+)\d{1,3}\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s))*)\b/i.exec(src);
  if (relMatch) {
    let totalMs = 0;
    for (const part of relMatch[1].matchAll(/(\d{1,3})\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi)) {
      const n = Number(part[1]);
      const unit = part[2].toLowerCase();
      const mult = unit.startsWith('d') ? 86_400_000 : unit.startsWith('h') ? 3_600_000 : unit.startsWith('m') ? 60_000 : 1000;
      totalMs += n * mult;
    }
    if (totalMs > 0) {
      return { resetAtMs: Math.min(nowMs + MAX_EXPLICIT_RESET_MS, nowMs + totalMs), estimated: false };
    }
  }

  // Compound & colloquial Chinese relative duration: "3 小时 20 分钟后重置" / "1小时30分后重试" / "2个小时后恢复"
  const zhRelMatch = /(\d{1,3}\s*(?:天|日|个小时|小时|分钟|分|秒钟|秒)(?:\s*\d{1,3}\s*(?:天|日|个小时|小时|分钟|分|秒钟|秒))*)\s*后(?:重试|再试|重置|恢复|解锁|可用)/.exec(src);
  if (zhRelMatch) {
    let totalMs = 0;
    for (const part of zhRelMatch[1].matchAll(/(\d{1,3})\s*(天|日|个小时|小时|分钟|分|秒钟|秒)/g)) {
      const n = Number(part[1]);
      const u = part[2];
      const mult = (u === '天' || u === '日') ? 86_400_000
        : (u === '小时' || u === '个小时') ? 3_600_000
        : (u === '分钟' || u === '分') ? 60_000
        : 1000;
      totalMs += n * mult;
    }
    if (totalMs > 0) {
      return { resetAtMs: Math.min(nowMs + MAX_EXPLICIT_RESET_MS, nowMs + totalMs), estimated: false };
    }
  }

  // Anchored Chinese absolute date/time: "限制将于 12月21日 上午4:38 重置" / "明天 08:00 后重试" / "今天 下午 4:30 恢复"
  const zhAbs = parseZhAnchoredDateTime(src, nowMs, defaultSourceTz);
  if (zhAbs) return zhAbs;

  // Month + day + optional year + clock: "try again at Dec 19th, 2026 1:56 AM" / "resets Jan 2 4:30pm (Asia/Shanghai)"
  const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
  const dateClockMatch = /\b(?:resets?(?:\s+at|\s+on)?|try again (?:at|on))\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?(?:\s+at|\s*,)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([A-Za-z0-9_+\-/]+)\))?/i.exec(src);
  if (dateClockMatch) {
    const month = MONTHS[dateClockMatch[1].slice(0, 3).toLowerCase()];
    const day = Number(dateClockMatch[2]);
    const clock = parseClock(dateClockMatch[4], dateClockMatch[5], dateClockMatch[6]);
    if (month && day >= 1 && day <= 31 && clock) {
      const tz = validateTimeZone(dateClockMatch[7]) || defaultSourceTz;
      const nowParts = getTimeZoneParts(nowMs, tz);
      const year = dateClockMatch[3] ? Number(dateClockMatch[3]) : nowParts.year;
      let candidate = zonedDateTimeToEpochMs({ year, month, day, hour: clock.hour, minute: clock.minute }, tz);
      if (!dateClockMatch[3] && candidate <= nowMs) {
        candidate = zonedDateTimeToEpochMs({ year: year + 1, month, day, hour: clock.hour, minute: clock.minute }, tz);
      }
      if (candidate > nowMs && candidate - nowMs <= MAX_EXPLICIT_RESET_MS) {
        return { resetAtMs: candidate, estimated: false };
      }
    }
  }

  // Clock + optional IANA timezone: "resets 4:30pm (Asia/Shanghai)" / "try again at 6:05 PM"
  const clockMatch = /\b(?:resets?(?:\s+at)?|try again at)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([A-Za-z0-9_+\-/]+)\))?/i.exec(src);
  if (clockMatch) {
    const clock = parseClock(clockMatch[1], clockMatch[2], clockMatch[3]);
    if (clock) {
      const tz = validateTimeZone(clockMatch[4]) || defaultSourceTz;
      const nowParts = getTimeZoneParts(nowMs, tz);
      let candidate = zonedDateTimeToEpochMs({
        year: nowParts.year,
        month: nowParts.month,
        day: nowParts.day,
        hour: clock.hour,
        minute: clock.minute
      }, tz);
      // Roll forward strictly by one calendar day in target TZ ONLY when the time has already passed.
      if (candidate <= nowMs) {
        const nextCal = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + 1));
        candidate = zonedDateTimeToEpochMs({
          year: nextCal.getUTCFullYear(),
          month: nextCal.getUTCMonth() + 1,
          day: nextCal.getUTCDate(),
          hour: clock.hour,
          minute: clock.minute
        }, tz);
      }
      if (candidate > nowMs && candidate - nowMs <= MAX_EXPLICIT_RESET_MS) {
        return { resetAtMs: candidate, estimated: false };
      }
    }
  }

  return null;
}

export function parseQuotaError(backend, texts, { nowMs = Date.now(), localTimeZone, sourceTimeZone, strict = false } = {}) {
  const list = (Array.isArray(texts) ? texts : [texts])
    .filter(t => typeof t === 'string' && t.trim())
    .map(t => t.trim());
  if (list.length === 0) return { isQuota: false };
  const basePatterns = QUOTA_PATTERNS[backend] || QUOTA_PATTERNS.claude;
  const patterns = strict && (!backend || backend === 'claude' || !QUOTA_PATTERNS[backend])
    ? basePatterns.map(re => (re === CLAUDE_LOOSE_QUOTA_RE ? CLAUDE_STRICT_QUOTA_RE : re))
    : basePatterns;

  // Evaluate error candidates individually in priority order so an earlier transient 529
  // never hides a final quota error, a single 529+rate-limit string stays excluded, while
  // explicit quota exhaustion (e.g. 529 + quota exhausted / usage limit) is still caught.
  const isExcludedOverload = text => OVERLOAD_EXCLUSION_RE.test(text) && !EXPLICIT_QUOTA_EXHAUSTION_RE.test(text);
  let matchedText = '';
  for (const text of list) {
    if (isExcludedOverload(text)) continue;
    if (patterns.some(re => re.test(text))) {
      matchedText = text;
      break;
    }
  }
  if (!matchedText) return { isQuota: false };

  let parsed = parseQuotaResetAt(matchedText, { nowMs, localTimeZone, sourceTimeZone });
  if (!parsed) {
    for (const text of list) {
      if (text === matchedText || isExcludedOverload(text)) continue;
      parsed = parseQuotaResetAt(text, { nowMs, localTimeZone, sourceTimeZone });
      if (parsed) break;
    }
  }
  const resetAtMs = parsed ? parsed.resetAtMs : nowMs + DEFAULT_FALLBACK_COOLDOWN_MS;
  const estimated = parsed ? parsed.estimated : true;
  const resetLabel = formatResetTimeLocal(resetAtMs, { nowMs, timeZone: localTimeZone });
  return {
    isQuota: true,
    errorCode: 'quota-exceeded',
    resetAtMs,
    resetLabel,
    estimated,
    message: (backend === 'codex' ? redactCodexDiagnostic(matchedText) : redactText(matchedText)).slice(0, 400)
  };
}

const validTime = value => Number.isFinite(value) && value > 0 && value <= 8.64e15;
const safeLabel = value => redactText(value).slice(0, 100);

function quotaSnapshot({ source, updatedAt, planType, windows }, nowMs, timeZone) {
  const active = windows.filter(w => !w.resetAtMs || nowMs < w.resetAtMs);
  const maxUsedPercent = Math.max(0, ...active.map(w => w.usedPercent));
  const stale = !active.length || nowMs - updatedAt > 30 * 60_000;
  return {
    source, updatedAt, planType,
    windows: windows.map(w => ({ ...w, resetLabel: formatResetTimeLocal(w.resetAtMs, { nowMs, timeZone }) })),
    maxUsedPercent, warning: !stale && maxUsedPercent >= 85, stale
  };
}

export function normalizeRateLimits(raw, { source = '', nowMs = Date.now(), localTimeZone } = {}) {
  const windows = [];
  for (const id of ['primary', 'secondary']) {
    const w = raw?.[id];
    const percent = w?.usedPercent ?? w?.used_percent;
    if (!Number.isFinite(percent)) continue;
    const usedPercent = Math.min(100, Math.max(0, percent));
    const minutes = w.windowDurationMins ?? w.window_minutes ?? w.windowMinutes;
    const windowMinutes = Number.isFinite(minutes) && minutes > 0 ? minutes : null;
    const label = !windowMinutes ? ''
      : windowMinutes % 1440 === 0 ? `${windowMinutes / 1440}d`
      : windowMinutes % 60 === 0 ? `${windowMinutes / 60}h` : `${windowMinutes}m`;
    const reset = w.resetsAt ?? w.resets_at;
    const resetAtMs = validTime(reset) ? (reset < 1e12 ? reset * 1000 : reset) : null;
    windows.push({ id, label, usedPercent, remainingPercent: Math.max(0, Math.round((100 - usedPercent) * 10) / 10),
      windowMinutes, resetAtMs });
  }
  if (!windows.length) return null;
  return {
    limitId: safeLabel(raw.limitId ?? raw.limit_id),
    limitName: safeLabel(raw.limitName ?? raw.limit_name),
    ...quotaSnapshot({ source: safeLabel(source), updatedAt: nowMs, planType: safeLabel(raw.planType ?? raw.plan_type),
      windows }, nowMs, localTimeZone)
  };
}


// Stable identity of a quota reading, independent of source format (rollout snake_case or App Server camelCase).
function quotaSignature(quota) {
  if (!quota?.windows?.length) return '';
  return JSON.stringify([quota.planType || '',
    ...quota.windows.map(w => [w.id, w.usedPercent, w.resetAtMs ?? null, w.windowMinutes])]);
}

export function rateLimitsSignature(raw) {
  return quotaSignature(normalizeRateLimits(raw, { nowMs: 0 }));
}

const ACCOUNT_MODES = new Set(['chatgpt', 'apikey', 'unknown']);
const isFp = value => typeof value === 'string' && /^[0-9a-f]{16}$/.test(value);
const fp8 = value => (isFp(value) ? value.slice(0, 8) : '');
const SYNC_STATES = new Set(QUOTA_SYNC_STATES);
const IDLE_SYNC = Object.freeze({ state: 'idle', lastProbeAt: null, errorCode: '' });

export class QuotaGuard {
  constructor({ localTimeZone, statePath = '', logger = null, onStateChange = null, onReminderFire = null,
    accountBackends = [], shelfMax = CODEX_ACCOUNT_SYNC.SHELF_MAX } = {}) {
    this.localTimeZone = localTimeZone;
    this.statePath = statePath;
    this.logger = logger;
    this.onStateChange = onStateChange;
    this.onReminderFire = onReminderFire;
    this.cooldowns = new Map();
    this.rateLimits = new Map();
    this.timers = new Map();
    // Account dimension: the current account per backend, a small LRU shelf of other accounts'
    // cooldown / quota state (so A→B→A restores A), and the in-memory live quota sync status.
    this.accountBackends = new Set(accountBackends);
    this.shelfMax = shelfMax;
    this.accounts = new Map();
    this.accountShelf = new Map();
    this.accountObservations = new Map();
    this.unknownCooldowns = new Map();
    this.quotaSync = new Map();
    this.switchIntents = new Map();
    this._syncs = new Map();
    this.rateLimitsWrittenAt = new Map();
    if (statePath) this._load();
  }

  _registerSync(backend, sync) {
    if (backend && sync) this._syncs.set(backend, sync);
  }

  _unregisterSync(backend, sync) {
    if (backend && this._syncs.get(backend) === sync) this._syncs.delete(backend);
  }

  _isUnknownAccount(backend, accountVerified) {
    return this.accountBackends.has(backend) && accountVerified === false;
  }

  isProbing(backend = '') {
    if (backend) {
      return Boolean(this.quotaSync.get(backend)?.state === 'probing' || this._syncs.get(backend)?.isProbing?.());
    }
    for (const sync of this.quotaSync.values()) {
      if (sync?.state === 'probing') return true;
    }
    for (const sync of this._syncs.values()) {
      if (sync?.isProbing?.()) return true;
    }
    return false;
  }

  refreshStaleQuotaOnStartup({ backend = 'codex', staleMs = CODEX_ACCOUNT_SYNC.AUTO_PROBE_INTERVAL_MS, nowMs = Date.now() } = {}) {
    const sync = this._syncs.get(backend);
    if (!sync || sync.disposed) return { triggered: false, reason: 'no-sync' };
    const quota = this.rateLimits.get(backend);
    const cooldown = this.cooldowns.get(backend);
    const isMissing = !quota;
    const isAgeStale = Boolean(quota && Number.isFinite(staleMs) && (nowMs - quota.updatedAt >= staleMs));
    const hasExpiredWindow = Boolean(quota?.windows?.some(w => Number.isFinite(w.resetAtMs) && w.resetAtMs <= nowMs));
    const hasExpiredCooldown = Boolean(cooldown && nowMs >= cooldown.resetAtMs);
    if (!isMissing && !isAgeStale && !hasExpiredWindow && !hasExpiredCooldown) {
      return { triggered: false, reason: 'fresh' };
    }
    void sync.requestProbe({ reason: 'startup-stale' }).catch(() => {});
    return { triggered: true, backend };
  }

  _reviveCooldown(backend, rec, nowMs) {
    if (!validTime(rec?.resetAtMs) || !Number.isFinite(rec.hitAt)) return null;
    const until = Object.fromEntries(Object.entries(rec.until || {}).filter(([model, at]) => quotaModel(backend, model) === model && validTime(at)));
    if (Object.keys(until).length) settleModels(rec = { ...rec, until }, nowMs);
    if (nowMs >= rec.resetAtMs) return null;
    return {
      backend, state: 'cooldown', errorCode: 'quota-exceeded', estimated: Boolean(rec.estimated),
      hitAt: rec.hitAt, resetAtMs: rec.resetAtMs, remindAtMs: rec.remindAtMs === rec.resetAtMs ? rec.resetAtMs : null,
      lastRunId: safeLabel(rec.lastRunId), lastSessionId: safeLabel(rec.lastSessionId),
      accountFp: isFp(rec.accountFp) ? rec.accountFp : '',
      ...(Object.keys(until).length && { until: rec.until, estimatedByModel: rec.estimatedByModel, ...(rec.model && { model: rec.model }) })
    };
  }

  _reviveRateLimits(rec) {
    if (!Array.isArray(rec?.windows) || !Number.isFinite(rec.updatedAt)) return null;
    const raw = { planType: rec.planType, limitId: rec.limitId, limitName: rec.limitName };
    for (const w of rec.windows) {
      if (w?.id === 'primary' || w?.id === 'secondary') {
        raw[w.id] = { usedPercent: w.usedPercent, windowDurationMins: w.windowMinutes, resetsAt: w.resetAtMs };
      }
    }
    const quota = normalizeRateLimits(raw, { source: rec.source, nowMs: rec.updatedAt, localTimeZone: this.localTimeZone });
    if (quota) quota.accountFp = isFp(rec.accountFp) ? rec.accountFp : '';
    return quota;
  }

  _load() {
    const nowMs = Date.now();
    try {
      const state = JSON.parse(readFileSync(this.statePath, 'utf8'));
      if (Array.isArray(state.awaitSwitch)) {
        for (const item of state.awaitSwitch) {
          const { runId, sessionId, backend, accountFp, clickedAt, permission, notifyOnComplete } = item || {};
          if (typeof runId !== 'string' || !runId || typeof sessionId !== 'string' || !sessionId ||
              !isFp(accountFp) || !validTime(clickedAt) || (permission && !PERMISSION_LEVELS.includes(permission))) continue;
          this.switchIntents.set(runId, { runId, sessionId, backend: typeof backend === 'string' ? backend : 'codex', accountFp, clickedAt,
            permission: permission || '', notifyOnComplete: notifyOnComplete === true });
        }
      }
      for (const [backend, rec] of Object.entries(state.cooldowns || {})) {
        const cooldown = this._reviveCooldown(backend, rec, nowMs);
        if (!cooldown) continue;
        this.cooldowns.set(backend, cooldown);
        if (cooldown.remindAtMs) this._arm(backend, nowMs);
      }
      for (const [backend, rec] of Object.entries(state.rateLimits || {})) {
        const quota = this._reviveRateLimits(rec);
        if (quota) this.rateLimits.set(backend, quota);
      }
      for (const [backend, rec] of Object.entries(state.accounts || {})) {
        if (!isFp(rec?.fp)) continue;
        this.accounts.set(backend, {
          fp: rec.fp,
          mode: ACCOUNT_MODES.has(rec.mode) ? rec.mode : 'unknown',
          saltId: /^[0-9a-f]{8}$/.test(rec.saltId || '') ? rec.saltId : '',
          switchedAt: validTime(rec.switchedAt) ? rec.switchedAt : null,
          adoptedAt: validTime(rec.adoptedAt) ? rec.adoptedAt : null,
          // Persisted identity is only a claim until the live auth.json is read again.
          verified: false
        });
      }
      for (const [backend, entries] of Object.entries(state.accountShelf || {})) {
        if (!entries || typeof entries !== 'object') continue;
        const shelf = new Map();
        for (const [fp, rec] of Object.entries(entries)) {
          if (!isFp(fp) || !rec || typeof rec !== 'object') continue;
          const cooldown = rec.cooldown ? this._reviveCooldown(backend, rec.cooldown, nowMs) : null;
          const rateLimits = rec.rateLimits ? this._reviveRateLimits(rec.rateLimits) : null;
          if (cooldown) cooldown.accountFp = fp;
          if (rateLimits) rateLimits.accountFp = fp;
          shelf.set(fp, { cooldown, rateLimits, shelvedAt: validTime(rec.shelvedAt) ? rec.shelvedAt : nowMs });
        }
        if (shelf.size) {
          this.accountShelf.set(backend, shelf);
          this._pruneShelf(backend, nowMs);
        }
      }
    } catch (err) {
      this.dispose();
      this.cooldowns.clear();
      this.rateLimits.clear();
      this.accounts.clear();
      this.accountShelf.clear();
      this.switchIntents.clear();
      this.logger?.warn?.('quota_state_load_failed', { code: err.code || 'invalid-json' });
    }
  }

  _serialize() {
    const state = { cooldowns: Object.fromEntries(this.cooldowns), rateLimits: Object.fromEntries(this.rateLimits) };
    if (this.switchIntents.size) state.awaitSwitch = [...this.switchIntents.values()];
    if (this.accounts.size) {
      state.accounts = Object.fromEntries([...this.accounts].map(([backend, a]) => [backend, {
        fp: a.fp, mode: a.mode, saltId: a.saltId, switchedAt: a.switchedAt, adoptedAt: a.adoptedAt
      }]));
    }
    if (this.accountShelf.size) {
      state.accountShelf = Object.fromEntries([...this.accountShelf].map(([backend, shelf]) => [backend,
        Object.fromEntries([...shelf].map(([fp, e]) => [fp, { cooldown: e.cooldown, rateLimits: e.rateLimits, shelvedAt: e.shelvedAt }]))
      ]));
    }
    return state;
  }

  _changed({ persist = true } = {}) {
    if (persist && this.statePath) {
      const tmp = `${this.statePath}.tmp-${randomUUID()}`;
      try {
        mkdirSync(dirname(this.statePath), { recursive: true, mode: 0o700 });
        writeFileSync(tmp, JSON.stringify(this._serialize()), { flag: 'wx', mode: 0o600 });
        renameSync(tmp, this.statePath);
      } catch (err) {
        try { rmSync(tmp, { force: true }); } catch {}
        this.logger?.warn?.('quota_state_write_failed', { code: err.code });
      }
    }
    try { this.onStateChange?.(); } catch (err) {
      this.logger?.warn?.('quota_state_push_failed', { code: err.code });
    }
  }

  currentAccountFp(backend) {
    return this.accounts.get(backend)?.fp || '';
  }

  _shelf(backend) {
    let shelf = this.accountShelf.get(backend);
    if (!shelf) this.accountShelf.set(backend, shelf = new Map());
    return shelf;
  }

  _shelfEntry(backend, fp, nowMs) {
    const shelf = this._shelf(backend);
    let entry = shelf.get(fp);
    if (!entry) shelf.set(fp, entry = { cooldown: null, rateLimits: null, shelvedAt: nowMs });
    return entry;
  }

  // Expired entries go first, then the least recently shelved beyond the size cap.
  _pruneShelf(backend, nowMs = Date.now()) {
    const shelf = this.accountShelf.get(backend);
    if (!shelf) return;
    for (const [fp, e] of shelf) {
      settleModels(e.cooldown, nowMs);
      if (e.cooldown && nowMs >= e.cooldown.resetAtMs) e.cooldown = null;
      if (e.rateLimits && nowMs - e.rateLimits.updatedAt > CODEX_ACCOUNT_SYNC.SHELF_RATE_LIMIT_TTL_MS) e.rateLimits = null;
      if (!e.cooldown && !e.rateLimits) shelf.delete(fp);
    }
    const byAge = [...shelf].sort((a, b) => a[1].shelvedAt - b[1].shelvedAt);
    while (byAge.length > this.shelfMax) shelf.delete(byAge.shift()[0]);
    if (!shelf.size) this.accountShelf.delete(backend);
  }

  /** A live auth.json reading could not identify the account. Never clears anything. */
  observeUnknownAccount(backend, reading = {}) {
    if (!backend) return;
    const mode = ACCOUNT_MODES.has(reading.mode) ? reading.mode : 'unknown';
    const prev = this.accountObservations.get(backend);
    const account = this.accounts.get(backend);
    const wasVerified = account?.verified === true;
    this.accountObservations.set(backend, { mode, reason: String(reading.reason || 'unknown').slice(0, 40) });
    if (account) account.verified = false;
    if (wasVerified || prev?.mode !== mode) this._changed({ persist: false });
  }

  /**
   * Applies the live account fingerprint. Same fingerprint (e.g. a token refresh) is a no-op; the first
   * sighting adopts without clearing; a change shelves the old account and restores or clears the new one,
   * with a single state write and snapshot push.
   */
  switchAccount(backend, nextFp, { mode = 'unknown', saltId = '', nowMs = Date.now() } = {}) {
    const none = { changed: false, adopted: false, probe: false };
    if (!backend || !isFp(nextFp)) return none;
    const safeMode = ACCOUNT_MODES.has(mode) ? mode : 'unknown';
    const current = this.accounts.get(backend);
    const hadObservation = this.accountObservations.delete(backend);
    this.unknownCooldowns.delete(backend);
    const rekey = Boolean(current && saltId && current.saltId && current.saltId !== saltId);
    if (current?.fp === nextFp && !rekey) {
      const saltLearned = Boolean(saltId && current.saltId !== saltId);
      const modeChanged = current.mode !== safeMode;
      const refreshed = !current.verified || modeChanged || saltLearned;
      current.verified = true;
      current.mode = safeMode;
      if (saltId) current.saltId = saltId;
      if (refreshed || hadObservation) this._changed({ persist: saltLearned || modeChanged });
      return none;
    }
    if (!current || rekey) {
      // First sighting or a replaced install salt: the current records belong to this account.
      this.accounts.set(backend, { fp: nextFp, mode: safeMode, saltId, switchedAt: current?.switchedAt ?? null,
        adoptedAt: nowMs, verified: true });
      const cooldown = this.cooldowns.get(backend);
      if (cooldown && (!cooldown.accountFp || rekey)) cooldown.accountFp = nextFp;
      const quota = this.rateLimits.get(backend);
      if (quota && (!quota.accountFp || rekey)) quota.accountFp = nextFp;
      if (rekey) this.accountShelf.delete(backend);
      this._changed();
      return { changed: false, adopted: true, probe: true };
    }
    const oldFp = current.fp;
    const oldCooldown = this.cooldowns.get(backend);
    settleModels(oldCooldown, nowMs);
    const oldQuota = this.rateLimits.get(backend);
    this._disarm(backend);
    const shelf = this._shelf(backend);
    shelf.set(oldFp, {
      cooldown: oldCooldown && nowMs < oldCooldown.resetAtMs ? { ...oldCooldown, accountFp: oldFp } : null,
      rateLimits: oldQuota ? { ...oldQuota, accountFp: oldFp } : null,
      shelvedAt: nowMs
    });
    this.cooldowns.delete(backend);
    this.rateLimits.delete(backend);
    this.rateLimitsWrittenAt.delete(backend);
    const restored = shelf.get(nextFp);
    shelf.delete(nextFp);
    settleModels(restored?.cooldown, nowMs);
    let restoredCooldown = false;
    if (restored?.cooldown && nowMs < restored.cooldown.resetAtMs) {
      this.cooldowns.set(backend, { ...restored.cooldown, accountFp: nextFp });
      restoredCooldown = true;
      if (restored.cooldown.remindAtMs) this._arm(backend, nowMs);
    }
    if (restored?.rateLimits) this.rateLimits.set(backend, { ...restored.rateLimits, accountFp: nextFp });
    this.accounts.set(backend, { fp: nextFp, mode: safeMode, saltId: saltId || current.saltId, switchedAt: nowMs,
      adoptedAt: current.adoptedAt, verified: true });
    const sync = this.quotaSync.get(backend);
    this.quotaSync.set(backend, { ...IDLE_SYNC, unsupported: Boolean(sync?.unsupported) });
    this._pruneShelf(backend, nowMs);
    this.logger?.info?.('quota_account_switched', { backend, from: fp8(oldFp), to: fp8(nextFp), restoredCooldown });
    this._changed();
    return { changed: true, adopted: false, probe: true, restored: Boolean(restored), restoredCooldown };
  }

  setQuotaSync(backend, patch = {}) {
    if (!backend) return;
    const prev = this.quotaSync.get(backend) || IDLE_SYNC;
    const next = { ...prev, ...patch };
    if (!SYNC_STATES.has(next.state)) next.state = 'idle';
    next.errorCode = String(next.errorCode || '').slice(0, 40);
    if (!validTime(next.lastProbeAt)) next.lastProbeAt = null;
    if (prev.state === next.state && prev.errorCode === next.errorCode && prev.lastProbeAt === next.lastProbeAt &&
        Boolean(prev.unsupported) === Boolean(next.unsupported)) return;
    this.quotaSync.set(backend, next);
    this._changed({ persist: false });
  }

  getQuotaSync(backend) {
    const { state, lastProbeAt, errorCode } = this.quotaSync.get(backend) || IDLE_SYNC;
    return { state, lastProbeAt, errorCode };
  }

  getAccountSummary(backend) {
    const account = this.accounts.get(backend);
    const observed = this.accountObservations.get(backend);
    return {
      fp8: fp8(account?.fp),
      mode: observed && observed.mode !== 'unknown' ? observed.mode : account?.mode || observed?.mode || 'unknown',
      switchedAt: account?.switchedAt ?? null,
      verified: Boolean(account?.verified && !observed)
    };
  }

  // A run that started on another account may finish after a switch. Its report is filed under its own
  // account on the shelf and must never touch the current account (P1-2).
  _isForeignAccount(backend, accountFp) {
    const current = this.currentAccountFp(backend);
    return Boolean(isFp(accountFp) && current && accountFp !== current);
  }

  recordRateLimits(backend, raw, { source = '', nowMs = Date.now(), accountFp = '', accountVerified } = {}) {
    if (this._isUnknownAccount(backend, accountVerified)) return null;
    const quota = normalizeRateLimits(raw, { source, nowMs, localTimeZone: this.localTimeZone });
    if (!backend || !quota) return null;
    if (this._isForeignAccount(backend, accountFp)) {
      const entry = this._shelfEntry(backend, accountFp, nowMs);
      if (entry.rateLimits && entry.rateLimits.updatedAt > nowMs) return null;
      entry.rateLimits = { ...quota, accountFp };
      this._pruneShelf(backend, nowMs);
      this._changed();
      return null;
    }
    quota.accountFp = isFp(accountFp) ? accountFp : this.currentAccountFp(backend);
    const prev = this.rateLimits.get(backend);
    const sync = this.quotaSync.get(backend);
    if (sync && ['idle', 'pending-first-run', 'deferred-busy', 'error'].includes(sync.state)) {
      this.quotaSync.set(backend, { ...sync, state: sync.unsupported ? 'unsupported' : 'synced',
        errorCode: sync.unsupported ? 'unsupported' : '' });
    }
    // P2-1: an identical reading inside the dedupe window only refreshes freshness in memory.
    const writtenAt = this.rateLimitsWrittenAt.get(backend);
    if (prev && (prev.accountFp || '') === (quota.accountFp || '') && quotaSignature(prev) === quotaSignature(quota) &&
        Number.isFinite(writtenAt) && nowMs - writtenAt >= 0 && nowMs - writtenAt < CODEX_ACCOUNT_SYNC.RATE_LIMIT_DEDUPE_MS) {
      if (nowMs > prev.updatedAt) prev.updatedAt = nowMs;
      if (quota.source) prev.source = quota.source;
      return quotaSnapshot(prev, nowMs, this.localTimeZone);
    }
    this.rateLimits.set(backend, quota);
    this.rateLimitsWrittenAt.set(backend, nowMs);
    this._changed();
    return quotaSnapshot(quota, nowMs, this.localTimeZone);
  }

  _disarm(backend) {
    clearTimeout(this.timers.get(backend));
    this.timers.delete(backend);
  }

  dispose() {
    for (const backend of this.timers.keys()) this._disarm(backend);
  }

  _arm(backend, nowMs) {
    this._disarm(backend);
    const rec = this.cooldowns.get(backend);
    const timer = setTimeout(() => {
      if (this.timers.get(backend) !== timer) return;
      const now = Date.now();
      if (now < rec.remindAtMs) return this._arm(backend, now);
      const reminded = rec.remindAtMs;
      this.timers.delete(backend);
      settleModels(rec, now);
      rec.remindAtMs = null;
      if (now >= rec.resetAtMs) this.cooldowns.delete(backend);
      this._changed();
      const resetLabel = formatResetTimeLocal(reminded, { nowMs: now, timeZone: this.localTimeZone });
      this.onReminderFire?.({ backend, resetAtMs: reminded, resetLabel });
    }, Math.min(rec.remindAtMs - nowMs, 2_147_483_647));
    timer.unref();
    this.timers.set(backend, timer);
  }

  scheduleReminder(backend, { nowMs = Date.now() } = {}) {
    const active = this.getActive(backend, nowMs);
    if (!active) return { ok: false, code: 'no-active-cooldown' };
    // Without a known account the cooldown lives in memory only and has no reminder.
    if (active.temporary) return { ok: false, code: 'account-unknown' };
    this.cooldowns.get(backend).remindAtMs = active.resetAtMs;
    this._arm(backend, nowMs);
    this._changed();
    return { ok: true, backend, remindAtMs: active.resetAtMs, resetLabel: active.resetLabel };
  }

  cancelReminder(backend) {
    const rec = this.cooldowns.get(backend);
    const cancelled = Boolean(rec?.remindAtMs);
    this._disarm(backend);
    if (cancelled) {
      rec.remindAtMs = null;
      this._changed();
    }
    return { ok: true, cancelled };
  }

  recordHit(backend, quotaInfo, { runId = '', sessionId = '', nowMs = Date.now(), accountFp = '', accountVerified, model = '' } = {}) {
    if (!backend || !quotaInfo?.isQuota) return null;
    const incomingEstimated = Boolean(quotaInfo.estimated);
    const resetAtMs = validTime(quotaInfo.resetAtMs) && quotaInfo.resetAtMs > nowMs
      ? quotaInfo.resetAtMs
      : nowMs + DEFAULT_FALLBACK_COOLDOWN_MS;
    const preserveExact = existing => Boolean(
      incomingEstimated && existing && existing.estimated === false && existing.resetAtMs > nowMs
    );
    const unknown = this._isUnknownAccount(backend, accountVerified);
    const record = {
      backend,
      state: 'cooldown',
      errorCode: 'quota-exceeded',
      resetAtMs,
      resetLabel: quotaInfo.resetLabel || formatResetTimeLocal(resetAtMs, { nowMs, timeZone: this.localTimeZone }),
      estimated: incomingEstimated,
      hitAt: nowMs,
      lastRunId: runId || '',
      lastSessionId: sessionId || '',
      accountFp: isFp(accountFp) ? accountFp : this.currentAccountFp(backend),
      ...(model && { model })
    };
    const others = unknown ? this.unknownCooldowns.get(backend)
      : this._isForeignAccount(backend, accountFp) ? this.accountShelf.get(backend)?.get(accountFp)?.cooldown : this.cooldowns.get(backend);
    if (model) {
      const keep = incomingEstimated && others?.until?.[model] > nowMs && !others.estimatedByModel?.[model];
      record.until = { ...others?.until, [model]: keep ? others.until[model] : resetAtMs };
      record.estimatedByModel = { ...others?.estimatedByModel, [model]: !keep && incomingEstimated };
      settleModels(record, nowMs);
      if (record.resetAtMs !== resetAtMs) record.resetLabel = formatResetTimeLocal(record.resetAtMs, { nowMs, timeZone: this.localTimeZone });
    }
    if (unknown) {
      const temporary = !model && preserveExact(others)
        ? { ...others, hitAt: nowMs, lastRunId: runId || others.lastRunId, lastSessionId: sessionId || others.lastSessionId }
        : { ...record, accountFp: '', accountVerified: false, temporary: true };
      temporary.temporaryId = randomUUID();
      this.unknownCooldowns.set(backend, temporary);
      this._changed({ persist: false });
      return temporary;
    }
    if (this._isForeignAccount(backend, accountFp)) {
      const entry = this._shelfEntry(backend, accountFp, nowMs);
      if (!model && preserveExact(entry.cooldown) && !entry.cooldown.until) {
        entry.cooldown.hitAt = nowMs;
        if (runId) entry.cooldown.lastRunId = runId;
        if (sessionId) entry.cooldown.lastSessionId = sessionId;
        this._pruneShelf(backend, nowMs);
        this._changed();
        return { ...entry.cooldown, shelved: true };
      }
      if (!entry.cooldown || entry.cooldown.hitAt <= nowMs) {
        entry.cooldown = { ...record, remindAtMs: entry.cooldown?.remindAtMs ? record.resetAtMs : null };
      }
      this._pruneShelf(backend, nowMs);
      this._changed();
      return { ...record, shelved: true };
    }
    const existing = this.cooldowns.get(backend);
    if (!model && preserveExact(existing) && !existing.until) {
      existing.hitAt = nowMs;
      if (runId) existing.lastRunId = runId;
      if (sessionId) existing.lastSessionId = sessionId;
      this._changed();
      return existing;
    }
    // A second in-flight run may hit the same limit after the user armed a reminder.
    const scheduled = existing?.remindAtMs;
    this.cooldowns.set(backend, record);
    if (scheduled) {
      record.remindAtMs = record.resetAtMs;
      this._arm(backend, nowMs);
    }
    this._changed();
    return record;
  }

  recordSuccess(backend, { startedAtMs = 0, accountFp = '', accountVerified, model = '' } = {}) {
    if (!backend) return false;
    const unknown = this._isUnknownAccount(backend, accountVerified);
    const foreign = this._isForeignAccount(backend, accountFp);
    const entry = foreign && this.accountShelf.get(backend)?.get(accountFp);
    const rec = unknown ? this.unknownCooldowns.get(backend) : foreign ? entry?.cooldown : this.cooldowns.get(backend);
    // An older in-flight success cannot clear a newer hit, or a different model's cooldown.
    if (!rec || !Number.isFinite(startedAtMs) || startedAtMs <= rec.hitAt) return false;
    settleModels(rec, startedAtMs);
    if (rec.until && !Object.hasOwn(rec.until, model)) return false;
    if (rec.until && Object.keys(rec.until).length > 1) {
      delete rec.until[model];
      settleModels(rec, startedAtMs);
      if (rec.remindAtMs) {
        rec.remindAtMs = rec.resetAtMs;
        if (!foreign) this._arm(backend, Date.now());
      }
    } else if (unknown) {
      this.unknownCooldowns.delete(backend);
    } else if (foreign) {
      entry.cooldown = null;
      this._pruneShelf(backend);
    } else return this.clearIfAtMost(backend, rec.hitAt, rec.lastRunId);
    this._changed({ persist: !unknown });
    return true;
  }

  clearTemporaryIfCurrent(backend, temporaryId) {
    if (!temporaryId || this.getActive(backend)?.temporaryId !== temporaryId) return false;
    this.unknownCooldowns.delete(backend);
    this._changed({ persist: false });
    return true;
  }

  // A retry authorizes one exact cooldown, never an earlier hit restored from the shelf.
  canBypass(backend, hitAt, lastRunId = '', nowMs = Date.now(), accountFp = this.currentAccountFp(backend)) {
    const rec = this.cooldowns.get(backend);
    return Boolean(rec && nowMs < rec.resetAtMs && rec.hitAt === hitAt
      && (!rec.lastRunId || rec.lastRunId === lastRunId)
      && accountFp === this.currentAccountFp(backend) && (rec.accountFp || '') === accountFp);
  }

  clearIfAtMost(backend, maxHitAtMs = 0, expectedRunId = '', { clearRateLimits = false, accountFp } = {}) {
    if (!backend) return this.clear('');
    const rec = this.cooldowns.get(backend);
    if (accountFp !== undefined && !this.canBypass(backend, maxHitAtMs, expectedRunId, Date.now(), accountFp)) return false;
    if (!rec) {
      if (clearRateLimits && this.rateLimits.delete(backend)) {
        this.rateLimitsWrittenAt.delete(backend);
        this._changed();
        return true;
      }
      return false;
    }
    if (Number.isFinite(maxHitAtMs) && maxHitAtMs > 0) {
      if (rec.hitAt > maxHitAtMs) return false;
      if (rec.lastRunId && (rec.hitAt !== maxHitAtMs || rec.lastRunId !== expectedRunId)) return false;
    }
    this._disarm(backend);
    this.cooldowns.delete(backend);
    if (clearRateLimits || this.rateLimits.get(backend)?.updatedAt <= rec.hitAt) {
      this.rateLimits.delete(backend);
      this.rateLimitsWrittenAt.delete(backend);
    }
    this._changed();
    return true;
  }

  clear(backend) {
    const cleared = backend ? this.cooldowns.has(backend) || this.rateLimits.has(backend) || this.unknownCooldowns.has(backend)
      : Boolean(this.cooldowns.size || this.rateLimits.size || this.unknownCooldowns.size);
    if (backend) {
      this._disarm(backend);
      this.cooldowns.delete(backend);
      this.unknownCooldowns.delete(backend);
      this.rateLimits.delete(backend);
      this.rateLimitsWrittenAt.delete(backend);
    } else {
      this.dispose();
      this.cooldowns.clear();
      this.unknownCooldowns.clear();
      this.rateLimits.clear();
      this.rateLimitsWrittenAt.clear();
    }
    this._changed();
    return cleared;
  }

  /** The cooldown of a backend. With `model`, only one that stops this model. */
  getActive(backend, nowMs = Date.now(), model = '') {
    const useUnknown = this.unknownCooldowns.has(backend) &&
      (this.accountObservations.has(backend) || !this.accounts.get(backend)?.verified || !this.cooldowns.has(backend));
    const rec = useUnknown ? this.unknownCooldowns.get(backend) : this.cooldowns.get(backend);
    if (!rec) return null;
    settleModels(rec, nowMs);
    if (nowMs >= rec.resetAtMs) {
      // A snapshot racing the timer must not consume its pending notification.
      if (useUnknown) this.unknownCooldowns.delete(backend);
      else if (!this.timers.has(backend)) this.cooldowns.delete(backend);
      return null;
    }
    if (model && rec.until && !Object.hasOwn(rec.until, model)) return null;
    const resetAtMs = (model && rec.until?.[model]) || rec.resetAtMs;
    return {
      ...(rec.model && { model: rec.model }),
      ...(rec.until && { until: { ...rec.until } }),
      backend: rec.backend,
      state: rec.state,
      errorCode: rec.errorCode,
      resetAtMs,
      estimated: rec.until && model ? rec.estimatedByModel[model] : rec.estimated,
      hitAt: rec.hitAt,
      lastRunId: rec.lastRunId,
      lastSessionId: rec.lastSessionId,
      ...(rec.temporary ? { temporary: true, temporaryId: rec.temporaryId } : {}),
      remindAtMs: rec.remindAtMs || null,
      reminderScheduled: Boolean(rec.remindAtMs && rec.remindAtMs > nowMs),
      remainingMs: Math.max(0, resetAtMs - nowMs),
      resetLabel: formatResetTimeLocal(resetAtMs, { nowMs, timeZone: this.localTimeZone })
    };
  }

  getSnapshot(backends = ['claude', 'codex', 'gemini-desktop', 'agy'], nowMs = Date.now()) {
    const out = {};
    for (const bk of backends) {
      const active = this.getActive(bk, nowMs);
      out[bk] = active || { backend: bk, state: 'ok' };
      const quota = this.rateLimits.get(bk);
      const current = this.currentAccountFp(bk);
      // Only the current account's quota (or a legacy reading without an account) is shown.
      const verified = bk !== 'gemini-desktop' || this.accounts.get(bk)?.verified;
      if (verified && quota && (!quota.accountFp || !current || quota.accountFp === current)) {
        out[bk].quota = quotaSnapshot(quota, nowMs, this.localTimeZone);
        if (quota.accountFp) out[bk].quota.accountFp8 = fp8(quota.accountFp);
      }
      if (this.accountBackends.has(bk)) {
        out[bk].account = this.getAccountSummary(bk);
        out[bk].quotaSync = this.getQuotaSync(bk);
      }
    }
    return out;
  }
}

/**
 * A backend whose models have a quota each keeps the time each one is back in `until`. While one is limited, `model`
 * names it. While all are, the backend as a whole waits for the first.
 */
function settleModels(rec, nowMs) {
  if (!rec?.until) return;
  const left = Object.entries(rec.until).filter(([, at]) => at > nowMs);
  if (!left.length) return;
  rec.until = Object.fromEntries(left);
  // Keep numeric deadlines and a scalar for 1.3.4. Older records have only the shared estimate flag.
  rec.estimatedByModel = Object.fromEntries(left.map(([model]) => [model,
    typeof rec.estimatedByModel?.[model] === 'boolean' ? rec.estimatedByModel[model] : Boolean(rec.estimated)]));
  const [first, at] = left.reduce((a, b) => a[1] <= b[1] ? a : b);
  rec.resetAtMs = at;
  rec.estimated = rec.estimatedByModel[first];
  if (left.length === 1) rec.model = left[0][0];
  else delete rec.model;
}

const PROBE_ERROR_CODES = new Set(['codex-signature-invalid', 'probe-timeout', 'codex-not-found', 'not-logged-in', 'no-account', 'transport-lost',
  'spawn-failed', 'probe-failed', 'aborted', 'not-supported', 'invalid-response']);

/**
 * Live quota sync for one backend account. Owns the switch check (1s throttle unless forced)
 * and a single-flight, side-effect-free quota probe: deferred while the backend is busy, re-verified
 * against the account after it returns, rate limited per account and backed off after failures.
 */
export class AccountQuotaSync {
  constructor({ guard, backend = 'codex', readAccount, probeLimits, isBusy = () => false, isEnabled = () => true,
    logger = null, now = Date.now, timing = {}, startupDelayMs = 0, onSynced = null, onProbeFailed = null } = {}) {
    this.guard = guard;
    this.backend = backend;
    this.readAccount = readAccount;
    this.probeLimits = probeLimits;
    this.isBusy = isBusy;
    this.isEnabled = isEnabled;
    this.logger = logger;
    this.now = now;
    this.t = { ...CODEX_ACCOUNT_SYNC, ...timing };
    this.startupDelayMs = startupDelayMs;
    this.settledAt = now() + startupDelayMs;
    this.onSynced = onSynced;
    this.onProbeFailed = onProbeFailed;
    this.accountEpoch = 0;
    this.lastCheckAt = -Infinity;
    this.lastReading = null;
    this.inflight = null;
    this.cleanupPending = null;
    this.pendingReprobe = false;
    this.pendingAfterIdle = null;
    this.lastProbe = { fp: null, at: -Infinity, ok: false };
    this.failures = 0;
    this.nextAllowedAt = 0;
    this.unsupported = false;
    this.timer = null;
    this.glance = null;
    this.abort = null;
    this.disposed = false;
    this.guard?._registerSync?.(this.backend, this);
  }

  isProbing() {
    return Boolean(this.inflight);
  }

  _sync(patch) {
    this.guard.setQuotaSync(this.backend, patch);
  }

  _fp(reading = this.lastReading) {
    return reading?.state === 'known' ? reading.fp : '';
  }

  // Without account/rateLimits/read the quota appears after the account's first run.
  _unsupportedState() {
    const hasQuota = Boolean(this.guard.getSnapshot([this.backend])[this.backend]?.quota);
    return { state: hasQuota ? 'unsupported' : 'pending-first-run', errorCode: 'unsupported', unsupported: true };
  }

  _restingState() {
    if (this.unsupported) return this._unsupportedState();
    return this.lastProbe.ok && this.lastProbe.fp === this._fp() ? { state: 'synced', errorCode: '' } : { state: 'idle', errorCode: '' };
  }

  check({ force = false, reason = 'check' } = {}) {
    if (this.disposed) return this.lastReading;
    const now = this.now();
    if (!force && now - this.lastCheckAt < this.t.CHECK_THROTTLE_MS) return this.lastReading;
    this.lastCheckAt = now;
    let reading;
    try { reading = this.readAccount?.() || null; } catch { reading = null; }
    reading ||= { state: 'unknown', mode: 'unknown', reason: 'read-failed' };
    this.lastReading = reading;
    if (reading.state !== 'known') {
      this.guard.observeUnknownAccount(this.backend, reading);
      if (reading.mode === 'apikey') this._sync({ state: 'not-applicable', errorCode: '' });
      return reading;
    }
    const result = this.guard.switchAccount(this.backend, reading.fp, { mode: reading.mode, saltId: reading.saltId, nowMs: now });
    if (result.changed || result.adopted) this.accountEpoch++;
    if (reading.mode === 'apikey') {
      this._sync({ state: 'not-applicable', errorCode: '' });
      return reading;
    }
    if (this.guard.getQuotaSync(this.backend).state === 'not-applicable') this._sync(this._restingState());
    if (result.probe) {
      this.failures = 0;
      this.nextAllowedAt = 0;
      this.pendingAfterIdle = null;
      // Desktop probes are requested explicitly by the panel and run lifecycle.
      if (this.backend !== 'gemini-desktop') this._scheduleAutoProbe(reason);
    }
    return reading;
  }

  _scheduleAutoProbe(reason) {
    if (this.inflight) {
      this.pendingReprobe = true;
      return;
    }
    clearTimeout(this.timer);
    this.timer = null;
    const run = () => { void this.requestProbe({ reason }).catch(() => {}); };
    if (reason === 'startup' && this.startupDelayMs > 0) {
      this.timer = setTimeout(() => { this.timer = null; run(); }, this.startupDelayMs);
      this.timer.unref?.();
    } else run();
  }

  /** Somebody looks at the figures. Asking starts a whole program, so the panel that is just opening goes first. */
  probeSoon() {
    const ask = () => { this.glance = null; if (!this.disposed) void this.requestProbe({ reason: 'health' }).catch(() => {}); };
    if (!this.startupDelayMs) return ask();
    this.glance ??= setTimeout(ask, Math.min(this.startupDelayMs, 5000));
    this.glance.unref?.();
  }

  async requestProbe({ manual = false, force = false, reason = 'auto' } = {}) {
    if (this.disposed) return { ok: false, code: 'disposed' };
    const desktop = this.backend === 'gemini-desktop';
    const interactive = desktop && (manual || reason === 'before-run');
    if (this.backend === 'codex' && manual && this.inflight) {
      const prior = await this.inflight;
      if (this.disposed || prior.code !== 'unused-desktop') return prior;
    }
    if (interactive && this.inflight) {
      // A passive check may already be looking for the window.
      const started = this.now();
      const prior = await this.inflight;
      // Leave the helper its full 4 s to give the focus back before dispatch.
      if (this.disposed || (reason === 'before-run' && this.now() - started > 500)) return prior;
      if (prior.code !== 'settings-closed' && !prior.deferred) return prior;
    }
    const reading = this.lastReading || this.check({ force: true, reason });
    if (reading?.mode === 'apikey') {
      this._sync({ state: 'not-applicable', errorCode: '' });
      return { ok: true, state: 'not-applicable' };
    }
    if (this.inflight) return this.inflight;
    if (this.cleanupPending?.()) return { ok: false, code: 'probe-cleanup-unconfirmed' };
    this.cleanupPending = null;
    if (!this.isEnabled()) return { ok: false, code: 'backend-disabled' };
    if (this.unsupported) {
      this._sync(this._unsupportedState());
      return { ok: true, state: this.guard.getQuotaSync(this.backend).state, code: 'unsupported' };
    }
    const now = this.now();
    const fp = this._fp(reading);
    if (desktop && !isFp(fp)) return { ok: true, skipped: true, code: 'no-account' };
    const minGap = manual && (force || !this.lastProbe.ok) ? this.t.MANUAL_PROBE_INTERVAL_MS : this.t.AUTO_PROBE_INTERVAL_MS;
    const throttled = (this.lastProbe.fp === fp && now - this.lastProbe.at < minGap) || (!manual && now < this.nextAllowedAt);
    const afterRun = desktop && (reason === 'after-run' || reason === 'after-idle');
    if (throttled && !interactive && !afterRun) {
      if (this.guard.getQuotaSync(this.backend).state === 'deferred-busy') this._sync(this._restingState());
      return { ok: true, throttled: true, state: this.guard.getQuotaSync(this.backend).state };
    }
    if (this.isBusy(reason)) {
      this.pendingAfterIdle ??= { at: now };
      this._sync({ state: 'deferred-busy', errorCode: '' });
      return { ok: true, deferred: true, state: 'deferred-busy' };
    }
    this.pendingAfterIdle = null;
    // Publish the flight before callbacks can synchronously trigger another check.
    const flight = Promise.withResolvers();
    const probe = this.inflight = flight.promise;
    flight.resolve(this._probe(fp, this.accountEpoch, reason));
    probe.finally(() => {
      if (this.inflight === probe) this.inflight = null;
      if (this.pendingReprobe && !this.disposed) {
        this.pendingReprobe = false;
        void this.requestProbe({ reason: 'switch' }).catch(() => {});
      }
    }).then(result => {
      if (result?.state === 'synced') this._notifySynced(fp);
      else if (result?.ok === false && !this.disposed) this.onProbeFailed?.(Math.max(this.nextAllowedAt, this.lastProbe.at + this.t.AUTO_PROBE_INTERVAL_MS));
    }).catch(() => {});
    return probe;
  }

  // Starting a run awaits cancelProbeForRun. Only notify after finalization and any reprobe.
  _notifySynced(fp) {
    if (this.onSynced && fp) queueMicrotask(() => {
      if (!this.disposed && !this.inflight && !this.pendingReprobe && !this.pendingAfterIdle &&
          this._fp() === fp && this.guard.getQuotaSync(this.backend).state === 'synced') this.onSynced(fp);
    });
  }

  // The run already holds a busy reservation, so a watch/manual request cannot
  // start another process while we wait for the adapter's process-group cleanup.
  async cancelProbeForRun() {
    const probe = this.inflight;
    this.abort?.abort();
    if (probe) await probe;
    if (this.cleanupPending?.()) {
      const name = { codex: 'Codex', claude: 'Claude' }[this.backend] || this.backend;
      throw Object.assign(new Error(name + ' 额度探测进程尚未退出，请稍后重试。'), { code: 'probe-cleanup-unconfirmed' });
    }
  }

  async _probe(fp, startEpoch, reason) {
    const startedAt = this.now();
    this.lastProbe = { fp, at: startedAt, ok: false };
    this._sync({ state: 'probing', lastProbeAt: startedAt, errorCode: '' });
    const controller = new AbortController();
    this.abort = controller;
    let result;
    try {
      result = await this.probeLimits?.({ signal: controller.signal, timeoutMs: this.t.PROBE_TIMEOUT_MS, reason });
    } catch (err) {
      result = { ok: false, code: err?.code === 'probe-timeout' ? 'probe-timeout' : 'probe-failed' };
    } finally {
      if (this.abort === controller) this.abort = null;
    }
    if (this.disposed) return { ok: false, code: 'disposed' };
    if (result?.code === 'probe-cleanup-unconfirmed') {
      this.cleanupPending = result.cleanupPending;
      this._sync({ state: 'error', errorCode: result.code });
      return { ok: false, code: result.code };
    }
    if (controller.signal.aborted || this.isBusy(reason)) {
      // Even a transport that raced cancellation and returned success is stale.
      this.lastProbe = { fp: null, at: -Infinity, ok: false };
      this.pendingAfterIdle ??= { at: this.now() };
      this._sync({ state: 'deferred-busy', errorCode: '' });
      return { ok: true, deferred: true, state: 'deferred-busy' };
    }
    // The epoch distinguishes A→B→A from an uninterrupted probe on A.
    const after = this.check({ force: true, reason: 'probe-verify' });
    if (this.accountEpoch !== startEpoch || this._fp(after) !== fp) {
      this.lastProbe = { fp: null, at: -Infinity, ok: false };
      this.logger?.info?.('quota_probe_discarded', { backend: this.backend, reason: 'account-changed' });
      if (this.guard.getQuotaSync(this.backend).state === 'probing') this._sync({ state: 'idle', errorCode: '' });
      return { ok: false, code: 'account-changed', discarded: true };
    }
    if (result?.skipped) {
      if (result.code === 'unused-desktop' || result.code === 'gemini-busy') this.lastProbe = { fp: null, at: -Infinity, ok: false };
      if (result.code === 'gemini-busy') this.nextAllowedAt = this.now() + 60_000;
      this._sync({ state: this.guard.rateLimits.has(this.backend) ? 'synced' : 'idle', errorCode: '' });
      return { ok: true, skipped: true, code: result.code };
    }
    if (result?.ok && result.mode && result.mode !== 'chatgpt') {
      this._sync({ state: 'not-applicable', errorCode: '' });
      return { ok: true, state: 'not-applicable' };
    }
    if (result?.ok && result.rateLimits) {
      const snap = this.guard.recordRateLimits(this.backend, result.rateLimits, {
        source: this.backend + '-account-probe', accountFp: fp, nowMs: this.now(),
        // An account that can no longer be read is not the one remembered from before.
        accountVerified: Boolean(fp) || !this.guard.currentAccountFp(this.backend)
      });
      if (snap) {
        this.failures = 0;
        this.nextAllowedAt = 0;
        this.lastProbe.ok = true;
        this._sync({ state: 'synced', errorCode: '' });
        return { ok: true, state: 'synced' };
      }
    }
    if (result?.code === 'unsupported') {
      this.unsupported = true;
      this._sync(this._unsupportedState());
      this.logger?.info?.('quota_probe_unsupported', { backend: this.backend });
      return { ok: true, state: this.guard.getQuotaSync(this.backend).state, code: 'unsupported' };
    }
    const code = result?.ok ? 'invalid-response' : PROBE_ERROR_CODES.has(result?.code) ? result.code : 'probe-failed';
    this.failures += 1;
    this.nextAllowedAt = this.now() + Math.min(this.t.PROBE_BACKOFF_MAX_MS, this.t.PROBE_BACKOFF_BASE_MS * 2 ** (this.failures - 1));
    this._sync({ state: 'error', errorCode: code });
    this.logger?.warn?.('quota_probe_failed', { backend: this.backend, code, reason });
    return { ok: false, code };
  }

  /** Called when a backend run finishes; runs the probe deferred while the backend was busy. */
  onBackendIdle() {
    if (this.disposed || !this.pendingAfterIdle || this.isBusy()) return;
    const { at } = this.pendingAfterIdle;
    this.pendingAfterIdle = null;
    const quota = this.guard.rateLimits.get(this.backend);
    const fp = this._fp();
    // The finished run already reported this account's quota after the deferral.
    if (quota && quota.updatedAt >= at && (!fp || quota.accountFp === fp)) {
      this._sync(this.unsupported ? this._unsupportedState() : { state: 'synced', errorCode: '' });
      this._notifySynced(fp);
      return;
    }
    void this.requestProbe({ reason: 'after-idle' }).catch(() => {});
  }

  dispose() {
    this.disposed = true;
    this.guard?._unregisterSync?.(this.backend, this);
    clearTimeout(this.timer);
    clearTimeout(this.glance);
    this.timer = null;
    this.abort?.abort();
  }
}
