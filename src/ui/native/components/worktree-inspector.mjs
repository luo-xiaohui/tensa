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

const WT_STATUS_META = {
  active: { label: '待审阅', tone: 'warn' },
  applied: { label: '已应用到源工作区', tone: 'ok' },
  merged: { label: '已合并到源分支', tone: 'ok' },
  cleaned: { label: '已清理', tone: 'muted' }
};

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
  const visible = tokens => tokens.reduce((sum, t) => sum + (/\S/.test(t) ? t.length : 0), 0);
  const shared = ta.reduce((sum, t, i) => sum + (!changedA[i] && /\S/.test(t) ? t.length : 0), 0);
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

  function WorktreeInspector({ sessionId, onBack, onCleaned, onQuoteLine }) {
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
        setLoadError({ code: err?.code || '', message: err?.message || '读取 Worktree Diff 失败' });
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
        setNotice({ tone: 'warn', text: '快照已在审阅期间变化，已自动刷新为最新快照。' });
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
        if (mountedRef.current) setNotice({ tone: 'err', text: `加载更多 Diff 失败：${err?.message || err}` });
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
          onCleaned?.('已清理残留 Worktree 记录并归档该会话。');
        } catch (err) {
          if (mountedRef.current) setNotice({ tone: 'err', text: `清理失败：${err?.message || err}` });
        } finally {
          if (mountedRef.current) setBusy('');
        }
        return;
      }
      if (!info) return;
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
          onCleaned?.('Worktree 已安全清理，会话已归档（可在会话列表「显示已归档」中找回）。');
          return;
        }
        const res = await store.request('worktree.apply', {
          sessionId,
          mode,
          expectedSnapshotHash: info.snapshotHash || '',
          expectedTargetHead: info.targetHead || '',
          expectedTargetRef: info.targetRef || '',
          ...(mode === 'apply' ? { allowDirtyNonOverlapping: Boolean(allowDirty) } : {}),
          ...(mode === 'merge' && commitMsg.trim() ? { commitMessage: commitMsg.trim() } : {})
        });
        if (!mountedRef.current) return;
        if (res?.ok === false && (res.outcome === 'conflict' || res.conflict === true)) {
          const paths = res.conflictFiles?.length ? res.conflictFiles : (res.files || []).map(f => f.path || f);
          const filesNote = paths.length ? `\n涉及文件：${paths.join('、')}` : '';
          const rollback = res.abortFailed
            ? `\n自动回滚失败：${res.abortError || 'git merge --abort 执行失败'}。请检查源仓库。`
            : res.abortAttempted ? '\n已自动回滚源仓库。' : '';
          setNotice({
            tone: 'err',
            text: `${mode === 'merge' ? '合并' : '应用'}冲突：${res.error || 'Git 拒绝了变更'}。${filesNote}${rollback}`
          });
          if (mountedRef.current) await load({ keepNotice: true });
          return;
        }
        if (res?.outcome === 'no_changes') {
          setNotice({ tone: 'warn', text: 'Worktree 无代码差异，未改动源仓库。' });
        } else {
          if (mode === 'merge') setCommitMsg('');
          setNotice({
            tone: 'ok',
            text: mode === 'merge'
              ? `已合并到 ${info.targetBranch || '源分支'}${res?.mergeHead ? `（HEAD ${String(res.mergeHead).slice(0, 8)}）` : ''}。`
              : `已将 ${files.length} 个文件变更应用到源工作区（未提交、未暂存）。`
          });
        }
        await refreshStore();
        if (mountedRef.current) await load({ keepNotice: true });
      } catch (err) {
        if (!mountedRef.current) return;
        if (mode === 'cleanup' && ['worktree-ignored-files', 'worktree-unmerged-changes', 'snapshot-hash-mismatch'].includes(err?.code)) {
          setNotice({ tone: 'warn', text: '清理摘要已变化。请查看最新的改动和忽略文件后重新确认。' });
          await load({ keepNotice: true });
          return;
        }
        const label = mode === 'merge' ? '合并' : mode === 'apply' ? '应用' : '清理';
        setNotice({ tone: 'err', text: `${label}失败：${err?.message || err}` });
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
          setNotice({ tone: 'warn', text: `「${filePath}」没有可展示的文本 Diff（可能是二进制、仅权限或重命名变更）。` });
          return;
        }
        setBusy('jump');
        setNotice({ tone: 'muted', text: `正在加载「${filePath}」所在的 Diff 分页…` });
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
          if (mountedRef.current) setNotice({ tone: 'err', text: `加载 Diff 分页失败：${err?.message || err}` });
          return;
        } finally {
          if (mountedRef.current) setBusy('');
        }
        if (!mountedRef.current) return;
        if (!found) {
          setNotice({
            tone: 'warn',
            text: nextOffsetRef.current == null
              ? `「${filePath}」没有可展示的文本 Diff（可能是二进制、仅权限或重命名变更）。`
              : `已连续加载 ${JUMP_MAX_PAGES} 页仍未到达「${filePath}」，请继续「加载更多 Diff」。`
          });
          return;
        }
        setNotice(null);
      }
      const groupKey = `${filePath}#0`;
      setCollapsed(prev => (prev[groupKey] === false ? prev : { ...prev, [groupKey]: false }));
      pendingJumpRef.current = filePath;
      setJumpTick(t => t + 1);
    };

    const wt = info?.worktree || {};
    const files = Array.isArray(info?.files) ? info.files : [];
    const ignoredFiles = Array.isArray(info?.ignoredFiles) ? info.ignoredFiles : [];
    const ignoredFileCount = info?.ignoredFileCount ?? ignoredFiles.length;
    const overlapping = Array.isArray(info?.overlappingDirtyFiles) ? info.overlappingDirtyFiles : [];
    const wtStatus = info?.cleaned ? 'cleaned' : (wt.status || 'active');
    const stMeta = WT_STATUS_META[wtStatus] || { label: wtStatus, tone: 'muted' };
    const hasChanges = files.length > 0;
    const alreadyAppliedExact = ['applied', 'merged'].includes(wt.status) && wt.snapshot_hash === info?.snapshotHash;
    const blockedByOverlap = overlapping.length > 0;
    const blockedCommon = Boolean(info?.activeRunInSession || info?.hasConcurrentSourceWriter);
    const targetDirty = Number(info?.targetDirtyCount || 0);
    const applyDirty = Number(info?.targetApplyDirtyCount ?? targetDirty);
    const canLand = Boolean(info && !info.cleaned && hasChanges && !alreadyAppliedExact);
    const needsForce = (!alreadyAppliedExact && (hasChanges || info?.hasStagedChanges))
      || Boolean(info?.hasUniqueStagedChanges) || ignoredFileCount > 0;
    const applyDisabled = Boolean(busy) || blockedCommon || blockedByOverlap || (applyDirty > 0 && !allowDirty);
    const isSnapshotBase = (wt.base_mode || wt.baseMode || info?.baseMode || info?.base_mode) === 'snapshot';
    const mergeDisabled = Boolean(busy) || blockedCommon || targetDirty > 0 || isSnapshotBase;
    const preflight = info?.mergePreflight;
    const preflightConflicts = preflight?.checked && preflight.clean === false
      ? (Array.isArray(preflight.conflictFiles) ? preflight.conflictFiles : Array.isArray(preflight.files) ? preflight.files : [])
      : null;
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

    const confirmCopy = (() => {
      if (!confirm) return null;
      if (confirm.mode === 'apply') {
        return {
          title: '确认将密封快照应用到源工作区？',
          body: `将把快照 ${info?.snapshotHash || ''}（${files.length} 个文件）以未提交改动的形式应用到 ${info?.targetBranch || '源分支'}（不修改暂存区、不创建提交）。补丁不兼容时会直接返回冲突并保持源仓库原样。`,
          label: '确认应用',
          danger: false
        };
      }
      if (confirm.mode === 'merge') {
        return {
          title: '确认封存提交并合并到源仓库当前分支？',
          body: `将把密封树 ${info?.snapshotHash || ''} 封存为提交并合并到 ${info?.targetBranch || '源分支'}。发生冲突时自动 git merge --abort 还原源仓库并保留 Worktree。`,
          label: '确认合并',
          danger: false
        };
      }
      if (confirm.mode === 'missing') {
        return {
          title: '确认清理已缺失的 Worktree 记录？',
          body: 'Worktree 目录已不存在。清理将移除该 Worktree 的失效元数据记录与临时分支并归档该会话（不会影响其他 Worktree；若目录在确认期间重新出现将自动拒绝）。',
          label: '确认清理并归档',
          danger: true
        };
      }
      const reviewed = confirm.cleanupReview || info;
      const force = Boolean(confirm.force);
      const pendingNote = hasChanges && !alreadyAppliedExact ? `仍有 ${files.length} 个未应用/未合并的文件改动将被丢弃。` : '';
      const stagedNote = reviewed?.hasUniqueStagedChanges ? '暂存区中独有的改动也将被丢弃。' : '';
      const reviewedIgnored = reviewed?.ignoredFiles || [];
      const reviewedIgnoredCount = reviewed?.ignoredFileCount ?? reviewedIgnored.length;
      const ignoredNote = reviewedIgnoredCount > 0
        ? `另有 ${reviewedIgnoredCount} 个被 .gitignore 忽略的本地文件（${reviewedIgnored.slice(0, 4).join(', ')}${reviewedIgnoredCount > 4 ? '…' : ''}）将被永久删除。`
        : '';
      return {
        title: force ? '确认强制清理 Worktree 并归档会话？' : '确认清理 Worktree 并归档会话？',
        body: `将删除 Worktree 目录与临时分支 ${wt.branch_name || ''}，并把该会话标记为已归档（对话记录仍保留）。${pendingNote}${stagedNote}${ignoredNote}`,
        label: force ? '确认删除并清理' : '确认清理并归档',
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
            title: `引用 ${filePath || 'diff'}:L${lineNo} 到追问`,
            'aria-label': `引用第 ${lineNo} 行到追问`,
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
          h('span', { className: 'asub-diff-file-lines' }, `${g.lines} 行`)
        ),
        closed
          ? h('div', { className: 'asub-diff-collapsed' },
              h('button', {
                type: 'button',
                className: 'asub-diff-expand',
                'data-testid': 'agysub-wt-expand-file',
                onClick: () => setGroupCollapsed(g, false)
              }, `展开 ${g.lines} 行`)
            )
          : h('div', { className: 'asub-diff-file-body' }, ...g.rowIdx.map(i => renderLine(i, g.file)))
      );
    };

    const renderDiff = () => {
      if (loading && !info) {
        return h('div', { className: 'asub-wtv-empty' },
          h(UI.Icon, { name: 'progress_activity', size: 18, className: 'asub-spin' }),
          '正在生成密封 Diff 快照…'
        );
      }
      if (info?.cleaned) {
        return h('div', { className: 'asub-wtv-empty' },
          h(UI.Icon, { name: 'check_circle', size: 18 }),
          '该会话的 Worktree 已清理，分支与临时目录均已移除。'
        );
      }
      if (!info) return null;
      if (rows.length === 0) {
        return h('div', { className: 'asub-wtv-empty' },
          h(UI.Icon, { name: 'check_circle', size: 18 }),
          '当前 Worktree 相对基线没有任何代码改动。'
        );
      }
      return h('div', { ref: diffBoxRef, className: 'asub-diff-box', 'data-testid': 'agysub-wt-diff' },
        ...groups.map(renderFile),
        nextOffset != null && h('div', { className: 'asub-diff-more' },
          h('span', null, `已展示 ${diffText.length} / ${info.totalChars || diffText.length} 字符`),
          h(UI.Button, { variant: 'ghost', size: 'sm', disabled: Boolean(busy), onClick: () => { void loadMore(); } },
            busy === 'more' || busy === 'jump' ? '加载中…' : '加载更多 Diff')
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
          title: '返回子智能体对话流（Esc）',
          onClick: onBack
        }, h(UI.Icon, { name: 'arrow_back', size: 14 }), '返回对话流'),
        h('span', { className: 'asub-wtv-sep', 'aria-hidden': true }),
        h('span', { className: 'asub-wtv-title', title: wt.branch_name || '' },
          h(UI.Icon, { name: 'account_tree', size: 13 }),
          wt.branch_name || 'Worktree 审阅'
        ),
        info && h('span', { className: 'asub-pill', 'data-tone': stMeta.tone }, stMeta.label),
        h('span', { style: { flex: 1 } }),
        h(UI.Button, {
          variant: 'ghost',
          size: 'icon',
          title: '刷新快照',
          'aria-label': '刷新快照',
          disabled: loading || Boolean(busy),
          onClick: () => { void load(); }
        }, h(UI.Icon, { name: 'refresh', size: 14, className: loading ? 'asub-spin' : '' }))
      ),

      h('div', { className: 'asub-wtv-scroll' },
        h('div', { className: 'asub-wtv-col' },
          loadError && h('div', { className: 'asub-alert', 'data-tone': 'err', role: 'alert' },
            loadError.code === 'worktree-missing'
              ? `Worktree 目录已缺失：${loadError.message}。可直接清理残留记录并归档会话。`
              : `读取 Worktree 状态失败：${loadError.message}`
          ),

          info && !info.cleaned && h('div', { className: 'asub-wtv-meta' },
            h('span', { className: 'asub-pill' }, `${files.length} 个文件变更`),
            info.snapshotHash && h('span', { className: 'asub-pill', title: '密封快照哈希' }, `快照 ${info.snapshotHash}`),
            h('span', { className: 'asub-pill', title: info.targetRef || '' }, `目标 ${info.targetBranch || 'HEAD'} @ ${String(info.targetHead || '').slice(0, 8)}`),
            info.headDrifted && h('span', { className: 'asub-pill', 'data-tone': 'warn' }, `基线已漂移 (base ${String(info.baseSha || '').slice(0, 8)})`),
            info.hasConcurrentSourceWriter && h('span', { className: 'asub-pill', 'data-tone': 'err' }, '源仓存在并发写任务'),
            blockedByOverlap
              ? h('span', { className: 'asub-pill', 'data-tone': 'err', title: overlapping.slice(0, 8).join('\n') }, `与源仓 ${overlapping.length} 个未提交文件重叠`)
              : applyDirty > 0 && h('span', { className: 'asub-pill', 'data-tone': 'warn' }, `源仓含 ${applyDirty} 个额外未提交改动`),
            info.activeRunInSession && h('span', { className: 'asub-pill', 'data-tone': 'running' }, '本会话运行中')
          ),

          ignoredFileCount > 0 && h('div', { className: 'asub-alert asub-wtv-notice', 'data-tone': 'warn', 'data-testid': 'agysub-wt-ignored' },
            h(UI.Icon, { name: 'warning', size: 15, className: 'asub-wtv-notice-ico' }),
            h('div', { className: 'asub-wtv-notice-body' },
              h('strong', null, `安全提示：Worktree 内含 ${ignoredFileCount} 个被 .gitignore 忽略的本地文件`),
              ignoredFiles.length > 0 && h('div', { className: 'asub-wtv-ignored-list' }, ignoredFiles.slice(0, 12).join('  ·  '), ignoredFileCount > 12 || info?.ignoredFilesTruncated ? ' …' : ''),
              h('div', null, '这些文件不会出现在 Diff 中，也不会被 Apply / Merge 带回源仓库；清理 Worktree 时会被一并永久删除。')
            )
          ),

          preflightConflicts && h('div', { className: 'asub-alert asub-wtv-notice', 'data-tone': 'warn', 'data-testid': 'agysub-wt-merge-preflight' },
            h(UI.Icon, { name: 'warning', size: 15, className: 'asub-wtv-notice-ico' }),
            h('div', { className: 'asub-wtv-notice-body' },
              h('strong', null, '合并预检发现潜在冲突'),
              preflightConflicts.length > 0 && h('div', { className: 'asub-wtv-ignored-list' },
                preflightConflicts.slice(0, 6).map(f => (typeof f === 'string' ? f : f?.path || '')).filter(Boolean).join('  ·  '),
                preflightConflicts.length > 6 ? `  +${preflightConflicts.length - 6}` : ''
              ),
              h('div', null, '直接「封存并合并」可能触发冲突回滚，建议先审阅冲突文件或改用「应用到工作区」。')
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
                disabled: busy === 'jump' || undefined,
                title: f.oldPath ? `${f.oldPath} → ${f.path}` : `跳转到 ${f.path}`,
                onClick: () => { void jumpToFile(f.path); }
              },
                h('span', { className: 'asub-file-chip-st', 'data-tone': FILE_STATUS_TONE[code] || 'mod' }, code),
                h('span', { className: 'asub-file-chip-path' }, f.oldPath ? `${f.oldPath} → ${f.path}` : f.path),
                renderStat(fileStats.get(f.path))
              );
            }),
            groups.length > 1 && h('button', {
              type: 'button',
              className: 'asub-file-chip asub-file-chip-toggle',
              'data-testid': 'agysub-wt-toggle-all',
              title: allExpanded ? '折叠所有文件 Diff' : '展开所有文件 Diff',
              onClick: toggleAllGroups
            }, allExpanded ? '全部折叠' : '全部展开')
          ),

          renderDiff()
        )
      ),

      // Bottom action bar (inline status + confirm card + guarded actions)
      (info || loadError?.code === 'worktree-missing' || notice) && h('div', { className: 'asub-wtv-foot' },
        notice && h('div', { className: 'asub-alert', 'data-tone': notice.tone, role: notice.tone === 'err' ? 'alert' : 'status', style: { whiteSpace: 'pre-wrap' } }, notice.text),

        confirmCopy && h('div', { className: 'asub-wtv-confirm', 'data-danger': confirmCopy.danger ? 'true' : undefined, 'data-testid': 'agysub-wt-confirm' },
          h('strong', null, confirmCopy.title),
          h('div', { className: 'asub-wtv-confirm-body' }, confirmCopy.body),
          h('div', { className: 'asub-wtv-actions' },
            h(UI.Button, { variant: 'ghost', size: 'sm', disabled: Boolean(busy), onClick: () => setConfirm(null) }, '取消'),
            h(UI.Button, {
              variant: confirmCopy.danger ? 'secondary' : 'primary',
              size: 'sm',
              className: confirmCopy.danger ? 'asub-btn-danger' : '',
              disabled: Boolean(busy),
              onClick: () => { void runAction(confirm.mode, { force: confirmCopy.force, cleanupReview: confirm.cleanupReview }); }
            }, confirmCopy.label)
          )
        ),

        !store.hostScoped && !confirmCopy && loadError?.code === 'worktree-missing' && h('div', { className: 'asub-wtv-actions' },
          h(UI.Button, { variant: 'secondary', size: 'sm', disabled: Boolean(busy), onClick: () => setConfirm({ mode: 'missing' }) },
            busy === 'cleanup' ? '清理中…' : '清理残留记录并归档')
        ),

        !store.hostScoped && !confirmCopy && info && !info.cleaned && h(R.Fragment, null,
          canLand && applyDirty > 0 && !blockedByOverlap && h('label', { className: 'asub-wtv-check' },
            h('input', { type: 'checkbox', checked: allowDirty, onChange: e => setAllowDirty(e.target.checked) }),
            `允许在含 ${applyDirty} 个额外未提交改动的源工作区应用补丁`
          ),
          canLand && targetDirty === 0 && !isSnapshotBase && h('input', {
            className: 'asub-field asub-wtv-commit',
            value: commitMsg,
            placeholder: `合并提交说明（可选，默认 Tensa: sealed worktree snapshot ${info.snapshotHash || ''}）`,
            onChange: e => setCommitMsg(e.target.value)
          }),
          h('div', { className: 'asub-wtv-actions' },
            canLand && h(UI.Button, {
              variant: 'primary',
              size: 'sm',
              'data-testid': 'agysub-wt-apply',
              disabled: applyDisabled,
              title: info?.activeRunInSession
                ? '本会话仍在运行中，请等待本轮结束后再操作'
                : info?.hasConcurrentSourceWriter
                  ? '源仓库存在并发写任务，请等待其完成后再操作'
                  : blockedByOverlap
                    ? `源仓未提交文件与补丁重叠：${overlapping.slice(0, 3).join(', ')}`
                    : applyDirty > 0 && !allowDirty ? '源仓有额外未提交改动，请先勾选上方确认项' : '以未提交改动形式应用到源工作区',
              onClick: () => setConfirm({ mode: 'apply' })
            }, busy === 'apply' ? '应用中…' : '应用到工作区'),
            canLand && h(UI.Button, {
              variant: 'secondary',
              size: 'sm',
              'data-testid': 'agysub-wt-merge',
              disabled: mergeDisabled,
              title: info?.activeRunInSession
                ? '本会话仍在运行中，请等待本轮结束后再操作'
                : info?.hasConcurrentSourceWriter
                  ? '源仓库存在并发写任务，请等待其完成后再操作'
                  : isSnapshotBase
                    ? '当前 Worktree 基于快照创建，不支持直接合并，请改用「应用到工作区」'
                    : targetDirty > 0
                      ? 'git merge 要求源仓库干净；请先提交/暂存源仓改动或改用「应用到工作区」'
                      : '封存提交并合并到源分支',
              onClick: () => setConfirm({ mode: 'merge' })
            }, busy === 'merge' ? '合并中…' : '封存并合并'),
            h('span', { style: { flex: 1 } }),
            h(UI.Button, {
              variant: 'ghost',
              size: 'sm',
              className: needsForce ? 'asub-btn-danger' : '',
              'data-testid': 'agysub-wt-cleanup',
              disabled: Boolean(busy) || Boolean(info.activeRunInSession),
              title: needsForce ? '清理将丢弃未落地的改动 / 忽略文件' : '删除 Worktree 目录与临时分支并归档会话',
              onClick: () => setConfirm({ mode: 'cleanup', force: needsForce, cleanupReview: info })
            }, busy === 'cleanup' ? '清理中…' : '清理 Worktree')
          )
        )
      )
    );
  }

  return { WorktreeInspector };
}
