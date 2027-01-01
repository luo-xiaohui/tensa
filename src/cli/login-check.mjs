import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { createGeminiAccountReader } from '../backends/gemini-desktop/account.mjs';
import { shSingleQuote } from '../shared/host-contract.mjs';
import { codexExecutable, CODEX_SIGNATURE_ERROR, verifyDesktopCodex, CHATGPT_CODEX_SUFFIX, detectToolBin, resolveToolCommand } from '../shared/executable.mjs';
import { buildSanitizedChildEnv } from '../shared/env.mjs';
import { resolveBackendEnvPolicy } from '../shared/profiles.mjs';
import { terminateProcessGroup, within } from '../shared/process-group.mjs';

const MAX_OUTPUT = 16 * 1024;
const probes = {
  claude: { args: ['auth', 'status', '--json'], fix: 'auth login' },
  codex: { args: ['login', 'status'], fix: 'login' }
};

function inferSource(command) {
  return typeof command === 'string' && command.endsWith(CHATGPT_CODEX_SUFFIX) ? 'chatgpt-app' : 'cli';
}

function normalizeResolved(res) {
  if (!res) return null;
  if (typeof res === 'string') {
    return { command: res, prefixArgs: [], source: inferSource(res) };
  }
  if (typeof res.command === 'string' && res.command) {
    return {
      command: res.command,
      prefixArgs: Array.isArray(res.prefixArgs) ? res.prefixArgs : [],
      source: res.source || inferSource(res.command)
    };
  }
  return null;
}

// Keep raw status output (including account details) inside the probe.
async function probe(backend, executable, env, timeoutMs = 3000) {
  const claude = backend === 'claude';
  const child = spawn(executable.command, [...executable.prefixArgs, ...probes[backend].args], {
    cwd: env.HOME, env, detached: true, stdio: ['ignore', 'pipe', claude ? 'ignore' : 'pipe']
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { if (stdout.length < MAX_OUTPUT) stdout += chunk; });
  child.stderr?.setEncoding('utf8').on('data', chunk => { if (stderr.length < MAX_OUTPUT) stderr += chunk; });
  const closed = new Promise(resolve => {
    child.once('error', () => resolve({ error: true }));
    child.once('close', code => resolve({ code }));
  });
  const outcome = await within(closed, timeoutMs, { timedOut: true });
  if (outcome.timedOut) {
    await terminateProcessGroup(child.pid, { child, signals: [['SIGTERM', 100], ['SIGKILL', 200]] });
    child.stdout.destroy();
    child.stderr?.destroy();
    return { loggedIn: null, timedOut: true };
  }
  if (outcome.error) return { loggedIn: null };
  const { code } = outcome;
  if (claude) {
    const { loggedIn } = JSON.parse(stdout);
    if (loggedIn === true && code === 0) return { loggedIn: true };
    if (loggedIn === false && (code === 1 || code === 0)) return { loggedIn: false };
  } else {
    // Codex normally writes the status to stderr, including on success.
    const text = stdout + '\n' + stderr;
    if (code === 0 && /^Logged in\b/im.test(text)) return { loggedIn: true };
    if (code === 1 && /^Not logged in\b/im.test(text)) return { loggedIn: false };
  }
  return { loggedIn: null };
}

export async function checkLogins({
  env, settings, paths = {}, configs = {}, clients = [], geminiHost = false,
  detectBin = detectToolBin, resolveCommand, applicationsDirs, platform, verifySignature, verifyFull,
  timeoutMs = 3000, execPath
}) {
  const home = env.HOME;
  const connected = name => clients.includes(name) || configs[name]?.registered;
  const effectiveAppsDirs = applicationsDirs !== undefined
    ? applicationsDirs
    : Object.hasOwn(paths, 'ChatGPT')
      ? (paths.ChatGPT ? [dirname(paths.ChatGPT)] : [])
      : undefined;
  const results = {};
  await Promise.all(Object.keys(probes).map(async backend => {
    let resolved = null;
    try {
      const resolveOpts = {
        home, env, path: env.PATH || '', execPath, desktop: true,
        ...(effectiveAppsDirs !== undefined ? { applicationsDirs: effectiveAppsDirs } : {}),
        ...(platform !== undefined ? { platform } : {}),
        ...(verifySignature !== undefined ? { verifySignature } : {})
      };
      if (typeof resolveCommand === 'function') {
        resolved = normalizeResolved(resolveCommand(backend, resolveOpts));
      } else if (detectBin === detectToolBin) {
        resolved = resolveToolCommand(backend, resolveOpts);
      } else {
        resolved = normalizeResolved(detectBin(backend, resolveOpts));
      }
      if (!resolved?.command && !paths[backend] && !connected(backend)) return;
      if (!resolved?.command) {
        results[backend] = { loggedIn: null };
        return;
      }
      if (backend === 'codex') resolved = codexExecutable(resolved);
      const source = resolved.source || 'cli';
      if (source === 'chatgpt-app' && !await verifyDesktopCodex(resolved.command, { platform, verifyFull })) {
        results[backend] = { loggedIn: null, source, error: CODEX_SIGNATURE_ERROR };
        return;
      }
      const childEnv = buildSanitizedChildEnv({}, env, resolveBackendEnvPolicy(settings, backend));
      const outcome = await probe(backend, resolved, childEnv, timeoutMs);
      if (outcome.loggedIn === true) {
        results[backend] = { loggedIn: true, source };
      } else if (outcome.loggedIn === false) {
        results[backend] = source === 'chatgpt-app'
          ? { loggedIn: false, source, fixApp: 'ChatGPT' }
          : { loggedIn: false, source, fix: [resolved.command, ...resolved.prefixArgs].map(shSingleQuote).join(' ') + ' ' + probes[backend].fix };
      } else if (outcome.timedOut) {
        results[backend] = { loggedIn: null, timedOut: true, source };
      } else {
        results[backend] = { loggedIn: null, source };
      }
    } catch {
      results[backend] = resolved?.source ? { loggedIn: null, source: resolved.source } : { loggedIn: null };
    }
  }));
  if (paths.agy || connected('antigravity')) results.agy = { deferred: true };
  if (paths.Gemini || paths.geminiLauncher || geminiHost) {
    const dir = join(home, 'Library/Application Support/com.google.GeminiMacOS');
    results['gemini-desktop'] = { hasLoginRecord: Boolean(createGeminiAccountReader({ dir }).read()) };
  }
  return results;
}
