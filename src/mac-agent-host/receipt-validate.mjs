// Strict lexical-level RFC 8259 JSON parser and receipt validator for mac-agent-host.
// Check numeric tokens before JavaScript can round them.

export const MAX_RECEIPT_BYTES = 8 * 1024 * 1024;
export const MAX_RESULT_MARKDOWN_BYTES = 1024 * 1024;
export const MAX_JSON_DEPTH = 64;

const INVISIBLE_TEXT_RE = /[\s\u200b-\u200d\ufeff]/g;
const STRICT_INT_TOKEN_RE = /^-?(?:0|[1-9]\d*)$/;
const STATUS_FIELDS = Object.freeze({
  completed: 'result_markdown',
  input_required: 'question',
  failed: 'error'
});

export function hasVisibleText(value) {
  return typeof value === 'string' && value.replace(INVISIBLE_TEXT_RE, '').length > 0;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isHexDigit(code) {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

/**
 * Zero-dependency strict RFC 8259 JSON parser for delivery receipts:
 * - Enforces 8 MiB UTF-8 byte cap
 * - Rejects NaN / Infinity / -Infinity, comments, trailing commas, unescaped control chars
 * - Rejects duplicate object keys at ANY nesting level (throws "Duplicate delivery field.")
 * - Enforces max nesting depth of 64
 * - Records top-level `turn` raw numeric lexical token and enforces strict integer syntax
 *   (`/^-?(?:0|[1-9]\d*)$/`) and safe integer range (rejects 1.0, 1e0, true, "1")
 */
export function parseStrictReceiptJson(content) {
  if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_RECEIPT_BYTES) {
    throw new Error('Invalid receipt size.');
  }

  const len = content.length;
  let pos = 0;

  function skipWs() {
    while (pos < len) {
      const ch = content.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        pos += 1;
      } else {
        break;
      }
    }
  }

  function failMalformed() {
    throw new Error('Malformed delivery JSON.');
  }

  function parseString() {
    if (content.charCodeAt(pos) !== 0x22) failMalformed(); // '"'
    pos += 1;
    let out = '';
    let chunkStart = pos;

    while (pos < len) {
      const code = content.charCodeAt(pos);
      if (code === 0x22) { // closing '"'
        out += content.slice(chunkStart, pos);
        pos += 1;
        return out;
      }
      if (code === 0x5c) { // '\'
        out += content.slice(chunkStart, pos);
        pos += 1;
        if (pos >= len) failMalformed();
        const esc = content.charCodeAt(pos);
        pos += 1;
        switch (esc) {
          case 0x22: out += '"'; break;
          case 0x5c: out += '\\'; break;
          case 0x2f: out += '/'; break;
          case 0x62: out += '\b'; break;
          case 0x66: out += '\f'; break;
          case 0x6e: out += '\n'; break;
          case 0x72: out += '\r'; break;
          case 0x74: out += '\t'; break;
          case 0x75: { // \uXXXX
            if (pos + 4 > len) failMalformed();
            for (let i = 0; i < 4; i += 1) {
              if (!isHexDigit(content.charCodeAt(pos + i))) failMalformed();
            }
            const hex = content.slice(pos, pos + 4);
            pos += 4;
            out += String.fromCharCode(parseInt(hex, 16));
            break;
          }
          default:
            failMalformed();
        }
        chunkStart = pos;
        continue;
      }
      if (code < 0x20) {
        // Unescaped control character is forbidden by RFC 8259.
        failMalformed();
      }
      pos += 1;
    }

    failMalformed();
  }

  function parseNumber() {
    const start = pos;
    if (content.charCodeAt(pos) === 0x2d) { // '-'
      pos += 1;
      if (pos >= len) failMalformed();
    }

    const firstDigit = content.charCodeAt(pos);
    if (firstDigit === 0x30) { // '0'
      pos += 1;
      if (pos < len) {
        const next = content.charCodeAt(pos);
        if (next >= 0x30 && next <= 0x39) failMalformed(); // leading zero
      }
    } else if (firstDigit >= 0x31 && firstDigit <= 0x39) {
      pos += 1;
      while (pos < len) {
        const d = content.charCodeAt(pos);
        if (d >= 0x30 && d <= 0x39) pos += 1;
        else break;
      }
    } else {
      failMalformed();
    }

    if (pos < len && content.charCodeAt(pos) === 0x2e) { // '.'
      pos += 1;
      if (pos >= len) failMalformed();
      const fracFirst = content.charCodeAt(pos);
      if (fracFirst < 0x30 || fracFirst > 0x39) failMalformed();
      pos += 1;
      while (pos < len) {
        const d = content.charCodeAt(pos);
        if (d >= 0x30 && d <= 0x39) pos += 1;
        else break;
      }
    }

    if (pos < len) {
      const expCh = content.charCodeAt(pos);
      if (expCh === 0x65 || expCh === 0x45) { // 'e' or 'E'
        pos += 1;
        if (pos < len) {
          const sign = content.charCodeAt(pos);
          if (sign === 0x2b || sign === 0x2d) pos += 1;
        }
        if (pos >= len) failMalformed();
        const expFirst = content.charCodeAt(pos);
        if (expFirst < 0x30 || expFirst > 0x39) failMalformed();
        pos += 1;
        while (pos < len) {
          const d = content.charCodeAt(pos);
          if (d >= 0x30 && d <= 0x39) pos += 1;
          else break;
        }
      }
    }

    const raw = content.slice(start, pos);
    const num = Number(raw);
    if (!Number.isFinite(num)) failMalformed();
    return { value: num, raw };
  }

  function parseValue(depth) {
    skipWs();
    if (pos >= len) failMalformed();
    const ch = content.charCodeAt(pos);

    if (ch === 0x7b) return parseObject(depth + 1); // '{'
    if (ch === 0x5b) return parseArray(depth + 1);  // '['
    if (ch === 0x22) return parseString();          // '"'
    if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
      return parseNumber().value;
    }
    if (ch === 0x74 && content.startsWith('true', pos)) {
      pos += 4;
      return true;
    }
    if (ch === 0x66 && content.startsWith('false', pos)) {
      pos += 5;
      return false;
    }
    if (ch === 0x6e && content.startsWith('null', pos)) {
      pos += 4;
      return null;
    }
    failMalformed();
  }

  function parseArray(depth) {
    if (depth > MAX_JSON_DEPTH) failMalformed();
    pos += 1; // '['
    const arr = [];
    skipWs();
    if (pos < len && content.charCodeAt(pos) === 0x5d) { // ']'
      pos += 1;
      return arr;
    }

    while (true) {
      arr.push(parseValue(depth));
      skipWs();
      if (pos >= len) failMalformed();
      const sep = content.charCodeAt(pos);
      if (sep === 0x2c) { // ','
        pos += 1;
        continue;
      }
      if (sep === 0x5d) { // ']'
        pos += 1;
        return arr;
      }
      failMalformed();
    }
  }

  function parseObject(depth) {
    if (depth > MAX_JSON_DEPTH) failMalformed();
    pos += 1; // '{'
    const obj = {};
    const seen = new Set();
    skipWs();
    if (pos < len && content.charCodeAt(pos) === 0x7d) { // '}'
      pos += 1;
      return obj;
    }

    while (true) {
      skipWs();
      if (pos >= len || content.charCodeAt(pos) !== 0x22) failMalformed();
      const key = parseString();
      if (seen.has(key)) {
        throw new Error('Duplicate delivery field.');
      }
      seen.add(key);

      skipWs();
      if (pos >= len || content.charCodeAt(pos) !== 0x3a) failMalformed(); // ':'
      pos += 1;

      let val;
      if (depth === 1 && key === 'turn') {
        skipWs();
        if (pos >= len) failMalformed();
        const ch = content.charCodeAt(pos);
        if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
          const parsed = parseNumber();
          if (!STRICT_INT_TOKEN_RE.test(parsed.raw) || !Number.isSafeInteger(parsed.value)) {
            throw new Error('Delivery no longer current.');
          }
          val = parsed.value;
        } else {
          // Still parse to ensure valid JSON syntax first, then reject non-integer turn.
          parseValue(depth);
          throw new Error('Delivery no longer current.');
        }
      } else {
        val = parseValue(depth);
      }

      Object.defineProperty(obj, key, {
        value: val,
        writable: true,
        enumerable: true,
        configurable: true
      });

      skipWs();
      if (pos >= len) failMalformed();
      const sep = content.charCodeAt(pos);
      if (sep === 0x2c) { // ','
        pos += 1;
        continue;
      }
      if (sep === 0x7d) { // '}'
        pos += 1;
        return obj;
      }
      failMalformed();
    }
  }

  const root = parseValue(0);
  skipWs();
  if (pos !== len) failMalformed();
  return root;
}

