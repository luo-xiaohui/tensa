import { existsSync, writeSync } from 'node:fs';
import { isDirectEntry } from './entry.mjs';
import { getDataPaths } from '../shared/constants.mjs';
import { createDaemonClient, notificationHintPath } from '../shared/daemon-client.mjs';
import { readSubagentRecursionEnv } from '../shared/env.mjs';

// Codex 0.180.0 (codex-rs/hooks/src/events/post_tool_use.rs, command_input and additional_context_is_recorded)
// sends session_id and optional agent_id to a trusted hooks.json PostToolUse command and reads hookSpecificOutput.additionalContext.
export async function runCodexHook(event, {
  env = process.env, paths = getDataPaths(), createClient = createDaemonClient,
  output = line => writeSync(1, line)
} = {}) {
  const { session_id: conversationId, hook_event_name: name, agent_id: agent } = event ?? {};
  if (name !== 'PostToolUse' || (agent != null && agent !== '') || readSubagentRecursionEnv(env).isManagedChild ||
      typeof conversationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(conversationId)) return;
  if (!existsSync(paths.daemonSock) || !existsSync(notificationHintPath(paths, conversationId, 'codex'))) return;

  let client, timer;
  const deadline = performance.now() + 120;
  const timeout = ms => new Promise(done => { timer = setTimeout(done, ms); });
  try {
    client = createClient(paths, { autoActivate: false, handshakeTimeoutMs: 80, role: 'codex-hook' });
    const claim = async () => {
      const { capabilities } = await client.connect();
      if (!capabilities?.codexNotificationsV1 || performance.now() >= deadline) return;
      return client.request('notifications.claim', { conversationId });
    };
    const lease = await Promise.race([claim(), timeout(120)]);
    clearTimeout(timer);
    if (!lease?.leaseId || typeof lease.summary !== 'string' || !lease.summary ||
        Buffer.byteLength(lease.summary) > 1024 || performance.now() >= deadline) return;
    const line = JSON.stringify({ hookSpecificOutput: { hookEventName: name, additionalContext: lease.summary } }) + '\n';
    await output(line);
    await Promise.race([client.request('notifications.ack', { conversationId, leaseId: lease.leaseId }), timeout(30)]);
  } catch {
    // A missing or older daemon must never interrupt a tool call.
  } finally {
    clearTimeout(timer);
    client?.close();
  }
}

if (isDirectEntry(import.meta.url, 'codex-hook.mjs')) {
  // Tool responses can be large. Bound stdin as well as the RPCs and stay below Codex's one-second timeout.
  const guard = setTimeout(() => process.exit(0), 850);
  try {
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
      input += chunk;
      if (input.length > 16 * 1024 * 1024) process.exit(0);
    }
    await runCodexHook(JSON.parse(input));
  } catch {} finally { clearTimeout(guard); }
}
