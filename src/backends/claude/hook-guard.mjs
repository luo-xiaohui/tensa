#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, normalize } from 'node:path';
import { canonicalPath, checkProtectedPath, isSubPath, WRITE_TOOLS } from './guard-policy.mjs';

/**
 * Standalone fail-closed hook guard for Claude Code (`SessionStart` + `PreToolUse`).
 * Bundled to dist/hook-guard.mjs.
 * - Accepts --policy <path> and --policy-sha <hex> from the immutable shell wrapper (not subagent env!).
 * - Any parse error, policy SHA mismatch, unknown tool, or protected path violation exits with code 2.
 */

function readStdin() {
  return new Promise((resolveIn, rejectIn) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      raw += chunk;
      if (raw.length > 4 * 1024 * 1024) {
        rejectIn(new Error('Hook stdin exceeded 4MB limit'));
      }
    });
    process.stdin.on('end', () => resolveIn(raw));
    process.stdin.on('error', rejectIn);
  });
}

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? (process.argv[idx + 1] || '') : '';
}

function block(reason) {
  const message = reason.includes('agy-subagents guardrail') ? reason : `agy-subagents guardrail: ${reason}`;
  process.stderr.write(JSON.stringify({ decision: 'block', reason: message }) + '\n');
  process.exit(2);
}

function allow(extra = {}) {
  process.stdout.write(JSON.stringify({ decision: 'approve', agyGuard: 'allow', ...extra }) + '\n');
  process.exit(0);
}

