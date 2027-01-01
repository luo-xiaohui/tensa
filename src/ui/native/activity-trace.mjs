import { displayPlanNote } from '../../i18n/legacy.mjs';
import { t } from '../../i18n/ui.mjs';
import { isGeminiNoiseStep } from './gemini-display.mjs';
import { isTraceToolError, isPatchToolName } from '../shared/status-meta.mjs';

export { isTraceToolError };

const VALID_TRACE_KINDS = new Set(['read', 'search', 'edit', 'command', 'web', 'other']);

export function classifyTraceToolKind(name) {
  const k = String(name || '').toLowerCase();
  if (/web_?search|web_?fetch|search_web|read_url|fetch|http|url|\bweb\b/.test(k)) return 'web';
  if (/edit|write|create|delete|replace_file|file_change/.test(k) || isPatchToolName(name)) return 'edit';
  if (/run_shell|job_(?:start|status|kill|list)|bash|shell|exec|cmd|run_command|command_status|send_command|terminal/.test(k)) return 'command';
  if (/fs_search|grep|search|glob|find/.test(k)) return 'search';
  if (/fs_read|fs_list|read|view|cat|list|^ls$|file/.test(k)) return 'read';
  return 'other';
}

export function isTraceToolRunning(ev) {
  return ev?.status === 'running' || String(ev?.payload?.status || '').toLowerCase() === 'running';
}

/** Codex heads each thought with a bold line, often with nothing under it. The host's Markdown would show it as a headline. */
export function splitThinkingTitles(text) {
  const lines = String(text || '').trim().split('\n'), titles = [];
  while (lines.length) {
    const title = /^\s*\*\*((?:(?!\*\*).)+)\*\*\s*$/.exec(lines[0]);
    if (!title && lines[0].trim()) break;
    if (title) titles.push(title[1].trim());
    lines.shift();
  }
  return { titles, body: lines.join('\n').replace(/(\*\*[^\n]+\*\*)\n(?=\*\*[^\n]+\*\*)/g, '$1\n\n') };
}

/**
 * Merge consecutive thinking / milestone / toolGroup segments across ALL backends
 * (Claude, Codex, Antigravity CLI, Gemini Desktop, host-native) into unified
 * chronological `activity_trace` segments, naturally split by assistant `text` segments.
 *
 * - `gemini-desktop-ax` steps and short milestones become compact `kind: 'note'` entries.
 * - Full reasoning / thinking blocks (non-AX) become `kind: 'thinking'` entries so long
 *   multi-paragraph thoughts are rendered cleanly without truncation.
 * - Tool calls become `kind: 'tool'` entries deduplicated by `itemId` in place.
 */
