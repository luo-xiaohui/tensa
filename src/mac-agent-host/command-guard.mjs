// POSIX shlex tokenizer and destructive shell command guardrail.
// Tokenize before checking command names and arguments.

import { posix } from 'node:path';
import { ToolError } from './errors.mjs';

const PUNCT_CHARS = new Set([';', '&', '|', '(', ')', '<', '>', '\n']);
const WHITESPACE = new Set([' ', '\t', '\r']);
const CMD_SEPARATORS = new Set([';', ';;', '&&', '&', '||', '|', '(', ')', '\n']);
const WRITE_REDIR_OPS = new Set(['>', '>>', '>|', '&>', '&>>', '<>']);
const ALL_REDIR_OPS = new Set(['>', '>>', '>|', '&>', '&>>', '<>', '<', '<<', '<<<']);
const FORK_BOMB_RE = /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/;
const DESTRUCTIVE_NAMES = new Set(['shutdown', 'reboot', 'halt', 'mkfs']);
const DISKUTIL_DESTRUCTIVE = new Set(['partitiondisk', 'zerodisk', 'secureerase']);
const RAW_DISK_OF_RE = /^of=\/(?:private\/)?dev\/r?disk/i;
const RAW_DISK_PATH_RE = /^\/(?:private\/)?dev\/r?disk/i;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const CONTROL_PREFIXES = new Set(['then', 'do', 'else', '!', '{', 'if', 'elif', 'while', 'until']);
const WRAPPERS = new Set(['sudo', 'env', 'command', 'exec', 'nohup', 'time', 'nice', 'timeout', 'xargs', 'caffeinate']);
const WRAPPER_OPTS_WITH_ARG = {
  sudo: new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U']),
  env: new Set(['-u', '-C', '-S']),
  exec: new Set(['-a']),
  nice: new Set(['-n']),
  timeout: new Set(['-k', '-s', '--kill-after', '--signal']),
  xargs: new Set(['-E', '-I', '-J', '-L', '-n', '-P', '-R', '-S', '-s', '-d']),
  caffeinate: new Set(['-t', '-w'])
};
const SSH_OPTS_WITH_ARG = new Set([
  '-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l',
  '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w'
]);
const SYSTEM_ROOTS = new Set([
  '/', '/users', '/system', '/applications', '/private', '/library', '/usr', '/bin', '/sbin', '/etc', '/var'
]);
const MAX_RECURSION_DEPTH = 4;

function decodeAnsiCQuoted(input, startIdx) {
  let i = startIdx;
  const n = input.length;
  let out = '';
  while (i < n && input[i] !== "'") {
    const ch = input[i];
    if (ch !== '\\') {
      out += ch;
      i++;
      continue;
    }
    i++;
    if (i >= n) throw new SyntaxError('Unterminated ANSI-C escape');
    const esc = input[i++];
    switch (esc) {
      case 'a': out += '\x07'; break;
      case 'b': out += '\b'; break;
      case 'e':
      case 'E': out += '\x1b'; break;
      case 'f': out += '\f'; break;
      case 'n': out += '\n'; break;
      case 'r': out += '\r'; break;
      case 't': out += '\t'; break;
      case 'v': out += '\v'; break;
      case '\\': out += '\\'; break;
      case "'": out += "'"; break;
      case '"': out += '"'; break;
      case '?': out += '?'; break;
      case 'x': {
        const hex = input.slice(i, i + 2).match(/^[0-9a-fA-F]{1,2}/)?.[0];
        if (!hex) { out += '\\x'; break; }
        i += hex.length;
        const code = parseInt(hex, 16);
        if (code === 0) throw new ToolError('Refused shell command containing NUL byte.');
        out += String.fromCharCode(code);
        break;
      }
      case 'u':
      case 'U': {
        const maxLen = esc === 'u' ? 4 : 8;
        const hex = input.slice(i, i + maxLen).match(/^[0-9a-fA-F]{1,8}/)?.[0];
        if (!hex) { out += '\\' + esc; break; }
        i += hex.length;
        const code = parseInt(hex, 16);
        if (code === 0) throw new ToolError('Refused shell command containing NUL byte.');
        out += code <= 0x10ffff ? String.fromCodePoint(code) : '';
        break;
      }
      case 'c': {
        if (i >= n) throw new SyntaxError('Unterminated control escape');
        const ctrl = input.charCodeAt(i++) & 0x1f;
        if (ctrl === 0) throw new ToolError('Refused shell command containing NUL byte.');
        out += String.fromCharCode(ctrl);
        break;
      }
      default: {
        if (esc >= '0' && esc <= '7') {
          let oct = esc;
          for (let k = 0; k < 2 && i < n && input[i] >= '0' && input[i] <= '7'; k++) {
            oct += input[i++];
          }
          const code = parseInt(oct, 8) & 0xff;
          if (code === 0) throw new ToolError('Refused shell command containing NUL byte.');
          out += String.fromCharCode(code);
        } else {
          out += '\\' + esc;
        }
        break;
      }
    }
  }
  if (i >= n || input[i] !== "'") throw new SyntaxError('No closing ANSI-C single quotation');
  if (out.includes('\0')) throw new ToolError('Refused shell command containing NUL byte.');
  return { text: out, nextIndex: i + 1 };
}

