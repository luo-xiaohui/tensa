import { LIMITS } from './constants.mjs';

export function readNdjsonLines(stream, onLine, onFrameError) {
  let partial = '';
  let bytes = 0;
  let failed = false;

  stream.setEncoding('utf8');
  function onData(chunk) {
    for (let start = 0; !failed && start < chunk.length;) {
      const end = chunk.indexOf('\n', start);
      const piece = end < 0 ? chunk.slice(start) : chunk.slice(start, end);
      bytes += Buffer.byteLength(piece);
      if (bytes > LIMITS.MAX_CLI_FRAME_BYTES) {
        failed = true;
        partial = '';
        onFrameError(Object.assign(new Error(`CLI NDJSON frame exceeds ${LIMITS.MAX_CLI_FRAME_BYTES} bytes.`), {
          code: 'cli-frame-too-large'
        }));
        return;
      }
      partial += piece;
      if (end < 0) break;
      const line = partial;
      partial = '';
      bytes = 0;
      onLine(line);
      start = end + 1;
    }
  }
  stream.on('data', onData);

  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    stream.off('data', onData);
    if (!failed && partial) onLine(partial);
    partial = '';
    bytes = 0;
  };
}

// Bind the drain boundary before awaiting launch bookkeeping or a handshake.
export function readCliOutput(proc, { exit, cancellation, watchdog, onLine, onFrameError, onStderr, flush }) {
  const onStdoutData = chunk => { if (chunk.length) watchdog.activity(); };
  proc.once('exit', watchdog.dispose);
  proc.stdout.on('data', onStdoutData);
  const finishStdout = readNdjsonLines(proc.stdout, onLine, onFrameError);
  proc.stderr.setEncoding('utf8').on('data', onStderr);

  function dispose() {
    watchdog.dispose();
    proc.off('exit', watchdog.dispose);
    proc.stdout.off('data', onStdoutData);
    proc.stderr.off('data', onStderr);
    exit.dispose();
  }
  const finished = Promise.race([exit.finished, cancellation.finished.then(() => null)]).then(outcome => {
    dispose();
    try {
      finishStdout();
      return { outcome, finalText: flush?.() };
    } finally {
      // Keep reading without retaining business callbacks or the event loop.
      for (const stream of [proc.stdout, proc.stderr]) {
        if (stream.destroyed) continue;
        stream.on('error', ignorePipeError);
        stream.resume();
        stream.unref?.();
      }
    }
  });
  // Launch/handshake can fail before the caller reaches await finished.
  finished.catch(() => {});
  return { finished, dispose };
}

function ignorePipeError() {}
