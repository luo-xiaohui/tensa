export function subscribeInboxTitle(store, setHostTabTitle) {
  setHostTabTitle('Tensa');
  return () => {};
}

// Standalone web workbench session selection persistence across reload.
// Only stores the active session ID in tab-scoped sessionStorage (isolated by
// conversationId). Never persists tickets, prompts, or search terms, and never
// writes storage or history in embedded mode.

const STORAGE_PREFIX = 'agysub.web.selection.v1';
const VALID_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function sanitizeId(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || !VALID_ID.test(trimmed)) return '';
  return trimmed;
}

function isEmptySelection(value) {
  return value === '' || value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

function readUrl(location) {
  if (!location || typeof location !== 'object') return null;
  try {
    if (typeof location.href === 'string' && location.href) {
      return new URL(location.href, 'http://localhost');
    }
    const pathname = typeof location.pathname === 'string' && location.pathname ? location.pathname : '/';
    const search = typeof location.search === 'string' ? location.search : '';
    return new URL(pathname + search, 'http://localhost');
  } catch {
    return null;
  }
}

function resolveStorage(storage) {
  if (storage !== undefined) return storage || null;
  try {
    return globalThis.sessionStorage || null;
  } catch {
    return null;
  }
}

function storageKeyFor(conversationId) {
  const scope = typeof conversationId === 'string' ? conversationId.trim() : '';
  return scope ? `${STORAGE_PREFIX}:c:${encodeURIComponent(scope)}` : STORAGE_PREFIX;
}

function readStoredId(storage, key) {
  if (!storage || typeof storage.getItem !== 'function') return '';
  try {
    return sanitizeId(storage.getItem(key));
  } catch {
    return '';
  }
}

function writeStoredId(storage, key, id) {
  if (!storage) return;
  try {
    if (id) {
      if (typeof storage.setItem === 'function') storage.setItem(key, id);
    } else if (typeof storage.removeItem === 'function') {
      storage.removeItem(key);
    }
  } catch {}
}

function syncUrlSession(location, history, nextId) {
  if (!history || typeof history.replaceState !== 'function') return;
  const url = readUrl(location);
  if (!url || !url.searchParams.has('session')) return;
  if (nextId) {
    const existing = url.searchParams.getAll('session');
    if (existing.length === 1 && existing[0] === nextId) return;
    url.searchParams.set('session', nextId);
  } else {
    url.searchParams.delete('session');
  }
  try {
    history.replaceState(null, '', url.pathname + url.search);
  } catch {}
}

export function createSelection({
  embedded = false,
  location = globalThis.location,
  history = globalThis.history,
  storage
} = {}) {
  const isEmbedded = Boolean(embedded);
  const initialUrl = readUrl(location);
  const urlSession = sanitizeId(initialUrl?.searchParams.get('session') ?? '');
  const conversationId = initialUrl?.searchParams.get('conversationId') ?? '';
  const key = storageKeyFor(conversationId);
  const activeStorage = isEmbedded ? null : resolveStorage(storage);

  const initialId = urlSession || (isEmbedded ? '' : readStoredId(activeStorage, key));

  function remember(id) {
    if (isEmbedded) return;
    if (isEmptySelection(id)) {
      writeStoredId(activeStorage, key, '');
      syncUrlSession(location, history, '');
      return;
    }
    const nextId = sanitizeId(id);
    if (!nextId) return;
    writeStoredId(activeStorage, key, nextId);
    syncUrlSession(location, history, nextId);
  }

  return { initialId, remember };
}
