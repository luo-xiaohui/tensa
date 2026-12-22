import { LIMITS } from './constants.mjs';

export function readNdjsonLines(stream, onLine, onFrameError) {
  let partial = '';
  let bytes = 0;
  let failed = false;

  stream.setEncoding('utf8');
  stream.on('data', chunk => {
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
  });

  return () => {
    if (!failed && partial) onLine(partial);
    partial = '';
    bytes = 0;
  };
}
