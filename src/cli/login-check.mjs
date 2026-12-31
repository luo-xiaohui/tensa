import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createGeminiAccountReader } from '../backends/gemini-desktop/account.mjs';
import { detectToolBin } from '../shared/executable.mjs';
import { buildSanitizedChildEnv } from '../shared/env.mjs';
import { resolveBackendEnvPolicy } from '../shared/profiles.mjs';
import { terminateProcessGroup, within } from '../shared/process-group.mjs';

const MAX_OUTPUT = 16 * 1024;
const probes = {
  claude: { args: ['auth', 'status', '--json'], fix: 'claude auth login' },
  codex: { args: ['login', 'status'], fix: 'codex login' }
};

// Keep raw status output (including account details) inside the probe.
async function probe(backend, command, env) {
  const claude = backend === 'claude';
  const child = spawn(command, probes[backend].args, {
    cwd: env.HOME, env, detached: true, stdio: ['ignore', 'pipe', claude ? 'ignore' : 'pipe']
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { if (stdout.length < MAX_OUTPUT) stdout += chunk; });
  child.stderr?.setEncoding('utf8').on('data', chunk => { if (stderr.length < MAX_OUTPUT) stderr += chunk; });
  const closed = new Promise(resolve => {
    child.once('error', () => resolve(null));
    child.once('close', resolve);
  });
  const code = await within(closed, 3000, null);
  if (code === null) {
    await terminateProcessGroup(child.pid, { child, signals: [['SIGTERM', 100], ['SIGKILL', 200]] });
    child.stdout.destroy();
    child.stderr?.destroy();
    return null;
  }
  if (claude) {
    const { loggedIn } = JSON.parse(stdout);
    if (loggedIn === true && code === 0) return true;
    if (loggedIn === false && (code === 1 || code === 0)) return false;
  } else {
    // Codex normally writes the status to stderr, including on success.
    const text = stdout + '\n' + stderr;
    if (code === 0 && /^Logged in\b/im.test(text)) return true;
    if (code === 1 && /^Not logged in\b/im.test(text)) return false;
  }
  return null;
}

export async function checkLogins({
  env, settings, paths = {}, configs = {}, clients = [], geminiHost = false,
  detectBin = detectToolBin, execPath
}) {
  const home = env.HOME;
  const connected = name => clients.includes(name) || configs[name]?.registered;
  const results = {};
  await Promise.all(Object.keys(probes).map(async backend => {
    try {
      const command = detectBin(backend, { home, env, path: env.PATH || '', execPath });
      if (!command && !paths[backend] && !connected(backend)) return;
      const childEnv = buildSanitizedChildEnv({}, env, resolveBackendEnvPolicy(settings, backend));
      const loggedIn = command ? await probe(backend, command, childEnv) : null;
      results[backend] = loggedIn === false ? { loggedIn, fix: probes[backend].fix } : { loggedIn };
    } catch {
      results[backend] = { loggedIn: null };
    }
  }));
  if (paths.agy || connected('antigravity')) results.agy = { deferred: true };
  if (paths.Gemini || paths.geminiLauncher || geminiHost) {
    const dir = join(home, 'Library/Application Support/com.google.GeminiMacOS');
    results['gemini-desktop'] = { hasLoginRecord: Boolean(createGeminiAccountReader({ dir }).read()) };
  }
  return results;
}
