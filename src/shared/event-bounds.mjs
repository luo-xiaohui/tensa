import { LIMITS } from './constants.mjs';

export const TOOL_EVENT_TYPES = new Set(['tool_call', 'tool_call_update', 'tool_result', 'command_output']);
const PRESERVED_META_KEYS = [
  'id', 'callId', 'tool', 'toolName', 'name', 'category', 'phase', 'status',
  'exitCode', 'ok', 'filePath', 'path', 'label', 'title', 'step', 'index', 'kind'
];

export function isToolEventType(type) {
  return TOOL_EVENT_TYPES.has(type);
}

export function eventPayloadLimit(type) {
  return TOOL_EVENT_TYPES.has(type) ? LIMITS.MAX_TOOL_EVENT_PAYLOAD_BYTES : LIMITS.MAX_EVENT_PAYLOAD_BYTES;
}

function safeSliceHead(str, len) {
  if (len <= 0) return '';
  let end = Math.min(str.length, len);
  const code = str.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return str.slice(0, end);
}

function safeSliceTail(str, len) {
  if (len <= 0) return '';
  let start = Math.max(0, str.length - len);
  const code = str.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return str.slice(start);
}

function headTailText(str, maxChars) {
  const s = String(str ?? '');
  if (s.length <= maxChars) return s;
  if (maxChars <= 64) return safeSliceHead(s, Math.max(4, maxChars - 3)) + '...';
  const markerBudget = 44;
  const half = Math.max(12, Math.floor((maxChars - markerBudget) / 2));
  const head = safeSliceHead(s, half);
  const tail = safeSliceTail(s, half);
  const omitted = Math.max(0, s.length - head.length - tail.length);
  return `${head}\n[... ${omitted} chars omitted ...]\n${tail}`;
}

function trimStringUtf8(str, maxBytes) {
  if (typeof str !== 'string') return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  let charBudget = Math.max(24, Math.floor(maxBytes * 0.6));
  let out = headTailText(str, charBudget);
  while (Buffer.byteLength(out, 'utf8') > maxBytes && charBudget > 16) {
    charBudget = Math.floor(charBudget * 0.65);
    out = headTailText(str, Math.max(12, charBudget));
  }
  if (Buffer.byteLength(out, 'utf8') > maxBytes) {
    const buf = Buffer.from(out, 'utf8').subarray(0, Math.max(8, maxBytes - 4));
    return buf.toString('utf8').replace(/\uFFFD+$/g, '') + '...';
  }
  return out;
}

function shrinkValue(val, maxStrChars, maxArrayLen, depth = 0) {
  if (val == null || typeof val === 'boolean' || typeof val === 'number') return val;
  if (typeof val === 'string') {
    return val.length > maxStrChars ? headTailText(val, maxStrChars) : val;
  }
  if (depth >= 4) {
    const preview = typeof val === 'object' ? JSON.stringify(val) : String(val);
    return headTailText(preview || '', Math.min(256, maxStrChars));
  }
  if (Array.isArray(val)) {
    const head = val.slice(0, maxArrayLen).map(item => shrinkValue(item, maxStrChars, Math.max(4, Math.floor(maxArrayLen / 2)), depth + 1));
    if (val.length > maxArrayLen) head.push(`...[+${val.length - maxArrayLen} items truncated]`);
    return head;
  }
  if (typeof val === 'object') {
    const out = {};
    const entries = Object.entries(val);
    const maxKeys = depth === 0 ? 48 : 24;
    for (let i = 0; i < Math.min(entries.length, maxKeys); i++) {
      const [k, v] = entries[i];
      out[k] = shrinkValue(v, maxStrChars, maxArrayLen, depth + 1);
    }
    if (entries.length > maxKeys) {
      out._truncatedKeys = entries.length - maxKeys;
    }
    return out;
  }
  return String(val);
}

const MAX_EVENT_JSON_DEPTH = 64;

export function exceedsEventObjectDepth(root, maxDepth = MAX_EVENT_JSON_DEPTH) {
  if (root == null || typeof root !== 'object') return false;
  const stack = [[root, 1]];
  const seen = new Set();
  while (stack.length) {
    const [cur, depth] = stack.pop();
    if (depth > maxDepth) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) {
        const item = cur[i];
        if (item != null && typeof item === 'object') stack.push([item, depth + 1]);
      }
    } else {
      for (const item of Object.values(cur)) {
        if (item != null && typeof item === 'object') stack.push([item, depth + 1]);
      }
    }
  }
  return false;
}

function exceedsEventDepth(json) {
  let depth = 0;
  let quoted = false;
  for (let pos = 0; pos < json.length; pos++) {
    const code = json.charCodeAt(pos);
    if (quoted && code === 92) {
      pos++;
      continue;
    }
    if (code === 34) quoted = !quoted;
    if (quoted) continue;
    if ((code === 91 || code === 123) && ++depth > MAX_EVENT_JSON_DEPTH) {
      return true;
    }
    if (code === 93 || code === 125) depth--;
  }
  return false;
}

