import { randomBytes } from 'node:crypto';

const IDLE_MS = 12 * 60 * 60 * 1000;

export class Sessions {
  #entries = new Map();
  #armedNotified = false;
  bridgeInitializations = 0;
  armed = false;

  constructor({ instanceId, now = Date.now, initiallyArmed = false, onArmed = null } = {}) {
    this.instanceId = instanceId;
    this.now = now;
    this.armed = !!initiallyArmed;
    this.onArmed = typeof onArmed === 'function' ? onArmed : null;
  }

  sweep() {
    const cutoff = this.now() - IDLE_MS;
    for (const [key, session] of this.#entries) {
      if (session.lastSeen <= cutoff) this.#entries.delete(key);
    }
  }

  get size() {
    this.sweep();
    return this.#entries.size;
  }

  create({ protocolVersion, instanceId, arm = true } = {}) {
    if (this.size >= 512) return null;
    const sessionKey = randomBytes(32).toString('base64url');
    const session = {
      sessionKey, protocolVersion, lastSeen: this.now(), initialized: false,
      telemetryRunId: null, telemetryShared: false
    };
    this.#entries.set(sessionKey, session);
    if (arm && instanceId && instanceId === this.instanceId) {
      this.bridgeInitializations++;
      this.armed = true;
      if (!this.#armedNotified) {
        this.#armedNotified = true;
        this.onArmed?.();
      }
    }
    return session;
  }

  get(key) {
    const session = this.#entries.get(key);
    if (!session) return null;
    const now = this.now();
    if (now - session.lastSeen >= IDLE_MS) {
      this.delete(key);
      return null;
    }
    session.lastSeen = now;
    return session;
  }

  delete(key) {
    return this.#entries.delete(key);
  }

  observeRun(sessionKey, runId, isTelemetryActive) {
    const session = this.get(sessionKey);
    if (!session || session.telemetryShared || !runId || !isTelemetryActive(runId)) return session;
    const previous = session.telemetryRunId;
    if (previous && previous !== runId && isTelemetryActive(previous)) {
      session.telemetryShared = true;
      session.telemetryRunId = null;
    } else {
      session.telemetryRunId = runId;
    }
    return session;
  }
}

export function createSessions(options) {
  return new Sessions(options);
}
