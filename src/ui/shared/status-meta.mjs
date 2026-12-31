/**
 * Shared UI status metadata, backend labels, Kanban lane classification,
 * and step-card display resolution (single source of truth across UI views).
 */

export const STATUS_META = Object.freeze({
  queued: { label: '排队中', cls: 'pill-muted' },
  starting: { label: '启动中', cls: 'pill-running' },
  verifying: { label: '正在验证改动', cls: 'pill-running' },
  running: { label: '运行中', cls: 'pill-running' },
  cancelling: { label: '中止中', cls: 'pill-warn' },
  completed: { label: '已完成', cls: 'pill-ok' },
  idle: { label: '就绪', cls: 'pill-ok' },
  paused_quota: { label: '额度用完', cls: 'pill-warn' },
  failed: { label: '失败', cls: 'pill-err' },
  cancelled: { label: '已取消', cls: 'pill-warn' },
  interrupted: { label: '已中止', cls: 'pill-warn' },
  input_required: { label: '待补充输入', cls: 'pill-warn' },
  auth_required: { label: '需要登录', cls: 'pill-warn' },
  cancel_unconfirmed: { label: '停止未响应', cls: 'pill-err' },
  archived: { label: '已归档', cls: 'pill-muted' }
});

export const BACKEND_LABEL = Object.freeze({
  claude: 'Claude',
  codex: 'Codex',
  agy: 'Antigravity',
  'gemini-desktop': 'Gemini'
});

export const BACKEND_FULL_LABEL = Object.freeze({
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
  agy: 'Antigravity CLI',
  'gemini-desktop': 'Gemini Desktop'
});

export const BACKEND_COLOR_FAMILY = Object.freeze({
  claude: 'terracotta',
  codex: 'blue',
  agy: 'emerald',
  'gemini-desktop': 'emerald'
});

export function getEffectiveStatus(session) {
  if (!session) return 'idle';
  if (session.status === 'archived') return 'archived';
  return session.latestRunStatus || session.status || 'idle';
}

export function classifyStatusLane(session) {
  const st = getEffectiveStatus(session);
  if (st === 'queued' || st === 'starting' || st === 'running' || st === 'cancelling') return 'active';
  if (st === 'archived') return 'archived';
  if (
    st === 'paused_quota'
    || st === 'failed'
    || st === 'cancelled'
    || st === 'interrupted'
    || st === 'cancel_unconfirmed'
    || st === 'input_required'
    || st === 'auth_required'
    || (session?.worktreePath && session.worktreeStatus && session.worktreeStatus !== 'cleaned' && session.worktreeStatus !== 'merged')
  ) {
    return 'attention';
  }
  return 'completed';
}

