import { t } from '../../i18n/ui.mjs';

/**
 * Authenticated Sidecar HTTP & SSE API client.
 * - Host AUX_PANE mode uses Antigravity's `window.sidecar.fetch` (injects X-Sidecar-Token cleanly).
 * - Tier 3 Standalone Console (`/console#ticket=...`) strips fragment via history.replaceState,
 *   exchanges once for a sessionStorage bearer token, and ALWAYS uses native fetch with X-Sidecar-Token
 *   so hostless preload shims can never shadow it.
 */

const CONSOLE_TOKEN_STORAGE_KEY = 'agy_subagents_console_token_v1';
let memoryConsoleToken = '';

export function getConsoleToken() {
  if (memoryConsoleToken) return memoryConsoleToken;
  try {
    return sessionStorage.getItem(CONSOLE_TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function clearConsoleToken() {
  memoryConsoleToken = '';
  try {
    sessionStorage.removeItem(CONSOLE_TOKEN_STORAGE_KEY);
  } catch {}
}

export function isEmbedConsole() {
  try {
    if (window.location.pathname === '/embed') return true;
    const m = document.querySelector('meta[name="agy-console-mode"]');
    return m?.getAttribute('content') === 'embed';
  } catch {
    return false;
  }
}

export function isStandaloneConsole() {
  try {
    if (window.location.pathname === '/console' || window.location.pathname === '/embed') return true;
    if (document.querySelector('meta[name="agy-console-mode"]')) return true;
    if (getConsoleToken()) return true;
    if (window.parent === window
      && !window.__ANTIGRAVITY_SIDECAR_CONFIG__
      && !window.sidecar?.conversationId
      && !new URLSearchParams(window.location.search || '').has('token')) {
      return true;
    }
  } catch {}
  return false;
}

/**
 * Tier 3 Standalone Web Console bootstrap:
 * Extracts one-time `#ticket=<hex>` from URL fragment, immediately scrubs it via history.replaceState,
 * and exchanges it for a short-lived sessionStorage bearer token sent only in X-Sidecar-Token headers.
 */
export async function initAuthSession() {
  try {
    const hash = String(window.location.hash || '');
    if (hash.startsWith('#')) {
      const params = new URLSearchParams(hash.slice(1));
      const ticket = params.get('ticket');
      if (ticket) {
        try {
          window.history.replaceState(null, '', window.location.pathname + window.location.search);
        } catch {}
        const res = await fetch('/api/console-exchange', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.token) {
          clearConsoleToken();
          return { ok: false, error: data.error || t`令牌交换失败 (HTTP ${res.status})` };
        }
        memoryConsoleToken = data.token;
        try { sessionStorage.setItem(CONSOLE_TOKEN_STORAGE_KEY, data.token); } catch {}
        return { ok: true, standalone: true };
      }
    }
  } catch (err) {
    return { ok: false, error: err?.message || t('令牌交换异常') };
  }
  if (isStandaloneConsole() && !getConsoleToken()) {
    return { ok: false, error: t('按 ⌘ 空格，搜索 Tensa 打开') };
  }
  return { ok: true, standalone: isStandaloneConsole() };
}

function getFallbackToken() {
  const consoleTok = getConsoleToken();
  if (consoleTok) return consoleTok;
  try {
    const cfg = window.__ANTIGRAVITY_SIDECAR_CONFIG__;
    if (cfg && typeof cfg.token === 'string' && cfg.token) return cfg.token;
    const qp = new URLSearchParams(window.location.search || '').get('token');
    if (qp) return qp;
  } catch {}
  return '';
}

export function getHostConversationId() {
  if (window.location.pathname === '/embed') {
    try {
      return new URLSearchParams(window.location.search || '').get('conversationId') || '';
    } catch {
      return '';
    }
  }
  if (isStandaloneConsole()) return '';
  return (window.sidecar && typeof window.sidecar.conversationId === 'string')
    ? window.sidecar.conversationId
    : '';
}

export function setHostTabTitle(title) {
  if (isStandaloneConsole()) {
    try { document.title = title; } catch {}
    return;
  }
  try {
    window.sidecar?.ui?.setTabTitle?.(title);
  } catch {}
}

export function authedFetch(url, options = {}) {
  const consoleTok = getConsoleToken();
  if (!consoleTok && !isStandaloneConsole() && window.sidecar && typeof window.sidecar.fetch === 'function') {
    return window.sidecar.fetch(url, options);
  }
  const headers = new Headers(options.headers || {});
  if (!headers.has('Content-Type') && options.body) {
    headers.set('Content-Type', 'application/json');
  }
  const tok = consoleTok || getFallbackToken();
  if (tok && !headers.has('X-Sidecar-Token')) {
    headers.set('X-Sidecar-Token', tok);
  }
  return fetch(url, { ...options, headers });
}

export async function apiJson(url, options = {}) {
  const res = await authedFetch(url, options);
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch {}
  if (!res.ok) {
    if ((res.status === 401 || res.status === 403) && getConsoleToken() && res.status === 401) {
      clearConsoleToken();
    }
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data.code || 'api-error';
    if (Array.isArray(data.overlappingDirtyFiles)) err.overlappingDirtyFiles = data.overlappingDirtyFiles;
    if (Array.isArray(data.ignoredFiles)) err.ignoredFiles = data.ignoredFiles;
    if (Number.isFinite(data.targetDirtyCount)) err.targetDirtyCount = data.targetDirtyCount;
    throw err;
  }
  return data;
}

/**
 * Authenticated SSE stream reader over fetch('/api/stream') with exponential-backoff reconnect.
 * Immediately stops reconnecting on 401/403 auth failures and notifies caller.
 */
export function startEventStream({ onReady, onBatch, onStateChange, onAuthError } = {}) {
  let stopped = false;
  let controller = null;
  let backoffMs = 1000;
  let timer = null;

  async function connect() {
    if (stopped) return;
    controller = new AbortController();
    onStateChange?.('connecting');
    try {
      const res = await authedFetch('/api/stream', {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
        signal: controller.signal
      });
      if (res.status === 401 || res.status === 403) {
        stopped = true;
        if (res.status === 401) clearConsoleToken();
        onStateChange?.('auth_error');
        onAuthError?.(res.status);
        return;
      }
      if (!res.ok || !res.body) {
        throw new Error(`Stream HTTP ${res.status}`);
      }
      backoffMs = 1000;
      onStateChange?.('connected');
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buf = '';

      while (!stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        buf = buf.replace(/\r\n/g, '\n').replace(/\r(?!$)/g, '\n');
        let sep;
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          if (!block.trim() || block.startsWith(':')) continue;
          let eventType = 'message';
          const dataLines = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) eventType = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (!dataLines.length) continue;
          try {
            const payload = JSON.parse(dataLines.join('\n'));
            if (eventType === 'ready') onReady?.(payload);
            else if (eventType === 'batch' && Array.isArray(payload)) onBatch?.(payload);
          } catch {}
        }
      }
    } catch {
      if (stopped) return;
    }
    if (stopped) return;
    onStateChange?.('reconnecting');
    const hidden = Boolean(globalThis.document?.hidden);
    const jitter = 0.75 + Math.random() * 0.5;
    const delayMs = Math.min(30_000, Math.round(backoffMs * jitter * (hidden ? 4 : 1)));
    timer = setTimeout(() => {
      backoffMs = Math.min(10_000, backoffMs * 2);
      connect();
    }, delayMs);
  }

  connect();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    try { controller?.abort(); } catch {}
  };
}
