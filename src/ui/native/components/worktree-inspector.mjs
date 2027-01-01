/**
 * Lightweight embedded Worktree Diff review view for the Subagent Workspace (Aux Pane / fullscreen).
 * - `← 返回对话流` top bar, file jump chips (auto-paging to files not loaded yet)
 * - Per-file `<section>` groups (sticky header, collapse, `content-visibility:auto`, wide line gutters),
 *   one vertical scroller (`.asub-wtv-scroll`) and per-file horizontal scrolling only
 * - Zero-dependency intra-line word diff for paired `-`/`+` lines, hover `+` to quote `path:L<line>`
 * - Proactive `.gitignore` ignored-file safety notice, drift / dirty-overlap / concurrent-writer guards
 * - Inline-confirmed Apply / Merge / Cleanup bound strictly to the reviewed snapshot + target HEAD/ref
 * - `Esc` returns to the conversation only while focus is inside the review view
 * Zero HTML injection: every node is created through React.createElement.
 */

import { verificationNotice } from './verification-result.mjs';
import { renderStatusMark } from '../../shared/status-mark.mjs';
import { msg } from '../../../i18n/core.mjs';
import { t } from '../../../i18n/ui.mjs';

function wtStatusMeta() {
  return {
    active: { label: t('待审阅'), tone: 'warn' },
    applied: { label: t('已应用到源工作区'), tone: 'ok' },
    merged: { label: t('已合并到源分支'), tone: 'ok' },
    cleaned: { label: t('已清理'), tone: 'muted' }
  };
}

/**
 * State of the changes of a session that a main agent looks after (`owner`), in the words of the review page.
 * `current` tells whether what landed is still all there is.
 */
export function ownedWorktreeState({ owner, status, landing, files = null, current = true, running = false, conflict = false, overlap = false }) {
  if (landing?.commit && (status === 'cleaned' || (status === 'merged' && current))) return { kind: 'merged', label: t`已合并到 ${landing.branch || t('主分支')}`, tone: 'ok' };
  if (status === 'merged' && current) return { kind: 'merged', label: t('已合并'), tone: 'ok' };
  if (status === 'applied' && current) return { kind: 'applied', label: t('已放进你的文件夹'), tone: 'ok' };
  if (status === 'cleaned') return { kind: 'cleaned', label: t('已清理'), tone: 'muted' };
  if (running) return { kind: 'running', label: t('还在改'), tone: 'running' };
  if (files === 0) return { kind: 'empty', label: t('没有改动'), tone: 'muted' };
  if (conflict) return { kind: 'conflict', label: t('有冲突，需要你看'), tone: 'warn' };
  if (overlap) return { kind: 'overlap', label: t('你也改了同样的文件'), tone: 'warn' };
  return { kind: 'waiting', label: t`等 ${owner} 合并`, tone: 'muted' };
}

/** "Claude 在 14:32 合并，提交 3f9c1ab。" */
export function landingSentence(landing, owner, now = new Date()) {
  if (!landing) return '';
  const at = new Date(landing.at), pad = n => String(n).padStart(2, '0');
  const clock = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const when = at.toDateString() === now.toDateString() ? clock : t`${at.getMonth() + 1} 月 ${at.getDate()} 日 ${clock}`;
  const who = landing.by === 'panel' ? t('侧栏面板') : landing.by === 'agent' ? (owner || t('主代理')) : t('你');
  if (landing.by === 'agent' && owner) {
    return landing.mode === 'merge'
      ? (landing.commit ? t`${who} 在 ${when} 合并，提交 ${landing.commit.slice(0, 7)}。` : t`${who} 在 ${when} 合并。`)
      : t`${who} 在 ${when} 把改动放进了你的文件夹，没有生成提交。`;
  }
  return landing.mode === 'merge'
    ? (landing.commit ? t`${who}在 ${when} 合并，提交 ${landing.commit.slice(0, 7)}。` : t`${who}在 ${when} 合并。`)
    : t`${who}在 ${when} 把改动放进了你的文件夹，没有生成提交。`;
}

const FILE_STATUS_TONE = { A: 'add', D: 'del', M: 'mod', R: 'ren', C: 'ren', T: 'mod' };

const HEADER_META_RE = /^(index |new file mode|deleted file mode|old mode|new mode|similarity index|dissimilarity index|rename from|rename to|copy from|copy to|Binary files|GIT binary patch)/;

const GIT_SIMPLE_ESCAPES = {
  a: 0x07, b: 0x08, f: 0x0c, n: 0x0a, r: 0x0d, t: 0x09, v: 0x0b, '"': 0x22, '\\': 0x5c
};

function unescapeGitQuotedPath(raw) {
  if (!raw.includes('\\')) return raw;
  const bytes = [];
  const utf8 = new TextEncoder();
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next >= '0' && next <= '7' && i + 3 < raw.length && /^[0-7]{3}$/.test(raw.slice(i + 1, i + 4))) {
        bytes.push(parseInt(raw.slice(i + 1, i + 4), 8) & 0xff);
        i += 3;
        continue;
      }
      if (Object.hasOwn(GIT_SIMPLE_ESCAPES, next)) {
        bytes.push(GIT_SIMPLE_ESCAPES[next]);
        i += 1;
        continue;
      }
    }
    for (const b of utf8.encode(ch)) bytes.push(b);
  }
  return new TextDecoder('utf-8').decode(new Uint8Array(bytes));
}

export function diffHeaderPath(line) {
  const src = String(line || '').trim();
  if (!src) return '';
  // 1. Quoted destination path (e.g. diff --git "a/foo b/bar.txt" "b/foo b/bar.txt")
  const quoted = src.match(/\s"b\/((?:\\.|[^"\\])+)"$/);
  if (quoted) {
    return unescapeGitQuotedPath(quoted[1]);
  }
  // 2. Symmetric unquoted `diff --git a/<p> b/<p>` (handles spaces and `/b/` or ` b/` inside `<p>`)
  if (src.startsWith('diff --git a/')) {
    const body = src.slice('diff --git '.length);
    if (body.length >= 5 && (body.length - 5) % 2 === 0) {
      const pLen = (body.length - 5) / 2;
      const left = body.slice(2, 2 + pLen);
      const sep = body.slice(2 + pLen, 2 + pLen + 3);
      const right = body.slice(2 + pLen + 3);
      if (sep === ' b/' && left === right) return right;
    }
  }
  // 3. Fallback: last ` b/` segment
  const idx = src.lastIndexOf(' b/');
  if (idx >= 0) return src.slice(idx + 3).replace(/^"|"$/g, '');
  const m = /\s"?b\/(.+?)"?$/.exec(src);
  return m ? m[1] : '';
}

/**
 * Stateful unified-diff tokenizer: only lines inside a hunk are classified as add/del/ctx,
 * so content lines that happen to start with "+++"/"---" are never mistaken for headers.
 */