export function stripMarkdownInline(text) {
  return String(text || '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^>\s+/, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .trim();
}

function firstNonEmptyLine(text) {
  const str = String(text || '');
  let start = 0;
  while (start < str.length) {
    const nl = str.indexOf('\n', start);
    const end = nl === -1 ? str.length : nl;
    const line = str.slice(start, end);
    if (line.trim()) return line;
    if (nl === -1) break;
    start = nl + 1;
  }
  return '';
}

function firstLineOf(text) {
  const str = String(text || '');
  const nl = str.indexOf('\n');
  return nl === -1 ? str : str.slice(0, nl);
}

export function isTraceToolError(ev) {
  const p = ev?.payload || {};
  const cls = p.classification && typeof p.classification === 'object' ? p.classification : p;
  if (cls.displayState === 'neutral') return false;
  const pStatus = String(p.status || '').toLowerCase();
  return (
    ev?.status === 'error'
    || Boolean(p.isError)
    || p.ok === false
    || (Number.isInteger(p.exitCode) && p.exitCode !== 0)
    || pStatus === 'denied'
    || pStatus === 'blocked'
    || pStatus === 'timeout'
    || pStatus === 'timed_out'
    || pStatus === 'cancelled'
    || pStatus === 'canceled'
    || pStatus === 'aborted'
    || pStatus === 'error'
    || pStatus === 'failed'
  );
}

export function resolveStepDisplay(ev) {
  const p = ev?.payload || {};
  const isThinking = ev?.type === 'thinking_delta' || ev?.type === 'thinking_done';
  if (isThinking) {
    const isMilestone = Boolean(p.milestone);
    const done = ev.type === 'thinking_done' || ev.status === 'done';
    const rawText = String(p.text || '').trim();
    const firstLine = stripMarkdownInline(firstNonEmptyLine(rawText));
    const isGeminiBurst = p.source === 'gemini-desktop-ax';
    const stepCount = Number(p.stepCount);
    const summary = isGeminiBurst
      ? stripMarkdownInline(firstLineOf(p.latestStep || p.summaryText || '')) || firstLine
      : firstLine;
    const headline = (isGeminiBurst ? summary : summary.slice(0, 90)) || (done ? '已完成推理' : '思考中…');
    return {
      kind: 'thinking',
      pillLabel: isMilestone ? (done ? '步骤' : '进行中') : isGeminiBurst ? '过程' : '思考',
      pillCls: isMilestone ? (done ? 'pill-ok' : 'pill-running') : 'pill-muted',
      summaryText: isGeminiBurst && stepCount > 1 ? `${headline} (${stepCount} 步)` : headline,
      bodyText: rawText,
      defaultOpen: isGeminiBurst,
      ...(isGeminiBurst ? { expandable: stepCount > 1 || rawText.includes('\n') } : {}),
      diagnostic: ''
    };
  }
  const cls = p.classification && typeof p.classification === 'object' ? p.classification : p;
  const displayState = cls.displayState || '';
  const displayLabel = cls.displayLabel || '';
  const diagnostic = cls.diagnostic || '';
  const isErr = isTraceToolError(ev);
  const isRunning = ev?.status === 'running' || String(p.status || '').toLowerCase() === 'running';
  const badgeCls = displayState === 'neutral' ? 'pill-muted'
    : isErr ? 'pill-err'
      : isRunning ? 'pill-running'
        : 'pill-ok';
  const badgeText = displayLabel
    || (isRunning ? '执行中' : isErr ? '异常' : '完成');
  return {
    kind: 'tool',
    name: p.name || ev?.type || 'tool',
    target: p.target || inferToolTargetFromArgs(p.args),
    badgeCls,
    badgeText,
    diagnostic,
    durationMs: p.durationMs || p.elapsedMs || 0
  };
}

function inferToolTargetFromArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '';
  const pick = (...keys) => {
    for (const k of keys) {
      const v = args[k];
      if (typeof v === 'string' && v.trim()) return v.replace(/\s+/g, ' ').trim();
      if (Array.isArray(v) && v.length > 0) {
        const joined = v.map(x => (typeof x === 'string' ? x.trim() : (x && typeof x === 'object' ? String(x.pattern || x.query || x.path || x.command || '').trim() : ''))).filter(Boolean).slice(0, 4).join(' | ');
        if (joined) return joined;
      }
    }
    return '';
  };
  const primary = pick('query', 'Query', 'queries', 'Url', 'url', 'CommandLine', 'Command', 'command', 'cmd');
  if (primary) {
    const scope = pick('domain', 'SearchPath');
    return (scope && scope !== primary ? `${primary} @ ${scope}` : primary).slice(0, 400);
  }
  const pattern = pick('Pattern', 'pattern');
  if (pattern) {
    const dir = pick('SearchDirectory', 'SearchPath', 'path');
    return (dir && dir !== pattern ? `${pattern} @ ${dir}` : pattern).slice(0, 400);
  }
  const pathVal = pick('Path', 'AbsolutePath', 'TargetFile', 'file_path', 'filePath', 'path', 'DirectoryPath', 'SearchDirectory');
  if (pathVal) {
    const s = Number(args.StartLine ?? args.start_line);
    const e = Number(args.EndLine ?? args.end_line);
    const range = s > 0 && e >= s ? `:${s}-${e}` : s > 0 ? `:${s}+` : '';
    return `${pathVal}${range}`.slice(0, 400);
  }
  return pick('toolSummary', 'TaskName', 'Role', 'Recipient', 'focus', 'Focus').slice(0, 400);
}

