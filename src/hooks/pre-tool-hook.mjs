#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { join, resolve } from 'node:path';
import { getDataPaths } from '../shared/constants.mjs';

const CLAIM_TTL_MS = 30_000;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

function canonicalTool(raw) {
  if (typeof raw !== 'string') return '';
  const lower = raw.trim().toLowerCase();
  for (const name of ['subagent_run', 'subagent_wait', 'subagent_fork', 'subagent_read', 'subagent_abort', 'subagent_list']) {
    if (lower === name || lower.endsWith(`_${name}`) || lower.endsWith(`:${name}`) || lower.endsWith(`/${name}`)) {
      return name;
    }
  }
  return '';
}

function parseObj(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const p = JSON.parse(raw);
      if (p && typeof p === 'object' && !Array.isArray(p)) return p;
    } catch {}
  }
  return null;
}

function extractCall(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  const topArgs = parseObj(toolCall.args) || parseObj(toolCall.arguments) || {};
  const direct = canonicalTool(toolCall.name);
  if (direct) return { toolName: direct, args: topArgs };

  const serverCand = String(topArgs.ServerName || topArgs.serverName || topArgs.server_name || '').trim();
  if (serverCand && serverCand !== 'tensa_core' && serverCand !== 'agy-subagents_core') return null;

  for (const cand of [topArgs.ToolName, topArgs.toolName, topArgs.tool_name, topArgs.name, topArgs.mcpToolName, topArgs.tool]) {
    const matched = canonicalTool(cand);
    if (matched) {
      const nested = parseObj(topArgs.Arguments) || parseObj(topArgs.arguments) || parseObj(topArgs.args) || parseObj(topArgs.input) || topArgs;
      return { toolName: matched, args: nested };
    }
  }
  return null;
}

function recordClaim(payload) {
  if (!payload || typeof payload !== 'object') return;
  const matched = extractCall(payload.toolCall);
  if (!matched) return;
  const convId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
  if (!convId || !SAFE_ID_RE.test(convId)) return;

  const args = matched.args || {};
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  const cwd = typeof args.cwd === 'string' ? args.cwd.trim() : '';
  const promptHash = prompt ? createHash('sha256').update(prompt, 'utf8').digest('hex') : '';
  const runIdsKey = Array.isArray(args.runIds)
    ? [...new Set(args.runIds.map(x => String(x || '').trim()).filter(Boolean))].sort().join(',')
    : '';
  const now = Date.now();
  const id = randomBytes(8).toString('hex');
  const claim = {
    id,
    conversationId: convId,
    toolCallId: typeof payload.toolCall?.id === 'string' ? payload.toolCall.id.slice(0, 128) : '',
    toolName: matched.toolName,
    promptHash,
    cwd: cwd ? resolve(cwd) : '',
    sessionId: typeof args.sessionId === 'string' ? args.sessionId.trim() : '',
    runId: typeof args.runId === 'string' ? args.runId.trim() : '',
    runIdsKey,
    ts: now,
    expiresAt: now + CLAIM_TTL_MS
  };

  // Lock-free atomic per-claim files (zero concurrent overwrite race with WakeupManager!)
  const claimsDir = join(getDataPaths().runtimeDir, 'owner-claims');
  mkdirSync(claimsDir, { recursive: true, mode: 0o700 });
  const finalPath = join(claimsDir, `${now}_${id}.json`);
  const tmpPath = join(claimsDir, `.tmp.${process.pid}.${id}`);
  writeFileSync(tmpPath, JSON.stringify(claim) + '\n', { mode: 0o600 });
  try { chmodSync(tmpPath, 0o600); } catch {}
  renameSync(tmpPath, finalPath);

  // Best-effort opportunistic prune of expired claim files
  try {
    for (const f of readdirSync(claimsDir)) {
      if (!f.endsWith('.json')) continue;
      const full = join(claimsDir, f);
      try {
        if (now - statSync(full).mtimeMs > CLAIM_TTL_MS * 2) unlinkSync(full);
      } catch {}
    }
  } catch {}
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  try {
    if (raw.trim()) recordClaim(JSON.parse(raw));
  } catch {}
  process.stdout.write('{"decision":"allow"}\n');
});
