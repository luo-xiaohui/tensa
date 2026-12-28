import { accessSync, constants, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

function validAbs(value) {
  return typeof value === 'string' && isAbsolute(value) && !value.includes('\0') ? value : '';
}

const numeric = new Intl.Collator('en', { numeric: true });

function versions(root) {
  try {
    return readdirSync(root).filter(v => /^v\d+\.\d+\.\d+$/.test(v))
      .sort((a, b) => numeric.compare(b, a));
  } catch { return []; }
}

export function nvmBinPaths(name, home, env = process.env) {
  const root = join(validAbs(env.NVM_DIR) || join(home, '.nvm'), 'versions', 'node');
  return versions(root).map(v => join(root, v, 'bin', name));
}

const MAX_FNM_VERSIONS = 64;

export function fnmBinPaths(name, home, env = process.env) {
  const paths = [];
  const active = validAbs(env.FNM_MULTISHELL_PATH);
  if (active) paths.push(join(active, 'bin', name));
  const roots = new Set([
    validAbs(env.FNM_DIR), join(home, 'Library/Application Support/fnm'),
    join(home, '.local/share/fnm'), join(home, '.fnm')
  ]);
  for (const root of roots) {
    if (!root) continue;
    paths.push(join(root, 'aliases/default/bin', name));
    const installs = join(root, 'node-versions');
    for (const version of versions(installs).slice(0, MAX_FNM_VERSIONS)) {
      paths.push(join(installs, version, 'installation/bin', name));
    }
  }
  return paths;
}

/** Per-user package-manager locations missing from a LaunchAgent's fixed PATH. */
export function userToolPaths(name, home, { env = process.env, nvmBins = nvmBinPaths(name, home, env) } = {}) {
  return [...new Set([
    ...fnmBinPaths(name, home, env),
    join(validAbs(env.MISE_DATA_DIR) || join(home, '.local/share/mise'), 'shims', name),
    join(validAbs(env.ASDF_DATA_DIR) || join(home, '.asdf'), 'shims', name),
    ...nvmBins,
    join(validAbs(env.VOLTA_HOME) || join(home, '.volta'), 'bin', name),
    join(home, '.bun/bin', name),
    join(validAbs(env.PNPM_HOME) || join(home, 'Library/pnpm'), name),
    join(home, '.npm-global/bin', name)
  ])];
}

export function resolveExecutableCommand(name, {
  configured = '', standard = [], extra = [], path = process.env.PATH || '', home = homedir()
} = {}) {
  const fromPath = path.split(delimiter).filter(validAbs).map(dir => join(dir, name));
  for (const raw of new Set([configured, ...standard, ...fromPath, ...extra])) {
    const candidate = typeof raw === 'string' && raw.startsWith('~/') ? join(home, raw.slice(2)) : raw;
    if (!validAbs(candidate)) continue;
    try {
      const command = resolve(candidate);
      // Validate the target but keep the entry path for argv[0]-sensitive shims.
      const real = realpathSync(command);
      const target = statSync(real);
      if (!target.isFile()) continue;
      if (real !== command) {
        // Skip a shim that was retargeted during discovery.
        const entry = statSync(command);
        if (entry.dev !== target.dev || entry.ino !== target.ino) continue;
      }
      accessSync(command, constants.X_OK);
      return { command, prefixArgs: [] };
    } catch {}
  }
  return null;
}

export function findExecutable(name, standard = [], path = process.env.PATH || '') {
  return resolveExecutableCommand(name, { standard, path })?.command || '';
}

export function resolveToolCommand(tool, {
  configured = '', home = homedir(), path = process.env.PATH || '', execPath = process.execPath,
  env = process.env, system = ['/opt/homebrew/bin/' + tool, '/usr/local/bin/' + tool]
} = {}) {
  if (!['agy', 'claude', 'codex'].includes(tool)) return null;
  const local = join(home, '.local/bin', tool);
  const nvmBins = nvmBinPaths(tool, home, env);
  let preferred = [local];
  if (tool === 'claude') preferred.push(join(home, '.claude/local/claude'));
  if (tool === 'codex') {
    // A long-lived daemon may still run beside an older nvm CLI after an upgrade.
    const adjacent = execPath && join(dirname(execPath), tool);
    preferred = nvmBins.includes(adjacent) ? [...nvmBins, local] : [adjacent, local, ...nvmBins];
  }
  return resolveExecutableCommand(tool, {
    configured, home, path, standard: [...preferred, ...system], extra: userToolPaths(tool, home, { env, nvmBins })
  });
}

export function detectToolBin(tool, opts) {
  return resolveToolCommand(tool, opts)?.command || '';
}