export function buildActivityTrace(segments, { isRunning = false } = {}) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const out = [];
  let open = null;
  let traceSeq = 0;

  const ensureOpen = (segKey) => {
    if (!open) {
      open = {
        firstKey: segKey || `s${traceSeq++}`,
        entries: [],
        toolIndexByItemId: new Map(),
        lastNoteText: '',
        hadActiveSeg: false,
      };
    }
    return open;
  };

  const flush = (isLast) => {
    if (!open) return;
    const { firstKey, entries, hadActiveSeg } = open;
    open = null;
    if (entries.length === 0) return;

    const counts = {
      total: 0,
      read: 0,
      search: 0,
      edit: 0,
      command: 0,
      web: 0,
      other: 0,
      error: 0,
      stageCount: 0,
      thinkingCount: 0,
      thinkingChars: 0,
    };
    let latestNote;
    const activeTools = [];

    for (const entry of entries) {
      if (entry.kind === 'note') {
        counts.stageCount += 1;
        latestNote = entry;
      } else if (entry.kind === 'thinking') {
        counts.thinkingCount += 1;
        counts.thinkingChars += entry.charCount || 0;
      } else if (entry.kind === 'tool') {
        counts.total += 1;
        counts[entry.kindTag] = (counts[entry.kindTag] || 0) + 1;
        if (entry.isError) counts.error += 1;
        if (entry.isRunning) activeTools.push(entry);
      }
    }

    if (counts.total === 0 && counts.stageCount === 0 && counts.thinkingCount === 0) return;

    out.push({
      type: 'activity_trace',
      key: `trace:${firstKey}`,
      entries,
      counts,
      get latestNote() { return latestNote?.text || ''; },
      activeTools,
      axOnly: counts.total === 0 && counts.stageCount > 0 && counts.thinkingCount === 0,
      thinkingOnly: counts.total === 0 && counts.stageCount === 0 && counts.thinkingCount > 0,
      isRunning: Boolean(isRunning) && (activeTools.length > 0 || hadActiveSeg || isLast),
    });
  };

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg) continue;

    if (seg.type === 'user_steer') {
      flush(false);
      out.push(seg);
      continue;
    }
    if (seg.type === 'thinking' || seg.type === 'milestone') {
      const bucket = ensureOpen(seg.key || `th-${i}`);
      if (seg.isActive) bucket.hadActiveSeg = true;
      const p = seg.ev?.payload || {};
      const isMilestone = seg.type === 'milestone'
        || Boolean(p.milestone)
        || seg.disp?.pillLabel === '步骤'
        || seg.disp?.pillLabel === '进行中';
      const isAx = p.source === 'gemini-desktop-ax';

      if (isAx || isMilestone) {
        if (Array.isArray(p.steps) && p.steps.length > 0 && p.steps.every(s => typeof s === 'string')) {
          for (let si = 0; si < p.steps.length; si++) {
            const text = p.steps[si].trim();
            if (!text || (isAx && isGeminiNoiseStep(text))) continue;
            if (text === bucket.lastNoteText) continue;
            bucket.lastNoteText = text;
            bucket.entries.push({
              kind: 'note',
              key: `${seg.key || `th-${i}`}:${si}`,
              text,
              isMilestone,
              stepCount: 1,
            });
          }
        } else {
          const text = String(p.text || p.latestStep || seg.disp?.summaryText || seg.text || '').trim();
          if (text && (!isAx || !isGeminiNoiseStep(text)) && text !== bucket.lastNoteText) {
            bucket.lastNoteText = text;
            // Trace segments survive a language change. Keep deduplication on the original text.
            const plan = /^(?:plan|note):agy:\d+$/.test(seg.ev?.itemId);
            bucket.entries.push({
              kind: 'note',
              key: String(seg.key || `th-${i}`),
              get text() { return plan ? displayPlanNote(text, t) : text; },
              isMilestone,
              stepCount: Number(p.stepCount) || 1,
            });
          }
        }
      } else {
        const text = String(p.text || seg.disp?.bodyText || seg.text || '').trim();
        if (text) {
          bucket.lastNoteText = '';
          bucket.entries.push({
            kind: 'thinking',
            key: String(seg.key || `th-${i}`),
            text,
            summary: String(seg.disp?.summaryText || '').trim(),
            isActive: Boolean(seg.isActive),
            charCount: text.length,
            lineCount: text.split('\n').length,
          });
        }
      }
      continue;
    }

    if (seg.type === 'toolGroup' || seg.type === 'tool_group') {
      const bucket = ensureOpen(seg.key || `tg-${i}`);
      bucket.lastNoteText = '';
      if (seg.isActive) bucket.hadActiveSeg = true;
      const evList = Array.isArray(seg.events) ? seg.events : (seg.ev ? [seg.ev] : []);
      for (let ei = 0; ei < evList.length; ei++) {
        const ev = evList[ei];
        if (!ev) continue;
        const itemId = typeof ev.itemId === 'string' && ev.itemId ? ev.itemId : '';
        const name = ev.payload?.name || ev.type || 'tool';
        const explicitKind = typeof ev.payload?.toolKind === 'string' && VALID_TRACE_KINDS.has(ev.payload.toolKind)
          ? ev.payload.toolKind
          : '';
        const entry = {
          kind: 'tool',
          key: itemId || `${seg.key || `tg-${i}`}:${ei}`,
          event: ev,
          kindTag: explicitKind || classifyTraceToolKind(name),
          isError: isTraceToolError(ev),
          isRunning: isTraceToolRunning(ev),
        };
        if (itemId && bucket.toolIndexByItemId.has(itemId)) {
          bucket.entries[bucket.toolIndexByItemId.get(itemId)] = entry;
        } else {
          if (itemId) bucket.toolIndexByItemId.set(itemId, bucket.entries.length);
          bucket.entries.push(entry);
        }
      }
      continue;
    }

    flush(false);
    out.push(seg);
  }

  flush(true);
  return out;
}
