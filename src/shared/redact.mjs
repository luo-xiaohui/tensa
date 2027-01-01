// ---------------------------------------------------------------------------------------------
// Linear-time scanners for secrets that a single regex cannot match without backtracking risk or
// false positives. Each `re` matches maximal non-overlapping runs (no quantifier competes with a
// neighbour), and the callback does the structural check in O(run length).
// ---------------------------------------------------------------------------------------------

const JWT_RUN_RE = /[A-Za-z0-9_.-]+/g;
const JWT_MIN_RUN = 3 + 1 + 3 + 1 + 16; // '{}' encodes to 3 chars; signature >= 16
const JWT_MIN_SIGNATURE = 16;

function isJsonObjectSegment(seg) {
  if (seg.length < 3) return false;
  let decoded;
  try {
    if (typeof Buffer !== 'undefined') decoded = Buffer.from(seg, 'base64url').toString('utf8');
    else {
      const base64 = seg.replace(/-/g, '+').replace(/_/g, '/');
      const bytes = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
      decoded = new TextDecoder().decode(Uint8Array.from(bytes, ch => ch.charCodeAt(0)));
    }
  } catch {
    return false;
  }
  const head = decoded.trimStart();
  if (head[0] !== '{') return false;
  try {
    const value = JSON.parse(decoded);
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
  }
}

// A JWT is three dot-separated base64url segments whose first two decode to JSON objects.
function redactJwtRun(run) {
  if (run.length < JWT_MIN_RUN || run.indexOf('.') < 0) return run;
  const segs = run.split('.');
  if (segs.length < 3) return run;
  const memo = new Map();
  const isObj = i => {
    if (!memo.has(i)) memo.set(i, isJsonObjectSegment(segs[i]));
    return memo.get(i);
  };
  const out = [];
  let changed = false;
  for (let i = 0; i < segs.length; i++) {
    if (i + 2 < segs.length && segs[i + 2].length >= JWT_MIN_SIGNATURE && isObj(i) && isObj(i + 1)) {
      out.push('<redacted-jwt>');
      changed = true;
      i += 2;
    } else {
      out.push(segs[i]);
    }
  }
  return changed ? out.join('.') : run;
}