export function parseUnifiedDiff(text) {
  const lines = String(text || '').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const rows = [];
  let inHunk = false;
  let oldNo = 0;
  let newNo = 0;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      rows.push({ kind: 'file', text: line, file: diffHeaderPath(line) });
      continue;
    }
    if (line.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      oldNo = m ? Number(m[1]) : 0;
      newNo = m ? Number(m[2]) : 0;
      inHunk = true;
      rows.push({ kind: 'hunk', text: line });
      continue;
    }
    if (!inHunk) {
      rows.push({ kind: 'meta', text: line });
      continue;
    }
    if (line.startsWith('+')) {
      rows.push({ kind: 'add', text: line, newNo: newNo++ });
    } else if (line.startsWith('-')) {
      rows.push({ kind: 'del', text: line, oldNo: oldNo++ });
    } else if (line.startsWith('\\')) {
      rows.push({ kind: 'meta', text: line });
    } else if (HEADER_META_RE.test(line)) {
      inHunk = false;
      rows.push({ kind: 'meta', text: line });
    } else {
      rows.push({ kind: 'ctx', text: line, oldNo: oldNo++, newNo: newNo++ });
    }
  }
  return rows;
}

/** Files longer than this many code lines start collapsed ("展开 N 行"). */
export const FILE_AUTO_COLLAPSE_LINES = 300;
/** Intra-line word diff is only computed for lines up to this length. */
export const WORD_DIFF_MAX_LINE = 400;
const WORD_DIFF_MAX_CELLS = 12_000; // token LCS budget per line pair
const JUMP_MAX_PAGES = 8;

/**
 * Group parsed rows into per-file sections. Each group keeps the global row indices (so word-diff
 * ranges computed over the full row list stay addressable) and its code-line statistics.
 */
export function groupDiffFiles(rows = []) {
  const groups = [];
  const seen = new Map();
  let cur = null;
  rows.forEach((row, index) => {
    if (row.kind === 'file' || !cur) {
      const file = row.kind === 'file' ? (row.file || '') : '';
      const occurrence = seen.get(file) || 0;
      seen.set(file, occurrence + 1);
      cur = {
        key: `${file || '(diff)'}#${occurrence}`,
        file,
        headerText: row.kind === 'file' ? row.text : '',
        rowIdx: [],
        add: 0,
        del: 0,
        lines: 0,
        maxLineNo: 0
      };
      groups.push(cur);
      if (row.kind === 'file') return;
    }
    cur.rowIdx.push(index);
    if (row.kind === 'add' || row.kind === 'del' || row.kind === 'ctx') cur.lines += 1;
    if (row.kind === 'add') cur.add += 1;
    if (row.kind === 'del') cur.del += 1;
    const no = Math.max(Number(row.oldNo) || 0, Number(row.newNo) || 0);
    if (no > cur.maxLineNo) cur.maxLineNo = no;
  });
  return groups;
}

/** Line-number gutter wide enough for the file's largest line number (never truncates 5+ digits). */
export function gutterWidth(maxLineNo) {
  const digits = Math.max(3, String(Math.max(0, Math.floor(Number(maxLineNo) || 0))).length);
  return `max(48px, calc(${digits}ch + 16px))`;
}

const WORD_TOKEN_RE = /\s+|[A-Za-z0-9_$]+|[^\sA-Za-z0-9_$]/gu;

function tokenizeLine(text) {
  return String(text).match(WORD_TOKEN_RE) || [];
}

function tokensToRanges(tokens, changed) {
  const ranges = [];
  let pos = 0;
  for (let i = 0; i < tokens.length; i++) {
    const len = tokens[i].length;
    if (changed[i]) {
      const last = ranges[ranges.length - 1];
      if (last && last[1] === pos) last[1] = pos + len;
      else ranges.push([pos, pos + len]);
    }
    pos += len;
  }
  // Whitespace-only fragments are noise, not a meaningful change
  const joined = tokens.join('');
  return ranges.filter(([s, e]) => /\S/.test(joined.slice(s, e)));
}

/**
 * Zero-dependency intra-line diff of two line bodies (without the leading `-`/`+` marker).
 * Common token prefix/suffix are trimmed, the middle is aligned with a bounded token LCS.
 * Returns char ranges `{ del: [[start, end]], add: [[start, end]] }`; both empty when the lines are
 * identical, too long, or share too little visible content for a highlight to be meaningful.
 */
export function computeWordDiff(oldText, newText) {
  const none = { del: [], add: [] };
  if (typeof oldText !== 'string' || typeof newText !== 'string' || oldText === newText) return none;
  if (oldText.length > WORD_DIFF_MAX_LINE || newText.length > WORD_DIFF_MAX_LINE) return none;
  const ta = tokenizeLine(oldText);
  const tb = tokenizeLine(newText);
  let pre = 0;
  while (pre < ta.length && pre < tb.length && ta[pre] === tb[pre]) pre += 1;
  let suf = 0;
  while (suf < ta.length - pre && suf < tb.length - pre && ta[ta.length - 1 - suf] === tb[tb.length - 1 - suf]) suf += 1;
  const changedA = ta.map((_, i) => i >= pre && i < ta.length - suf);
  const changedB = tb.map((_, i) => i >= pre && i < tb.length - suf);
  const midA = ta.slice(pre, ta.length - suf);
  const midB = tb.slice(pre, tb.length - suf);
  if (midA.length && midB.length && midA.length * midB.length <= WORD_DIFF_MAX_CELLS) {
    const n = midA.length;
    const m = midB.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        changedA[pre + i] = false;
        changedB[pre + j] = false;
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        i += 1;
      } else {
        j += 1;
      }
    }
  }
  const visible = tokens => tokens.reduce((sum, tok) => sum + (/\S/.test(tok) ? tok.length : 0), 0);
  const shared = ta.reduce((sum, tok, i) => sum + (!changedA[i] && /\S/.test(tok) ? tok.length : 0), 0);
  if (shared === 0 || shared / Math.max(1, Math.min(visible(ta), visible(tb))) < 0.3) return none;
  return { del: tokensToRanges(ta, changedA), add: tokensToRanges(tb, changedB) };
}

/**
 * Pair adjacent `-` / `+` runs inside each hunk (i-th removed line with i-th added line) and compute
 * their word ranges. Returns Map<rowIndex, [[start, end]]> over line bodies (marker excluded).
 */
export function buildWordDiffMap(rows = []) {
  const map = new Map();
  let i = 0;
  while (i < rows.length) {
    if (rows[i]?.kind !== 'del') {
      i += 1;
      continue;
    }
    const delStart = i;
    while (i < rows.length && rows[i]?.kind === 'del') i += 1;
    const addStart = i;
    while (i < rows.length && rows[i]?.kind === 'add') i += 1;
    const pairs = Math.min(addStart - delStart, i - addStart);
    for (let k = 0; k < pairs; k++) {
      const d = delStart + k;
      const a = addStart + k;
      const ranges = computeWordDiff(String(rows[d].text || '').slice(1), String(rows[a].text || '').slice(1));
      if (ranges.del.length) map.set(d, ranges.del);
      if (ranges.add.length) map.set(a, ranges.add);
    }
  }
  return map;
}

function diffTextHasFile(text, filePath) {
  if (!filePath || !text) return false;
  const re = /^diff --git [^\n]*$/gm;
  let m;
  while ((m = re.exec(text))) {
    if (diffHeaderPath(m[0]) === filePath) return true;
  }
  return false;
}

