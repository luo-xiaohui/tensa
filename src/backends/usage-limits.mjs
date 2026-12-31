// What Claude Code and Antigravity CLI say about the quota that is left. Both commands are free: no turn, no tokens.
import { parseQuotaError } from '../core/quota-guard.mjs';

const MINUTES = { '5h': 300, weekly: 10_080 };

/**
 * `claude -p "/usage"` answers in English prose: "Current session: 23% used · resets Dec 31 at 12:50am (America/Los_Angeles)",
 * at times with "· 1h 36m of 5h" in between.
 * A wording we do not know yields null, never a guess.
 */
export function parseClaudeUsage(text, nowMs = Date.now()) {
  const windowOf = (re, minutes) => {
    const [, percent, reset] = re.exec(String(text || '')) || [];
    if (percent === undefined) return undefined;
    const at = reset ? parseQuotaError('claude', `usage limit reached, resets ${reset}`, { nowMs }) : null;
    return { usedPercent: Number(percent), windowDurationMins: minutes, ...(at?.resetAtMs && !at.estimated && { resetsAt: at.resetAtMs }) };
  };
  const primary = windowOf(/^Current session: (\d+(?:\.\d+)?)% used(?:[^\n]*? · resets ([^\n]+))?/m, MINUTES['5h']);
  const secondary = windowOf(/^Current week \(all models\): (\d+(?:\.\d+)?)% used(?:[^\n]*? · resets ([^\n]+))?/m, MINUTES.weekly);
  return primary || secondary ? { primary, secondary } : null;
}

/** `agy usage --json` reports two groups with quotas of their own. Shows the one the given model belongs to. */
export function parseAgyUsage(text, model = '') {
  let groups;
  try { groups = JSON.parse(text)?.command?.data?.groups; } catch { return null; }
  if (!Array.isArray(groups)) return null;
  const prefix = /^(?:claude|gpt)/i.test(model) ? '3p-' : 'gemini-';
  const buckets = groups.flatMap(group => Array.isArray(group?.buckets) ? group.buckets : []).filter(b => String(b?.id).startsWith(prefix));
  const windowOf = name => {
    const bucket = buckets.find(b => b.window === name);
    if (!Number.isFinite(bucket?.remaining_fraction)) return undefined;
    const resetsAt = Date.parse(bucket.reset_time ?? '');
    return { usedPercent: Math.round((1 - bucket.remaining_fraction) * 1000) / 10, windowDurationMins: MINUTES[name], ...(Number.isFinite(resetsAt) && { resetsAt }) };
  };
  const primary = windowOf('5h'), secondary = windowOf('weekly');
  return primary || secondary ? { primary, secondary } : null;
}
