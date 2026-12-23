/**
 * Pure, IO-free normalization of host-native subagent transcripts (Antigravity brain
 * `transcript.jsonl`, Claude Code `subagents/agent-*.jsonl`, Codex rollouts) into the same
 * timeline contract the managed backends stream to the UI:
 *
 * - turns (`runs`): one per user / parent message, with prompt, final reply, usage and timing;
 * - display events: `thinking_done` / `text_done` / `tool_call` (pending) / `tool_call_update`
 *   with `payload.{name, actionLabel, toolKind, target, description, inputPreview, output,
 *   error, exitCode, durationMs, attachments, classification}`;
 * - legacy raw events (`thinking` / `tool_call` / `tool_result` / `output`).
 *
 * Every string is redacted and head/tail bounded. Sequence numbers are derived from the byte
 * offset of the source line (`offset * SEQ_STRIDE + slot`), so item IDs stay stable while an
 * append-only log grows or is read through a tail window, and `runs.events{ sinceSeq }` remains
 * a valid incremental cursor across re-parses.
 */
import { classifyCommandDisplay } from '../shared/command-classifier.mjs';
import { redactText, sanitizeToolArgs, truncateHeadTail } from '../shared/redact.mjs';

export const NATIVE_LIMITS = Object.freeze({
  text: 16_384,
  output: 16_384,
  report: 65_536,
  prompt: 65_536,
  target: 400,
  turnBytes: 768 * 1024,
  turnItems: 1500,
  rawItems: 2000,
  rawSummary: 2000
});

export const NATIVE_RUN_PREFIX = 'nativerun:';
const SEQ_STRIDE = 256;
const RESULT_TYPES = new Set([
  'GENERIC', 'TOOL_RESULT', 'VIEW_FILE', 'RUN_COMMAND', 'CODE_ACTION', 'LIST_DIRECTORY', 'GREP_SEARCH',
  'SEARCH_WEB', 'INVOKE_SUBAGENT', 'READ_URL_CONTENT', 'ASK_QUESTION', 'FIND', 'VIEW_CODE_ITEM',
  'VIEW_FILE_OUTLINE', 'WRITE_TO_FILE', 'BROWSER', 'MCP_TOOL'
]);
const HIDDEN_AGY_TYPES = new Set(['EPHEMERAL_MESSAGE', 'CONVERSATION_HISTORY']);
const ACTION_BY_KIND = Object.freeze({ read: '读取', search: '搜索', edit: '编辑', command: '命令', web: '联网', other: '调用' });

const str = value => typeof value === 'string' ? value
  : (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean' ? String(value) : '';
const firstLine = (value, limit = 160) => (str(value).split('\n').find(line => line.trim()) || '').trim().slice(0, limit);
const nonNegative = value => Number.isFinite(value) && value >= 0 ? value : null;
const timeOf = value => {
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
};
const bounded = (value, limit) => truncateHeadTail(redactText(str(value)), limit);
const redactLine = (value, limit = NATIVE_LIMITS.target) => redactText(str(value)).replace(/\s+/g, ' ').trim().slice(0, limit);

export function nativeRunId(sessionId, turn) {
  return turn > 1 ? `${NATIVE_RUN_PREFIX}${sessionId}~${turn}` : `${NATIVE_RUN_PREFIX}${sessionId}`;
}

/** `nativerun:<sessionId>` (turn 1) or `nativerun:<sessionId>~<n>` (turn n >= 2). */
export function parseNativeRunId(runId) {
  if (typeof runId !== 'string' || !runId.startsWith(NATIVE_RUN_PREFIX) || runId.length > 300) return null;
  const match = /^(.*?)(?:~([1-9]\d{0,3}))?$/.exec(runId.slice(NATIVE_RUN_PREFIX.length));
  if (!match) return null;
  const turn = match[2] ? Number(match[2]) : 1;
  if (match[2] && turn < 2) return null;
  return { sessionId: match[1], turn };
}

function jsonValue(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(block => typeof block === 'string' || ['text', 'summary_text', 'input_text', 'output_text', 'reasoning_text'].includes(block?.type))
    .map(block => typeof block === 'string' ? block : block.text).filter(text => typeof text === 'string').join('\n');
}

function truncatedFields(row) {
  let fields = row?.truncated_fields;
  if (typeof fields === 'string') fields = jsonValue(fields);
  return Array.isArray(fields) ? fields.filter(field => typeof field === 'string') : [];
}

const MARKER = /\n?<truncated (\d+) (bytes|lines)>\n?/;
const omittedNote = (count, unit) => `\n…（日志此处省略 ${count} ${unit === 'lines' ? '行' : '字节'}）…\n`;

function unescapeFragment(fragment) {
  let text = fragment;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const value = jsonValue(`"${text}"`);
    if (typeof value === 'string') return value;
    // Drop a dangling escape left by the byte-level cut and retry
    text = text.replace(/\\u[0-9a-fA-F]{0,3}$/, '').replace(/\\$/, '');
  }
  return fragment.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}

/**
 * Antigravity's compact `transcript.jsonl` stores every tool argument JSON-encoded a second time
 * (`{"Path":"\"/a\""}`) and may cut long values with `\n<truncated N bytes>\n`. Returns the decoded
 * value and whether the compact log dropped part of it.
 */
