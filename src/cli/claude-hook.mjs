import { existsSync, readSync, writeSync } from 'node:fs';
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

if (isDirectEntry(import.meta.url, 'claude-hook.mjs')) {
  try { await runClaudeHook(input()); } catch {}
}
