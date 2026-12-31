import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createUdsTransport } from './transports/uds.mjs';

export function scopeDigest(conversationId, ownerKey = 'claude') {
  return createHash('sha256').update(ownerKey + '\0' + conversationId).digest('hex').slice(0, 24);
}

export function notificationHintPath(paths, conversationId, ownerKey) {
  return join(paths.runtimeDir, ownerKey + '-notify-' + scopeDigest(conversationId, ownerKey) + '.hint');
}

export function claudeHintPath(paths, conversationId) {
  return notificationHintPath(paths, conversationId, 'claude');
}

export function createDaemonClient(paths, options = {}) {
  const transport = (options.createTransport ?? createUdsTransport)(paths, options);
  return {
    connect: () => transport.connect(),
    request: (...args) => transport.request(...args),
    watchRuns(params, options) {
      const snapshot = params.timeoutMs === 0 || params.timeoutMs === undefined;
      return transport.request('runs.watch', params, snapshot ? options : { ...options, timeout: null });
    },
    close: () => transport.close()
  };
}