/**
 * Ensures any persisted/streamed event payload stays within its UTF-8 byte budget while
 * preserving head+tail previews, key UI metadata fields, and valid JSON structure.
 */
export function boundEventPayload(type, payload, { maxBytes } = {}) {
  const limit = Number.isInteger(maxBytes) && maxBytes >= 512 ? maxBytes : eventPayloadLimit(type);
  let rawJson;
  try {
    rawJson = JSON.stringify(payload) ?? '{}';
    if (exceedsEventDepth(rawJson)) throw new RangeError('nesting-limit');
  } catch (err) {
    if (!(err instanceof RangeError || err instanceof TypeError)) throw err;
    const reason = err instanceof RangeError ? 'nesting-limit' : 'unserializable';
    const marker = { truncated: true, reason };
    const payloadJson = JSON.stringify(marker);
    return {
      payload: marker,
      payloadJson,
      payloadBytes: Buffer.byteLength(payloadJson, 'utf8'),
      truncated: true
    };
  }
  const rawBytes = Buffer.byteLength(rawJson, 'utf8');
  if (rawBytes <= limit) {
    return { payload, payloadJson: rawJson, payloadBytes: rawBytes, truncated: false };
  }

  const isPlain = Boolean(payload) && typeof payload === 'object' && !Array.isArray(payload);
  const passes = [
    { strChars: Math.max(256, Math.floor((limit - 1024) / 3)), arrLen: 24 },
    { strChars: Math.max(128, Math.floor(limit / 10)), arrLen: 10 },
    { strChars: Math.max(64, Math.floor(limit / 24)), arrLen: 4 }
  ];

  for (const pass of passes) {
    const shrunk = shrinkValue(payload, pass.strChars, pass.arrLen, 0);
    const candidate = isPlain
      ? { ...shrunk, truncated: true, originalBytes: rawBytes }
      : { value: shrunk, truncated: true, originalBytes: rawBytes };
    const json = JSON.stringify(candidate) ?? '{}';
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes <= limit) {
      return { payload: candidate, payloadJson: json, payloadBytes: bytes, truncated: true };
    }
  }

  const meta = {};
  if (isPlain) {
    for (const k of PRESERVED_META_KEYS) {
      const v = payload[k];
      if (typeof v === 'number' || typeof v === 'boolean') meta[k] = v;
      else if (typeof v === 'string' && v) meta[k] = trimStringUtf8(v, 160);
    }
  }
  const base = { ...meta, truncated: true, originalBytes: rawBytes };
  const baseBytes = Buffer.byteLength(JSON.stringify(base), 'utf8');
  const previewSource = isPlain
    ? (typeof payload.output === 'string' && payload.output)
      || (typeof payload.text === 'string' && payload.text)
      || (typeof payload.result === 'string' && payload.result)
      || (typeof payload.summary === 'string' && payload.summary)
      || rawJson
    : rawJson;
  let budget = Math.max(64, limit - baseBytes - 48);
  let fallback = { ...base, text: trimStringUtf8(previewSource, budget) };
  let fallbackJson = JSON.stringify(fallback);
  let fallbackBytes = Buffer.byteLength(fallbackJson, 'utf8');
  while (fallbackBytes > limit && budget > 16) {
    budget = Math.floor(budget * 0.5);
    fallback = { ...base, text: trimStringUtf8(previewSource, budget) };
    fallbackJson = JSON.stringify(fallback);
    fallbackBytes = Buffer.byteLength(fallbackJson, 'utf8');
  }
  if (fallbackBytes > limit) {
    fallback = { truncated: true, originalBytes: rawBytes };
    fallbackJson = JSON.stringify(fallback);
    fallbackBytes = Buffer.byteLength(fallbackJson, 'utf8');
  }
  return { payload: fallback, payloadJson: fallbackJson, payloadBytes: fallbackBytes, truncated: true };
}

export function boundEventPayloadJson(type, payloadJson, opts) {
  const limit = Number.isInteger(opts?.maxBytes) && opts.maxBytes >= 512 ? opts.maxBytes : eventPayloadLimit(type);
  let str;
  if (typeof payloadJson === 'string') {
    str = payloadJson;
  } else {
    return boundEventPayload(type, payloadJson ?? {}, opts).payloadJson;
  }
  if (exceedsEventDepth(str)) {
    return JSON.stringify({ truncated: true, reason: 'nesting-limit' });
  }
  if (Buffer.byteLength(str, 'utf8') <= limit) return str;
  let parsed;
  try {
    parsed = JSON.parse(str);
  } catch (err) {
    if (err instanceof RangeError) {
      return JSON.stringify({ truncated: true, reason: 'nesting-limit' });
    }
    parsed = { text: str };
  }
  return boundEventPayload(type, parsed, opts).payloadJson;
}