function readOperator(input, i) {
  const ch = input[i];
  const next = input[i + 1] ?? '';
  const next2 = input[i + 2] ?? '';
  if (ch === '&' && next === '>' && next2 === '>') return { text: '&>>', len: 3 };
  if (ch === '<' && next === '<' && next2 === '<') return { text: '<<<', len: 3 };
  if (ch === '&' && next === '&') return { text: '&&', len: 2 };
  if (ch === '|' && next === '|') return { text: '||', len: 2 };
  if (ch === '>' && (next === '>' || next === '|')) return { text: ch + next, len: 2 };
  if (ch === '&' && next === '>') return { text: '&>', len: 2 };
  if (ch === '<' && (next === '>' || next === '<')) return { text: ch + next, len: 2 };
  if (ch === ';' && next === ';') return { text: ';;', len: 2 };
  return { text: ch, len: 1 };
}

function lexShell(input) {
  const tokens = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    while (i < n && WHITESPACE.has(input[i])) i++;
    if (i >= n) break;

    // Strip unquoted backslash-newline line continuations.
    if (input[i] === '\\' && (input[i + 1] === '\n' || (input[i + 1] === '\r' && input[i + 2] === '\n'))) {
      i += input[i + 1] === '\r' ? 3 : 2;
      continue;
    }

    if (PUNCT_CHARS.has(input[i])) {
      const { text, len } = readOperator(input, i);
      tokens.push({ text, quoted: false, op: true });
      i += len;
      continue;
    }

    let text = '';
    let hasContent = false;
    let quoted = false;
    while (i < n && !WHITESPACE.has(input[i]) && !PUNCT_CHARS.has(input[i])) {
      const ch = input[i];
      if (ch === '$' && input[i + 1] === "'") {
        hasContent = true;
        quoted = true;
        const decoded = decodeAnsiCQuoted(input, i + 2);
        text += decoded.text;
        i = decoded.nextIndex;
      } else if (ch === "'") {
        hasContent = true;
        quoted = true;
        i++;
        while (i < n && input[i] !== "'") {
          text += input[i++];
        }
        if (i >= n) throw new SyntaxError('No closing single quotation');
        i++;
      } else if (ch === '"') {
        hasContent = true;
        quoted = true;
        i++;
        while (i < n && input[i] !== '"') {
          if (input[i] === '\\' && i + 1 < n) {
            const next = input[i + 1];
            if (next === '\r' && input[i + 2] === '\n') {
              i += 3;
              continue;
            }
            if (next === '"' || next === '\\' || next === '$' || next === '`' || next === '\n') {
              if (next !== '\n') text += next;
              i += 2;
              continue;
            }
          }
          text += input[i++];
        }
        if (i >= n) throw new SyntaxError('No closing double quotation');
        i++;
      } else if (ch === '\\') {
        hasContent = true;
        if (i + 1 < n) {
          if (input[i + 1] === '\n') {
            i += 2;
            continue;
          }
          if (input[i + 1] === '\r' && input[i + 2] === '\n') {
            i += 3;
            continue;
          }
          quoted = true;
          text += input[i + 1];
          i += 2;
        } else {
          throw new SyntaxError('No escaped character');
        }
      } else {
        hasContent = true;
        text += ch;
        i++;
      }
    }
    if (hasContent) {
      if (text.includes('\0')) throw new ToolError('Refused shell command containing NUL byte.');
      tokens.push({ text, quoted, op: false });
    }
  }

  return tokens;
}