export function createWorktreeInspector({ UI, store }) {
  const { R, h } = UI;

  const prefersReducedMotion = () => Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);

  function renderCodeText(text, ranges, cls) {
    if (!text) return [' '];
    if (!ranges?.length) return [text];
    const out = [];
    let pos = 0;
    ranges.forEach(([start, end], i) => {
      if (start > pos) out.push(text.slice(pos, start));
      out.push(h('span', { key: `w${i}`, className: cls }, text.slice(start, end)));
      pos = end;
    });
    if (pos < text.length) out.push(text.slice(pos));
    return out;
  }

  function WorktreeInspector({ sessionId, owner = '', title = '', onBack, onCleaned, onQuoteLine, onCopy, copied = false }) {
    const [info, setInfo] = R.useState(null);
    const [loading, setLoading] = R.useState(false);
    const [loadError, setLoadError] = R.useState(null); // { code, message }
    const [diffText, setDiffText] = R.useState('');
    const [nextOffset, setNextOffset] = R.useState(null);
    const [busy, setBusy] = R.useState('');
    const [notice, setNotice] = R.useState(null); // { tone, text }
    const [confirm, setConfirm] = R.useState(null); // { mode, force? }
    const [allowDirty, setAllowDirty] = R.useState(false);
    const [commitMsg, setCommitMsg] = R.useState('');
    const [collapsed, setCollapsed] = R.useState({}); // group key -> explicit collapsed override
    const [jumpTick, setJumpTick] = R.useState(0);
    const [manual, setManual] = R.useState(false);
    const rootRef = R.useRef(null);
    const diffBoxRef = R.useRef(null);
    const seqRef = R.useRef(0);
    const mountedRef = R.useRef(true);
    const diffTextRef = R.useRef('');
    const nextOffsetRef = R.useRef(null);
    const infoRef = R.useRef(null);
    const pendingJumpRef = R.useRef('');

    R.useEffect(() => {
      mountedRef.current = true;
      // Focus the review surface so `Esc` (scoped to this view) works right away
      try { rootRef.current?.focus?.({ preventScroll: true }); } catch {}
      return () => { mountedRef.current = false; };
    }, []);

    const applyDiffPage = (text, offset) => {
      diffTextRef.current = text;
      nextOffsetRef.current = offset;
      setDiffText(text);
      setNextOffset(offset);
    };

    const load = async ({ keepNotice = false } = {}) => {
      if (!sessionId) return;
      const seq = ++seqRef.current;
      setLoading(true);
      setLoadError(null);
      setConfirm(null);
      if (!keepNotice) setNotice(null);
      try {
        const res = await store.request('worktree.inspect', { sessionId, offset: 0, limit: 65536 });
        if (!mountedRef.current || seq !== seqRef.current) return;
        infoRef.current = res;
        setInfo(res);
        applyDiffPage(String(res?.diffText || ''), res?.nextOffset ?? null);
        setAllowDirty(false);
      } catch (err) {
        if (!mountedRef.current || seq !== seqRef.current) return;
        infoRef.current = null;
        setInfo(null);
        applyDiffPage('', null);
        setLoadError({ code: err?.code || '', message: err?.message || t('读取独立工作区改动失败') });
      } finally {
        if (mountedRef.current && seq === seqRef.current) setLoading(false);
      }
    };

    R.useEffect(() => {
      setInfo(null);
      setNotice(null);
      setCommitMsg('');
      setCollapsed({});
      void load();
    }, [sessionId]);

    // `Esc` is scoped to the review view: it only fires while focus is inside `.asub-wtv`, so pressing
    // Esc in the host composer / another pane never silently leaves the diff.
    const onRootKeyDown = e => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.repeat || e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229) return;
      if (confirm) {
        e.preventDefault();
        setConfirm(null);
        return;
      }
      const target = e.target;
      if (target && /^(INPUT|TEXTAREA)$/.test(String(target.tagName || '')) && String(target.value || '')) {
        try { target.blur?.(); } catch {}
        return;
      }
      if (!onBack) return;
      e.preventDefault();
      onBack();
    };

    const refreshStore = async () => {
      await Promise.allSettled([
        store.refreshSessions(),
        store.loadSessionDetail(sessionId)
      ]);
    };

    /** Fetch the next diff page. Resolves `{ ok, stale }`; a changed snapshot reloads from scratch. */
    const fetchNextPage = async () => {
      const current = infoRef.current;
      const offset = nextOffsetRef.current;
      if (!current || offset == null) return { ok: false, stale: false };
      const seq = seqRef.current;
      const res = await store.request('worktree.inspect', {
        sessionId,
        offset,
        limit: 65536,
        ...(current.snapshotHash ? { expectedSnapshotHash: current.snapshotHash } : {})
      });
      if (!mountedRef.current || seq !== seqRef.current) return { ok: false, stale: true };
      if (res?.snapshotHash !== current.snapshotHash) {
        setNotice({ tone: 'warn', text: msg('快照已在审阅期间变化，已自动刷新为最新快照。') });
        await load({ keepNotice: true });
        return { ok: false, stale: true };
      }
      applyDiffPage(diffTextRef.current + String(res?.diffText || ''), res?.nextOffset ?? null);
      return { ok: true, stale: false };
    };

    const loadMore = async () => {
      if (!info || nextOffset == null || busy) return;
      setBusy('more');
      try {
        await fetchNextPage();
      } catch (err) {
        if (mountedRef.current) setNotice({ tone: 'err', text: msg`加载更多改动 失败：${err?.message || err}` });
      } finally {
        if (mountedRef.current) setBusy('');
      }
    };

    const runAction = async (mode, { force = false, cleanupReview = null } = {}) => {
      if (!sessionId || busy) return;
      setConfirm(null);
      setNotice(null);
      if (mode === 'missing') {
        setBusy('cleanup');
        try {
          await store.request('worktree.cleanup', { sessionId, force: false, allowMissingOnly: true });
          await refreshStore();
          onCleaned?.(t('已清理残留独立工作区记录并归档该会话。'));
        } catch (err) {
          if (mountedRef.current) setNotice({ tone: 'err', text: msg`清理失败：${err?.message || err}` });
        } finally {
          if (mountedRef.current) setBusy('');
        }
        return;
      }
      if (!info) return;
      if (info.readonlyReview && (mode !== 'cleanup' || !force || !cleanupReview?.snapshotHash
          || !cleanupReview.cleanupHash || cleanupReview.sessionId !== sessionId)) return;
      setBusy(mode);
      try {
        if (mode === 'cleanup') {
          await store.request('worktree.cleanup', {
            sessionId,
            force: Boolean(force),
            expectedSnapshotHash: cleanupReview?.snapshotHash || info.snapshotHash || '',
            expectedCleanupHash: cleanupReview?.cleanupHash || info.cleanupHash || ''
          });
          await refreshStore();
          onCleaned?.(info.readonlyReview ? t('临时副本已清理，复核会话已归档。') : owner ? t('临时文件夹已清理，会话已归档。') : t('独立工作区已安全清理，会话已归档（可在会话列表「显示已归档」中找回）。'));
          return;
        }
        const res = await store.request('worktree.apply', {
          sessionId,
          mode,
          expectedSnapshotHash: info.snapshotHash || '',
          expectedTargetHead: info.targetHead || '',
          expectedTargetRef: info.targetRef || '',
          // With a main agent the confirmation itself names the uncommitted files.
          ...(mode === 'apply' ? { allowDirtyNonOverlapping: Boolean(allowDirty || owner) } : {}),
          ...(mode === 'merge' && commitMsg.trim() ? { commitMessage: commitMsg.trim() } : {})
        });
        if (!mountedRef.current) return;
        if (res?.ok === false && (res.outcome === 'conflict' || res.conflict === true)) {
          const paths = res.conflictFiles?.length ? res.conflictFiles : (res.files || []).map(f => f.path || f);
          setNotice({ tone: 'err', get text() {
            const filesNote = paths.length ? t`\n涉及文件：${paths.join(t('、'))}` : '';
            const rollback = res.abortFailed
              ? t`\n自动回滚失败：${res.abortError || t('git merge --abort 执行失败')}。请检查源仓库。`
              : res.abortAttempted ? t('\n已自动回滚源仓库。') : '';
            const head = mode === 'merge'
              ? t`合并冲突：${res.error || t('Git 拒绝了变更')}。`
              : t`应用冲突：${res.error || t('Git 拒绝了变更')}。`;
            return `${head}${filesNote}${rollback}`;
          } });
          if (mountedRef.current) await load({ keepNotice: true });
          return;
        }
        if (res?.outcome === 'no_changes') {
          setNotice({ tone: 'warn', text: msg('独立工作区无代码差异，未改动源仓库。') });
        } else {
          if (mode === 'merge') setCommitMsg('');
          // With a main agent the line at the bottom of the page already says it.
          if (!owner) setNotice({
            tone: 'ok',
            text: mode === 'merge'
              ? (res?.mergeHead
                ? t`已合并到 ${info.targetBranch || t('源分支')}（HEAD ${String(res.mergeHead).slice(0, 8)}）。`
                : t`已合并到 ${info.targetBranch || t('源分支')}。`)
              : t`已将 ${files.length} 个文件变更应用到源工作区（未提交、未暂存）。`
          });
        }
        await refreshStore();
        if (mountedRef.current) await load({ keepNotice: true });
      } catch (err) {
        if (!mountedRef.current) return;
        if (err?.transport || ['outcome-unknown', 'timeout'].includes(err?.code) || /timed? ?out|超时|断开/i.test(err?.message)) {
          setNotice({ tone: 'warn', text: msg('操作结果待确认，请核对最新改动和落地状态。') });
          await load({ keepNotice: true });
          return;
        }
        if (mode === 'cleanup' && ['worktree-ignored-files', 'worktree-unmerged-changes', 'snapshot-hash-mismatch'].includes(err?.code)) {
          setNotice({ tone: 'warn', text: msg('清理摘要已变化。请查看最新的改动和忽略文件后重新确认。') });
          await load({ keepNotice: true });
          return;
        }
        if (info.readonlyReview) {
          setNotice({ tone: 'err', text: msg('临时副本清理失败，请刷新并重新检查改动。') });
          return;
        }
        setNotice({
          tone: 'err',
          get text() {
            const detail = err?.message || err;
            return mode === 'merge' ? t`合并失败：${detail}` : mode === 'apply' ? t`应用失败：${detail}` : t`清理失败：${detail}`;
          }
        });
      } finally {
        if (mountedRef.current) setBusy('');
      }
    };

    const scrollToFile = filePath => {
      const box = diffBoxRef.current;
      if (!box || typeof box.querySelectorAll !== 'function') return false;
      const target = [...box.querySelectorAll('[data-diff-file]')].find(el => el.dataset?.diffFile === filePath);
      if (!target) return false;
      target.scrollIntoView?.({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
      return true;
    };

    // Scroll once the expanded / freshly paged-in target section has been committed
    R.useEffect(() => {
      const filePath = pendingJumpRef.current;
      if (!filePath) return;
      pendingJumpRef.current = '';
      scrollToFile(filePath);
    }, [jumpTick]);

    /**
     * Jump to a changed file. Files beyond the loaded diff pages are paged in first (bounded), a
     * collapsed target is expanded, and a file absent from the textual diff gets an explicit notice
     * instead of a silent no-op.
     */
    const jumpToFile = async filePath => {
      if (!filePath || busy) return;
      if (!diffTextHasFile(diffTextRef.current, filePath)) {
        if (nextOffsetRef.current == null) {
          setNotice({ tone: 'warn', text: msg`「${filePath}」没有可展示的文本改动（可能是二进制、仅权限或重命名变更）。` });
          return;
        }
        setBusy('jump');
        setNotice({ tone: 'muted', text: t`正在加载「${filePath}」所在的改动分页…` });
        let found = false;
        try {
          for (let page = 0; page < JUMP_MAX_PAGES && nextOffsetRef.current != null; page++) {
            const res = await fetchNextPage();
            if (!res.ok) break;
            if (diffTextHasFile(diffTextRef.current, filePath)) {
              found = true;
              break;
            }
          }
        } catch (err) {
          if (mountedRef.current) setNotice({ tone: 'err', text: msg`加载改动分页失败：${err?.message || err}` });
          return;
        } finally {
          if (mountedRef.current) setBusy('');
        }
        if (!mountedRef.current) return;
        if (!found) {
          setNotice({
            tone: 'warn',
            text: nextOffsetRef.current == null
              ? msg`「${filePath}」没有可展示的文本改动（可能是二进制、仅权限或重命名变更）。`
              : msg`已连续加载 ${JUMP_MAX_PAGES} 页仍未到达「${filePath}」，请继续「加载更多改动」。`
          });
          return;
        }
        setNotice(null);
      }
      const groupKey = `${filePath}#0`;
      setCollapsed(prev => (prev[groupKey] === false ? prev : { ...prev, [groupKey]: false }));
      pendingJumpRef.current = filePath;
      setJumpTick(n => n + 1);
    };

    const wt = info?.worktree || {};
    const files = Array.isArray(info?.files) ? info.files : [];
    const ignoredFiles = Array.isArray(info?.ignoredFiles) ? info.ignoredFiles : [];
    const ignoredFileCount = info?.ignoredFileCount ?? ignoredFiles.length;
    const overlapping = Array.isArray(info?.overlappingDirtyFiles) ? info.overlappingDirtyFiles : [];
    const wtStatus = info?.cleaned ? 'cleaned' : (wt.status || 'active');
    const hasChanges = files.length > 0;
    const alreadyAppliedExact = ['applied', 'merged'].includes(wt.status) && wt.snapshot_hash === info?.snapshotHash;
    const blockedByOverlap = overlapping.length > 0;
    const targetDirty = Number(info?.targetDirtyCount || 0);
    const applyDirty = Number(info?.targetApplyDirtyCount ?? targetDirty);
    const review = info?.readonlyReview;
    const extraChanges = review && (!review.targetInitialSnapshotHash || review.targetInitialSnapshotHash !== info.snapshotHash
      || ignoredFileCount > 0 || info.hasStagedChanges || info.hasUniqueStagedChanges);
    const canApply = !store.hostScoped || store.supportsMethod?.('worktree.apply');
    const canCleanup = !store.hostScoped || store.supportsMethod?.('worktree.cleanup');
    const canCleanupMissing = !store.hostScoped || store.supportsMethod?.('worktree.cleanupMissing');
    const incomplete = store.hostScoped && info && (!info.snapshotHash || !info.cleanupHash);
    const canLand = Boolean(canApply && !review && info && !info.cleaned && hasChanges && !alreadyAppliedExact);
    const needsForce = (!alreadyAppliedExact && (hasChanges || info?.hasStagedChanges))
      || Boolean(info?.hasUniqueStagedChanges) || ignoredFileCount > 0;
    const isSnapshotBase = (wt.base_mode || wt.baseMode || info?.baseMode || info?.base_mode) === 'snapshot';
    const missingTarget = store.hostScoped && (!info?.snapshotHash || !info.targetHead || !info.targetRef);
    const commonReason = missingTarget ? t('缺少快照或目标分支信息，请刷新改动后复核')
      : busy ? t('正在处理，请稍候')
      : info?.activeRunInSession ? t('本会话仍在运行中，请等待本轮结束后再操作')
      : info?.hasConcurrentSourceWriter ? t('源仓库存在并发写任务，请等待其完成后再操作') : '';
    const applyReason = commonReason || (blockedByOverlap ? t`有 ${overlapping.length} 个文件与未提交改动重叠，请先处理后再应用`
      : applyDirty > 0 && !allowDirty ? t('源仓有额外未提交改动，请先勾选上方确认项') : '');
    const mergeReason = commonReason || (isSnapshotBase ? t('基于快照创建的工作区无法直接合并，请改用「应用到工作区」')
      : targetDirty > 0 ? t('源仓库有未提交改动，请先提交或搁置改动再合并') : '');
    const preflight = info?.mergePreflight;
    const preflightConflicts = preflight?.checked && preflight.clean === false
      ? (Array.isArray(preflight.conflictFiles) ? preflight.conflictFiles : Array.isArray(preflight.files) ? preflight.files : [])
      : null;
    const owned = !review && owner && ownedWorktreeState({ owner, status: wtStatus, landing: info?.landing, files: files.length,
      current: info?.cleaned || alreadyAppliedExact, running: Boolean(info?.activeRunInSession), conflict: Boolean(preflightConflicts), overlap: blockedByOverlap && canLand });
    const stMeta = review && !info.cleaned
      ? { label: extraChanges ? t('有额外改动') : info.activeRunInSession ? t('复核中') : t('复核完成'), tone: extraChanges ? 'warn' : 'ok' }
      : owned || wtStatusMeta()[wtStatus] || { label: wtStatus, tone: 'muted' };
    const conflictPaths = owned?.kind === 'conflict' ? new Set(preflightConflicts.map(f => (typeof f === 'string' ? f : f?.path || '')).filter(Boolean)) : null;
    const targetName = info?.targetBranch || t('主分支');
    const rows = R.useMemo(() => parseUnifiedDiff(diffText), [diffText]);
    const groups = R.useMemo(() => groupDiffFiles(rows), [rows]);
    const wordDiff = R.useMemo(() => buildWordDiffMap(rows), [rows]);
    // Per-file +N / -M counts derived from the loaded diff (covers the currently loaded pages only)
    const fileStats = R.useMemo(() => {
      const map = new Map();
      for (const g of groups) {
        if (!g.file) continue;
        const prev = map.get(g.file);
        map.set(g.file, prev ? { add: prev.add + g.add, del: prev.del + g.del } : { add: g.add, del: g.del });
      }
      return map;
    }, [groups]);

    const renderStat = st => st && (st.add > 0 || st.del > 0) && h('span', { className: 'asub-file-stat' },
      st.add > 0 && h('span', { className: 'asub-file-stat-add' }, `+${st.add}`),
      st.del > 0 && h('span', { className: 'asub-file-stat-del' }, `−${st.del}`)
    );

    const isCollapsed = g => collapsed[g.key] ?? (g.lines > FILE_AUTO_COLLAPSE_LINES);
    const setGroupCollapsed = (g, value) => setCollapsed(prev => ({ ...prev, [g.key]: value }));
    const allExpanded = groups.length > 0 && groups.every(g => !isCollapsed(g));
    const toggleAllGroups = () => {
      const nextClosed = allExpanded;
      setCollapsed(prev => {
        const next = { ...prev };
        for (const g of groups) next[g.key] = nextClosed;
        return next;
      });
    };

    const quoteRow = (rowIndex, filePath, e) => {
      const row = rows[rowIndex];
      if (!row || typeof onQuoteLine !== 'function') return;
      e?.preventDefault?.();
      e?.stopPropagation?.();
      const side = row.kind === 'del' ? 'old' : 'new';
      const line = side === 'old' ? row.oldNo : row.newNo;
      onQuoteLine({ path: filePath, line, side, text: String(row.text || '') });
    };

    const verification = verificationNotice(info?.verification);
    const confirmCopy = (() => {
      if (!confirm) return null;
      if (owner && confirm.mode === 'apply') {
        return {
          title: t('应用到你的文件夹？'),
          body: applyDirty > 0
            ? t`${files.length} 个文件会变成还没提交的改动。文件夹里另外 ${applyDirty} 个没提交的文件不会动。放不进去的话什么都不改。`
            : t`${files.length} 个文件会变成还没提交的改动。放不进去的话什么都不改。`,
          label: t('应用'),
          danger: false
        };
      }
      if (owner && confirm.mode === 'merge') {
        return { title: t`合并到 ${targetName}？`, body: t('会生成一个提交。有冲突的话什么都不改。'), label: t('合并'), danger: false };
      }
      if (confirm.mode === 'apply') {
        return {
          title: t('确认将这些改动应用到源工作区？'),
          body: t`将把快照 ${info?.snapshotHash || ''}（${files.length} 个文件）以未提交改动的形式应用到 ${info?.targetBranch || t('源分支')}（不修改暂存区、不创建提交）。补丁不兼容时会直接返回冲突并保持源仓库原样。`,
          label: t('确认应用'),
          danger: false
        };
      }
      if (confirm.mode === 'merge') {
        return {
          title: t('确认封存提交并合并到源仓库当前分支？'),
          body: t`将把已审阅的改动保存为提交并合并到 ${info?.targetBranch || t('源分支')}。发生冲突时自动 git merge --abort 还原源仓库并保留独立工作区。`,
          label: t('确认合并'),
          danger: false
        };
      }
      if (confirm.mode === 'missing') {
        return {
          title: t('确认清理已缺失的独立工作区记录？'),
          body: t('独立工作区目录已不存在。清理将移除该独立工作区的失效元数据记录与临时分支并归档该会话（不会影响其他独立工作区；若目录在确认期间重新出现将自动拒绝）。'),
          label: t('确认清理并归档'),
          danger: true
        };
      }
      const reviewed = confirm.cleanupReview || info;
      const force = Boolean(confirm.force);
      if (review) return {
        title: t('确认清理只读复核用的临时副本？'),
        body: extraChanges ? t('发现额外改动或忽略文件，清理后将永久删除。请先核对并另存需要的文件。')
          : t('将删除临时副本并归档复核会话，原工作区保持不变。'),
        label: t('确认清理'), danger: true, force: true
      };
      const pendingNote = hasChanges && !alreadyAppliedExact ? t`仍有 ${files.length} 个未应用/未合并的文件改动将被丢弃。` : '';
      const stagedNote = reviewed?.hasUniqueStagedChanges ? t('暂存区中独有的改动也将被丢弃。') : '';
      const reviewedIgnored = reviewed?.ignoredFiles || [];
      const reviewedIgnoredCount = reviewed?.ignoredFileCount ?? reviewedIgnored.length;
      const ignoredNote = reviewedIgnoredCount > 0
        ? t`另有 ${reviewedIgnoredCount} 个被 .gitignore 忽略的本地文件（${reviewedIgnored.slice(0, 4).join(', ')}${reviewedIgnoredCount > 4 ? '…' : ''}）将被永久删除。`
        : '';
      if (owner) {
        return {
          title: hasChanges && !alreadyAppliedExact ? t('丢弃这些改动？') : t('清理临时文件夹？'),
          body: `${t('会删掉子代理用的临时文件夹，并归档这个会话，对话还能看。')}${pendingNote ? t`${files.length} 个文件的改动会丢掉，不能恢复。` : ''}${stagedNote}${ignoredNote}`,
          label: pendingNote ? t('丢弃') : t('清理'),
          danger: true,
          force
        };
      }
      return {
        title: force ? t('确认强制清理独立工作区并归档会话？') : t('确认清理独立工作区并归档会话？'),
        body: `${t`将删除独立工作区目录与临时分支 ${wt.branch_name || ''}，并把该会话标记为已归档（对话记录仍保留）。`}${pendingNote}${stagedNote}${ignoredNote}`,
        label: force ? t('确认删除并清理') : t('确认清理并归档'),
        danger: true,
        force
      };
    })();

    const renderLine = (rowIndex, filePath) => {
      const row = rows[rowIndex];
      const text = row.text || '';
      const marked = row.kind === 'add' || row.kind === 'del' || row.kind === 'ctx';
      const quotable = marked && typeof onQuoteLine === 'function';
      const lineNo = row.kind === 'del' ? row.oldNo : row.newNo;
      return h('div', { key: rowIndex, className: 'asub-diff-line', 'data-kind': row.kind },
        h('span', { className: 'asub-diff-ln', 'aria-hidden': true }, row.oldNo != null ? String(row.oldNo) : ''),
        h('span', { className: 'asub-diff-ln' },
          h('span', { 'aria-hidden': true }, row.newNo != null ? String(row.newNo) : ''),
          quotable && h('button', {
            type: 'button',
            className: 'asub-diff-quote',
            tabIndex: -1,
            'data-quote-row': rowIndex,
            title: t`引用 ${filePath || 'diff'}:L${lineNo} 到追问`,
            'aria-label': t`引用第 ${lineNo} 行到追问`,
            onMouseDown: e => e.preventDefault(),
            onClick: e => quoteRow(rowIndex, filePath, e)
          }, '+')
        ),
        marked
          ? h('span', { className: 'asub-diff-code' },
              h('span', { className: 'asub-diff-mark' }, text.slice(0, 1) || ' '),
              ...renderCodeText(text.slice(1), wordDiff.get(rowIndex), row.kind === 'del' ? 'asub-diff-word-del' : 'asub-diff-word-add')
            )
          : h('span', { className: 'asub-diff-code' }, text || ' ')
      );
    };

    const renderFile = g => {
      const closed = isCollapsed(g);
      return h('section', {
        key: g.key,
        className: 'asub-diff-file',
        'data-diff-file': g.file || undefined,
        'data-collapsed': closed ? 'true' : undefined,
        style: { '--asub-gw': gutterWidth(g.maxLineNo) }
      },
        h('button', {
          type: 'button',
          className: 'asub-diff-file-head',
          'aria-expanded': !closed,
          title: g.headerText || g.file,
          onClick: () => setGroupCollapsed(g, !closed)
        },
          h(UI.Icon, { name: 'chevron_right', size: 13, className: 'asub-diff-file-chev' }),
          h(UI.Icon, { name: 'description', size: 13 }),
          h('span', { className: 'asub-diff-file-name' }, g.file || g.headerText || 'Diff'),
          renderStat(g),
          h('span', { className: 'asub-diff-file-lines' }, t`${g.lines} 行`)
        ),
        closed
          ? h('div', { className: 'asub-diff-collapsed' },
              h('button', {
                type: 'button',
                className: 'asub-diff-expand',
                'data-testid': 'agysub-wt-expand-file',
                onClick: () => setGroupCollapsed(g, false)
              }, t`展开 ${g.lines} 行`)
            )
          : h('div', { className: 'asub-diff-file-body' }, ...g.rowIdx.map(i => renderLine(i, g.file)))
      );
    };

    const renderDiff = () => {
      if (loading && !info) {
        return h('div', { className: 'asub-wtv-empty' },
          h(UI.Icon, { name: 'progress_activity', size: 18, className: 'asub-spin' }),
          t('正在读取改动…')
        );
      }
      if (info?.cleaned && rows.length === 0) {
        return h('div', { className: 'asub-wtv-empty' },
          h(UI.Icon, { name: 'check_circle', size: 18 }),
          info.landing?.commit ? t('仓库里已经找不到这次合并的提交，看不了改动。') : t('该会话的独立工作区已清理，分支与临时目录均已移除。')
        );
      }
      if (!info) return null;
      if (rows.length === 0) {
        return h('div', { className: 'asub-wtv-empty' },
          h(UI.Icon, { name: 'check_circle', size: 18 }),
          t('当前独立工作区相对基线没有任何代码改动。')
        );
      }
      return h('div', { ref: diffBoxRef, className: 'asub-diff-box', 'data-testid': 'agysub-wt-diff' },
        ...groups.map(renderFile),
        nextOffset != null && h('div', { className: 'asub-diff-more' },
          h('span', null, t`已展示 ${diffText.length} / ${info.totalChars || diffText.length} 字符`),
          h(UI.Button, { variant: 'ghost', size: 'sm', disabled: Boolean(busy), onClick: () => { void loadMore(); } },
            busy === 'more' || busy === 'jump' ? t('加载中…') : t('加载更多改动'))
        )
      );
    };

    const renderOwnedFoot = () => {
      const { kind } = owned;
      const done = kind === 'merged' || kind === 'applied';
      const say = kind === 'conflict' ? t('合并不进去，文件都没有动。')
        : done ? `${landingSentence(info.landing, owner) || t`${stMeta.label}。`}${info.cleaned ? t('临时文件夹已清理。') : ''}`
        : kind === 'cleaned' ? t('临时文件夹已清理。')
        : kind === 'empty' ? t('这次没有改文件，不用合并。')
        : kind === 'overlap' ? t`有 ${overlapping.length} 个文件你也改了，还没提交：${overlapping.slice(0, 3).map(f => (typeof f === 'string' ? f : f?.path)).join(t('、'))}${overlapping.length > 3 ? t(' 等') : ''}。先提交或收起来，${owner} 才能合并。`
        : kind === 'running' ? t`改完后 ${owner} 会检查并合并，你不用操作。`
        : t`${owner} 检查后会合并，你不用操作。`;
      const sessionRef = title ? t`${sessionId}（${title}）` : sessionId;
      const sentence = conflictPaths?.size
        ? t`请处理一下这次合并冲突：子代理会话 ${sessionRef} 的改动合并不进 ${targetName}，冲突的文件是 ${[...conflictPaths].join(t('、'))}。请看过两边的改动再合并，拿不准的地方先问我。`
        : t`请处理一下这次合并冲突：子代理会话 ${sessionRef} 的改动合并不进 ${targetName}，请看过两边的改动再合并，拿不准的地方先问我。`;
      const busyElsewhere = info.activeRunInSession ? t('子代理还在改') : info.hasConcurrentSourceWriter ? t('有别的任务正在改这个文件夹') : '';
      const items = !info.cleaned && (canApply || canCleanup) ? [
        canLand && { id: 'apply', label: t('应用到我的文件夹'), note: t('不提交'), mode: { mode: 'apply' },
          why: (missingTarget && commonReason) || busyElsewhere || (blockedByOverlap && t`有 ${overlapping.length} 个文件你也改了，还没提交`) },
        canLand && { id: 'merge', label: t`合并到 ${targetName}`, note: t('生成一个提交'), mode: { mode: 'merge' },
          why: (missingTarget && commonReason) || busyElsewhere || (isSnapshotBase && t('开始时你有没提交的改动，只能用上面那项')) || (targetDirty > 0 && t('你的文件夹里有没提交的改动，要先提交')) },
        canCleanup && { id: 'cleanup', label: canLand ? t('丢弃这些改动') : t('清理临时文件夹'), note: canLand ? t('不能恢复') : t('会话会归档'), danger: canLand,
          mode: { mode: 'cleanup', force: needsForce, cleanupReview: info }, why: incomplete ? t('请刷新改动再复核') : info.activeRunInSession && t('子代理还在改') }
      ].filter(Boolean) : [];
      return h(R.Fragment, null,
        h('div', { className: 'asub-wtv-say', 'data-testid': 'agysub-wt-say' }, say),
        (kind === 'conflict' || items.length > 0) && h('div', { className: 'asub-wtv-actions' },
          kind === 'conflict' && onCopy && h(UI.Button, {
            variant: 'secondary', size: 'sm', 'data-testid': 'agysub-wt-copy', title: sentence, onClick: () => { void onCopy(sentence); }
          }, copied ? t('已复制') : t`复制一句话给 ${owner}`),
          items.length > 0 && h('button', {
            type: 'button', className: 'asub-wtv-manual', 'data-testid': 'agysub-wt-manual', 'aria-expanded': manual, onClick: () => setManual(v => !v)
          }, t('手动处理'), h(UI.Icon, { name: 'expand_more', size: 14 }))
        ),
        manual && items.length > 0 && h('div', { className: 'asub-wtv-items' },
          canLand && h('div', { className: 'asub-wtv-hint' }, t`${owner} 的对话已经结束，或你想自己决定时才需要。`),
          items.map(item => h('button', {
            key: item.id, type: 'button', className: 'asub-wtv-item', 'data-testid': `agysub-wt-${item.id}`,
            'data-danger': item.danger ? 'true' : undefined, disabled: Boolean(busy || item.why), onClick: () => setConfirm(item.mode)
          }, h('span', null, busy === item.id ? t.in('清理状态', '处理中…') : item.label), h('small', null, item.why || item.note)))
        )
      );
    };

    return h('div', {
      ref: rootRef,
      className: 'asub-wtv',
      'data-testid': 'agysub-wt-view',
      tabIndex: -1,
      onKeyDown: onRootKeyDown
    },
      // Top bar: ← 返回对话流 + title + status pills + refresh
      h('div', { className: 'asub-wtv-bar' },
        onBack && h(UI.Button, {
          variant: 'ghost',
          size: 'sm',
          'data-testid': 'agysub-wt-back',
          title: t('返回子代理对话流（Esc）'),
          onClick: onBack
        }, h(UI.Icon, { name: 'arrow_back', size: 14 }), t('返回对话流')),
        h('span', { className: 'asub-wtv-sep', 'aria-hidden': true }),
        h('span', { className: 'asub-wtv-title', title: wt.branch_name || '' },
          h(UI.Icon, { name: 'account_tree', size: 13 }),
          review ? t('只读复核') : owner ? t('改动') : wt.branch_name || t('独立工作区审阅')
        ),
        info && h('span', { className: 'asub-pill', 'data-tone': stMeta.tone, 'data-testid': 'agysub-wt-state' }, renderStatusMark(h, { status: stMeta.tone === 'running' ? 'running' : undefined, tone: stMeta.tone }, { decorative: true }), stMeta.label),
        h('span', { style: { flex: 1 } }),
        h(UI.Button, {
          variant: 'ghost',
          size: 'icon',
          title: t('刷新快照'),
          'aria-label': t('刷新快照'),
          disabled: loading || Boolean(busy),
          onClick: () => { void load(); }
        }, h(UI.Icon, { name: 'refresh', size: 14, className: loading ? 'asub-spin' : '' }))
      ),

      h('div', { className: 'asub-wtv-scroll' },
        h('div', { className: 'asub-wtv-col' },
          loadError && h('div', { className: 'asub-alert', 'data-tone': 'err', role: 'alert' },
            renderStatusMark(h, 'err', { decorative: true }),
            h('span', null, loadError.code === 'worktree-missing'
              ? (!canCleanupMissing ? t('独立工作区目录已缺失。请到网页工作台清理残留记录。') : t('独立工作区目录已缺失。可直接清理残留记录并归档会话。'))
              : t('读取独立工作区状态失败，请刷新后重试。'))
          ),

          info && !info.cleaned && !owner && !review && h('div', { className: 'asub-wtv-meta' },
            h('span', { className: 'asub-pill' }, t`${files.length} 个文件变更`),
            info.snapshotHash && h('span', { className: 'asub-pill', title: t('改动校验值') }, t`快照 ${info.snapshotHash}`),
            h('span', { className: 'asub-pill', title: info.targetRef || '' }, t`目标 ${info.targetBranch || 'HEAD'} @ ${String(info.targetHead || '').slice(0, 8)}`),
            info.headDrifted && h('span', { className: 'asub-pill', 'data-tone': 'warn' }, t`基线已漂移 (base ${String(info.baseSha || '').slice(0, 8)})`),
            info.hasConcurrentSourceWriter && h('span', { className: 'asub-pill', 'data-tone': 'err' }, t('源仓存在并发写任务')),
            blockedByOverlap
              ? h('span', { className: 'asub-pill', 'data-tone': 'err', title: overlapping.slice(0, 8).join('\n') }, t`与源仓 ${overlapping.length} 个未提交文件重叠`)
              : applyDirty > 0 && h('span', { className: 'asub-pill', 'data-tone': 'warn' }, t`源仓含 ${applyDirty} 个额外未提交改动`),
            info.activeRunInSession && h('span', { className: 'asub-pill', 'data-tone': 'running' }, t('本会话运行中'))
          ),

          verification.text && h('div', { className: verification.risk ? 'asub-verify-note' : 'asub-setting-helper' }, verification.text),
          (!owner || review) && ignoredFileCount > 0 && h('div', { className: 'asub-alert asub-wtv-notice', 'data-tone': 'warn', 'data-testid': 'agysub-wt-ignored' },
            renderStatusMark(h, 'warn', { decorative: true }),
            h('div', { className: 'asub-wtv-notice-body' },
              h('strong', null, t`安全提示：独立工作区内含 ${ignoredFileCount} 个被 .gitignore 忽略的本地文件`),
              ignoredFiles.length > 0 && h('div', { className: 'asub-wtv-ignored-list' }, ignoredFiles.slice(0, 12).join('  ·  '), ignoredFileCount > 12 || info?.ignoredFilesTruncated ? ' …' : ''),
              h('div', null, t('清理独立工作区会永久删除这些文件，请先另存需要保留的内容。'))
            )
          ),

          !review && !owner && preflightConflicts && h('div', { className: 'asub-alert asub-wtv-notice', 'data-tone': 'warn', 'data-testid': 'agysub-wt-merge-preflight' },
            renderStatusMark(h, 'warn', { decorative: true }),
            h('div', { className: 'asub-wtv-notice-body' },
              h('strong', null, t('合并预检发现潜在冲突')),
              preflightConflicts.length > 0 && h('div', { className: 'asub-wtv-ignored-list' },
                preflightConflicts.slice(0, 6).map(f => (typeof f === 'string' ? f : f?.path || '')).filter(Boolean).join('  ·  '),
                preflightConflicts.length > 6 ? `  +${preflightConflicts.length - 6}` : ''
              ),
              h('div', null, t('直接「封存并合并」可能触发冲突回滚，建议先审阅冲突文件或改用「应用到工作区」。'))
            )
          ),

          files.length > 0 && h('div', { className: 'asub-file-chips' },
            ...files.map((f, i) => {
              const code = String(f.status || 'M')[0];
              return h('button', {
                key: `${f.path}-${i}`,
                type: 'button',
                className: 'asub-file-chip',
                'data-testid': 'agysub-wt-file-chip',
                'data-conflict': conflictPaths?.has(f.path) ? 'true' : undefined,
                disabled: busy === 'jump' || undefined,
                title: f.oldPath ? `${f.oldPath} → ${f.path}` : t`跳转到 ${f.path}`,
                onClick: () => { void jumpToFile(f.path); }
              },
                h('span', { className: 'asub-file-chip-st', 'data-tone': FILE_STATUS_TONE[code] || 'mod' }, code),
                h('span', { className: 'asub-file-chip-path' }, f.oldPath ? `${f.oldPath} → ${f.path}` : f.path),
                conflictPaths?.has(f.path) ? h('span', { className: 'asub-file-chip-conflict' }, t('冲突')) : renderStat(fileStats.get(f.path))
              );
            }),
            groups.length > 1 && h('button', {
              type: 'button',
              className: 'asub-file-chip asub-file-chip-toggle',
              'data-testid': 'agysub-wt-toggle-all',
              title: allExpanded ? t('折叠所有文件改动') : t('展开所有文件改动'),
              onClick: toggleAllGroups
            }, allExpanded ? t('全部折叠') : t('全部展开'))
          ),

          renderDiff()
        )
      ),

      // Bottom action bar (inline status + confirm card + guarded actions)
      (info || loadError?.code === 'worktree-missing' || notice) && h('div', { className: 'asub-wtv-foot' },
        notice && h('div', { className: 'asub-alert', 'data-tone': notice.tone, role: notice.tone === 'err' ? 'alert' : 'status', style: { whiteSpace: 'pre-wrap' } }, renderStatusMark(h, notice.tone || 'muted', { decorative: true }), h('span', null, t.render(notice.text))),

        confirmCopy && h('div', { className: 'asub-wtv-confirm', 'data-danger': confirmCopy.danger ? 'true' : undefined, 'data-testid': 'agysub-wt-confirm' },
          h('strong', null, confirmCopy.title),
          h('div', { className: 'asub-wtv-confirm-body' }, confirmCopy.body),
          verification.risk && ['apply', 'merge'].includes(confirm.mode) &&
            h('div', { className: 'asub-verify-note' }, verification.risk),
          h('div', { className: 'asub-wtv-actions' },
            h(UI.Button, { variant: 'ghost', size: 'sm', disabled: Boolean(busy), onClick: () => setConfirm(null) }, t('取消')),
            h(UI.Button, {
              variant: confirmCopy.danger ? 'secondary' : 'primary',
              size: 'sm',
              className: confirmCopy.danger ? 'asub-btn-danger' : '',
              disabled: Boolean(busy),
              onClick: () => { void runAction(confirm.mode, { force: confirmCopy.force, cleanupReview: confirm.cleanupReview }); }
            }, confirmCopy.label)
          )
        ),

        canCleanupMissing && !confirmCopy && loadError?.code === 'worktree-missing' && h('div', { className: 'asub-wtv-actions' },
          h(UI.Button, { variant: 'secondary', size: 'sm', disabled: Boolean(busy), onClick: () => setConfirm({ mode: 'missing' }) },
            busy === 'cleanup' ? t('清理中…') : t('清理残留记录并归档'))
        ),

        review && !info.cleaned && !confirmCopy && h('div', { className: 'asub-wtv-actions' },
          h('span', { role: extraChanges ? 'alert' : 'status' }, extraChanges
            ? t('只读复核的临时副本可能有额外改动或忽略文件，清理前请逐项核对并另存。')
            : t('这是只读复核用的临时副本，复核完成后可安全清理，不影响原工作区。')),
          !canCleanup ? t('请到网页工作台清理。') : h(UI.Button, {
            variant: 'secondary', size: 'sm', 'data-testid': 'agysub-wt-cleanup',
            disabled: Boolean(busy || info.activeRunInSession || !info.snapshotHash || !info.cleanupHash),
            onClick: () => setConfirm({ mode: 'cleanup', force: true, cleanupReview: info })
          }, t('清理临时副本'))
        ),
        !review && owner && !confirmCopy && info && renderOwnedFoot(),

        !owner && info?.cleaned && info.landing && h('div', { className: 'asub-wtv-say' }, landingSentence(info.landing, ''), t('临时文件夹已清理。')),

        !review && !owner && (canApply || canCleanup) && !confirmCopy && info && !info.cleaned && h(R.Fragment, null,
          canLand && applyDirty > 0 && !blockedByOverlap && h('label', { className: 'asub-wtv-check' },
            h('input', { type: 'checkbox', checked: allowDirty, onChange: e => setAllowDirty(e.target.checked) }),
            t`允许在含 ${applyDirty} 个额外未提交改动的源工作区应用补丁`
          ),
          canLand && targetDirty === 0 && !isSnapshotBase && h('input', {
            className: 'asub-field asub-wtv-commit',
            value: commitMsg,
            placeholder: t('合并提交说明（可选，默认自动生成）'),
            onChange: e => setCommitMsg(e.target.value)
          }),
          h('div', { className: 'asub-wtv-actions' },
            canLand && h(UI.Button, {
              variant: 'primary',
              size: 'sm',
              'data-testid': 'agysub-wt-apply',
              disabled: Boolean(applyReason),
              title: blockedByOverlap && !commonReason
                ? t`${applyReason}（${overlapping.slice(0, 3).join(', ')}）`
                : applyReason || t('以未提交改动形式应用到源工作区'),
              onClick: () => setConfirm({ mode: 'apply' })
            }, busy === 'apply' ? t('应用中…') : t('应用到工作区')),
            canLand && h(UI.Button, {
              variant: 'secondary',
              size: 'sm',
              'data-testid': 'agysub-wt-merge',
              disabled: Boolean(mergeReason),
              title: mergeReason || t('封存提交并合并到源分支'),
              onClick: () => setConfirm({ mode: 'merge' })
            }, busy === 'merge' ? t('合并中…') : t('封存并合并')),
            h('span', { style: { flex: 1 } }),
            h(UI.Button, {
              variant: 'ghost',
              size: 'sm',
              className: needsForce ? 'asub-btn-danger' : '',
              'data-testid': 'agysub-wt-cleanup',
              disabled: !canCleanup || Boolean(incomplete || busy || info.activeRunInSession),
              title: needsForce ? t('清理将丢弃未落地的改动 / 忽略文件') : t('删除独立工作区目录与临时分支并归档会话'),
              onClick: () => setConfirm({ mode: 'cleanup', force: needsForce, cleanupReview: info })
            }, busy === 'cleanup' ? t('清理中…') : t('清理独立工作区'))
          ),
          canLand && (applyReason || mergeReason) && h('small', {
            className: 'asub-wtv-say', role: 'status', 'data-testid': 'agysub-wt-disabled-reason'
          }, applyReason && mergeReason && applyReason !== mergeReason
            ? t`应用：${applyReason}。合并：${mergeReason}` : applyReason || mergeReason)
        )
      )
    );
  }

  return { WorktreeInspector };
}