export function decodeAgyArgValue(value) {
  if (typeof value !== 'string') return { value, truncated: false };
  const trimmed = value.trimStart();
  const lead = trimmed[0];
  if (!(lead === '"' || lead === '[' || lead === '{' || /^(?:true|false|null|-?\d)/.test(trimmed))) return { value, truncated: false };
  const decoded = jsonValue(value);
  if (decoded !== undefined) return { value: decoded, truncated: false };
  const marker = MARKER.exec(value);
  if (!marker) return { value, truncated: false };
  let head = value.slice(0, marker.index);
  let tail = value.slice(marker.index + marker[0].length);
  if (lead === '"') {
    head = unescapeFragment(head.slice(head.indexOf('"') + 1));
    tail = tail ? unescapeFragment(tail.replace(/"\s*$/, '')) : '';
  }
  return { value: `${head}${omittedNote(marker[1], marker[2])}${tail}`.trimEnd(), truncated: true };
}

function decodeAgyArgs(args, encoded) {
  let source = args;
  if (typeof source === 'string') source = jsonValue(source) ?? { input: source };
  if (!source || typeof source !== 'object' || Array.isArray(source)) return { args: source ?? {}, truncated: false };
  const out = {};
  let truncated = false;
  for (const [key, raw] of Object.entries(source)) {
    if (!encoded) {
      out[key] = raw;
      continue;
    }
    const { value, truncated: cut } = decodeAgyArgValue(raw);
    out[key] = value;
    truncated ||= cut;
  }
  return { args: out, truncated };
}

function prettifyMarkers(text) {
  let cut = false;
  const out = text.replace(new RegExp(MARKER.source, 'g'), (_match, count, unit) => {
    cut = true;
    return omittedNote(count, unit);
  });
  return { text: out, cut };
}

/* ---------------------------------- tool descriptors ---------------------------------- */

function pick(args, ...keys) {
  for (const key of keys) {
    const value = args?.[key];
    if (Array.isArray(value)) {
      const joined = value.map(str).filter(Boolean).join(', ');
      if (joined) return joined;
    }
    const text = str(value).trim();
    if (text) return text;
  }
  return '';
}

function lineRange(start, end) {
  const from = Number(start);
  const to = Number(end);
  if (from > 0 && to >= from) return `:${from}-${to}`;
  if (from > 0) return `:${from}+`;
  if (to > 0) return `:1-${to}`;
  return '';
}

const joinAt = (what, where) => what && where ? `${what} @ ${where}` : what || where;

function kindOf(name) {
  const key = String(name || '').toLowerCase();
  if (/web_?search|web_?fetch|search_web|read_url|browser|webview|fetch|https?\b|\burl\b|\bweb\b/.test(key)) return 'web';
  if (/edit|write|patch|create|delete|replace|apply|remove|rename|move/.test(key)) return 'edit';
  if (/run_shell|bash|shell|exec|cmd|command|terminal|check|job_|task/.test(key)) return 'command';
  if (/grep|search|glob|find|query|lookup/.test(key)) return 'search';
  if (/read|view|cat\b|list|^ls$|file|outline|slice|get|snapshot|state|inspect|screenshot/.test(key)) return 'read';
  return 'other';
}

function planSummary(steps, { title = ['title', 'content', 'step'], status = 'status' } = {}) {
  if (!Array.isArray(steps) || !steps.length) return '';
  const done = steps.filter(step => /^(completed?|done)$/i.test(str(step?.[status]))).length;
  const active = steps.find(step => /progress|active|running/i.test(str(step?.[status])));
  const label = active ? pick(active, ...title, 'activeForm') : '';
  return `计划进度 ${done}/${steps.length}${label ? ` · 进行中：${label}` : done === steps.length ? ' · 全部完成' : ''}`;
}

function argSummary(args) {
  return pick(args, 'toolSummary', 'path', 'file_path', 'filePath', 'Path', 'AbsolutePath', 'url', 'Url', 'query', 'Query',
    'pattern', 'command', 'cmd', 'CommandLine', 'name', 'cwd');
}

function shellCommand(value) {
  if (Array.isArray(value)) {
    const parts = value.map(str);
    if (parts.length >= 3 && /(?:^|\/)(?:ba|z)?sh$/.test(parts[0]) && /^-l?c$/.test(parts[1])) return parts.slice(2).join(' ');
    return parts.join(' ');
  }
  return str(value);
}

function patchFiles(text) {
  const files = [...str(text).matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map(match => match[1].trim());
  return [...new Set(files)].join(', ');
}

function agyMcp(name, args) {
  const tail = name.replace(/^mcp_/, '').toLowerCase();
  if (/batch_search/.test(tail)) {
    const queries = Array.isArray(args.queries) ? args.queries.map(query => pick(query, 'pattern', 'query', 'text')).filter(Boolean) : [];
    return { kind: 'search', action: '搜索', target: queries.slice(0, 4).join(' | ') || pick(args, 'toolSummary', 'pattern', 'cwd') };
  }
  if (/apply_edits/.test(tail)) {
    const paths = Array.isArray(args.edits) ? [...new Set(args.edits.map(edit => pick(edit, 'path', 'file')).filter(Boolean))] : [];
    return { kind: 'edit', action: '编辑', target: paths.join(', ') || pick(args, 'toolSummary', 'cwd') };
  }
  if (/run_checks/.test(tail)) {
    const names = Array.isArray(args.commands) ? args.commands.map(item => pick(item, 'name', 'command')).filter(Boolean) : [];
    return { kind: 'command', action: '检查', target: names.join(', ') || pick(args, 'toolSummary') };
  }
  if (/read_slices/.test(tail)) {
    const ranges = Array.isArray(args.lineRanges) ? args.lineRanges.map(item => `${pick(item, 'path', 'file')}${lineRange(item?.start ?? item?.startLine, item?.end ?? item?.endLine)}`).filter(Boolean) : [];
    return { kind: 'read', action: '读取', target: ranges.join(', ') || pick(args, 'toolSummary') };
  }
  if (/outline/.test(tail)) return { kind: 'read', action: '大纲', target: pick(args, 'paths', 'path', 'toolSummary') };
  const kind = kindOf(tail);
  return { kind, action: ACTION_BY_KIND[kind], target: argSummary(args) };
}

const AGY_TOOLS = {
  read_file: a => ({ kind: 'read', action: '读取', target: pick(a, 'Path', 'AbsolutePath', 'File', 'path', 'file_path') + lineRange(a.StartLine ?? a.start_line, a.EndLine ?? a.end_line) }),
  view_file: a => ({ kind: 'read', action: '读取', target: pick(a, 'AbsolutePath', 'Path', 'File', 'path', 'file_path') + lineRange(a.StartLine ?? a.start_line, a.EndLine ?? a.end_line) }),
  view_file_outline: a => ({ kind: 'read', action: '大纲', target: pick(a, 'AbsolutePath', 'Path', 'File', 'path') }),
  view_code_item: a => ({ kind: 'read', action: '读取', target: joinAt(pick(a, 'NodePaths', 'NodePath'), pick(a, 'File', 'AbsolutePath', 'path')) }),
  list_dir: a => ({ kind: 'read', action: '列出', target: pick(a, 'DirectoryPath', 'Path', 'path') }),
  list_resources: a => ({ kind: 'read', action: '列出资源', target: pick(a, 'ServerName', 'server') }),
  read_resource: a => ({ kind: 'read', action: '读取资源', target: [pick(a, 'ServerName'), pick(a, 'Uri', 'uri')].filter(Boolean).join(' · ') }),
  find_by_name: a => ({ kind: 'search', action: '查找', target: joinAt(pick(a, 'Pattern', 'pattern'), pick(a, 'SearchDirectory', 'path')) }),
  grep_search: a => ({ kind: 'search', action: '搜索', target: joinAt(pick(a, 'Query', 'query', 'Pattern', 'pattern'), pick(a, 'SearchPath', 'path')) }),
  codebase_search: a => ({ kind: 'search', action: '搜索', target: pick(a, 'Query', 'query') }),
  search_marketplace: a => ({ kind: 'search', action: '搜索市场', target: pick(a, 'queries', 'query') }),
  run_command: a => ({ kind: 'command', action: '命令', target: pick(a, 'CommandLine', 'Command', 'command', 'cmd'), command: pick(a, 'CommandLine', 'Command', 'command', 'cmd'), cwd: pick(a, 'Cwd', 'cwd') }),
  manage_task: a => ({ kind: 'command', action: '后台任务', target: [pick(a, 'Action', 'action'), pick(a, 'TaskId', 'task_id')].filter(Boolean).join(' ') }),
  command_status: a => ({ kind: 'command', action: '命令状态', target: pick(a, 'CommandId', 'command_id') }),
  send_command_input: a => ({ kind: 'command', action: '输入', target: pick(a, 'CommandId', 'command_id') }),
  edit_file: a => ({ kind: 'edit', action: '编辑', target: pick(a, 'Path', 'TargetFile', 'path', 'file_path') }),
  sed_file: a => ({ kind: 'edit', action: '编辑', target: pick(a, 'Path', 'TargetFile', 'path', 'file') }),
  replace_file_content: a => ({ kind: 'edit', action: '编辑', target: pick(a, 'TargetFile', 'Path', 'path') }),
  multi_replace_file_content: a => ({ kind: 'edit', action: '编辑', target: pick(a, 'TargetFile', 'Path', 'path') }),
  write_file: a => ({ kind: 'edit', action: '写入', target: pick(a, 'Path', 'TargetFile', 'path', 'file_path') }),
  write_to_file: a => ({ kind: 'edit', action: '写入', target: pick(a, 'TargetFile', 'Path', 'path') }),
  notebook_edit: a => ({ kind: 'edit', action: '编辑', target: pick(a, 'Path', 'notebook_path', 'path') }),
  notebook_execution: a => ({ kind: 'command', action: '执行', target: pick(a, 'Path', 'notebook_path', 'path') }),
  search_web: a => ({ kind: 'web', action: '联网搜索', target: joinAt(pick(a, 'query', 'Query', 'queries'), pick(a, 'domain')) }),
  read_url_content: a => ({ kind: 'web', action: '读取网页', target: pick(a, 'Url', 'url') }),
  open_browser_url: a => ({ kind: 'web', action: '打开网页', target: pick(a, 'url', 'Url') }),
  read_browser_page: a => ({ kind: 'web', action: '读取网页', target: pick(a, 'url', 'Url', 'page_id') }),
  list_browser_pages: () => ({ kind: 'web', action: '列出标签页', target: '' }),
  capture_browser_screenshot: a => ({ kind: 'web', action: '网页截图', target: pick(a, 'filename', 'page_id') }),
  execute_browser_javascript: a => ({ kind: 'web', action: '网页脚本', target: firstLine(a.script || a.code) }),
  browser_subagent: a => ({ kind: 'web', action: '浏览器', target: pick(a, 'TaskName', 'task_name') || firstLine(a.Task || a.task) }),
  webview_browser: a => ({ kind: 'web', action: '浏览器', target: pick(a, 'urls') || firstLine(a.intention) }),
  send_message: a => ({ kind: 'other', action: '发送消息', target: pick(a, 'Recipient', 'recipient') ? `→ ${pick(a, 'Recipient', 'recipient')}` : '' }),
  invoke_subagent: a => ({
    kind: 'other', action: '派发子智能体',
    target: pick(a, 'Role', 'TypeName') || (Array.isArray(a.Subagents) ? `${a.Subagents.length} 个子智能体` : '') || firstLine(a.Prompt)
  }),
  manage_subagents: a => ({ kind: 'other', action: '管理子智能体', target: [pick(a, 'Action'), pick(a, 'ConversationIds')].filter(Boolean).join(' ') }),
  define_subagent: a => ({ kind: 'other', action: '定义子智能体', target: pick(a, 'Name', 'name', 'Description', 'description') }),
  run_workflow: a => ({ kind: 'other', action: '工作流', target: pick(a, 'Description', 'ScriptPath') }),
  schedule: a => ({ kind: 'other', action: '等待', target: pick(a, 'CronExpression', 'TimerCondition') || (a.DurationSeconds != null ? `${str(a.DurationSeconds)} 秒` : '') }),
  ask_question: a => ({ kind: 'other', action: '提问', target: Array.isArray(a.questions) ? firstLine(pick(a.questions[0], 'question', 'text', 'title')) : firstLine(a.questions) }),
  ask_permission: a => ({ kind: 'other', action: '申请权限', target: joinAt(pick(a, 'Action'), pick(a, 'Target')) }),
  generate_image: a => ({ kind: 'edit', action: '生成图片', target: pick(a, 'ImageName') || firstLine(a.Prompt) }),
  exit_plan_mode: a => ({ kind: 'other', action: '提交计划', target: firstLine(a.plan) }),
  call_mcp_tool: a => {
    let inner = a.Arguments;
    if (typeof inner === 'string') inner = jsonValue(inner) ?? {};
    const tool = pick(a, 'ToolName');
    const kind = kindOf(tool);
    const detail = inner && typeof inner === 'object' ? argSummary(inner) : '';
    return { kind, action: ACTION_BY_KIND[kind], name: tool || 'call_mcp_tool', target: [pick(a, 'ServerName'), tool].filter(Boolean).join('/') + (detail ? ` · ${detail}` : '') };
  },
  update_focus: a => ({ note: pick(a, 'focus', 'Focus') }),
  update_steps: a => ({ note: planSummary(a.steps) || '更新计划' }),
  enter_plan_mode: a => ({ note: `进入计划模式${pick(a, 'reason') ? `：${firstLine(a.reason)}` : ''}` })
};

const CLAUDE_TOOLS = {
  read: a => {
    const offset = Number(a.offset);
    const limit = Number(a.limit);
    const range = offset > 0 && limit > 0 ? lineRange(offset, offset + limit - 1) : offset > 0 ? lineRange(offset) : limit > 0 ? lineRange(1, limit) : '';
    return { kind: 'read', action: '读取', target: pick(a, 'file_path', 'path') + range };
  },
  write: a => ({ kind: 'edit', action: '写入', target: pick(a, 'file_path', 'path') }),
  edit: a => ({ kind: 'edit', action: '编辑', target: pick(a, 'file_path', 'path') }),
  multiedit: a => ({ kind: 'edit', action: '编辑', target: pick(a, 'file_path', 'path') }),
  notebookedit: a => ({ kind: 'edit', action: '编辑', target: pick(a, 'notebook_path', 'file_path') }),
  glob: a => ({ kind: 'search', action: '查找', target: joinAt(pick(a, 'pattern'), pick(a, 'path')) }),
  grep: a => ({ kind: 'search', action: '搜索', target: joinAt(pick(a, 'pattern'), pick(a, 'path', 'glob')) }),
  ls: a => ({ kind: 'read', action: '列出', target: pick(a, 'path') }),
  bash: a => ({ kind: 'command', action: '命令', target: pick(a, 'command'), command: pick(a, 'command'), description: pick(a, 'description') }),
  bashoutput: a => ({ kind: 'command', action: '后台命令', target: pick(a, 'bash_id', 'shell_id') }),
  killshell: a => ({ kind: 'command', action: '结束命令', target: pick(a, 'shell_id', 'bash_id') }),
  killbash: a => ({ kind: 'command', action: '结束命令', target: pick(a, 'shell_id', 'bash_id') }),
  webfetch: a => ({ kind: 'web', action: '读取网页', target: pick(a, 'url') }),
  websearch: a => ({ kind: 'web', action: '联网搜索', target: pick(a, 'query') }),
  task: a => ({ kind: 'other', action: '子智能体', target: pick(a, 'description', 'subagent_type') }),
  agent: a => ({ kind: 'other', action: '子智能体', target: pick(a, 'description', 'subagent_type') }),
  skill: a => ({ kind: 'other', action: '技能', target: pick(a, 'skill', 'command', 'name') }),
  todowrite: a => ({ note: planSummary(a.todos, { title: ['content'] }) || '更新待办' })
};

const CODEX_TOOLS = {
  shell: a => ({ kind: 'command', action: '命令', target: shellCommand(a.command), command: shellCommand(a.command), cwd: pick(a, 'workdir') }),
  'container.exec': a => ({ kind: 'command', action: '命令', target: shellCommand(a.command), command: shellCommand(a.command), cwd: pick(a, 'workdir') }),
  local_shell: a => ({ kind: 'command', action: '命令', target: shellCommand(a.command), command: shellCommand(a.command), cwd: pick(a, 'workdir', 'working_directory') }),
  shell_command: a => ({ kind: 'command', action: '命令', target: shellCommand(a.command), command: shellCommand(a.command), cwd: pick(a, 'workdir') }),
  exec_command: a => ({ kind: 'command', action: '命令', target: pick(a, 'cmd', 'command'), command: pick(a, 'cmd', 'command'), cwd: pick(a, 'workdir') }),
  write_stdin: a => ({ kind: 'command', action: '输入', target: pick(a, 'session_id') }),
  apply_patch: a => ({ kind: 'edit', action: '编辑', target: patchFiles(a.input ?? a.patch ?? a.raw) }),
  view_image: a => ({ kind: 'read', action: '查看图片', target: pick(a, 'path') }),
  read_file: a => ({ kind: 'read', action: '读取', target: pick(a, 'file_path', 'path') + lineRange(a.offset, a.limit ? Number(a.offset || 1) + Number(a.limit) - 1 : 0) }),
  list_dir: a => ({ kind: 'read', action: '列出', target: pick(a, 'dir_path', 'path') }),
  grep_files: a => ({ kind: 'search', action: '搜索', target: joinAt(pick(a, 'pattern'), pick(a, 'path')) }),
  web_search: a => ({ kind: 'web', action: '联网搜索', target: pick(a, 'query') }),
  update_plan: a => ({ note: planSummary(a.plan, { title: ['step'] }) || '更新计划' })
};

/** Stable, human-oriented descriptor of one tool call (pure; inputs are already decoded). */
export function describeNativeTool(host, rawName, args = {}) {
  const name = str(rawName).trim() || 'tool';
  const lower = name.toLowerCase();
  const table = host === 'antigravity' ? AGY_TOOLS : host === 'claude' ? CLAUDE_TOOLS : CODEX_TOOLS;
  const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  let base = table[host === 'claude' ? lower : name] || table[lower];
  let spec;
  if (base) spec = base(safeArgs);
  else if (host === 'antigravity' && lower.startsWith('mcp_')) spec = agyMcp(name, safeArgs);
  else {
    const tail = lower.includes('__') ? lower.slice(lower.lastIndexOf('__') + 2) : lower;
    const kind = kindOf(tail);
    spec = { kind, action: ACTION_BY_KIND[kind], target: argSummary(safeArgs) };
  }
  if (spec.note !== undefined) return { name, note: redactLine(spec.note || name, 600) };
  const description = pick(safeArgs, 'toolSummary', 'toolAction') || spec.description || '';
  return {
    name: redactLine(spec.name || name, 160),
    kind: spec.kind || 'other',
    action: spec.action || ACTION_BY_KIND[spec.kind] || '调用',
    target: redactLine(spec.target),
    command: spec.command ? redactText(spec.command) : '',
    cwd: redactLine(spec.cwd || ''),
    description: redactLine(description, 300)
  };
}

/* --------------------------------------- input / output --------------------------------------- */

const HIDDEN_ARG_KEYS = new Set(['toolSummary', 'toolAction']);

/** Readable `key: value` rendering (multi-line values as separate blocks) of sanitized args. */
export function formatNativeInput(args) {
  if (args == null || args === '') return '';
  if (typeof args !== 'object') return String(args);
  if (Array.isArray(args)) return JSON.stringify(args, null, 2);
  const blocks = [];
  for (const [key, value] of Object.entries(args)) {
    if (HIDDEN_ARG_KEYS.has(key) || value == null || value === '') continue;
    if (typeof value === 'string') {
      blocks.push(value.includes('\n') || value.length > 160 ? `${key}:\n${value}` : `${key}: ${value}`);
    } else if (typeof value === 'object') {
      blocks.push(`${key}: ${JSON.stringify(value, null, 2)}`);
    } else blocks.push(`${key}: ${String(value)}`);
  }
  return blocks.join('\n');
}

function sanitizeInput(args, large) {
  if (args == null) return { text: '', truncated: false };
  if (typeof args === 'string') {
    const cut = bounded(args, large ? NATIVE_LIMITS.report : NATIVE_LIMITS.output);
    return { text: cut.text, truncated: cut.truncated };
  }
  const { value, truncated } = sanitizeToolArgs(args, large ? { maxStringChars: 40_000, maxTotalChars: 48_000 } : {});
  return { text: formatNativeInput(value), truncated };
}

function splitAgyResult(text) {
  let body = str(text);
  let started = 0;
  let completed = 0;
  const header = /^Created At: ([^\n]*)\n(?:Completed At: ([^\n]*)(?:\n|$))?/.exec(body);
  if (header) {
    started = timeOf(header[1].trim());
    completed = header[2] ? timeOf(header[2].trim()) : 0;
    body = body.slice(header[0].length);
  }
  // Legacy RUN_COMMAND rows indent their body with tabs
  if (/^\s*\n\t{2,}/.test(body)) body = body.replace(/^\t+/gm, '');
  body = body.replace(/^\s*\n/, '');
  return { body, durationMs: started && completed > started ? completed - started : null, startedAt: started };
}

function attachmentsOf(media) {
  let list = media;
  if (typeof list === 'string') list = jsonValue(list);
  if (!Array.isArray(list)) return [];
  return list.slice(0, 12).map(item => {
    const mime = redactLine(item?.mime_type || item?.mimeType || '', 80);
    const uri = str(item?.uri || item?.path || '');
    const file = redactLine(uri.split(/[\\/]/).pop() || '', 160);
    return [mime, file].filter(Boolean).join(' · ');
  }).filter(Boolean);
}

/* ------------------------------------------- builder ------------------------------------------- */

function createBuilder({ host, sessionId, parentId }) {
  const turns = [];
  const raw = [];
  const tools = new Map();
  let pending = [];
  let current = null;
  let preamble = '';

  const runIdOf = number => nativeRunId(sessionId, number);

  function startTurn(prompt, at) {
    current = {
      number: turns.length + 1, prompt: '', createdAt: at || 0, lastAt: at || 0, items: [], activity: false,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      finalText: '', reportText: '', focus: '', error: '', aborted: false, base: null
    };
    current.runId = runIdOf(current.number);
    if (prompt) current.prompt = prompt;
    turns.push(current);
    for (const call of pending) call.orphan = true;
    pending = [];
    return current;
  }

  function turnFor(at) {
    const turn = current || startTurn('', at);
    if (at) {
      turn.createdAt ||= at;
      turn.lastAt = Math.max(turn.lastAt, at);
    }
    return turn;
  }

  /** New user / parent message: a fresh turn unless the current one has not produced anything yet. */
  function userMessage(text, at) {
    const prompt = String(text || '').trim();
    if (!prompt) return;
    if (current && !current.activity) {
      if (!current.prompt) current.prompt = prompt;
      else if (!current.prompt.includes(prompt)) current.prompt = `${current.prompt}\n\n${prompt}`;
      current.createdAt ||= at;
      return;
    }
    startTurn(prompt, at);
  }

  function rawEvent(type, seq, at, fields) {
    const text = truncateHeadTail(redactText(str(fields.text)), NATIVE_LIMITS.rawSummary).text;
    if (!text && !fields.toolName) return;
    raw.push({
      seq, runId: current?.runId || runIdOf(1), type, createdAt: at, status: fields.failed ? 'error' : 'done',
      toolName: redactLine(fields.toolName || '', 160), ...(fields.callId ? { callId: String(fields.callId).slice(0, 128) } : {}),
      text: type === 'thinking' || type === 'output' ? text : '',
      inputSummary: type === 'tool_call' ? text : '', outputSummary: type === 'tool_result' ? text : ''
    });
  }

  function push(turn, item) {
    turn.items.push(item);
    turn.activity = true;
    return item;
  }

  function thinking(text, seq, at) {
    const body = bounded(text, NATIVE_LIMITS.text).text.trim();
    if (!body) return;
    const turn = turnFor(at);
    rawEvent('thinking', seq, at, { text });
    push(turn, {
      seq, updatedSeq: seq, runId: turn.runId, itemId: `native-${seq}`, createdAt: at,
      type: 'thinking_done', status: 'done', payload: { text: body }
    });
  }

  function note(text, seq, at, { focus = true } = {}) {
    const body = redactLine(text, 600);
    if (!body) return;
    const turn = turnFor(at);
    if (focus) turn.focus = body;
    push(turn, {
      seq, updatedSeq: seq, runId: turn.runId, itemId: `native-${seq}`, createdAt: at,
      type: 'thinking_done', status: 'done', payload: { text: body, milestone: true }
    });
  }

  function output(text, seq, at, { report = false, rawType = 'output' } = {}) {
    const limit = report ? NATIVE_LIMITS.report : NATIVE_LIMITS.text;
    const body = bounded(text, limit).text.trim();
    if (!body) return;
    const turn = turnFor(at);
    if (rawType) rawEvent(rawType, seq, at, { text });
    if (report) turn.reportText = body;
    else turn.finalText = body;
    push(turn, {
      seq, updatedSeq: seq, runId: turn.runId, itemId: `native-${seq}`, createdAt: at,
      type: 'text_done', status: 'done', payload: { text: body, ...(report ? { source: 'send_message' } : {}) }
    });
  }

  /** Registers one tool call; returns the pending record (results are paired by id, else FIFO). */
  function call({ id, name, args, seq, at, encodedTruncated = false, large = false, target = '' }) {
    const turn = turnFor(at);
    const spec = describeNativeTool(host, name, args && typeof args === 'object' ? args : {});
    if (target && spec.note === undefined) spec.target = redactLine(target);
    const record = { id, name: spec.name, spec, seq, at, turn, item: null, orphan: false };
    rawEvent('tool_call', seq, at, { text: typeof args === 'string' ? args : JSON.stringify(args ?? {}), toolName: spec.name, callId: id });
    if (spec.note !== undefined) {
      note(spec.note, seq, at);
      record.hidden = true;
    } else {
      const input = sanitizeInput(args, large);
      record.item = push(turn, {
        seq, updatedSeq: seq, runId: turn.runId, itemId: `native-${seq}`, createdAt: at,
        type: 'tool_call', status: 'ok',
        payload: {
          toolId: id || `native-${seq}`, name: spec.name, actionLabel: spec.action, toolKind: spec.kind,
          ...(spec.target ? { target: spec.target } : {}),
          ...(spec.description && spec.description !== spec.target ? { description: spec.description } : {}),
          ...(input.text ? { inputPreview: input.text } : {}),
          ...(input.truncated || encodedTruncated ? { argsTruncated: true } : {})
        },
        pending: true
      });
    }
    if (id) tools.set(id, record);
    else pending.push(record);
    return record;
  }

  function takeCall(id) {
    if (id && tools.has(id)) {
      const record = tools.get(id);
      tools.delete(id);
      return record;
    }
    return id ? null : pending.shift() || null;
  }

  function result(record, { seq, at, text, isError = false, error = '', exitCode = null, durationMs = null,
    attachments = [], background = false, invalid = false, cancelled = false, fallbackName = '', truncated = false }) {
    const latestTurn = turnFor(at);
    const turn = record?.turn || latestTurn;
    const toolName = record?.name || fallbackName || 'tool';
    const outputText = bounded(text, NATIVE_LIMITS.output);
    rawEvent('tool_result', seq, at, { text: text || error, toolName, failed: isError, callId: record?.id });
    if (record?.hidden) return;
    let item = record?.item;
    if (!item) {
      const spec = describeNativeTool(host, toolName, {});
      item = push(turn, {
        seq, updatedSeq: seq, runId: turn.runId, itemId: `native-${seq}`, createdAt: at, type: 'tool_call', status: 'ok',
        payload: { toolId: `native-${seq}`, name: spec.name || toolName, actionLabel: spec.action || '调用', toolKind: spec.kind || 'other' }
      });
    }
    const spec = record?.spec || {};
    const errorText = error ? truncateHeadTail(redactText(str(error)), NATIVE_LIMITS.output).text.trim() : '';
    let classification = null;
    if (background) classification = { displayState: 'neutral', displayCategory: 'background', displayLabel: '后台运行', diagnostic: '' };
    else if (cancelled) classification = { displayState: 'neutral', displayCategory: 'cancelled', displayLabel: '已取消', diagnostic: '' };
    else if (invalid) classification = { displayState: 'error', displayCategory: 'invalid', displayLabel: '参数无效', diagnostic: '' };
    else if (spec.kind === 'command' && spec.command && Number.isInteger(exitCode)) {
      classification = classifyCommandDisplay({
        command: spec.command, exitCode, output: outputText.text, stderr: exitCode ? outputText.text : '', cwd: spec.cwd || ''
      });
    }
    const failed = Boolean(isError || invalid || (classification ? classification.displayState === 'error' : Number.isInteger(exitCode) && exitCode !== 0));
    delete item.pending;
    item.type = 'tool_call_update';
    item.updatedSeq = seq;
    item.status = classification?.displayState || (failed ? 'error' : 'ok');
    const payload = { ...item.payload };
    if (outputText.text.trim()) payload.output = outputText.text;
    if (outputText.truncated || truncated) payload.truncated = true;
    if (failed) payload.isError = true;
    if (errorText && errorText !== outputText.text.trim()) payload.error = errorText;
    if (Number.isInteger(exitCode)) payload.exitCode = exitCode;
    if (nonNegative(durationMs) != null) payload.durationMs = durationMs;
    if (attachments.length) payload.attachments = attachments;
    if (classification) payload.classification = classification;
    item.payload = payload;
    if (failed && (errorText || outputText.text)) turn.error = firstLine(errorText || outputText.text, 400);
  }

  function errorItem(message, seq, at, label = '错误') {
    const text = truncateHeadTail(redactText(str(message)), NATIVE_LIMITS.output).text.trim();
    if (!text) return;
    const turn = turnFor(at);
    turn.error = firstLine(text, 400);
    rawEvent('tool_result', seq, at, { text, toolName: 'error', failed: true });
    push(turn, {
      seq, updatedSeq: seq, runId: turn.runId, itemId: `native-${seq}`, createdAt: at, type: 'tool_call_update', status: 'error',
      payload: { toolId: `native-${seq}`, name: 'error', actionLabel: label, toolKind: 'other', target: firstLine(text, NATIVE_LIMITS.target), output: text, isError: true }
    });
  }

  return {
    turns, raw, tools,
    get current() { return current; },
    get preamble() { return preamble; },
    set preamble(value) { preamble ||= value; },
    turnFor, userMessage, thinking, note, output, call, takeCall, result, errorItem,
    newPlannerStep() {
      for (const record of pending) record.orphan = true;
      pending = [];
    },
    parentId
  };
}

function addUsage(usage, tokens, previous) {
  if (!tokens || typeof tokens !== 'object') return;
  const values = {
    inputTokens: tokens.input_tokens, outputTokens: tokens.output_tokens,
    cacheReadTokens: tokens.cache_read_input_tokens ?? tokens.cached_input_tokens ?? tokens.cache_read_tokens,
    cacheWriteTokens: tokens.cache_creation_input_tokens ?? tokens.cache_write_tokens
  };
  for (const [key, value] of Object.entries(values)) {
    const amount = Number.isSafeInteger(value) && value > 0 ? value : 0;
    const prior = previous?.[key] || 0;
    const latest = Math.max(prior, amount);
    if (previous) previous[key] = latest;
    usage[key] += latest - prior;
  }
}

/* ------------------------------------------- parsers ------------------------------------------- */

function unwrapSystem(text) {
  return str(text)
    .replace(/^The following is an? <(SYSTEM_MESSAGE|EPHEMERAL_MESSAGE)>[\s\S]*?<\1>\s*/i, '')
    .replace(/\s*<\/(?:SYSTEM_MESSAGE|EPHEMERAL_MESSAGE)>\s*$/i, '')
    .trim();
}

/** Parent / peer messages injected into an Antigravity subagent: `[Message] timestamp=… sender=… content=…`. */
export function parseAgyMessages(body) {
  const parts = str(body).split(/\n(?=\[Message\] )/);
  const messages = [];
  for (const part of parts) {
    const match = /^\[Message\]([^\n]*?)\bcontent=([\s\S]*)$/.exec(part.trim());
    if (!match) continue;
    messages.push({ sender: /\bsender=(\S+)/.exec(match[1])?.[1] || '', content: match[2].trim() });
  }
  return messages;
}

function cleanUserInput(text) {
  const body = str(text);
  const request = /<USER_REQUEST>\s*([\s\S]*?)\s*(?:<\/USER_REQUEST>|$)/.exec(body);
  return (request ? request[1] : body.replace(/<ADDITIONAL_METADATA>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/g, '')).trim();
}

function parseAntigravity(entry, b, ctx) {
  const { row, seq, at } = entry;
  const type = str(row.type).toUpperCase();
  const source = str(row.source).toUpperCase();
  const content = textOf(row.content ?? row.text);
  if (type === 'USER_INPUT') {
    b.userMessage(redactText(cleanUserInput(content)), at);
    return;
  }
  if (type === 'SYSTEM_MESSAGE' || HIDDEN_AGY_TYPES.has(type)) {
    if (type !== 'SYSTEM_MESSAGE' || source !== 'SYSTEM') return;
    const body = unwrapSystem(content);
    const messages = parseAgyMessages(body);
    if (messages.length) b.userMessage(redactText(messages.map(message => message.content).join('\n\n')), at);
    else if (!b.current) b.preamble = redactText(body);
    return;
  }
  if (type === 'THINKING') {
    b.thinking(row.thinking || content, seq, at);
    return;
  }
  if (type === 'PLANNER_RESPONSE' || type === 'MODEL') {
    const turn = b.turnFor(at);
    ctx.session.model ||= redactLine(row.model, 160);
    addUsage(turn.usage, row);
    b.newPlannerStep();
    if (row.thinking) b.thinking(row.thinking, seq, at);
    if (content.trim()) b.output(content, seq + 1, at);
    let calls = row.tool_calls ?? row.toolCalls;
    if (typeof calls === 'string') calls = jsonValue(calls);
    if (Array.isArray(calls)) {
      const encoded = !entry.fullFields?.has('tool_calls');
      const cut = truncatedFields(row).includes('tool_calls') && encoded;
      calls.slice(0, 60).forEach((toolCall, index) => {
        if (!toolCall || typeof toolCall !== 'object') return;
        const name = str(toolCall.name || toolCall.toolName) || 'tool';
        const { args, truncated } = decodeAgyArgs(toolCall.args ?? toolCall.arguments ?? toolCall.input ?? {}, encoded);
        const slot = seq + 2 + index * 2;
        const recipient = name === 'send_message' ? str(args.Recipient ?? args.recipient).trim() : '';
        const message = name === 'send_message' ? str(args.Message ?? args.message) : '';
        // A report sent back to the parent is the subagent's real deliverable: show it as the reply
        // (the closing PLANNER_RESPONSE is often just "已通过 send_message 汇报").
        const report = Boolean(message.trim() && (!ctx.parentId || !recipient || recipient === ctx.parentId));
        b.call({
          id: str(toolCall.id) || '', name, args, seq: slot, at, encodedTruncated: truncated || cut,
          large: name === 'send_message' && !report,
          target: report && recipient && recipient === ctx.parentId ? '→ 主代理' : ''
        });
        if (report) b.output(message, slot + 1, at, { report: true, rawType: '' });
      });
    }
    return;
  }
  if (type === 'TOOL_CALL') {
    const { args } = decodeAgyArgs(row.args ?? row.input ?? {}, !entry.fullFields?.size);
    b.call({ id: str(row.id), name: str(row.name || row.toolName) || 'tool', args, seq, at });
    return;
  }
  if (type === 'ERROR_MESSAGE') {
    b.errorItem(row.error || content, seq, at, '系统错误');
    return;
  }
  if (type === 'CHECKPOINT') {
    const turn = b.turnFor(at);
    addUsage(turn.usage, row);
    b.note(`上下文已压缩为检查点摘要（${content.length} 字）`, seq, at, { focus: false });
    return;
  }
  if (RESULT_TYPES.has(type) || type === 'TOOL_RESULT' || (source === 'MODEL' && (content || row.error || row.media))) {
    const record = b.takeCall(str(row.tool_call_id));
    const { body, durationMs } = splitAgyResult(content);
    const status = str(row.status).toUpperCase();
    let exitCode = row.exit_code ?? row.exitCode;
    exitCode = exitCode === '' || exitCode == null ? null : Number(exitCode);
    if (!Number.isInteger(exitCode)) {
      const match = /^Command exited with code (-?\d+)/m.exec(body);
      exitCode = match ? Number(match[1]) : null;
    }
    const error = typeof row.error === 'string' ? row.error : row.error ? JSON.stringify(row.error) : '';
    let text = body;
    if (error && /^(?:Encountered error in step execution|Error invalid tool call):/.test(text.trim())) text = '';
    const pretty = prettifyMarkers(text);
    const attachments = attachmentsOf(row.media);
    if (attachments.length && /^Showing binary file of type [^\n]*$/.test(pretty.text.trim())) pretty.text = '';
    b.result(record, {
      seq, at, text: pretty.text, error, exitCode, durationMs, attachments,
      truncated: pretty.cut,
      isError: status === 'ERROR' || status === 'INVALID' || Boolean(error && status !== 'DONE'),
      invalid: status === 'INVALID',
      background: status === 'RUNNING',
      cancelled: status === 'CANCELED' || status === 'CANCELLED',
      fallbackName: record ? '' : type === 'GENERIC' || type === 'TOOL_RESULT' ? str(row.name) || 'tool' : type.toLowerCase()
    });
  }
}

function claudeUserText(row, content) {
  if (row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly) return '';
  const text = Array.isArray(content)
    ? content.filter(block => block?.type === 'text').map(block => block.text).filter(t => typeof t === 'string').join('\n')
    : typeof content === 'string' ? content : '';
  const trimmed = text.trim();
  if (!trimmed || /^<(?:system-reminder|local-command-|command-name|command-message|command-args)/.test(trimmed)) return '';
  return trimmed;
}

function claudeResultText(content) {
  if (typeof content === 'string') return { text: content, attachments: [] };
  if (!Array.isArray(content)) return { text: content == null ? '' : JSON.stringify(content), attachments: [] };
  const parts = [];
  const attachments = [];
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block?.type === 'image') attachments.push(redactLine(block.source?.media_type || 'image', 80));
    else if (block && typeof block === 'object') parts.push(JSON.stringify(block));
  }
  return { text: parts.join('\n'), attachments };
}

function parseClaude(entry, b, ctx) {
  const { row, seq, at } = entry;
  const content = row.message?.content ?? row.content;
  if (row.type === 'user') {
    const blocks = Array.isArray(content) ? content : [];
    let slot = 0;
    for (const block of blocks) {
      if (block?.type !== 'tool_result') continue;
      const record = b.takeCall(str(block.tool_use_id)) || null;
      const { text, attachments } = claudeResultText(block.content);
      const isError = Boolean(block.is_error);
      let exitCode = null;
      if (record?.spec?.kind === 'command' && record.spec.command) {
        const match = /Exit code:? (-?\d+)/i.exec(text);
        exitCode = match ? Number(match[1]) : isError ? null : 0;
      }
      b.result(record, {
        seq: seq + slot, at, text, isError, exitCode, attachments,
        durationMs: record?.at && at > record.at ? at - record.at : null,
        fallbackName: record ? '' : 'tool'
      });
      slot += 1;
    }
    const prompt = claudeUserText(row, content);
    if (prompt) b.userMessage(redactText(prompt), at);
    ctx.session.cwd ||= redactLine(row.cwd, 1024);
    return;
  }
  if (row.type !== 'assistant') return;
  const turn = b.turnFor(at);
  const messageId = row.message?.id;
  const previous = messageId ? ctx.messageUsage.get(messageId) || {} : null;
  addUsage(turn.usage, row.message?.usage ?? row.usage, previous);
  if (messageId) ctx.messageUsage.set(messageId, previous);
  ctx.session.model ||= redactLine(row.message?.model, 160);
  ctx.session.cwd ||= redactLine(row.cwd, 1024);
  const blocks = Array.isArray(content) ? content : [{ type: 'text', text: content }];
  blocks.slice(0, 60).forEach((block, index) => {
    const slot = seq + index * 2;
    if (block?.type === 'thinking') b.thinking(block.thinking ?? block.text, slot, at);
    else if (block?.type === 'text' && typeof block.text === 'string') b.output(block.text, slot, at);
    else if (block?.type === 'tool_use') {
      b.call({ id: str(block.id), name: str(block.name) || 'tool', args: block.input ?? {}, seq: slot, at });
    }
  });
}

const CODEX_WRAPPER = /^<(?:environment_context|user_instructions|permissions|INSTRUCTIONS|user_shell_command|turn_aborted)|^# AGENTS\.md/;

function codexOutput(raw) {
  let text = typeof raw === 'string' ? raw : raw == null ? '' : textOf(raw) || JSON.stringify(raw);
  let exitCode = null;
  let durationMs = null;
  const parsed = typeof raw === 'string' && /^\s*\{/.test(raw) ? jsonValue(raw) : raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  if (parsed && typeof parsed === 'object' && ('output' in parsed || 'metadata' in parsed)) {
    text = str(parsed.output);
    const code = parsed.metadata?.exit_code;
    if (Number.isInteger(code)) exitCode = code;
    const seconds = Number(parsed.metadata?.duration_seconds);
    if (Number.isFinite(seconds) && seconds >= 0) durationMs = Math.round(seconds * 1000);
  } else {
    const header = /^(?:Process exited with code|Exit code:)\s*(-?\d+)\s*\n(?:Wall time:\s*([\d.]+)\s*seconds?\s*\n)?(?:[^\n]*\n)*?(?:Output:\s*\n)?/.exec(text);
    if (header) {
      exitCode = Number(header[1]);
      if (header[2]) durationMs = Math.round(Number(header[2]) * 1000);
    }
  }
  return { text, exitCode, durationMs };
}

function parseCodex(entry, b, ctx) {
  const { row, seq, at } = entry;
  const item = row.payload;
  if (!item || typeof item !== 'object') return;
  if (row.type === 'turn_context' || row.type === 'session_meta') {
    ctx.session.model ||= redactLine(item.model, 160);
    ctx.session.cwd ||= redactLine(item.cwd, 1024);
    return;
  }
  if (row.type === 'event_msg') {
    if (item.type === 'user_message') {
      const text = str(item.message).trim();
      if (text && !CODEX_WRAPPER.test(text)) b.userMessage(redactText(text), at);
    } else if (item.type === 'task_complete') {
      const text = textOf(item.last_agent_message);
      if (text.trim()) b.turnFor(at).finalText = bounded(text, NATIVE_LIMITS.report).text;
    } else if (item.type === 'turn_aborted') {
      b.turnFor(at).aborted = true;
    } else if (item.type === 'token_count') {
      const total = item.info?.total_token_usage ?? item.total_token_usage;
      const usage = total ?? item.info?.last_token_usage ?? item.usage;
      if (usage) {
        const turn = b.turnFor(at);
        const latest = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
        addUsage(latest, usage);
        if (total) {
          // Codex reports session-cumulative totals: a turn's usage is the delta since the previous turn
          turn.base ||= { ...(ctx.codexTotal || { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }) };
          ctx.codexTotal = latest;
          for (const key of Object.keys(latest)) turn.usage[key] = Math.max(0, latest[key] - (turn.base[key] || 0));
        } else for (const key of Object.keys(latest)) turn.usage[key] += latest[key];
      }
    } else if (item.type === 'exec_command_end') {
      const record = b.tools.get(str(item.call_id));
      if (record?.item && Number.isInteger(item.exit_code)) record.execExit = item.exit_code;
    }
    return;
  }
  if (row.type !== 'response_item') return;
  if (item.type === 'message') {
    const text = textOf(item.content);
    if (item.role === 'user') {
      const trimmed = text.trim();
      if (trimmed && !CODEX_WRAPPER.test(trimmed) && (!b.current || !b.current.activity)) b.userMessage(redactText(trimmed), at);
    } else if (item.role === 'assistant' && text.trim()) b.output(text, seq, at);
  } else if (item.type === 'reasoning') {
    b.thinking(textOf(item.summary) || textOf(item.content), seq, at);
  } else if (item.type === 'function_call' || item.type === 'custom_tool_call' || item.type === 'local_shell_call') {
    const rawArgs = item.type === 'custom_tool_call' ? item.input : item.type === 'local_shell_call' ? item.action : item.arguments;
    let args = typeof rawArgs === 'string' ? jsonValue(rawArgs) : rawArgs;
    if (args === undefined || args === null || typeof args !== 'object') {
      args = item.type === 'custom_tool_call' && typeof rawArgs === 'string' ? { input: rawArgs } : rawArgs ?? {};
    }
    const name = item.type === 'local_shell_call' ? 'local_shell' : str(item.name) || 'tool';
    b.call({ id: str(item.call_id || item.id), name, args, seq, at });
  } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
    const record = b.takeCall(str(item.call_id));
    const { text, exitCode, durationMs } = codexOutput(item.output);
    const code = Number.isInteger(exitCode) ? exitCode : Number.isInteger(record?.execExit) ? record.execExit : null;
    b.result(record, {
      seq, at, text, exitCode: record?.spec?.kind === 'command' ? code : null,
      isError: item.output?.success === false || (record?.spec?.kind !== 'command' && Number.isInteger(code) && code !== 0),
      durationMs: durationMs ?? (record?.at && at > record.at ? at - record.at : null),
      fallbackName: record ? '' : 'tool'
    });
  } else if (item.type === 'web_search_call') {
    const query = str(item.action?.query) || (Array.isArray(item.action?.queries) ? item.action.queries.join(' | ') : '');
    const record = b.call({ id: '', name: 'web_search', args: { query }, seq, at });
    b.takeCall('');
    b.result(record, { seq, at, text: '', cancelled: false, isError: item.status === 'failed' });
  }
}

const PARSERS = { antigravity: parseAntigravity, claude: parseClaude, codex: parseCodex };

/* ---------------------------------------- budgeting ---------------------------------------- */

function itemSize(item) {
  return JSON.stringify(item).length;
}

function compactItem(item) {
  const payload = { ...item.payload };
  if (typeof payload.inputPreview === 'string') payload.inputPreview = truncateHeadTail(payload.inputPreview, 600).text;
  if (typeof payload.output === 'string') payload.output = truncateHeadTail(payload.output, 1200).text;
  if (typeof payload.error === 'string') payload.error = truncateHeadTail(payload.error, 1200).text;
  if (typeof payload.text === 'string' && item.type !== 'text_done') payload.text = truncateHeadTail(payload.text, 1500).text;
  payload.compacted = true;
  return { ...item, payload };
}

/** Keep the newest process steps whole: older bodies are trimmed first, then the oldest items dropped. */
function budgetItems(items, turnNumber) {
  let list = items;
  let omitted = 0;
  if (list.length > NATIVE_LIMITS.turnItems) {
    omitted = list.length - NATIVE_LIMITS.turnItems;
    list = list.slice(omitted);
  }
  const sizes = list.map(itemSize);
  let total = sizes.reduce((sum, size) => sum + size, 0);
  if (total > NATIVE_LIMITS.turnBytes) {
    list = list.slice();
    for (let index = 0; index < list.length - 1 && total > NATIVE_LIMITS.turnBytes; index += 1) {
      if (sizes[index] < 2048) continue;
      const next = compactItem(list[index]);
      const size = itemSize(next);
      total += size - sizes[index];
      sizes[index] = size;
      list[index] = next;
    }
    let drop = 0;
    while (total > NATIVE_LIMITS.turnBytes && drop < list.length - 1) {
      total -= sizes[drop];
      drop += 1;
    }
    if (drop) {
      omitted += drop;
      list = list.slice(drop);
    }
  }
  if (!omitted) return list;
  const first = list[0];
  return [{
    seq: Math.max(0, (first?.seq || 1) - 1), updatedSeq: Math.max(0, (first?.seq || 1) - 1), runId: first?.runId,
    itemId: `native-omitted-${turnNumber}`, createdAt: first?.createdAt, type: 'thinking_done', status: 'done',
    payload: { text: `较早的 ${omitted} 项过程记录过长，已省略（完整内容见宿主原生页面）`, milestone: true }
  }, ...list];
}

/* ------------------------------------------- entry ------------------------------------------- */

/**
 * Parse normalized transcript entries `{ offset, row, fullFields? }` (byte offset of the source line).
 * Returns `{ turns, raw, session: { model, cwd }, preamble }`; status-dependent decoration is applied
 * later by `finalizeNativeTurns` so the parse itself can be cached by log identity.
 */
export function parseNativeTranscript({ host, entries, sessionId, parentId = '', fallbackCreatedAt = 0, omittedBytes = 0 }) {
  const parse = PARSERS[host];
  const builder = createBuilder({ host, sessionId, parentId });
  const ctx = { session: { model: '', cwd: '' }, messageUsage: new Map(), parentId };
  let lastAt = fallbackCreatedAt;
  if (parse) {
    for (const entry of entries) {
      const row = entry?.row;
      if (!row || typeof row !== 'object') continue;
      const at = timeOf(row.timestamp ?? row.created_at ?? row.createdAt) || lastAt;
      lastAt = at;
      try {
        parse({ row, seq: (Number(entry.offset) + 1) * SEQ_STRIDE, at, fullFields: entry.fullFields }, builder, ctx);
      } catch {}
    }
  }
  const turns = builder.turns.map(turn => ({
    number: turn.number, runId: turn.runId, prompt: turn.prompt, createdAt: turn.createdAt, lastAt: turn.lastAt,
    usage: turn.usage, finalText: turn.finalText, reportText: turn.reportText, focus: turn.focus, error: turn.error,
    aborted: turn.aborted, toolCount: turn.items.filter(item => item.type.startsWith('tool_call')).length,
    items: budgetItems(turn.items, turn.number)
  }));
  if (omittedBytes > 0 && turns[0]) {
    turns[0].items = [{
      seq: 0, updatedSeq: 0, runId: turns[0].runId, itemId: 'native-window', createdAt: turns[0].createdAt,
      type: 'thinking_done', status: 'done',
      payload: { text: `日志过大，仅读取了最近的记录（跳过开头 ${Math.round(omittedBytes / 1024 / 1024)} MB）`, milestone: true }
    }, ...turns[0].items];
  }
  return {
    turns,
    raw: builder.raw.length > NATIVE_LIMITS.rawItems ? builder.raw.slice(-NATIVE_LIMITS.rawItems) : builder.raw,
    session: ctx.session,
    preamble: builder.preamble
  };
}

/**
 * Apply the live session state to a (possibly cached) parse: run statuses, pending tool calls of the
 * running latest turn, timings and the run objects the UI consumes. Never mutates `parsed`.
 */
export function finalizeNativeTurns(parsed, session, fallback = {}) {
  const status = session.status === 'archived' ? 'completed' : session.status || 'completed';
  const running = status === 'running';
  const turns = parsed?.turns?.length ? parsed.turns : [{
    number: 1, runId: nativeRunId(session.sessionId, 1), prompt: '', createdAt: 0, lastAt: 0, items: [],
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    finalText: '', reportText: '', focus: '', error: '', aborted: false, toolCount: 0
  }];
  const runs = [];
  const runItems = new Map();
  turns.forEach((turn, index) => {
    const latest = index === turns.length - 1;
    const turnStatus = latest ? status : turn.aborted ? 'interrupted' : 'completed';
    const live = latest && running;
    const items = turn.items.map(item => {
      if (!item.pending) return item;
      const { pending, ...rest } = item;
      return live
        ? { ...rest, status: 'running' }
        : {
            ...rest, type: 'tool_call_update', status: 'neutral',
            payload: { ...rest.payload, classification: { displayState: 'neutral', displayCategory: 'no-result', displayLabel: '未返回结果', diagnostic: '' } }
          };
    });
    let prompt = redactText(turn.prompt || (index === 0 ? parsed?.preamble || fallback.prompt || '' : ''));
    prompt = prompt.slice(0, NATIVE_LIMITS.prompt);
    const finalOutput = truncateHeadTail(redactText(turn.reportText || turn.finalText || (latest ? fallback.output || '' : '')), NATIVE_LIMITS.report).text;
    const startedAt = turn.createdAt || session.createdAt || 0;
    const nextStart = turns[index + 1]?.createdAt || 0;
    const endedAt = latest ? (running ? null : session.updatedAt || turn.lastAt || null) : (turn.lastAt || nextStart || null);
    let statusLine = '';
    if (live) {
      const active = [...items].reverse().find(item => item.status === 'running');
      statusLine = active ? `正在${active.payload.actionLabel || '调用'} ${active.payload.target || active.payload.name || ''}`.trim() : turn.focus;
    }
    const failedEnd = latest && status === 'failed' && turn.error;
    runs.push({
      runId: turn.runId, sessionId: session.sessionId, turn: turn.number, status: turnStatus, backend: session.backend,
      role: session.role, model: session.model, prompt, promptSummary: prompt.slice(0, 500), promptChars: prompt.length,
      promptTruncated: prompt.length > 500, finalOutput, finalText: finalOutput, usage: { ...turn.usage },
      lastSeq: items.reduce((max, item) => Math.max(max, item.updatedSeq ?? item.seq ?? 0), 0),
      toolCount: turn.toolCount, createdAt: startedAt, startedAt, endedAt,
      ...(statusLine ? { statusLine } : {}),
      ...(failedEnd ? { errorMessage: turn.error } : {})
    });
    runItems.set(turn.runId, items);
  });
  return { runs, runItems };
}