async function handleSessionStart(input) {
  const handshakeFile = getArg('--handshake-file') || process.env.AGY_CLAUDE_HANDSHAKE_FILE || '';
  const runId = getArg('--run-id') || process.env.AGY_CLAUDE_RUN_ID || '';
  const nonce = getArg('--nonce') || process.env.AGY_CLAUDE_HANDSHAKE_NONCE || '';
  const policyVersion = getArg('--policy-version') || process.env.AGY_CLAUDE_POLICY_VERSION || '1';
  if (!handshakeFile || !runId || !nonce) {
    block('Missing SessionStart handshake parameters.');
  }
  mkdirSync(dirname(handshakeFile), { recursive: true, mode: 0o700 });
  const payload = {
    runId,
    sessionId: input?.session_id || '',
    cwd: input?.cwd || '',
    policyVersion,
    nonce,
    pid: process.pid,
    at: new Date().toISOString()
  };
  const tmp = `${handshakeFile}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(payload) + '\n', { mode: 0o600 });
  renameSync(tmp, handshakeFile);
  allow({ continue: true });
}

const WORKSPACE_WRITE_TOOLS = new Set([
  'Read', 'Glob', 'Grep', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'
]);
const WEB_TOOLS = new Set(['WebSearch', 'WebFetch']);

const BUILTIN_TOOLS = new Set([
  'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash',
  'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch', 'TodoRead', 'TodoWrite',
  'Task', 'Agent', 'Skill', 'ToolSearch', 'AskUserQuestion'
]);

const FORK_BOMB_RE = /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/;
const SHELL_SEP_RE = /^(?:;|&&|\|\||\||&|\(|\)|<|>|\n)$/;

function tokenizeShellSegments(command) {
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote && (quote === "'" || command[i - 1] !== '\\')) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      cur += command[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '(' || ch === ')') {
      if (cur) { tokens.push(cur); cur = ''; }
      tokens.push(';');
      continue;
    }
    if ((ch === '&' || ch === '|') && command[i + 1] === ch) {
      if (cur) { tokens.push(cur); cur = ''; }
      tokens.push(ch + ch);
      i++;
      continue;
    }
    if (ch === '|' || ch === '&') {
      if (cur) { tokens.push(cur); cur = ''; }
      tokens.push(ch);
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);

  const segments = [[]];
  for (const tok of tokens) {
    if (SHELL_SEP_RE.test(tok)) {
      if (segments.at(-1).length > 0) segments.push([]);
    } else {
      segments.at(-1).push(tok);
    }
  }
  return segments.filter(s => s.length > 0);
}

function inspectBashCommand(cmd, policy) {
  if (!cmd.trim()) block('Empty Bash command.');
  if (FORK_BOMB_RE.test(cmd)) block('Fork bomb blocked.');

  const home = homedir();
  const homeLower = home.toLowerCase();
  const protectedRootsLower = new Set(['/', '/users', '/system', '/applications', homeLower]);
  const homeSpellings = new Set(['~', `~${basename(home)}`, '$HOME', '${HOME}', '~/', '$HOME/', '${HOME}/']);

  const segments = tokenizeShellSegments(cmd);
  let bashCwd = policy.effectiveCwd;
  for (const seg of segments) {
    for (const token of seg) {
      // Inspect explicit path operands, including common assignment and redirect forms.
      for (const value of token.split(/[<>=]/)) {
        const path = value.replace(/^\$(?:HOME|\{HOME\})(?=\/|$)/, home);
        const prefix = globPrefix(path) || (path ? '.' : '');
        if (!prefix || prefix.startsWith('-')) continue;
        const check = checkProtectedPath(prefix, policy, { write: true, base: bashCwd });
        if (check.blocked) block(check.reason);
      }
    }
    let idx = 0;
    while (idx < seg.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[idx])) idx++;
    if (idx < seg.length && (seg[idx] === 'sudo' || seg[idx] === 'env' || seg[idx] === 'command')) {
      idx++;
      while (idx < seg.length && (seg[idx].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[idx]))) idx++;
    }
    if (idx >= seg.length) continue;

    const prog = basename(seg[idx]);
    const args = seg.slice(idx + 1);
    if (prog === 'cd') {
      const target = args[0]?.replace(/^\$(?:HOME|\{HOME\})(?=\/|$)/, home) || home;
      bashCwd = canonicalPath(target, bashCwd);
      const check = checkProtectedPath(bashCwd, policy, { write: true });
      if (check.blocked) block(check.reason);
    }

    // Block destructive system commands ONLY when executed as the command (never blocks `rg shutdown src/`!)
    if (['shutdown', 'reboot', 'halt', 'mkfs'].includes(prog) || prog.startsWith('mkfs.')) {
      block(`Destructive system command "${prog}" blocked.`);
    }
    if (prog === 'diskutil' && args[0] && /^(?:erase|partitiondisk|zerodisk|secureerase)/i.test(args[0])) {
      block('Destructive diskutil operation blocked.');
    }
    if (prog === 'dd' && args.some(a => /^of=\/dev\/r?disk/i.test(a))) {
      block('Raw disk write blocked.');
    }
    if (prog === 'find' && args.includes('-delete')) {
      const targetArg = args[0] || '';
      const normT = normalize(targetArg).toLowerCase();
      if (homeSpellings.has(targetArg) || protectedRootsLower.has(normT) || normT === homeLower) {
        block('Destructive find -delete on protected root blocked.');
      }
    }
    if (prog === 'rm') {
      const opts = new Set();
      const targets = [];
      let parseOpts = true;
      for (const a of args) {
        if (parseOpts && a === '--') parseOpts = false;
        else if (parseOpts && a === '--recursive') opts.add('r');
        else if (parseOpts && a === '--force') opts.add('f');
        else if (parseOpts && a.startsWith('-')) {
          for (const ch of a.slice(1).toLowerCase()) opts.add(ch);
        } else {
          targets.push(a);
        }
      }
      if (opts.has('r') && opts.has('f')) {
        for (const t of targets) {
          const cleanT = t.replace(/\/+$/, '') || '/';
          const normT = normalize(cleanT).toLowerCase();
          const wildcardRoot = normT.endsWith('/*') ? (normT.slice(0, -2) || '/') : '';
          if (
            protectedRootsLower.has(normT)
            || homeSpellings.has(t)
            || homeSpellings.has(cleanT)
            || ['*', '.*', './*'].includes(cleanT)
            || (wildcardRoot && (protectedRootsLower.has(wildcardRoot) || homeSpellings.has(wildcardRoot)))
          ) {
            block(`Recursive forced deletion of protected target "${t}" blocked.`);
          }
        }
      }
    }

    // Block macOS Keychain secret extraction via `security` CLI (scan ALL args, not just args[0]!)
    if (prog === 'security') {
      const blockedSecSubs = new Set(['find-generic-password', 'find-internet-password', 'dump-keychain', 'export', 'find-key']);
      const hitSub = args.find(a => blockedSecSubs.has(a.toLowerCase()));
      if (hitSub) {
        block(`Keychain credential extraction command "security ${hitSub}" is blocked by agy-subagents guardrail.`);
      }
    }

    // In worktree mode, daemon owns git metadata/shared ref mutations (handles `git -C ...` & `git -c ...`!)
    if (policy.worktreeActive && prog === 'git') {
      let gIdx = 0;
      while (gIdx < args.length && args[gIdx].startsWith('-')) {
        const flag = args[gIdx];
        if (flag === '-c' && args[gIdx + 1]) {
          const kv = args[gIdx + 1].toLowerCase();
          if (kv.startsWith('alias.') || kv.startsWith('core.fsmonitor') || kv.startsWith('core.hookspath') || kv.startsWith('core.sshcommand')) {
            block(`Git config override "${args[gIdx + 1]}" is blocked during worktree isolation.`);
          }
          gIdx += 2;
        } else if (['-C', '--git-dir', '--work-tree', '--namespace'].includes(flag)) {
          gIdx += 2;
        } else {
          gIdx += 1;
        }
      }
      const sub = (args[gIdx] || '').toLowerCase();
      const subArgs = args.slice(gIdx + 1);
      const blockedSubs = new Set([
        'push', 'commit', 'switch', 'merge', 'rebase', 'reset', 'stash',
        'fetch', 'pull', 'config', 'worktree', 'tag', 'update-ref', 'gc', 'prune', 'cherry-pick', 'am'
      ]);
      if (blockedSubs.has(sub)) {
        block(`Git metadata/ref command "git ${sub}" is reserved for tensad during worktree isolation.`);
      }
      if (sub === 'branch' && !subArgs.every(a => ['-a', '--all', '-l', '--list', '--show-current', '-v', '-vv', '-r', '--remotes'].includes(a))) {
        block('Mutating "git branch" is reserved for tensad during worktree isolation.');
      }
      if (sub === 'checkout' && !subArgs.includes('--')) {
        block('Switching branches via "git checkout" is reserved for tensad during worktree isolation.');
      }
    }
  }

  // Embedded shell snippets can name protected roots inside an otherwise opaque argument.
  const dequotedLower = cmd.replace(/['"\\]/g, '').toLowerCase();
  const bashRoots = new Set([...(policy.hardDeniedRoots || []), ...(policy.writeProtectedRoots || [])]);
  for (const root of bashRoots) {
    if (root === policy.worktreeDataRoot) continue;
    const spellings = [root];
    if (isSubPath(root, home)) {
      const suffix = root.slice(home.length);
      spellings.push('~' + suffix, '$HOME' + suffix, '${HOME}' + suffix, '~' + basename(home) + suffix);
    }
    for (const path of spellings) {
      const literal = path.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(?:^|[\\s=<>;|&()])${literal}(?=$|[\\s/;|&()<>])`).test(dequotedLower)) {
        block(`Bash command references protected path (${root}).`);
      }
    }
  }
  for (const marker of policy.bashDeniedSubstrings || []) {
    if (marker && dequotedLower.includes(marker.toLowerCase())) {
      block(`Bash command references protected path (${marker}).`);
    }
  }
  // Block subshell/eval wrappers attempting destructive wipes or Keychain credential theft
  if (/\b(?:bash|sh|zsh|dash|ksh)\s+-[a-z]*c\b|\beval\b/i.test(dequotedLower)) {
    if (/\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r|\bfind\s+(?:~|\/|\$home|\$\{home\})\b.*-delete|\bsecurity\b.*\b(?:find-generic-password|find-internet-password|dump-keychain)\b/i.test(dequotedLower)) {
      block('Destructive or credential-extracting command inside subshell/eval is blocked by agy-subagents guardrail.');
    }
  }
}

