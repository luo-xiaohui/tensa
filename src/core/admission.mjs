import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

function reject(code, retryAfterMs) {
  retryAfterMs = Math.max(1, retryAfterMs);
  throw Object.assign(new Error(code + '. Retry after ' + retryAfterMs + ' ms.'), {code,retryAfterMs});
}

// Only fresh requests reach this point. Reserve before any async preparation,
// release at handoff to the scheduler, even for a long blocking MCP request.
export class Admission {
  history = new Map();
  pending = 0;
  reserve(operation,p,queueDepth,now=Date.now()) {
    if (queueDepth + this.pending >= 48) reject('queue-full',2000);
    if (p.prompt != null && typeof p.prompt !== 'string') {
      throw Object.assign(new Error('prompt must be a string.'), { code: 'invalid-prompt' });
    }
    const host = p.ownerKey || 'antigravity';
    const signature = createHash('sha256').update(JSON.stringify([
      operation, p.sessionId?.trim() || resolve(p.cwd || '.'), p.prompt?.trim(),p.backend,p.model,p.systemPrompt,p.images
    ])).digest('hex');
    const recent = (this.history.get(host) || []).filter(x=>now-x.time < 60000);
    if (recent.length >= 30) reject('host-rate-limit',60000+recent[0].time-now);
    const duplicates = recent.filter(x=>x.signature===signature && now-x.time < 10000);
    if (duplicates.length >= 3) reject('duplicate-dispatch',10000+duplicates[0].time-now);
    recent.push({signature,time:now});
    this.history.set(host,recent);
    this.pending++;
    let released = false;
    return () => {
      if (!released) this.pending--;
      released = true;
    };
  }
}
