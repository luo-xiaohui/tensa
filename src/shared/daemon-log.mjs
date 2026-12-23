import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { isSensitiveEntry, redactText } from './redact.mjs';

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_FILES = 2;

function sanitizeValue(val, depth = 0, seen = new WeakSet()) {
  if (val == null) return val;
  if (typeof val === 'string') return redactText(val).slice(0, 1000);
  if (typeof val === 'number' || typeof val === 'boolean') return val;
  if (depth >= 2) return '<redacted-depth-limit>';
  if (typeof val === 'object') {
    if (seen.has(val)) return '<redacted-circular>';
    seen.add(val);
    try {
      if (Array.isArray(val)) return val.slice(0, 16).map(v => sanitizeValue(v, depth + 1, seen));
      const out = {};
      for (const [k, v] of Object.entries(val).slice(0, 24)) {
        if (v === undefined) continue;
        out[k] = isSensitiveEntry(k, v) ? '<redacted>' : sanitizeValue(v, depth + 1, seen);
      }
      return out;
    } finally {
      seen.delete(val);
    }
  }
  return redactText(String(val)).slice(0, 300);
}

/**
 * Bounded, secret-redacted NDJSON rolling logger for tensad.
 * Never throws so diagnostic logging can never disrupt daemon execution.
 */
export function createDaemonLogger({
  logPath,
  maxBytes = DEFAULT_MAX_BYTES,
  maxFiles = DEFAULT_MAX_FILES,
  buildId = '',
  getEpoch = () => 0
} = {}) {
  const capBytes = Math.max(16 * 1024, Number(maxBytes) || DEFAULT_MAX_BYTES);
  const keepRotations = Math.max(1, Math.min(5, Math.floor(Number(maxFiles) || DEFAULT_MAX_FILES)));
  let dirReady = false;

  function rotateIfNeeded(addBytes) {
    try {
      const size = existsSync(logPath) ? statSync(logPath).size : 0;
      if (size + addBytes <= capBytes) return;
      for (let i = keepRotations; i >= 1; i--) {
        const src = i === 1 ? logPath : `${logPath}.${i - 1}`;
        const dst = `${logPath}.${i}`;
        if (existsSync(src)) {
          try { renameSync(src, dst); } catch {}
        }
      }
    } catch {}
  }

  function write(level, event, fields = {}) {
    if (!logPath) return;
    try {
      if (!dirReady) {
        mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
        dirReady = true;
      }
      const entry = {
        ts: new Date().toISOString(),
        level,
        buildId: buildId || '',
        epoch: Number(getEpoch?.() || 0),
        event: String(event || 'log'),
        ...sanitizeValue(fields)
      };
      const line = JSON.stringify(entry) + '\n';
      rotateIfNeeded(Buffer.byteLength(line, 'utf8'));
      appendFileSync(logPath, line, { mode: 0o600 });
      try { chmodSync(logPath, 0o600); } catch {}
    } catch {}
  }

  return {
    logPath: logPath || '',
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields)
  };
}
