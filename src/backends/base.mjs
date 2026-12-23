/**
 * Common transport / backend abstractions.
 * Direct-API and Codex app-server remain clean pluggable abstractions without blocking Phase 1.
 */

import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

export function findExecutable(name, standard, path) {
  const candidates = [...standard, ...path.split(delimiter).filter(Boolean).map(dir => resolve(dir, name))];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return resolve(candidate);
    } catch {}
  }
  return '';
}

export function nvmBinPaths(name, home) {
  const root = join(home, '.nvm', 'versions', 'node');
  try {
    return readdirSync(root).filter(v => /^v\d+\.\d+\.\d+$/.test(v))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map(v => join(root, v, 'bin', name));
  } catch { return []; }
}

/** Per-user package-manager locations that a LaunchAgent's fixed PATH does not contain. */
export function userToolPaths(name, home) {
  return [
    ...nvmBinPaths(name, home),
    join(home, '.volta', 'bin', name),
    join(home, '.bun', 'bin', name),
    join(home, 'Library', 'pnpm', name),
    join(home, '.npm-global', 'bin', name)
  ];
}

const FATAL_SESSION_ID_ERROR_CODES = new Set([
  'fork-id-collision',
  'claude-session-id-mismatch',
  'thread-id-mismatch'
]);

export function sessionIdBarrier(onBackendSessionId, onEvent, abort) {
  let pending = Promise.resolve();
  let fatalError;
  const triggerFatal = err => {
    if (!fatalError) {
      fatalError = err;
      void abort().catch(() => {});
    }
  };
  return {
    record(id, model) {
      pending = pending.then(() => fatalError ? undefined : onBackendSessionId(id, model)).catch(err => {
        if (FATAL_SESSION_ID_ERROR_CODES.has(err?.code)) {
          triggerFatal(err);
        } else {
          onEvent?.({ itemId: 'session_id_warning', type: 'status_line', status: 'warning',
            payload: { text: '后端会话 ID 保存失败，后续可能无法恢复会话。', phase: 'warning' } });
        }
      });
    },
    fail(err) {
      triggerFatal(err);
    },
    async flush() {
      await pending;
      if (fatalError) throw fatalError;
    }
  };
}

export function createDirectApiBackend() {
  return {
    name: 'direct-api',
    async probe(settings) {
      const cfg = settings?.platforms?.['direct-api'] || {};
      return {
        available: false, implemented: false, configured: Boolean(cfg.enabled && cfg.baseUrl),
        reason: 'transport-not-implemented', note: 'Direct-API transport is not implemented in this build.'
      };
    },
    async execute() {
      const err = new Error('Direct-API transport is reserved as an optional extension and is not enabled in this build.');
      err.code = 'backend-not-enabled';
      throw err;
    }
  };
}