/**
 * POSIX-compatible shlex tokenizer returning string tokens.
 * Throws SyntaxError on unterminated quotes (handled by caller fallback).
 */
export function shlexTokenize(input) {
  return lexShell(input).map(t => t.text);
}

function fallbackLex(command) {
  const tokens = [];
  const rawParts = command.split(/([;\n|&()]|&>>|&>|>>|>\||<>|>)/);
  for (const part of rawParts) {
    if (!part) continue;
    if (CMD_SEPARATORS.has(part) || ALL_REDIR_OPS.has(part)) {
      tokens.push({ text: part, quoted: false, op: true });
    } else {
      for (const word of part.split(/\s+/)) {
        if (word) tokens.push({ text: word, quoted: false, op: false });
      }
    }
  }
  return tokens;
}

function normPosixPath(target) {
  let normalized = posix.normalize(target);
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function stripDataVolumePrefix(p) {
  const lower = p.toLowerCase();
  if (lower === '/system/volumes/data') return '/';
  if (lower.startsWith('/system/volumes/data/')) {
    return p.slice('/system/volumes/data'.length) || '/';
  }
  return p;
}

function expandRmTarget(rawTarget, homeStr, homeBase) {
  let target = String(rawTarget);
  const normHome = normPosixPath(homeStr);
  if (target === '~' || target === `~${homeBase}` || target === '$HOME' || target === '${HOME}') {
    target = normHome;
  } else if (target.startsWith('~/')) {
    target = `${normHome}/${target.slice(2)}`;
  } else if (target.startsWith(`~${homeBase}/`)) {
    target = `${normHome}/${target.slice(homeBase.length + 2)}`;
  } else if (target.startsWith('$HOME/')) {
    target = `${normHome}/${target.slice(6)}`;
  } else if (target.startsWith('${HOME}/')) {
    target = `${normHome}/${target.slice(8)}`;
  }
  const normalized = normPosixPath(target);
  return stripDataVolumePrefix(normalized);
}

function cmdBaseName(tokenText) {
  const slashIdx = tokenText.lastIndexOf('/');
  const base = slashIdx >= 0 ? tokenText.slice(slashIdx + 1) : tokenText;
  return base.toLowerCase();
}

function stripCommandPrefixes(tokens) {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (!tok.quoted && ENV_ASSIGN_RE.test(tok.text)) {
      i++;
      continue;
    }
    const lower = cmdBaseName(tok.text);
    if (!tok.quoted && CONTROL_PREFIXES.has(lower)) {
      i++;
      continue;
    }
    if (WRAPPERS.has(lower)) {
      i++;
      const argOpts = WRAPPER_OPTS_WITH_ARG[lower];
      if (lower === 'timeout') {
        while (i < tokens.length && tokens[i].text.startsWith('-')) {
          const opt = tokens[i].text;
          i++;
          if (opt === '--') break;
          if (argOpts?.has(opt) && i < tokens.length) i++;
        }
        // Skip duration positional argument for timeout.
        if (i < tokens.length && /^\d/.test(tokens[i].text)) i++;
        continue;
      }
      while (i < tokens.length) {
        const cur = tokens[i];
        if (!cur.quoted && ENV_ASSIGN_RE.test(cur.text) && (lower === 'env' || lower === 'sudo')) {
          i++;
          continue;
        }
        if (cur.text === '--') {
          i++;
          break;
        }
        if (cur.text.startsWith('-') && cur.text.length > 1) {
          i++;
          if (argOpts?.has(cur.text) && i < tokens.length) i++;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

function extractShellScriptArg(operands) {
  for (let i = 0; i < operands.length; i++) {
    const arg = operands[i];
    if (arg === '--') break;
    if (arg === '-c' || (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg) && !arg.startsWith('--'))) {
      return operands[i + 1] ?? null;
    }
  }
  return null;
}

function extractSshRemoteCommand(operands) {
  let i = 0;
  while (i < operands.length) {
    const arg = operands[i];
    if (arg === '--') { i++; break; }
    if (arg.startsWith('-') && arg.length > 1) {
      i++;
      if (SSH_OPTS_WITH_ARG.has(arg) && i < operands.length) i++;
      continue;
    }
    break;
  }
  // Skip destination host operand.
  if (i >= operands.length) return null;
  i++;
  if (i >= operands.length) return null;
  return operands.slice(i).join(' ');
}

function checkRawDiskWriteOperands(name, operands) {
  if (name === 'dd') {
    if (operands.some(arg => RAW_DISK_OF_RE.test(arg))) {
      throw new ToolError('Refused a write to a raw disk.');
    }
    return;
  }
  if (name === 'tee') {
    let parseOptions = true;
    for (const arg of operands) {
      if (parseOptions && arg === '--') { parseOptions = false; continue; }
      if (parseOptions && arg.startsWith('-') && arg.length > 1) continue;
      if (RAW_DISK_PATH_RE.test(arg)) {
        throw new ToolError('Refused a write to a raw disk.');
      }
    }
    return;
  }
  if (name === 'cp' || name === 'mv') {
    const positionals = [];
    let parseOptions = true;
    for (let i = 0; i < operands.length; i++) {
      const arg = operands[i];
      if (parseOptions && arg === '--') { parseOptions = false; continue; }
      if (parseOptions && (arg === '-t' || arg === '--target-directory')) {
        const dest = operands[++i];
        if (dest && RAW_DISK_PATH_RE.test(dest)) {
          throw new ToolError('Refused a write to a raw disk.');
        }
        continue;
      }
      if (parseOptions && arg.startsWith('--target-directory=')) {
        const dest = arg.slice('--target-directory='.length);
        if (RAW_DISK_PATH_RE.test(dest)) {
          throw new ToolError('Refused a write to a raw disk.');
        }
        continue;
      }
      if (parseOptions && arg.startsWith('-') && arg.length > 1) continue;
      positionals.push(arg);
    }
    const dest = positionals[positionals.length - 1];
    if (dest && RAW_DISK_PATH_RE.test(dest)) {
      throw new ToolError('Refused a write to a raw disk.');
    }
  }
}

const FIND_ACTIONS = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const FIND_NAME_FILTERS = new Set(['-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex']);

// Unfiltered `find <protected root> -delete` is as destructive as `rm -rf` on that root.
function findDeletesProtectedRoot(operands, isProtected) {
  let i = 0;
  while (/^-[HLPEXdsx]+$/.test(operands[i] || '')) i++;
  const paths = [];
  for (; i < operands.length && !/^[-(!]/.test(operands[i]); i++) paths.push(operands[i]);
  if (!paths.some(isProtected)) return false;
  let destructive = false;
  for (; i < operands.length; i++) {
    const word = operands[i];
    if (FIND_NAME_FILTERS.has(word) && !/^[*.]*$/.test(operands[i + 1] || '')) return false;
    if (word === '-delete') destructive = true;
    if (FIND_ACTIONS.has(word)) {
      const name = cmdBaseName(operands[i + 1] || '');
      const end = operands.findIndex((part, at) => at > i && (part === ';' || part === '+'));
      const action = operands.slice(i + 2, end < 0 ? undefined : end).join(' ');
      if (name === 'rm' || (SHELL_INTERPRETERS.has(name) && /\brm\b/.test(action))) destructive = true;
    }
  }
  return destructive;
}

// The shell also runs backticks and `$(...)` inside double quotes, where the tokenizer sees plain text.
function commandSubstitutions(command) {
  const found = [];
  let double = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === '\\') { i++; continue; }
    if (ch === "'" && !double) {
      const end = command.indexOf("'", i + 1);
      if (end < 0) break;
      i = end;
      continue;
    }
    if (ch === '"') { double = !double; continue; }
    if (ch === '`') {
      let end = i + 1;
      while (end < command.length && command[end] !== '`') end += command[end] === '\\' ? 2 : 1;
      found.push(command.slice(i + 1, end).replace(/\\([`\\$])/g, '$1'));
      i = end;
    } else if (ch === '$' && command[i + 1] === '(' && command[i + 2] !== '(') {
      let level = 1, quote = '', end = i + 2;
      for (; end < command.length && level; end++) {
        const c = command[end];
        if (c === '\\') end++;
        else if (quote) { if (c === quote) quote = ''; }
        else if (c === "'" || c === '"') quote = c;
        else if (c === '(') level++;
        else if (c === ')') level--;
      }
      found.push(command.slice(i + 2, level ? end : end - 1));
      i = end - 1;
    }
  }
  return found.filter(part => part.trim());
}

function checkCommandInternal(command, home, depth) {
  if (typeof command !== 'string' || !command.trim()) {
    throw new ToolError('A nonempty shell command is required.');
  }
  if (command.includes('\0')) {
    throw new ToolError('Refused shell command containing NUL byte.');
  }
  if (FORK_BOMB_RE.test(command)) {
    throw new ToolError('Refused a fork bomb.');
  }

  if (depth < MAX_RECURSION_DEPTH) {
    for (const inner of commandSubstitutions(command)) checkCommandInternal(inner, home, depth + 1);
  }

  let tokens;
  try {
    tokens = lexShell(command);
  } catch (err) {
    if (err instanceof ToolError) throw err;
    tokens = fallbackLex(command);
  }

  const segments = [[]];
  for (const token of tokens) {
    if (token.op && CMD_SEPARATORS.has(token.text)) {
      segments.push([]);
    } else {
      segments[segments.length - 1].push(token);
    }
  }

  const homeStr = String(home);
  const normHome = stripDataVolumePrefix(normPosixPath(homeStr));
  const homeBase = posix.basename(normHome);
  const roots = new Set([...SYSTEM_ROOTS, normHome.toLowerCase()]);
  const forcedWildcards = new Set(['*', '.*', './*']);
  const isProtectedRoot = target => {
    const expanded = expandRmTarget(target, homeStr, homeBase);
    const root = expanded.endsWith('/*') ? expanded.slice(0, -2) || '/' : expanded;
    return roots.has(root.toLowerCase());
  };

  for (const rawSegment of segments) {
    if (!rawSegment.length) continue;

    // Inspect redirections and strip redirection ops + targets to isolate command words.
    const cmdWords = [];
    for (let i = 0; i < rawSegment.length; i++) {
      const tok = rawSegment[i];
      if (tok.op && ALL_REDIR_OPS.has(tok.text)) {
        // Pop preceding fd number (e.g. `2` in `2>/dev/disk0`) if present.
        if (cmdWords.length > 0 && !cmdWords[cmdWords.length - 1].quoted && /^\d+$/.test(cmdWords[cmdWords.length - 1].text)) {
          cmdWords.pop();
        }
        const target = rawSegment[i + 1];
        if (target && !target.op) {
          if (WRITE_REDIR_OPS.has(tok.text) && RAW_DISK_PATH_RE.test(target.text)) {
            throw new ToolError('Refused a write to a raw disk.');
          }
          i++; // consume redirection target
        }
        continue;
      }
      cmdWords.push(tok);
    }

    const stripped = stripCommandPrefixes(cmdWords);
    if (!stripped.length) continue;

    const name = cmdBaseName(stripped[0].text);
    const operands = stripped.slice(1).map(t => t.text);

    if (DESTRUCTIVE_NAMES.has(name) || name.startsWith('mkfs.') || name.startsWith('newfs_')) {
      throw new ToolError(`Refused destructive command ${name}.`);
    }

    if (name === 'launchctl' && operands[0]?.toLowerCase() === 'reboot') {
      throw new ToolError('Refused destructive launchctl reboot.');
    }

    if (name === 'diskutil' && operands.length > 0) {
      const action = operands[0].toLowerCase();
      const subAction = operands[1]?.toLowerCase() ?? '';
      if (
        action.startsWith('erase') ||
        DISKUTIL_DESTRUCTIVE.has(action) ||
        (action === 'apfs' && (subAction.startsWith('delete') || subAction.startsWith('erase')))
      ) {
        throw new ToolError('Refused destructive diskutil operation.');
      }
    }

    checkRawDiskWriteOperands(name, operands);

    if (depth < MAX_RECURSION_DEPTH) {
      if (SHELL_INTERPRETERS.has(name)) {
        const script = extractShellScriptArg(operands);
        if (script && script.trim()) {
          checkCommandInternal(script, home, depth + 1);
        }
      } else if (name === 'eval') {
        const evalArgs = operands[0] === '--' ? operands.slice(1) : operands;
        const joined = evalArgs.join(' ').trim();
        if (joined) {
          checkCommandInternal(joined, home, depth + 1);
        }
      } else if (name === 'ssh') {
        const remote = extractSshRemoteCommand(operands);
        if (remote && remote.trim()) {
          checkCommandInternal(remote, home, depth + 1);
        }
      }
    }

    if (name === 'find' && findDeletesProtectedRoot(operands, isProtectedRoot)) {
      throw new ToolError('Refused an unfiltered find deletion of a protected target.');
    }

    if (name !== 'rm') continue;

    const options = new Set();
    const targets = [];
    let parseOptions = true;

    for (const arg of operands) {
      if (parseOptions && arg === '--') {
        parseOptions = false;
      } else if (parseOptions && arg.startsWith('--')) {
        if (arg === '--recursive') options.add('r');
        else if (arg === '--force') options.add('f');
      } else if (parseOptions && arg.startsWith('-') && arg.length > 1) {
        for (const ch of arg.slice(1).toLowerCase()) {
          options.add(ch);
        }
      } else {
        targets.push(arg);
      }
    }

    if (!options.has('r')) continue;

    for (const target of targets) {
      const rawNorm = normPosixPath(target);
      if (options.has('f') && forcedWildcards.has(rawNorm)) {
        throw new ToolError('Refused recursive forced deletion of a protected target.');
      }
      const expanded = expandRmTarget(target, homeStr, homeBase);
      const wildcardRoot = expanded.endsWith('/*') ? expanded.slice(0, -2) : expanded;
      if (
        roots.has(expanded.toLowerCase()) ||
        (expanded.endsWith('/*') && (roots.has(wildcardRoot.toLowerCase()) || !wildcardRoot))
      ) {
        throw new ToolError(
          options.has('f')
            ? 'Refused recursive forced deletion of a protected target.'
            : 'Refused recursive deletion of a protected target.'
        );
      }
    }
  }
}

export function checkCommand(command, home) {
  checkCommandInternal(command, home, 0);
}
