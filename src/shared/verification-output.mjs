import { StringDecoder } from 'node:string_decoder';
import { isSensitiveName, redactText } from './redact.mjs';
import { VERIFICATION_LIMITS as limits } from './verification-contract.mjs';

const overlap = 512;
const windowSize = 4096;
const begin = /-----BEGIN [A-Z0-9 -]{0,128}PRIVATE KEY-----/;
const end = /-----END [A-Z0-9 -]{0,128}PRIVATE KEY-----/;
const token = /(?:sk-|gh[pousr]_|github_pat_|AKIA|ASIA|glpat-|hf_|AIza|ya29\.|xox[baprs]-|(?:sk|rk)_(?:live|test)_|npm_|eyJ|Bearer\s+)[a-z0-9._~+/=-]{12,}|Basic\s+[a-z0-9+/=_-]+/gi;
const authority = /:\/\/[^\s/?#\\]+/g;
const signed = /[?&](?:sig|signature|X-Amz-Signature|X-Amz-Security-Token|X-Amz-Credential|X-Goog-Signature|jwt)=[^&#\s"'\\]+/gi;
const assignment = /\b([\w-]{2,128})\\?["']?\s*[:=]\s*/g;

// A cut may fall inside a prefix, quoted JSON, or an authority whose last @
// has not arrived yet. Keep the entire field, even on lines without spaces.
function safeBoundary(text, cut) {
  let delimiter;
  function protect(start, stop, terminator) {
    if (start < cut && stop > cut) {
      if (start) cut = start;
      else delimiter = terminator;
    }
  }
  for (const m of text.matchAll(assignment)) {
    if (m.index >= cut) break;
    if (!isSensitiveName(m[1])) continue;
    const at = m.index + m[0].length;
    const quote = text[at];
    const quoted = quote === '"' || quote === "'";
    let end;
    if (quoted) end = quote === '"' ? /(?<!\\)"|[\r\n]/ : /(?<!\\)'|[\r\n]/;
    else if (/cookie$/i.test(m[1]) && m[0].includes(':')) end = /[\r\n]/;
    else if (quote === '\\') end = /[\r\n]/;
    else if (/^AccountKey$/i.test(m[1])) end = /["'\s;]/;
    else end = /["'\s,}]/;
    const start = quoted ? at + 1 : at;
    const length = text.slice(start).search(end);
    protect(m.index, length < 0 ? text.length : start + length, end);
  }
  // redactText also accepts JWT segments encoding {} or leading whitespace.
  if (text.includes('.')) {
    for (const m of text.matchAll(/[\w.-]+/g)) {
      if (m.index >= cut) break;
      const stop = m.index + m[0].length;
      if (stop > cut && m[0].indexOf('.') !== m[0].lastIndexOf('.')
        && redactText(m[0]).includes('<redacted-jwt>'))
        protect(m.index, stop, /[^\w.-]/);
    }
  }
  for (const [pattern, end] of [[signed, /[&#\s"'\\]/], [authority, /[\s/?#\\]/],
    [token, /[^a-z0-9._~+/=-]/i]]) {
    for (const m of text.matchAll(pattern)) {
      if (m.index >= cut) break;
      protect(m.index, m.index + m[0].length, end);
    }
  }
  return { cut, delimiter };
}

export function createVerificationOutputCollector({
  headChars = limits.headChars, tailChars = limits.tailChars, redactFn = redactText
} = {}) {
  let redacted = false;
  let head = '', tail = '', totalBytes = 0, totalChars = 0, visible = 0, result;

  function retain(s) {
    visible += s.length;
    const take = Math.min(s.length, headChars - head.length);
    head += s.slice(0, take);
    if (tailChars && take < s.length) tail = (tail + s.slice(take)).slice(-tailChars);
  }

  // Keep UTF-8, credential and PEM state independent across interleaved pipes.
  function scanner() {
    const decoder = new StringDecoder('utf8');
    let pending = '', pem = false, continuation = false;

    function flush(final) {
      while (pending && (final || pending.length >= windowSize)) {
        const marker = (pem ? end : begin).exec(pending);
        let cut = marker?.index ?? (final ? pending.length : pending.length - overlap);
        if (!pem) {
          // Keep the full prefix of a credential for the next scan. For a token
          // longer than the window, suppress its suffix until its delimiter.
          if (continuation) {
            const delimiter = pending.search(continuation);
            // Never swallow a complete or partial PEM delimiter in the suffix.
            const stop = Math.min(cut, delimiter < 0 ? pending.length : delimiter);
            if (stop === cut && !marker) {
              pending = pending.slice(stop);
              continue;
            }
            continuation = false;
            if (stop) {
              pending = pending.slice(stop);
              continue;
            }
          }
          if (!final && !marker) {
            const boundary = safeBoundary(pending, cut);
            cut = boundary.cut;
            if (boundary.delimiter) {
              continuation = boundary.delimiter;
              redacted = true;
              retain('<redacted>');
              pending = pending.slice(cut);
              continue;
            }
          }
          const raw = pending.slice(0, cut);
          const clean = redactFn(raw).replace(token, '<redacted>')
            .replace(/:\/\/[^\s/?#\\]+@/g, '://<redacted>@');
          if (raw !== clean) redacted = true;
          retain(clean);
        }
        pending = pending.slice(cut);
        if (marker) {
          pending = pending.slice(marker[0].length);
          pem = !pem;
          if (pem) { redacted = true; retain('[REDACTED:PEM_KEY]'); }
        }
      }
    }

    function collect(s) {
      totalChars += s.length;
      pending += s;
      flush(false);
    }
    return {
      push(chunk) {
        if (result) return;
        const binary = typeof chunk !== 'string';
        totalBytes += binary ? chunk.length : Buffer.byteLength(chunk);
        for (let i = 0; i < chunk.length; i += windowSize) {
          collect(binary ? decoder.write(chunk.subarray(i, i + windowSize))
            : decoder.end() + Buffer.from(chunk.slice(i, i + windowSize), 'utf16le').toString('utf16le'));
        }
      },
      finish() {
        collect(decoder.end());
        flush(true);
      }
    };
  }
  const stdout = scanner(), stderr = scanner();
  return {
    push(chunk, pipe = 'stdout') {
      (pipe === 'stderr' ? stderr : stdout).push(chunk);
    },
    finalize() {
      if (result) return result;
      stdout.finish();
      stderr.finish();
      if (visible > head.length + tail.length) {
        head = head.replace(/[\uD800-\uDBFF]$/, '');
        tail = tail.replace(/^[\uDC00-\uDFFF]/, '');
      }
      const droppedChars = visible - head.length - tail.length;
      const text = head + (droppedChars ? '\n... [输出已截断，略去 ' + droppedChars + ' 字符] ...\n' : '') + tail;
      return result = { text, head, tail, truncated: droppedChars > 0, totalBytes, totalChars, droppedChars, redacted };
    }
  };
}
