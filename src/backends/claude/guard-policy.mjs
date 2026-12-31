import { readlinkSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path';
import { CLAUDE_PROTECTED_HOME_PATHS as PROTECTED_HOME_PATHS } from '../../shared/host-contract.mjs';

export const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SOURCE_DENY_PATTERNS = ['.git/config', '.git/**/config', '.env', '.env.*', '*.log'];

export function protectedHomeRoots(home = homedir()) {
  return PROTECTED_HOME_PATHS.map(path => join(home, path));
}

export function pathForms(rawPath, baseCwd = process.cwd()) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return [];
  const value = rawPath.trim();
  const expanded = value === '~' ? homedir() : value.replace(/^~\//, () => homedir() + '/');
  const absolute = isAbsolute(expanded) ? expanded : baseCwd + '/' + expanded;
  const lexical = resolve(absolute);

  // Resolve symlinks before normalizing "..". For a new file, resolve its existing parent.
  const missing = [];
  let prefix = absolute.replace(/\/+$/, '') || '/';
  let canonical = lexical;
  let symlinks = 0;
  while (true) {
    try {
      canonical = resolve(realpathSync.native(prefix), ...missing);
      break;
    } catch {
      // Native realpath also fails on a link to a file a write would create.
      try {
        const link = readlinkSync(prefix);
        if (++symlinks > 40) break;
        prefix = isAbsolute(link) ? link : dirname(prefix) + '/' + link;
        continue;
      } catch {}
      const slash = prefix.lastIndexOf('/');
      if (slash <= 0) break;
      missing.unshift(prefix.slice(slash + 1));
      prefix = prefix.slice(0, slash);
    }
  }
  return [...new Set([lexical, canonical])];
}

export function canonicalPath(rawPath, baseCwd) {
  return pathForms(rawPath, baseCwd).at(-1) || '';
}

export function isSubPath(target, root) {
  if (!target || !root) return false;
  const rel = relative(
    process.platform === 'darwin' ? root.toLowerCase() : root,
    process.platform === 'darwin' ? target.toLowerCase() : target
  );
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

const within = (targets, root) => {
  const roots = pathForms(root);
  return targets.length > 0 && targets.every(target => roots.some(dir => isSubPath(target, dir)));
};
const touches = (targets, root) => pathForms(root).some(dir => targets.some(target => isSubPath(target, dir)));
const contains = (targets, root) => pathForms(root).some(dir => targets.some(target => isSubPath(dir, target)));
const unique = values => [...new Set(values.filter(Boolean))];

export function checkProtectedPath(targetPath, policy, { write = false, search = false, base = policy.effectiveCwd } = {}) {
  const targets = pathForms(targetPath, base);
  const canonical = targets.at(-1) || '';
  const denied = path => ({
    blocked: true,
    canonical,
    reason: `Access to protected path "${path}" is blocked by Tensa guardrail.`
  });
  const source = (policy.readOnlyAllowedRoots || []).find(root => within(targets, root));
  const worktree = within(targets, policy.allowedWorktreeRoot);
  const worktreeDataRoot = policy.worktreeDataRoot ?? policy.hardDeniedRoots?.[0];
  for (const root of policy.hardDeniedRoots || []) {
    if (touches(targets, root)) {
      if (worktree && worktreeDataRoot === root) continue;
      if (!write && policy.permission === 'read-only' && source && policy.sourceReadExceptionRoots?.includes(root)) continue;
      return denied(root);
    }
    // A recursive search of an ancestor must not scan into a denied root. Claude's
    // Read deny rules filter sensitive filename patterns inside an allowed search.
    if (search && contains(targets, root)) return denied(root);
  }
  if (write) {
    const root = (policy.writeProtectedRoots || []).find(dir => touches(targets, dir));
    if (root) return denied(root);
  }
  for (const target of targets) {
    for (const { root, patterns } of policy.denyFirstSourceFiles || []) {
      if (!touches([target], root)) continue;
      const path = process.platform === 'darwin' ? target.toLowerCase() : target;
      if (patterns.some(pattern => {
        if (pattern.includes('/**/')) {
          const [dir, name] = pattern.split('/**/');
          const segments = path.split('/');
          return segments.at(-1) === name && segments.slice(0, -1).includes(dir);
        }
        const parts = pattern.split('/');
        const candidate = path.split('/').slice(-parts.length);
        // Gitignore wildcard rules include dotfiles, while matchesGlob skips leading dots.
        if (parts.at(-1).startsWith('*') && candidate.at(-1).startsWith('.')) {
          candidate[candidate.length - 1] = '_' + candidate.at(-1);
        }
        return matchesGlob(candidate.join('/'), pattern);
      })) return denied(target);
    }
  }
  return { blocked: false, canonical };
}

function pluginDirectory(cwd, pluginsDir) {
  if (!isSubPath(cwd, pluginsDir)) return '';
  const name = relative(pluginsDir, cwd).split(sep)[0];
  return /^[a-z0-9][a-z0-9._-]*$/i.test(name) ? join(pluginsDir, name) : '';
}

export function createGuardPolicy({ paths, pluginRoot, permission, effectiveCwd, worktreePath }) {
  const home = homedir();
  const geminiConfig = join(home, '.gemini', 'config');
  const pluginsDir = join(geminiConfig, 'plugins');
  const criticalRoots = protectedHomeRoots(home);
  const dataRoots = unique([paths.root, paths.runtimeDir, paths.stateDir]);
  const hardDeniedRoots = unique([...dataRoots, ...criticalRoots, pluginRoot]);
  const cwdForms = pathForms(effectiveCwd);
  const cwd = cwdForms[0];
  const cwdBlocked = reason => Object.assign(new Error(
    `Claude working directory "${cwd || ''}" is blocked by Tensa guardrail${reason}.`
  ), { code: 'cwd-blocked-by-guardrail' });
  if (!cwd) throw cwdBlocked(' because an explicit working directory is required');
  const configuredSource = within(cwdForms, pluginRoot);
  const managedSource = pluginDirectory(cwd, pluginsDir);
  // A plugin directory symlink may not introduce an exception for a sibling or for config itself.
  const realPluginsDir = join(canonicalPath(geminiConfig), 'plugins');
  const realManagedSource = managedSource && join(realPluginsDir, relative(pluginsDir, managedSource));
  const isManagedSource = managedSource && isSubPath(cwdForms.at(-1), realManagedSource);
  const allowSource = permission === 'read-only' && (isManagedSource ||
    (configuredSource && !touches(cwdForms, geminiConfig)));
  const readOnlyAllowedRoots = allowSource ? [cwd] : [];
  const sourceReadExceptionRoots = unique([
    allowSource && configuredSource && pluginRoot,
    allowSource && isManagedSource && geminiConfig
  ]).filter(root => !dataRoots.includes(root));

  // Only the current daemon-owned worktree is exempt from the data directory rule.
  // A data directory inside the protected source tree has no worktree exception.
  const allowedWorktreeRoot = worktreePath && paths.worktreesDir
    && within(pathForms(worktreePath), paths.worktreesDir)
    && within(cwdForms, worktreePath)
    && ![pluginRoot, ...criticalRoots].some(root => touches(pathForms(paths.root), root))
    ? resolve(worktreePath) : '';
  const writeProtectedRoots = unique([pluginRoot, ...readOnlyAllowedRoots]);
  const policy = {
    permission,
    effectiveCwd: cwdForms.at(-1),
    hardDeniedRoots,
    readOnlyAllowedRoots,
    writeProtectedRoots,
    sourceReadExceptionRoots,
    denyFirstSourceFiles: readOnlyAllowedRoots.map(root => ({ root, patterns: SOURCE_DENY_PATTERNS })),
    allowedWorktreeRoot,
    worktreeDataRoot: allowedWorktreeRoot ? paths.root : ''
  };

  // Shared project parents such as the system temp directory may contain separate run data.
  const sharedParents = ['/tmp', '/private/tmp', tmpdir(), join(home, 'Downloads')];
  const sharedDataParent = sharedParents.some(root => within(cwdForms, root) && contains(cwdForms, root));
  const check = checkProtectedPath(effectiveCwd, policy, { base: process.cwd() });
  const coversCritical = [...criticalRoots, '/Users'].some(root => contains(cwdForms, root));
  const coversData = !allowSource && !sharedDataParent && contains(cwdForms, paths.root);
  if (check.blocked || coversCritical || coversData) {
    throw cwdBlocked(check.blocked ? '' : ' because it contains protected credentials or runtime data');
  }
  return policy;
}

// Claude deny rules win over allow rules. Parent rules that would shadow an
// exception are enforced by the hook, and the other roots keep their native rules.
export function buildClaudeDenyRules(policy) {
  const rules = new Set();
  const rulePath = path => path.replace(/^\/+/, '').replace(/[\\*?\[\]]/g, '\\$&');
  const add = (tool, path, suffix = '') => rules.add(`${tool}(//${rulePath(path)}${suffix})`);
  for (const root of unique([...policy.hardDeniedRoots, ...policy.writeProtectedRoots])) {
    const worktreeException = root === policy.worktreeDataRoot;
    const sourceException = policy.sourceReadExceptionRoots.includes(root);
    for (const path of pathForms(root)) {
      if (!worktreeException && !sourceException && policy.hardDeniedRoots.includes(root)) {
        add('Read', path);
        add('Read', path, '/**');
      }
      if (!worktreeException) {
        for (const tool of ['Write', 'Edit']) {
          add(tool, path);
          add(tool, path, '/**');
        }
      }
    }
  }
  for (const { root, patterns } of policy.denyFirstSourceFiles) {
    for (const path of pathForms(root)) {
      for (const pattern of patterns) add('Read', path, `/**/${pattern}`);
    }
  }
  return [...rules];
}