// Scheme + authority only (stops at whitespace, `/`, `?`, `#`, `\`). Userinfo ends at the LAST `@`,
// so passwords containing `@` or longer than any fixed bound are still fully redacted.
const URL_AUTHORITY_RE = /((?:https?|socks5h?|postgres(?:ql)?|mysql|redis|rediss|mongodb(?:\+srv)?|amqps?):\/\/)([^\s/?#\\]+)/gi;

function redactUrlAuthority(match, scheme, authority) {
  const at = authority.lastIndexOf('@');
  if (at <= 0) return match;
  const colon = authority.indexOf(':');
  if (colon < 0 || colon >= at) return `${scheme}<redacted>${authority.slice(at)}`;
  return `${scheme}${authority.slice(0, colon + 1)}<redacted>${authority.slice(at)}`;
}

const SIGNED_QUERY_KEY = 'sig|signature|X-Amz-Signature|X-Amz-Security-Token|X-Amz-Credential|X-Goog-Signature|jwt';
const SIGNED_QUERY_KEY_RE = new RegExp(`^(?:${SIGNED_QUERY_KEY})$`, 'i');
const SIGNED_QUERY_VALUE_RE = new RegExp(String.raw`([?&](?:${SIGNED_QUERY_KEY})=)[^&#\s"'\\]+`, 'gi');

export function redactUrlSecrets(text) {
  return text.replace(URL_AUTHORITY_RE, redactUrlAuthority).replace(SIGNED_QUERY_VALUE_RE, '$1<redacted>');
}

// Project update manifests for status responses and caches without changing download URLs.
export function redactManifestAssets(manifest) {
  if (!manifest?.assets) return manifest;
  const assets = { ...manifest.assets };
  for (const [platform, asset] of Object.entries(assets)) {
    if (typeof asset?.url !== 'string' || !asset.url.includes('?')) continue;
    const url = new URL(asset.url);
    if ([...url.searchParams.keys()].some(key => SIGNED_QUERY_KEY_RE.test(key))) {
      url.search = '';
      assets[platform] = { ...asset, url: url.href };
    }
  }
  return { ...manifest, assets };
}

const TOKEN_HEADER_RE = /(?<![\w-])(x-(?!amz-security-)[a-z0-9-]+-token\b(?:\\*["'])?[ \t]*[:=][ \t]*)/gi;

function scanQuotedToken(text, start) {
  let bs = 0;
  while (start + bs < text.length && text[start + bs] === '\\') bs++;
  const quote = text[start + bs];
  if (quote !== '"' && quote !== "'") return null;
  const open = text.slice(start, start + bs + 1);
  const mod = 2 * (bs + 1);
  let i = start + bs + 1;
  let closed = false;
  while (i < text.length && text[i] !== '\r' && text[i] !== '\n') {
    if (text[i] === '\\') {
      let run = 0;
      while (i + run < text.length && text[i + run] === '\\') run++;
      if (text[i + run] === quote) {
        if (run >= bs && run % mod === bs) {
          i += run + 1;
          closed = true;
          break;
        }
        if (run < bs) break;
      }
      i += run + (i + run < text.length ? 1 : 0);
      continue;
    }
    if (text[i] === quote) {
      if (bs === 0) {
        i += 1;
        closed = true;
      }
      break;
    }
    i++;
  }
  return { end: i, replacement: open + '<redacted>' + (closed ? open : '') };
}

function redactTokenHeaders(text) {
  if (!/-token\b/i.test(text)) return text;
  let out = '';
  let last = 0;
  TOKEN_HEADER_RE.lastIndex = 0;
  for (let m; (m = TOKEN_HEADER_RE.exec(text)) !== null;) {
    const start = m.index;
    if (start < last) continue;
    const valStart = start + m[0].length;
    const quoted = scanQuotedToken(text, valStart);
    if (quoted) {
      out += text.slice(last, valStart) + quoted.replacement;
      last = quoted.end;
      TOKEN_HEADER_RE.lastIndex = last;
      continue;
    }
    let i = valStart;
    const scheme = /^(?:Bearer|Basic|Digest)[ \t]+/i.exec(text.slice(i));
    if (scheme) i += scheme[0].length;
    const afterScheme = scanQuotedToken(text, i);
    if (afterScheme) {
      out += text.slice(last, valStart) + afterScheme.replacement;
      last = afterScheme.end;
      TOKEN_HEADER_RE.lastIndex = last;
      continue;
    }
    while (i < text.length && !/[\s,;}\]]/.test(text[i])) i++;
    if (i > valStart) {
      out += text.slice(last, valStart) + '<redacted>';
      last = i;
      TOKEN_HEADER_RE.lastIndex = last;
    }
  }
  return last === 0 ? text : out + text.slice(last);
}

const SECRET_PATTERNS = [
  { re: /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, rep: '$1<redacted>' },
  { re: /(\bauthorization\b\\?["']?[ \t]*[:=][ \t]*\\?["']?Basic[ \t]+)[A-Za-z0-9+/=_-]+/gi, rep: '$1<redacted>' },
  { re: /\b(sk-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,})\b/g, rep: '<redacted-api-key>' },
  { re: /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, rep: '<redacted-gh-token>' },
  { re: /(?<![/\\A-Za-z0-9_.-])glpat-[0-9A-Za-z_-]{20,}(?![0-9A-Za-z_-])/g, rep: '<redacted-gitlab-token>' },
  { re: /(?<![/\\A-Za-z0-9_.-])hf_[A-Za-z0-9]{20,}(?![A-Za-z0-9_.-])/g, rep: '<redacted-hf-token>' },
  { re: /\b(AIza[0-9A-Za-z_-]{20,})\b/g, rep: '<redacted-google-key>' },
  { re: /\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/g, rep: '<redacted-aws-key>' },
  // Character classes below never overlap their delimiters, so every pattern is linear (ReDoS-safe).
  { re: /\bya29\.[0-9A-Za-z._-]{20,}/g, rep: '<redacted-google-oauth>' },
  // Slack: numeric team/user id (>= 6 digits) then `-`; plain names like `xoxb-how-to-...` never match.
  // The literal `-` separates the two quantifiers, so there is no ambiguous split to backtrack over.
  { re: /\bxox[baprs]-[0-9]{6,}-[0-9A-Za-z-]{4,}/g, rep: '<redacted-slack-token>' },
  { re: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g, rep: '<redacted-stripe-key>' },
  { re: /\bnpm_[0-9A-Za-z]{20,}\b/g, rep: '<redacted-npm-token>' },
  { re: JWT_RUN_RE, rep: redactJwtRun },
  { re: /\b(AccountKey\s*=\s*)([^"'\s;]{16,})/gi, rep: '$1<redacted>' },
  { re: /(["']?\b(?:_run_token|run_token|runToken|run_secret|runSecret|authToken|admin_token|api_key|apiKey|access_token|accessToken|refresh_token|refreshToken|x-api-key|(?<!-)x-(?!amz-security-)[a-z0-9-]+-token|aws_secret_access_key|authorization|password|secret|token)\b["']?\s*[:=]\s*")([^"\r\n]{6,})(")/gi, rep: '$1<redacted>$3' },
  { re: /(["']?\b(?:_run_token|run_token|runToken|run_secret|runSecret|authToken|admin_token|api_key|apiKey|access_token|accessToken|refresh_token|refreshToken|x-api-key|(?<!-)x-(?!amz-security-)[a-z0-9-]+-token|aws_secret_access_key|authorization|password|secret|token)\b["']?\s*[:=]\s*')([^'\r\n]{6,})(')/gi, rep: '$1<redacted>$3' },
  {
    re: /(["']?\b(?:_run_token|run_token|runToken|run_secret|runSecret|authToken|admin_token|api_key|apiKey|access_token|accessToken|refresh_token|refreshToken|x-api-key|(?<!-)x-(?!amz-security-)[a-z0-9-]+-token|aws_secret_access_key|authorization|password|secret|token)\b["']?\s*[:=]\s*")([^"\r\n]{6,})$/gim,
    rep: (match, prefix, val) => (val === '<redacted>' ? match : `${prefix}<redacted>`)
  },
  {
    re: /(["']?\b(?:_run_token|run_token|runToken|run_secret|runSecret|authToken|admin_token|api_key|apiKey|access_token|accessToken|refresh_token|refreshToken|x-api-key|(?<!-)x-(?!amz-security-)[a-z0-9-]+-token|aws_secret_access_key|authorization|password|secret|token)\b["']?\s*[:=]\s*')([^'\r\n]{6,})$/gim,
    rep: (match, prefix, val) => (val === '<redacted>' ? match : `${prefix}<redacted>`)
  },
  {
    re: /(?<![?&]X-Amz-Security-)(["']?\b(?:_run_token|run_token|runToken|run_secret|runSecret|authToken|admin_token|api_key|apiKey|access_token|accessToken|refresh_token|refreshToken|x-api-key|(?<!-)x-(?!amz-security-)[a-z0-9-]+-token|aws_secret_access_key|authorization|password|secret|token)\b["']?\s*[:=]\s*)([^"'\s,}]{6,})/gi,
    rep: (match, prefix, val) => (val === '<redacted>' || /^(?:Bearer|Basic|Digest)$/i.test(val) ? match : `${prefix}<redacted>`)
  },
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, rep: '<redacted-private-key>' }
];

const EXACT_KEY_RE = /^(?:_run_token|run_token|runToken|run_secret|runSecret|authToken|admin_token|api_key|apiKey|access_token|accessToken|refresh_token|refreshToken|x-api-key|x-[a-z0-9-]+-token|aws_secret_access_key|AccountKey|authorization|password|secret|token)$/i;
const COMPOUND_NAME_RE = /(?:password|passwd|passphrase)$|(?:^|_)(?:secret|token|credentials?|cookie|authorization)$|_pwd$|(?:^|_)(?:api|secret|private|access|auth|signing|encryption|master)_?key$/;
const PAGING_TOKEN_RE = /(?:^|_)(?:page|progress|next|continuation|sync|cursor)_token$/;

/** One rule for environment, JSON and code spellings: `DB_PASSWORD`, `clientSecret`, `x-api-key`. */
export function isSensitiveName(name) {
  if (typeof name !== 'string' || !name || name.length > 128) return false;
  if (EXACT_KEY_RE.test(name)) return true;
  const snake = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replaceAll('-', '_').toLowerCase();
  return COMPOUND_NAME_RE.test(snake) && !PAGING_TOKEN_RE.test(snake);
}

export const isSensitiveKey = isSensitiveName;

/** Flags and counters such as `hasToken: true` stay visible. Only the original exact names hide every type. */
export function isSensitiveEntry(key, value) {
  if (typeof key === 'string' && EXACT_KEY_RE.test(key)) return true;
  return isSensitiveName(key) && value != null && typeof value !== 'boolean' && typeof value !== 'number';
}

// Names are maximal identifier runs, and scanning resumes right after the separator, so a harmless outer
// name (`config: DB_PASSWORD=...`) never hides an inner one. Separators stay on one line.
const NAME_SEPARATOR_RE = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{2,128})(\\?["']?[ \t]*[:=][ \t]*)/g;
const NAMED_VALUE_RE = /(\\["'])([^"'\\\r\n]{6,})|(")((?:[^"\\\r\n]|\\.){6,})|(')((?:[^'\\\r\n]|\\.){6,})|([^\s"',}]{6,})/y;
const CODE_VALUE_RE = /[()[\]{}<;]|^(?:\$|string\b|number\b|boolean\b|undefined\b|unknown\b|null\b|redacted)|^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/;

// `csrfToken: CsrfToken` and `clientSecret = clientSecret` are types and variables, not values.
const looksLikeIdentifier = (name, value) => /^(?:[A-Z][a-z]+){2,}$/.test(value)
  || value.replace(/[_-]/g, '').toLowerCase() === name.replace(/[_-]/g, '').toLowerCase();

function redactNamedValues(text) {
  let out = '';
  let last = 0;
  NAME_SEPARATOR_RE.lastIndex = 0;
  for (let m; (m = NAME_SEPARATOR_RE.exec(text));) {
    const name = m[1];
    const at = NAME_SEPARATOR_RE.lastIndex;
    if (!isSensitiveName(name)) continue;
    const isCookie = /cookie$/i.test(name);
    if (isCookie && /^:[ \t]*$/.test(m[2])) {
      // An HTTP header holds several pairs, so hide the rest of the line.
      // A quote right after `=` belongs to the value, which may still be incomplete. Any other quote ends the header.
      const [head] = /^(?:="[^"\r\n]*"?|[^\r\n"'])*/.exec(text.slice(at, at + 8192));
      const line = head.length === 8192 ? /^[^\r\n]*/.exec(text.slice(at))[0] : head;
      if (!/^[^\s=;]+=/.test(line)) continue;
      out += text.slice(last, at) + '<redacted>';
      last = NAME_SEPARATOR_RE.lastIndex = at + line.length;
      continue;
    }
    NAMED_VALUE_RE.lastIndex = at;
    const value = NAMED_VALUE_RE.exec(text);
    if (!value) continue;
    const quote = value[1] || value[3] || value[5] || '';
    const body = value[2] || value[4] || value[6] || value[7];
    if (body.includes('<redacted') || /^(?:Bearer|Basic|Digest)$/i.test(body) || (!quote && (CODE_VALUE_RE.test(body) || looksLikeIdentifier(name, body))) || (isCookie && !body.includes('='))) continue;
    out += text.slice(last, at) + quote + '<redacted>';
    last = NAME_SEPARATOR_RE.lastIndex = NAMED_VALUE_RE.lastIndex;
  }
  return last ? out + text.slice(last) : text;
}

const AUTH_COMMAND = /^(?:curl|wget|http|https|httpie|htpasswd|mysql|mariadb|psql|ftp|lftp|sshpass)(?:\.exe)?$/i;
const SHELL_BREAK = /[;|&\r\n\u2028\u2029]/;

// A shell word can concatenate plain, escaped, single- and double-quoted pieces.
// Walk each value once, including a partially typed final argument.
function argumentEnd(text, start) {
  let quote = '', i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && quote !== "'") {
      i += text[i + 1] === '\r' && text[i + 2] === '\n' ? 3 : 2;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (/\s/.test(ch) || SHELL_BREAK.test(ch)) break;
    i++;
  }
  return Math.min(i, text.length);
}

/**
 * `auth`: whether the text begins behind a command that takes credentials. `open` is where an option starts
 * whose value may go on after the text, else -1. Between words `auth` is all the following text needs to know.
 */
function scanShellCredentials(text, auth = false) {
  const parts = [];
  let last = 0, i = 0, open = -1;
  while (i < text.length) {
    if (SHELL_BREAK.test(text[i])) { auth = false; i++; continue; }
    if (/\s/.test(text[i])) { i++; continue; }
    const short = text.startsWith('-u', i);
    const flag = short ? '-u' : text.startsWith('--user', i) ? '--user'
      : text.startsWith('--password', i) ? '--password' : '';
    let start = i + flag.length;
    if (!flag || (!short && !/[= \t]/.test(text[start] || ''))) {
      const begin = i++;
      while (i < text.length && !/[\s;|&]/.test(text[i])) i++;
      const word = text.slice(begin, i).split('/').at(-1);
      if (AUTH_COMMAND.test(word)) auth = true;
      if (word === 'git') auth = false;
      continue;
    }
    if (text[start] === '=') start++;
    while (start < text.length) {
      if (text[start] === ' ' || text[start] === '\t') start++;
      else if (text.startsWith('\\\r\n', start)) start += 3;
      else if (text.startsWith('\\\n', start)) start += 2;
      else break;
    }
    const end = argumentEnd(text, start);
    if (end === text.length && (start >= end || argumentEnd(text + ' ', start) > end)) open = i;
    if (end > start && (!short || auth || text.slice(start, end).includes(':'))) {
      parts.push(text.slice(last, start), '<redacted>');
      last = end;
    }
    i = end;
  }
  return { text: last ? parts.join('') + text.slice(last) : text, auth, open };
}

const redactShellCredentials = text => (/-u|--password/.test(text) ? scanShellCredentials(text).text : text);

/** For redacting a stream in parts. */
export function shellCredentialState(text, auth) {
  const { auth: after, open } = scanShellCredentials(text, auth);
  return { auth: after, open };
}

export function redactText(input) {
  if (typeof input !== 'string' || !input) return '';
  let out = redactTokenHeaders(redactUrlSecrets(redactShellCredentials(input)));
  for (const { re, rep } of SECRET_PATTERNS) {
    out = out.replace(re, rep);
  }
  return redactNamedValues(out);
}

// Keep account redaction scoped to diagnostics. User prompts, code and ordinary output
// can legitimately contain email addresses. Bound the local part to avoid quadratic scans.
export const CODEX_AUTH_MESSAGE = 'Codex 认证失败，请运行 codex login 重新登录。';

export function redactCodexDiagnostic(input) {
  return redactText(String(input ?? ''))
    .replace(/[\w.!#$%&'*+/=?^_{}|~-]{1,128}@[\w.-]+/gi, '<redacted-email>')
    .replace(/(\b(?:(?:chatgpt|openai)[_-]?)?(?:account|user|org(?:anization)?|workspace)[_ -]?id\b\\?["']?(?:\s*[:=]\s*|\s+)\\?["']?)[^"'\s,;\\}\]&]+/gi, '$1<redacted>')
    .replace(/\b(?:acct[-_]|auth0\|)[\w.-]+/gi, '<redacted-account>');
}

export function redactObject(value, depth = 0, seen = new WeakSet()) {
  if (value == null) return value;
  if (depth > 8) return '<redacted-depth-limit>';
  if (typeof value === 'string') return redactText(value);
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '<redacted-circular>';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map(item => redactObject(item, depth + 1, seen));
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      Object.defineProperty(out, k, {
        value: isSensitiveEntry(k, v) ? '<redacted>' : redactObject(v, depth + 1, seen),
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function truncateHeadTail(text, maxChars = 16_384) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return { text: s, truncated: false, omittedChars: 0 };
  if (maxChars < 66) {
    const text = s.slice(0, Math.max(0, maxChars));
    return { text, truncated: true, omittedChars: s.length - text.length };
  }
  const half = Math.floor((maxChars - 64) / 2);
  const omitted = s.length - half * 2;
  return {
    text: `${s.slice(0, half)}\n[... ${omitted} chars omitted ...]\n${s.slice(-half)}`,
    truncated: true,
    omittedChars: omitted
  };
}

export const TOOL_ARGS_LIMITS = Object.freeze({
  maxStringChars: 6144,
  maxTotalChars: 16_384,
  maxDepth: 8,
  maxKeys: 64,
  maxArrayItems: 64
});

const MIN_STRING_BUDGET = 64;
const MAX_KEY_CHARS = 256;
const OMITTED_KEYS_MARKER = '[truncated]';

class ArgsArrayNode {
  constructor(items, omitted) { this.items = items; this.omitted = omitted; }
}
class ArgsObjectNode {
  constructor(entries, omitted) { this.entries = entries; this.omitted = omitted; }
}

function toWellFormedString(s) {
  if (typeof s.toWellFormed === 'function') return s.toWellFormed();
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�');
}

function positiveLimit(value, fallback, min = 1) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.max(min, n) : fallback;
}

// Head+tail clip that never splits a surrogate pair and never exceeds `limit` (for limit >= marker length)
function clipHeadTail(s, limit) {
  if (s.length <= limit) return s;
  const markerBound = `\n...[truncated ${s.length} chars]...\n`.length;
  const keep = Math.max(0, limit - markerBound);
  let headLen = Math.ceil(keep / 2);
  const tailLen = keep - headLen;
  let tailStart = s.length - tailLen;
  if (headLen > 0 && /[\uD800-\uDBFF]/.test(s[headLen - 1])) headLen--;
  if (tailLen > 0 && /[\uDC00-\uDFFF]/.test(s[tailStart])) tailStart++;
  const head = s.slice(0, headLen);
  const tail = s.slice(tailStart);
  return `${head}\n...[truncated ${s.length - head.length - tail.length} chars]...\n${tail}`;
}

function sanitizeArgString(raw) {
  return toWellFormedString(redactText(raw));
}

function objectTag(value) {
  try { return Object.prototype.toString.call(value).slice(8, -1) || 'Object'; } catch { return 'Object'; }
}

// Pass 1: redact + normalize into a bounded intermediate tree (full-length strings, capped collections/depth/nodes)
function normalizeArgValue(value, ctx, depth, ancestors) {
  ctx.nodes++;
  if (value === null) return null;
  switch (typeof value) {
    case 'undefined': return undefined;
    case 'string': return sanitizeArgString(value);
    case 'number': return Number.isFinite(value) ? value : null;
    case 'boolean': return value;
    case 'bigint': return String(value);
    case 'symbol': return sanitizeArgString(`[${String(value)}]`);
    case 'function': return '[function]';
    default: break;
  }
  try {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    if (value instanceof RegExp) return sanitizeArgString(String(value));
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      return `[${objectTag(value)} byteLength=${Number(value.byteLength) || 0}]`;
    }
    if (ancestors.has(value)) {
      ctx.trimmed = true;
      return '[circular]';
    }
    if (depth >= ctx.maxDepth) {
      ctx.trimmed = true;
      return '[truncated: max depth]';
    }
    ancestors.add(value);
    try {
      if (value instanceof Error) {
        return normalizeArgValue({ name: value.name, message: value.message }, ctx, depth, ancestors);
      }
      if (Array.isArray(value) || value instanceof Set || value instanceof Map) {
        const isArr = Array.isArray(value);
        const total = isArr ? value.length : value.size;
        const items = [];
        const cap = Math.min(total, ctx.maxArrayItems);
        if (isArr) {
          for (let i = 0; i < cap && ctx.nodes < ctx.maxNodes; i++) {
            let child;
            try { child = value[i]; } catch { child = '[unreadable]'; }
            const norm = normalizeArgValue(child, ctx, depth + 1, ancestors);
            items.push(norm === undefined ? null : norm);
          }
        } else {
          for (const child of value) {
            if (items.length >= cap || ctx.nodes >= ctx.maxNodes) break;
            const norm = normalizeArgValue(child, ctx, depth + 1, ancestors);
            items.push(norm === undefined ? null : norm);
          }
        }
        if (items.length < total) ctx.trimmed = true;
        return new ArgsArrayNode(items, total - items.length);
      }
      const keys = Object.keys(value);
      const entries = [];
      let processed = 0;
      for (; processed < keys.length && entries.length < ctx.maxKeys && ctx.nodes < ctx.maxNodes; processed++) {
        const rawKey = keys[processed];
        let key = sanitizeArgString(rawKey);
        if (key.length > MAX_KEY_CHARS) {
          key = clipHeadTail(key, MAX_KEY_CHARS);
          ctx.trimmed = true;
        }
        let child;
        try { child = value[rawKey]; } catch { child = '[unreadable]'; }
        if (isSensitiveEntry(rawKey, child)) {
          ctx.nodes++;
          entries.push([key, '<redacted>']);
          continue;
        }
        const norm = normalizeArgValue(child, ctx, depth + 1, ancestors);
        if (norm !== undefined) entries.push([key, norm]);
      }
      if (processed < keys.length) ctx.trimmed = true;
      return new ArgsObjectNode(entries, keys.length - processed);
    } finally {
      ancestors.delete(value);
    }
  } catch {
    ctx.trimmed = true;
    return `[unserializable ${objectTag(value)}]`;
  }
}

function defineOwn(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

// Pass 2: materialize plain JSON values under a per-string and per-collection budget
function shapeArgValue(node, strLimit, collLimit, flag) {
  if (typeof node === 'string') {
    if (node.length <= strLimit) return node;
    flag.trimmed = true;
    return clipHeadTail(node, strLimit);
  }
  if (node instanceof ArgsArrayNode) {
    const kept = node.items.slice(0, collLimit);
    const omitted = node.omitted + node.items.length - kept.length;
    if (kept.length < node.items.length) flag.trimmed = true;
    const out = kept.map(item => shapeArgValue(item, strLimit, collLimit, flag));
    if (omitted > 0) out.push(`[... ${omitted} more items]`);
    return out;
  }
  if (node instanceof ArgsObjectNode) {
    const kept = node.entries.slice(0, collLimit);
    const omitted = node.omitted + node.entries.length - kept.length;
    if (kept.length < node.entries.length) flag.trimmed = true;
    const out = {};
    for (const [k, v] of kept) defineOwn(out, k, shapeArgValue(v, strLimit, collLimit, flag));
    if (omitted > 0) defineOwn(out, OMITTED_KEYS_MARKER, `${omitted} more keys`);
    return out;
  }
  return node;
}

function serializedLength(value) {
  return (JSON.stringify(value) ?? 'null').length;
}

/**
 * Bounded, redacted copy of tool-call arguments for event payloads.
 * Secrets are redacted on the full strings BEFORE any truncation; the serialized JSON of `value`
 * never exceeds `maxTotalChars`. `truncated` is true whenever anything was trimmed or replaced.
 */
export function sanitizeToolArgs(args, opts = {}) {
  const maxStringChars = positiveLimit(opts.maxStringChars, TOOL_ARGS_LIMITS.maxStringChars, MIN_STRING_BUDGET);
  const maxTotalChars = positiveLimit(opts.maxTotalChars, TOOL_ARGS_LIMITS.maxTotalChars, 2 * MIN_STRING_BUDGET);
  const maxDepth = positiveLimit(opts.maxDepth, TOOL_ARGS_LIMITS.maxDepth);
  const maxKeys = positiveLimit(opts.maxKeys, TOOL_ARGS_LIMITS.maxKeys);
  const maxArrayItems = positiveLimit(opts.maxArrayItems, TOOL_ARGS_LIMITS.maxArrayItems);

  // Each JSON element costs >= 2 chars, so more nodes than this can never fit the total budget
  const ctx = { maxDepth, maxKeys, maxArrayItems, maxNodes: Math.ceil(maxTotalChars / 2) + 1, nodes: 0, trimmed: false };
  const normalized = normalizeArgValue(args, ctx, 0, new Set());
  const root = normalized === undefined ? null : normalized;
  const maxColl = Math.max(maxKeys, maxArrayItems);

  const attempt = (strLimit, collLimit) => {
    const flag = { trimmed: false };
    const value = shapeArgValue(root, strLimit, collLimit, flag);
    return { value, trimmed: flag.trimmed, fits: serializedLength(value) <= maxTotalChars };
  };

  const first = attempt(maxStringChars, maxColl);
  if (first.fits) return { value: first.value, truncated: ctx.trimmed || first.trimmed };

  // Largest per-string budget that fits the total cap (binary search)
  let lo = Math.min(MIN_STRING_BUDGET, maxStringChars);
  let hi = maxStringChars - 1;
  let best = null;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const res = attempt(mid, maxColl);
    if (res.fits) {
      best = res;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best) return { value: best.value, truncated: true };

  // Still too big at the minimum string budget: shrink collections
  for (let coll = Math.floor(maxColl / 2); coll >= 0; coll = coll === 0 ? -1 : Math.floor(coll / 2)) {
    const res = attempt(MIN_STRING_BUDGET, coll);
    if (res.fits) return { value: res.value, truncated: true };
  }

  // Last resort: keep a head+tail excerpt of the serialized JSON
  const json = JSON.stringify(attempt(MIN_STRING_BUDGET, 0).value) ?? 'null';
  let budget = maxTotalChars - 32;
  let excerpt = clipHeadTail(json, budget);
  while (serializedLength({ [OMITTED_KEYS_MARKER]: excerpt }) > maxTotalChars && budget > MIN_STRING_BUDGET) {
    budget = Math.max(MIN_STRING_BUDGET, Math.floor(budget * 0.75));
    excerpt = clipHeadTail(json, budget);
  }
  if (serializedLength({ [OMITTED_KEYS_MARKER]: excerpt }) > maxTotalChars) excerpt = `[truncated ${json.length} chars]`;
  return { value: { [OMITTED_KEYS_MARKER]: excerpt }, truncated: true };
}
