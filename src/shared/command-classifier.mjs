import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)$/;
const SEARCH_CMDS = new Set(['rg', 'grep', 'egrep', 'fgrep']);
const DIFF_CMDS = new Set(['diff', 'cmp']);
const TEST_CMDS = new Set(['test', '[']);
const SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

function isInsideGitRepo(cwd) {
  if (!cwd || typeof cwd !== 'string') return null;
  try {
    let cur = resolve(cwd);
    if (!existsSync(cur)) return null;
    while (true) {
      if (existsSync(join(cur, '.git'))) return true;
      const parent = dirname(cur);
      if (parent === cur) return false;
      cur = parent;
    }
  } catch {
    return null;
  }
}

/**
 * Simple shell tokenizer preserving quotes; returns null if compound/piped operators are present.
 * Allows stripping ONLY leading `cd <dir> &&`, leading `VAR=val` assignments, and a single
 * non-compound shell wrapper (`/bin/zsh -lc "..."`, `bash -lc "..."`, `sh -c "..."`).
 * NEVER strips `|` pipes (zsh vs pipefail mismatch risk).
 */
function extractSingleNonPipedCommand(rawCommand, depth = 0) {
  if (typeof rawCommand !== 'string') return null;
  let cmd = rawCommand.trim();
  if (!cmd) return null;

  // Strip a single leading `cd <dir> &&` (quoted or unquoted, no pipes/subshells)
  const leadingCd = cmd.match(/^cd\s+(?:"[^"]+"|'[^']+'|[^\s;&|]+)\s*&&\s*(.+)$/s);
  if (leadingCd) {
    cmd = leadingCd[1].trim();
  }

  // Scan tokens while rejecting any unquoted pipe, semicolon, &&, ||, newline, command substitution, or subshell
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (quote === "'" && ch === "'") {
        quote = null;
      } else if (quote === '"' && ch === '"') {
        quote = null;
      } else if (quote === '"' && ch === '\\' && /["\\$`]/.test(cmd[i + 1] || '')) {
        cur += cmd[++i];
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      cur += cmd[++i];
      continue;
    }
    // Reject any pipeline, compound operator, subshell, background, or command substitution
    if (ch === '|' || ch === ';' || ch === '&' || ch === '\n' || ch === '(' || ch === ')' || ch === '`') {
      return null;
    }
    if (ch === '$' && cmd[i + 1] === '(') {
      return null;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (quote) return null;
  if (cur) tokens.push(cur);

  // Strip leading VAR=val env assignments
  let idx = 0;
  while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx])) {
    idx++;
  }
  if (idx >= tokens.length) return null;
  // Strip `env VAR=val ...`
  if (tokens[idx] === 'env' || tokens[idx] === '/usr/bin/env') {
    idx++;
    while (idx < tokens.length && (tokens[idx].startsWith('-') || ENV_ASSIGN_RE.test(tokens[idx]))) {
      idx++;
    }
  }
  if (idx >= tokens.length) return null;
  const sliced = tokens.slice(idx);
  if (depth === 0 && SHELL_WRAPPERS.has(basename(sliced[0]))) {
    if (sliced.length === 3 && /^-[lc]*c[lc]*$/.test(sliced[1])) {
      return extractSingleNonPipedCommand(sliced[2], depth + 1);
    }
    if (sliced.length === 4 && (sliced[1] === '-l' || sliced[1] === '--login') && sliced[2] === '-c') {
      return extractSingleNonPipedCommand(sliced[3], depth + 1);
    }
  }
  return sliced;
}

/**
 * Display-only 3-state command classifier (v3.3 §5.3).
 * Never mutates raw exitCode or backend status.
 */