export function validateReceipt(content, taskId, turn, nonce, { paired = false } = {}) {
  const value = parseStrictReceiptJson(content);

  if (
    !isPlainObject(value) ||
    value.task_id !== taskId ||
    typeof value.turn !== 'number' ||
    !Number.isSafeInteger(value.turn) ||
    value.turn !== turn ||
    value.handoff_nonce !== nonce
  ) {
    throw new Error('Delivery no longer current.');
  }

  const statusKey = typeof value.status === 'string' ? value.status : String(value.status);
  const field = Object.hasOwn(STATUS_FIELDS, statusKey) ? STATUS_FIELDS[statusKey] : undefined;

  if (paired && field === 'result_markdown' && !Object.hasOwn(value, field)) {
    return value; // The plugin verifies RESULT.md separately.
  }

  if (!field || !hasVisibleText(value[field])) {
    throw new Error('Missing delivery text.');
  }

  const text = value.result_markdown;
  if (text !== undefined && text !== null) {
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_RESULT_MARKDOWN_BYTES) {
      throw new Error('Invalid answer.');
    }
  }

  if (text && field !== 'result_markdown') {
    const images = value.requested_images;
    if (
      field !== 'question' ||
      !hasVisibleText(text) ||
      !Array.isArray(images) ||
      images.length < 1 ||
      images.length > 8 ||
      !images.every(hasVisibleText)
    ) {
      throw new Error('Invalid partial answer.');
    }
  }

  return value;
}
