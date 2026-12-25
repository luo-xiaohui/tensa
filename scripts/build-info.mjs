import {createHash} from 'node:crypto';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {PLUGIN_VERSION} from '../src/shared/release.mjs';

// Refuse a partial release before overwriting any installed artifacts.
export function buildId(root) {
  const json = name => JSON.parse(readFileSync(join(root, name), 'utf8'));
  const lock = json('package-lock.json');
  const sidecarEnv = json('sidecars/core/sidecar.json').env || {};
  const versions = {
    package: json('package.json').version,
    lock: lock.version,
    lockRoot: lock.packages[''].version,
    plugin: json('plugin.json').version,
    sidecar: sidecarEnv.TENSA_VERSION || sidecarEnv.AGY_SUBAGENTS_VERSION
  };
  if (!/^\d+\.\d+\.\d+$/.test(PLUGIN_VERSION)) throw Error('Invalid plugin version');
  for (const [key, value] of Object.entries(versions)) {
    if (value !== PLUGIN_VERSION) throw Error(`Version mismatch in ${key}: ${value} vs ${PLUGIN_VERSION}`);
  }

  // Independent of checkout path, timestamps, git availability and local build outputs.
  const files = ['package.json', 'package-lock.json', 'plugin.json', 'sidecars/core/sidecar.json',
    'scripts/build.mjs', 'scripts/build-info.mjs', 'assets/logo.svg'];
  // Launch/registration surface that ships with the build. Hashed when present; an absent file is
  // recorded as such, so a partial checkout still fingerprints deterministically.
  const optional = [
    'bin/tensa.mjs',
    'install.sh',
    'scripts/universal.mjs',
    'scripts/install-universal.sh',
    'scripts/install-policy.mjs',
    'scripts/package-release.mjs',
    'scripts/verify-cua-compat.mjs',
    'scripts/sync-skills.mjs',
    'scripts/run-node.sh',
    'scripts/run-pre-tool-hook.sh',
    'assets/Tensa.icns',
    'assets/logo.png',
    'hooks.json',
    'mcp_config.json',
    'rules/AGENTS.md',
    'skills/references/orchestration.md',
    'skills/tensa/SKILL.md',
    'skills/universal.md'
  ];
  const posix = name => name.replaceAll('\\', '/');
  function visit(dir) {
    for (const entry of readdirSync(join(root, dir), {withFileTypes: true})) {
      const name = posix(`${dir}/${entry.name}`);
      if (entry.isDirectory()) visit(name);
      else if (entry.isFile() && !entry.name.startsWith('.')) files.push(name);
    }
  }
  visit('src');
  const hash = createHash('sha256');
  for (const name of files.map(posix).sort()) {
    const bytes = readFileSync(join(root, name));
    hash.update(name).update('\0' + bytes.length + '\0').update(bytes);
  }
  for (const rawName of optional) {
    const name = posix(rawName);
    if (!existsSync(join(root, name))) { hash.update(name).update('\0absent\0'); continue; }
    const bytes = readFileSync(join(root, name));
    hash.update(name).update('\0' + bytes.length + '\0').update(bytes);
  }
  return hash.digest('hex').slice(0, 8);
}
