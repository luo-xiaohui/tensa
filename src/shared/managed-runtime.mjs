import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';

export function managedNodePath(home = homedir()) {
  return join(home, '.local/share/tensa/runtime/bin/node');
}

function readOwned(path) {
  const st = lstatSync(path);
  if (!st.isFile() || (process.getuid && st.uid !== process.getuid())) return '';
  return readFileSync(path, 'utf8');
}

const nodePath = value => typeof value === 'string' && isAbsolute(value) &&
  basename(value) === 'node' && !/[\0\r\n]/.test(value);

export function readRuntimeRecord({ home = homedir(), env = process.env,
  dataDir = env.TENSA_DATA_DIR || env.AGY_SUBAGENTS_DATA_DIR || join(home, 'Library/Application Support/Tensa') } = {}) {
  try {
    const { runtime } = JSON.parse(readOwned(join(dataDir, 'state/universal-install.json')));
    if (!nodePath(runtime?.node) || !['managed', 'external'].includes(runtime.kind) ||
        !/^\d+\.\d+\.\d+$/.test(runtime.version)) return null;
    if (runtime.kind === 'managed' && resolve(runtime.node) !== managedNodePath(home) &&
        realpathSync(managedNodePath(home)) !== runtime.node) return null;
    return runtime;
  } catch { return null; }
}

export function serviceNodePath(home = homedir(), label = 'io.tensa.daemon') {
  try {
    const text = readOwned(join(home, 'Library/LaunchAgents', label + '.plist'));
    const path = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)<\/string>/.exec(text)?.[1]
      ?.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
    return nodePath(path) ? path : null;
  } catch { return null; }
}
