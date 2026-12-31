import { z } from 'zod/v3';
import { VERIFICATION_LIMITS as V } from './verification-contract.mjs';
import { ACTIVE_BACKENDS, PERMISSION_LEVELS } from './constants.mjs';

const id = z.string().min(1).max(128);
const queue = { sessionId: id, itemId: id, expectedRevision: id };
const snapshot = z.string().regex(/^[a-f0-9]{16}$/);
const source = { sessionId: id, runId: id };
const permission = z.enum(PERMISSION_LEVELS).optional();

export const verificationInput = z.array(z.object({
  argv: z.array(z.string().min(1).max(V.maxArgChars)).min(1).max(V.maxArgvItems),
  timeoutMs: z.number().int().min(V.minTimeoutMs).max(V.maxTimeoutMs).optional(),
  label: z.string().max(V.maxLabelChars).optional()
}).strict()).min(1).max(V.maxCommands).optional();

const backend = z.enum(ACTIVE_BACKENDS);
const retry = { ...source, idempotencyKey: id, permission };
const hitAt = z.number().int().positive().optional();
export const panelReads = ['panel.settings','usage.insights','claude.wake.status','codex.remind.status','templates.list','templates.resolve','workspaces.recent','workspaces.gitStatus','sessions.previewArchive', 'runs.handoff', 'sessions.handoffSummary'];

// Both ends of the MCP connection validate the same closed set of action shapes.
const fields = {
  'runs.steer': { ...queue, commandId: id, expectedRunId: id },
  'runs.queue.update': { ...queue, prompt: z.string().min(1).max(200000) },
  'sessions.archive': { sessionId: id, archived: z.boolean() },
  'sessions.clearFinished': { conversationId: z.string().max(256).optional(), expectedDigest: z.string().regex(/^[a-f0-9]{64}$/) },
  'worktree.apply': { sessionId: id, mode: z.enum(['apply','merge']), expectedSnapshotHash: snapshot,
    expectedTargetHead: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/), expectedTargetRef: z.string().min(1).max(1024),
    commitMessage: z.string().max(500).optional(), allowDirtyNonOverlapping: z.boolean().optional() },
  'worktree.cleanup': { sessionId: id, force: z.boolean(), expectedSnapshotHash: snapshot,
    expectedCleanupHash: z.string().regex(/^[a-f0-9]{64}$/) },
  'worktree.cleanupMissing': { sessionId: id },
  'quota.awaitSwitch': { ...source, permission },
  'quota.cancelAwaitSwitch': source,
  'quota.resume': { ...retry, hitAt },
  'quota.resumeOtherModel': retry,
  'attention.activateTarget': { sessionId: id },
  'backend.refreshQuota': { backend },
  'backend.scheduleQuotaReminder': { backend },
  'backend.cancelQuotaReminder': { backend },
  'handoff.start': {
    ...retry, backend, prompt: z.string().min(1).max(200000), model: z.string().max(128).optional(),
    effort: z.string().max(32).optional(), originRunId: id.optional(), hitAt,
    worktree: z.boolean().optional(), expectedSnapshotHash: id.optional(),
    worktreeBase: z.enum(['head','snapshot']).optional(), verifyCommands: verificationInput,
    allowWebSearch: z.boolean().optional(), cwd: z.string().min(1).max(4096).optional()
  }
};
export const panelWrites = Object.keys(fields);
export const panelInput = z.object({
  action: z.discriminatedUnion('method', panelWrites.map(method =>
    z.object({ method: z.literal(method), ...fields[method] }).strict()))
}).strict();