const SHORT_TOOL_ACTIONS = Object.freeze({
  read: '读取',
  fs_read: '读取',
  read_file: '读取',
  view_file: '读取',
  view_file_outline: '读取',
  view_code_item: '读取',
  cat: '读取',
  read_resource: '读取',
  edit: '编辑',
  fs_edit: '编辑',
  file_change: '编辑',
  multiedit: '编辑',
  multi_edit: '编辑',
  replace_file_content: '编辑',
  multi_replace_file_content: '编辑',
  apply_patch: '编辑',
  patch: '编辑',
  notebookedit: '编辑',
  notebook_edit: '编辑',
  write: '写入',
  fs_write: '写入',
  write_file: '写入',
  write_to_file: '写入',
  create_file: '写入',
  delete: '编辑',
  delete_file: '编辑',
  ls: '列出',
  list: '列出',
  fs_list: '列出',
  list_dir: '列出',
  list_directory: '列出',
  grep: '搜索',
  glob: '搜索',
  search: '搜索',
  fs_search: '搜索',
  grep_search: '搜索',
  find_by_name: '搜索',
  find: '搜索',
  codebase_search: '搜索',
  bash: '命令',
  shell: '命令',
  run_shell: '命令',
  run_command: '命令',
  exec: '命令',
  exec_command: '命令',
  command: '命令',
  terminal: '命令',
  cmd: '命令',
  command_status: '命令',
  send_command_input: '命令',
  job_start: '命令',
  job_status: '命令',
  job_kill: '命令',
  job_list: '命令',
  websearch: '联网',
  web_search: '联网',
  webfetch: '联网',
  web_fetch: '联网',
  search_web: '联网',
  read_url_content: '联网',
  fetch: '联网',
  http: '联网',
  browser: '联网',
  mcp: '调用',
  agent: '调用',
  task: '调用',
  subagent: '调用',
  skill: '调用',
  tool: '调用',
  gemini_desktop_dispatch: '派发',
  gemini_desktop_resume: '续聊'
});

export function isPatchToolName(name) {
  const raw = String(name || '').trim();
  if (!raw) return false;
  const tokens = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  return tokens.some(tok => tok.toLowerCase() === 'patch');
}

export function shortToolAction(name) {
  const raw = String(name || '').trim();
  if (!raw) return '调用';
  const lower = raw.toLowerCase();
  if (Object.hasOwn(SHORT_TOOL_ACTIONS, lower)) return SHORT_TOOL_ACTIONS[lower];
  const tail = lower.includes('__')
    ? lower.slice(lower.lastIndexOf('__') + 2)
    : lower.includes(':')
      ? lower.slice(lower.lastIndexOf(':') + 1)
      : lower.includes('/')
        ? lower.slice(lower.lastIndexOf('/') + 1)
        : lower;
  if (tail && Object.hasOwn(SHORT_TOOL_ACTIONS, tail)) return SHORT_TOOL_ACTIONS[tail];
  if (/web_?search|web_?fetch|search_web|read_url|fetch|http|url|\bweb\b/.test(tail)) return '联网';
  if (/write|create/.test(tail)) return '写入';
  if (/edit|replace/.test(tail) || isPatchToolName(raw)) return '编辑';
  if (/grep|glob|search|find/.test(tail)) return '搜索';
  if (/^ls$|list|dir/.test(tail)) return '列出';
  if (/read|view|cat/.test(tail)) return '读取';
  if (/bash|shell|exec|cmd|run_command|terminal|job_/.test(tail)) return '命令';
  if (/^mcp(?:__|[:/._-]|$)/.test(lower)) return '调用';
  return '调用';
}

export function formatToolMetrics(payload, status = '') {
  const p = payload && typeof payload === 'object' ? payload : {};
  const matchText = Number.isFinite(p.matchCount) ? `${p.matchCount} 处` : '';
  const exitText = Number.isInteger(p.exitCode) && p.exitCode !== 0 ? `退出 ${p.exitCode}` : '';
  const pStatus = String(p.status || '').toLowerCase();
  const st = String(status || '').toLowerCase();
  let errorTag = '';
  if (pStatus === 'denied') errorTag = '已拒绝';
  else if (pStatus === 'blocked') errorTag = '已拦截';
  else if (pStatus === 'timeout' || pStatus === 'timed_out') errorTag = '超时';
  else if (pStatus === 'cancelled' || pStatus === 'canceled') errorTag = '已取消';
  else if (pStatus === 'aborted') errorTag = '已中止';
  else if (st === 'error' || p.isError || pStatus === 'error' || pStatus === 'failed') errorTag = '异常';
  return { matchText, exitText, errorTag };
}