export function classifyCommandDisplay({
  command = '',
  exitCode = null,
  stderr = '',
  output = '',
  cwd = '',
  timedOut = false,
  cancelled = false,
  denied = false
} = {}) {
  const rawExit = typeof exitCode === 'number' ? exitCode : null;
  const errText = `${stderr || ''}\n${output || ''}`;

  if (denied) {
    return {
      rawExitCode: rawExit,
      displayState: 'error',
      displayCategory: 'denied',
      displayLabel: '权限被拒绝',
      diagnostic: ''
    };
  }
  if (cancelled) {
    return {
      rawExitCode: rawExit,
      displayState: 'neutral',
      displayCategory: 'cancelled',
      displayLabel: '已取消',
      diagnostic: ''
    };
  }
  if (timedOut) {
    return {
      rawExitCode: rawExit,
      displayState: 'error',
      displayCategory: 'timeout',
      displayLabel: '命令超时被终止',
      diagnostic: '命令执行超过单次超时上限被终止'
    };
  }
  if (rawExit === 0) {
    return {
      rawExitCode: 0,
      displayState: 'ok',
      displayCategory: 'ok',
      displayLabel: '完成',
      diagnostic: ''
    };
  }
  if (rawExit === null) {
    return {
      rawExitCode: null,
      displayState: 'error',
      displayCategory: 'unknown',
      displayLabel: '状态未知',
      diagnostic: ''
    };
  }

  const tokens = extractSingleNonPipedCommand(command);
  const prog = tokens ? basename(tokens[0]) : '';

  // Single non-piped command exit 1 neutral checks
  if (rawExit === 1 && tokens) {
    const fatalStderr = /permission denied|operation not permitted|no such file or directory|invalid option|unrecognized option|regex parse error|syntax error/i.test(stderr || '');
    if (SEARCH_CMDS.has(prog) && !fatalStderr) {
      return {
        rawExitCode: 1,
        displayState: 'neutral',
        displayCategory: 'no-match',
        displayLabel: '无匹配 (exit 1)',
        diagnostic: ''
      };
    }
    if (DIFF_CMDS.has(prog) && !fatalStderr) {
      return {
        rawExitCode: 1,
        displayState: 'neutral',
        displayCategory: 'has-diff',
        displayLabel: '有差异 (exit 1)',
        diagnostic: ''
      };
    }
    if (prog === 'git') {
      const hasDiff = tokens.includes('diff');
      const hasQuiet = tokens.includes('--quiet') || tokens.includes('--exit-code');
      if (hasDiff && hasQuiet && !fatalStderr) {
        return {
          rawExitCode: 1,
          displayState: 'neutral',
          displayCategory: 'has-diff',
          displayLabel: '有差异 (exit 1)',
          diagnostic: ''
        };
      }
    }
    if (TEST_CMDS.has(prog) && !fatalStderr) {
      return {
        rawExitCode: 1,
        displayState: 'neutral',
        displayCategory: 'condition-false',
        displayLabel: '条件为假 (exit 1)',
        diagnostic: ''
      };
    }
  }

  // Precise Git diagnostics (distinguish non-git repo vs sandbox restriction)
  if (prog === 'git' || /\bfatal:\s*not a git repository/i.test(errText)) {
    const notRepoText = /not a git repository/i.test(errText);
    const sandboxText = /operation not permitted|sandbox|read-only file system|unable to create .*\.lock/i.test(errText);
    const inRepo = isInsideGitRepo(cwd);
    // `git -C <dir>` and `git clone` do not depend on the current directory.
    const elsewhere = prog === 'git' && tokens.some((t, i) => i > 0 && /^(?:-C|--git-dir(?:=.*)?|--work-tree(?:=.*)?|clone|init)$/.test(t));
    if (notRepoText || (rawExit === 128 && inRepo === false && !sandboxText && !elsewhere)) {
      return {
        rawExitCode: rawExit,
        displayState: 'error',
        displayCategory: 'not-git-repo',
        displayLabel: `非 Git 仓库 (exit ${rawExit})`,
        diagnostic: '当前工作目录不是 Git 仓库'
      };
    }
    if (sandboxText) {
      return {
        rawExitCode: rawExit,
        displayState: 'error',
        displayCategory: 'sandbox-blocked',
        displayLabel: `沙盒限制 (exit ${rawExit})`,
        diagnostic: '沙盒阻止了 Git 锁文件或元数据写入（只读场景应注入 GIT_OPTIONAL_LOCKS=0）'
      };
    }
  }

  if (/operation not permitted|sandbox-exec|read-only file system/i.test(errText)) {
    return {
      rawExitCode: rawExit,
      displayState: 'error',
      displayCategory: 'sandbox-blocked',
      displayLabel: `沙盒限制 (exit ${rawExit})`,
      diagnostic: '命令触发了操作系统沙盒或只读文件系统限制'
    };
  }

  return {
    rawExitCode: rawExit,
    displayState: 'error',
    displayCategory: 'error',
    displayLabel: `退出码 ${rawExit}`,
    diagnostic: ''
  };
}