const GLOB_META = /[*?\[\]{}()]/;

function globPrefix(pattern) {
  pattern = pattern.replace(/\\(.)/g, '$1');
  const segments = pattern.split('/');
  const firstGlob = segments.findIndex(segment => GLOB_META.test(segment));
  if (firstGlob === -1) return pattern;
  return segments.slice(0, firstGlob).join('/') || (pattern.startsWith('/') ? '/' : '');
}

function checkSearchPattern(pattern, policy, base, { search = true } = {}) {
  const segments = pattern.split('/');
  const firstGlob = segments.findIndex(segment => GLOB_META.test(segment));
  if (firstGlob !== -1 && segments.slice(firstGlob).some(segment => segment === '..' || segment.includes('..') && /[{}()]/.test(segment))) {
    block('A search pattern can only traverse ".." before its first wildcard under agy-subagents guardrail.');
  }
  const prefix = globPrefix(pattern) || '.';
  const check = checkProtectedPath(prefix, policy, { search, base });
  if (check.blocked) block(check.reason);

  // Also check the filename pattern itself for explicit sensitive requests (.env.*, *.log).
  const explicit = checkProtectedPath(pattern, policy, { base });
  if (explicit.blocked) block(explicit.reason);
}

function handlePreToolUse(input) {
  const policyFile = getArg('--policy') || process.env.AGY_CLAUDE_POLICY_FILE || '';
  const expectedSha = getArg('--policy-sha') || '';
  if (!policyFile || !existsSync(policyFile)) {
    block('Missing policy file; failing closed.');
  }
  let rawPolicy;
  try {
    rawPolicy = readFileSync(policyFile);
  } catch (err) {
    block(`Failed to read policy file: ${err.message}`);
  }
  if (expectedSha) {
    const actualSha = createHash('sha256').update(rawPolicy).digest('hex');
    if (actualSha !== expectedSha) {
      block('Policy file SHA-256 integrity mismatch; failing closed.');
    }
  }
  let policy;
  try {
    policy = JSON.parse(rawPolicy.toString('utf8'));
  } catch (err) {
    block(`Failed to parse policy file: ${err.message}`);
  }

  const toolName = String(input?.tool_name || '').trim();
  const toolInput = input?.tool_input;
  if (!toolName || !toolInput || typeof toolInput !== 'object') {
    block('Malformed PreToolUse payload (missing tool_name or tool_input).');
  }

  let allowedTools;
  if (policy.permission === 'read-only') {
    allowedTools = new Set(['Read', 'Glob', 'Grep', ...(policy.allowWebSearch === true ? ['WebSearch', 'WebFetch'] : [])]);
  } else if (policy.permission === 'workspace-write') {
    allowedTools = new Set(WORKSPACE_WRITE_TOOLS);
  } else {
    allowedTools = new Set([...BUILTIN_TOOLS, ...(policy.allowedExtraTools || [])].filter(t => !WEB_TOOLS.has(t)));
  }
  if (!allowedTools.has(toolName)) {
    block(`Tool "${toolName}" is not in the active agy-subagents tool whitelist.`);
  }

  const pathCandidates = [];
  for (const key of ['file_path', 'path', 'notebook_path', 'target_file']) {
    if (typeof toolInput[key] === 'string' && toolInput[key].trim()) {
      pathCandidates.push(toolInput[key].trim());
    }
  }
  const searchBase = typeof toolInput.path === 'string' && toolInput.path.trim()
    ? canonicalPath(toolInput.path, policy.effectiveCwd)
    : policy.effectiveCwd;
  if (toolName === 'Grep' || toolName === 'Glob') {
    const rawBase = typeof toolInput.path === 'string' && toolInput.path.trim()
      ? toolInput.path : policy.effectiveCwd;
    const globPattern = toolName === 'Glob' && typeof toolInput.pattern === 'string' ? toolInput.pattern.trim() : '';
    const check = checkProtectedPath(rawBase, policy, { search: !globPattern });
    if (check.blocked) block(check.reason);
    if (globPattern) checkSearchPattern(globPattern, policy, searchBase);
    if (toolName === 'Grep' && typeof toolInput.glob === 'string' && toolInput.glob.trim()) {
      checkSearchPattern(toolInput.glob.trim(), policy, searchBase, { search: false });
    }
  }

  for (const rawPath of pathCandidates) {
    const check = checkProtectedPath(rawPath, policy, { write: WRITE_TOOLS.has(toolName) });
    if (check.blocked) {
      block(check.reason);
    }
    if (WRITE_TOOLS.has(toolName)) {
      const lowerParts = check.canonical.toLowerCase().split('/');
      const gitIdx = lowerParts.lastIndexOf('.git');
      if (gitIdx >= 0 && ['hooks', 'config'].includes(lowerParts[gitIdx + 1] || '')) {
        block(`Write to .git/${lowerParts[gitIdx + 1]} is blocked by agy-subagents guardrail.`);
      }
      const canonCwd = canonicalPath(policy.effectiveCwd);
      if ((policy.permission === 'workspace-write' || policy.permission === 'workspace-exec') && !isSubPath(check.canonical, canonCwd)) {
        block(`Write outside effective workspace (${canonCwd}) is blocked in ${policy.permission} mode: ${check.canonical}`);
      }
      // In worktree mode, ALWAYS forbid writing to original source repo regardless of permission tier!
      if (policy.forbidSourceCwd) {
        const canonSrc = canonicalPath(policy.forbidSourceCwd);
        if (isSubPath(check.canonical, canonSrc) && !isSubPath(check.canonical, canonCwd)) {
          block(`Write to original source repository (${canonSrc}) is blocked during worktree isolation.`);
        }
      }
    }
  }

  if (toolName === 'Bash') {
    inspectBashCommand(typeof toolInput.command === 'string' ? toolInput.command : '', policy);
  }

  allow();
}

async function main() {
  const mode = getArg('--mode');
  const raw = await readStdin();
  let input = {};
  if (raw.trim()) {
    try {
      input = JSON.parse(raw);
    } catch (err) {
      block(`Invalid JSON stdin to hook-guard: ${err.message}`);
    }
  }
  if (mode === 'session-start') {
    await handleSessionStart(input);
  } else if (mode === 'pre-tool-use') {
    handlePreToolUse(input);
  } else {
    block(`Unknown hook-guard mode: ${mode}`);
  }
}

main().catch(err => {
  block(`Unhandled hook-guard exception: ${err?.message || err}`);
});
