import { relative, resolve, isAbsolute, sep } from 'node:path';
import { redactText } from '../shared/redact.mjs';

const writers = new Set(['Write','Edit','MultiEdit','NotebookEdit','write_file','edit_file','sed_file',
  'write_to_file','replace_file_content','multi_replace_file_content','notebook_edit','replace','write_text_file','fs_write','fs_edit','edit','write']);
const commands = new Set(['Bash','shell','command','commandExecution','command_execution','run_command',
  'run_shell_command','exec_command','execute_command','terminal','run_shell','job_start','execute']);
const readers = new Set(['Read','read_file','view_file','read_text_file','fs_read','read']);
const searches = new Set(['Grep','Glob','grep','glob','grep_search','find_by_name','search_files','search','搜索']);

export function handoffToolLabel(name) {
  if (name === 'fileChange' || name === 'file_change') return '修改文件';
  if (commands.has(name)) return '执行命令';
  if (writers.has(name)) return '编辑文件';
  if (readers.has(name)) return '读取文件';
  if (searches.has(name)) return '搜索文件';
  return '工具操作';
}

const inside = path => path && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);

function targets(payload) {
  const { name, args = {}, target } = payload;
  if (payload.truncated || payload.argsTruncated || payload.targetTruncated) return [];
  if (name === 'file_change' || name === 'fileChange') {
    let changes = payload.changes ?? args?.changes;
    if (!changes && payload.output) {
      try {
        const parsed = JSON.parse(payload.output);
        changes = parsed?.changes ?? parsed;
      } catch { return []; }
    }
    if (Array.isArray(changes)) return changes.map(c => c?.path);
    if (changes != null) return [];
  }
  const arg = args?.file_path ?? args?.notebook_path ?? args?.TargetFile ?? args?.Path ?? args?.path ?? args?.file;
  if (arg) return [arg];
  // Both Codex transports slice target to 120, independently of the output truncation flag.
  const max = name === 'fs_write' || name === 'fs_edit' ? 200 : 120;
  return target && target.length < max ? [target] : [];
}

export function attributeChanges({ cwd, root = cwd, events, changes, coverage = 'complete', conflict = false }) {
  const claims = new Set(), uncertain = new Set(), toolHints = [];
  const paths = new Set(changes.map(c => c.path));
  function normalize(value) {
    if (typeof value !== 'string' || !value || !value.isWellFormed() || value !== redactText(value)
        || /[\x00-\x1f…\uFFFD]|\.\.\.$|redacted|truncated/i.test(value)) return null;
    if (value.split(sep).includes('..')) return null;
    const full = resolve(cwd, value);
    const path = relative(root, full);
    return inside(relative(cwd, full)) && inside(path) ? path : null;
  }
  for (const event of events) {
    if (!['tool_call','tool_call_update'].includes(event.type)) continue;
    const p = event.payload || {};
    const name = p.name;
    const write = writers.has(name) || name === 'file_change' || name === 'fileChange';
    if (typeof name !== 'string' || !name) continue;
    const status = p.isError || event.isError || event.status === 'error' ? 'error'
      : event.status === 'ok' ? 'ok' : 'unknown';
    const files = write && !event.truncated ? targets(p).map(normalize) : [];
    const mismatched = files.length && typeof p.target === 'string' && p.target && p.target.length < 120 &&
      normalize(p.target) !== files[0];
    if (!files.length || mismatched || files.some(path => !path)) {
      if (mismatched) {
        uncertain.add(normalize(p.target));
        for (const path of files) uncertain.add(path);
      }
      toolHints.push({ name, status });
      continue;
    }
    for (const path of files) {
      if (status === 'ok') claims.add(path);
      else uncertain.add(path);
      // Never publish a tool-only path: it may be ignored or have been restored.
      if (status !== 'ok' || !paths.has(path)) toolHints.push({ name, status });
    }
  }
  const confirmedWrites = [], workspaceChanges = [];
  for (const change of changes) {
    if (coverage === 'complete' && !conflict && claims.has(change.path) && !uncertain.has(change.path))
      confirmedWrites.push(change);
    else workspaceChanges.push({ ...change, mixedOwnership: true });
  }
  return { confirmedWrites, workspaceChanges, mixedOwnership: !!workspaceChanges.length, toolHints };
}
