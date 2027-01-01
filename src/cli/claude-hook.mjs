import { existsSync, readFileSync, readSync, writeSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { isDirectEntry } from './entry.mjs';
import { getDataPaths } from '../shared/constants.mjs';
import { readSubagentRecursionEnv } from '../shared/env.mjs';
import { claudeHintPath, createDaemonClient } from '../shared/daemon-client.mjs';

function input() {
  const bytes = Buffer.allocUnsafe(65537);
  let used = 0;
  while (used < bytes.length) {
    const n = readSync(0, bytes, used, bytes.length - used);
    if (!n) return JSON.parse(bytes.toString('utf8', 0, used));
    used += n;
  }
}

export async function runClaudeHook(event, {
  env = process.env, paths = getDataPaths(), allowStop = env.TENSA_CLAUDE_STOP_BLOCK === '1',
  createClient = createDaemonClient, output = line => writeSync(1, line)
} = {}) {
  let client, timer;
  try {
    const { session_id: conversationId, hook_event_name: name } = event;
    if (typeof conversationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(conversationId) ||
        Object.hasOwn(event, 'agent_id') || readSubagentRecursionEnv(env).isManagedChild ||
        !(name === 'UserPromptSubmit' || (name === 'Stop' && allowStop && event.stop_hook_active !== true))) return;
    if (!existsSync(paths.daemonSock) || !existsSync(claudeHintPath(paths, conversationId))) return;
    const deadline = Date.now() + 40;
    client = createClient(paths, { autoActivate: false, handshakeTimeoutMs: 25, role: 'claude-hook' });
    const requestClaim = async () => {
      const { capabilities } = await client.connect();
      if (!capabilities?.claudeNotificationsV1 || Date.now() >= deadline) return;
      return client.request('notifications.claim', { conversationId });
    };
    const timeout = ms => new Promise(done => { timer = setTimeout(done, ms); });
    const claim = await Promise.race([requestClaim(), timeout(40)]);
    clearTimeout(timer);
    if (!claim?.leaseId || typeof claim.summary !== 'string' || !claim.summary ||
        Buffer.byteLength(claim.summary) > 1024) return;
    const message = name === 'Stop' ? { decision: 'block', reason: claim.summary } :
      { hookSpecificOutput: { hookEventName: name, additionalContext: claim.summary } };
    const line = JSON.stringify(message) + '\n';
    if (deadline - Date.now() < 8) return;
    output(line);
    await Promise.race([
      client.request('notifications.ack', { conversationId, leaseId: claim.leaseId }),
      timeout(20)
    ]);
  } catch {
    // Optional notifications never interrupt the host on transport or input failures.
  } finally {
    clearTimeout(timer);
    client?.close();
  }
}

const OFFLINE_MS = 120000; // An upgrade restarts the service. Installing one takes well under this.

/**
 * Runs in the background from the end of a turn until this conversation has results. Exit code 2 makes Claude Code
 * start a turn with what is on stderr. Every other outcome is silent: the next message the user sends tells instead.
 */
export async function runClaudeRewake(event, {
  env = process.env, paths = getDataPaths(), createClient = createDaemonClient,
  output = text => writeSync(2, text), pause = delay, now = Date.now
} = {}) {
  const { session_id: conversationId, hook_event_name: name } = event ?? {};
  if (name !== 'Stop' || typeof conversationId !== 'string' || Object.hasOwn(event, 'agent_id') ||
      readSubagentRecursionEnv(env).isManagedChild) return 0;
  let offlineSince = now(), budget = 10000;
  for (;;) {
    let client, since;
    try {
      const remaining = offlineSince + budget - now();
      if (remaining <= 0) return 0;
      client = createClient(paths, { autoActivate: false, handshakeTimeoutMs: Math.min(5000, remaining), role: 'claude-hook' });
      const { capabilities } = await client.connect();
      if (!capabilities?.claudeRewakeV1) return 0;
      budget = OFFLINE_MS;
      since = now();
      const lease = await client.request('notifications.wait', { conversationId }, { timeout: null });
      if (!lease?.leaseId || !lease.summary) return 0;
      output(lease.summary + '\n');
      const acked = client.request('notifications.ack', { conversationId, leaseId: lease.leaseId }).catch(() => {});
      await Promise.race([acked, pause(2000, undefined, { ref: false })]);
      return 2;
    } catch (err) {
      const lost = ['connection-lost', 'daemon-unavailable', 'daemon-stopping', 'ECONNRESET', 'EPIPE'].includes(err?.code);
      // A service that keeps accepting and dropping us is as good as gone.
      if (!lost) return 0;
      if (since !== undefined && now() - since > 10000) offlineSince = now();
      if (offlineSince + budget - now() < 1000) return 0;
    } finally { client?.close(); }
    await pause(1000);
  }
}

if (isDirectEntry(import.meta.url, 'claude-hook.mjs')) {
  try {
    if (process.env.TENSA_CLAUDE_REWAKE === '1') process.exitCode = await runClaudeRewake(JSON.parse(readFileSync(0, 'utf8'))); // Holds the whole last answer.
    else await runClaudeHook(input());
  } catch {}
}
