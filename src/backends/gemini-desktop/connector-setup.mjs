import { setTimeout as delay } from 'node:timers/promises';
import { isValidConnectorId } from '../../shared/host-contract.mjs';
import { knownFailureCodes } from '../../shared/failure-guide.mjs';

// Even a valid-looking slug can be a window title or connector name. Only log fixed categories.
const stages = new Set(['discover', 'prepare-connector', 'init', 'activate', 'open-customize', 'wait-connectors-tab',
  'select-connectors', 'wait-connectors-list', 'open-dialog', 'wait-dialog', 'fill-name', 'fill-description',
  'focus-command', 'fill-command', 'verify-next']);
const codes = new Set([...knownFailureCodes(), 'activation-failed', 'invalid-params', 'busy', 'connector-already-exists',
  'connector-form-unsupported', 'connector-form-not-empty', 'connector-interrupted', 'connector-timeout',
  'native-unavailable', 'native-helper-untrusted', 'host-unavailable', 'in-progress']);
const failure = (code, stage) => ({
  ok: false, code: codes.has(code) ? code : 'connector-failed',
  ...(stages.has(stage) && /^[a-z0-9-]{1,32}$/.test(stage) && { stage })
});
const validHost = host => host?.mode === 'builtin' && host.ok === true &&
  isValidConnectorId(host.connectorId) && typeof host.bridgeCommand === 'string' &&
  host.bridgeCommand.trim() && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(host.bridgeCommand);

// Own the task gate through the handoff, but hold the GUI lock only inside prepareConnector.
// All values come from the owner daemon. No arguments or commands from the UI cross this boundary.
export function createConnectorSetup({ getDriver, snapshot, isBusy, logger, autoLaunch = () => true,
  prepareMs = 90_000, handoffMs = 180_000, pollMs = 1000 }) {
  let state = { phase: 'idle' }, running = null, controller;
  const status = () => ({ ...state });

  async function perform(driver, host, ac) {
    const { signal } = ac;
    const { connectorId, bridgeCommand } = host;
    const sameHost = next => validHost(next) && next.connectorId === connectorId &&
      next.bridgeCommand === bridgeCommand && next.bridgeEpoch === host.bridgeEpoch;
    let timeout;
    const arm = ms => {
      clearTimeout(timeout);
      timeout = setTimeout(() => ac.abort('connector-timeout'), ms);
      timeout.unref?.();
    };
    arm(prepareMs);
    try {
      const stopped = new Promise(resolve => signal.addEventListener('abort', () => resolve(failure(signal.reason)), { once: true }));
      const result = await Promise.race([stopped, driver.prepareConnector({
        connectorName: connectorId, description: 'Tensa local tools for Gemini', command: bridgeCommand,
        autoLaunch: autoLaunch(), signal, stillCurrent: () => sameHost(snapshot())
      })]);
      if (signal.aborted) return failure(signal.reason);
      if (!result?.ok || result.phase !== 'awaiting-user') return failure(result?.code || 'connector-prefill-unverified', result?.stage);
      // A previous connector may reconnect during navigation. Count only live handshakes after handoff.
      const baseline = snapshot();
      if (!sameHost(baseline)) return failure('host-changed');
      state = { phase: 'awaiting-user' };
      arm(handoffMs);
      while (!signal.aborted) {
        await delay(pollMs, undefined, { signal, ref: false });
        const current = snapshot();
        if (!sameHost(current)) return failure('host-changed');
        if (current.armed && current.armedSource === 'live' &&
            current.bridgeInitializations > baseline.bridgeInitializations) {
          return { ok: true, result: 'connected' };
        }
      }
      return failure(signal.reason);
    } finally { clearTimeout(timeout); }
  }

  return {
    get active() { return running !== null; },
    status,
    start() {
      if (running) return { ...failure('in-progress'), state: status() };
      if (isBusy()) return failure('busy');
      const host = snapshot();
      if (!validHost(host)) return failure('host-unavailable');
      const driver = getDriver();
      if (typeof driver?.prepareConnector !== 'function') return failure('native-unavailable');
      const ac = controller = new AbortController();
      const started = performance.now();
      state = { phase: 'preparing' };
      running = perform(driver, host, ac)
        .catch(error => failure(ac.signal.aborted ? ac.signal.reason : error?.code, error?.stage))
        .then(result => {
          state = { phase: 'done', ...(ac.signal.aborted ? failure(ac.signal.reason) : result) };
          running = null;
          const { ok, code, stage } = state;
          try {
            logger?.info('connector_setup_finished', {
              ok, ...(code && { code }), ...(stage && { stage }), durationMs: Math.round(performance.now() - started)
            });
          } catch { /* A broken diagnostic sink must not block queued tasks. */ }
        });
      return { ok: true, state: status() };
    },
    async cancel() {
      if (running) {
        controller.abort('cancelled');
        await running;
      }
      return { ok: true, state: status() };
    },
    async whenIdle(signal) {
      if (!running || signal?.aborted) return;
      let finish;
      const cancelled = signal && new Promise(resolve => {
        finish = resolve;
        signal.addEventListener('abort', finish, { once: true });
      });
      try { await (cancelled ? Promise.race([running, cancelled]) : running); }
      finally { if (finish) signal.removeEventListener('abort', finish); }
    }
  };
}
