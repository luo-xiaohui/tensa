// Shared browser-safe backend fallback resolver used by both UI forms and
// orchestrator new-run dispatch. Kept free of node:* imports for web/native UI bundles.

export const FALLBACK_BACKEND_ORDER = Object.freeze([
  'claude',
  'codex',
  'gemini-desktop',
  'agy'
]);

export const BACKEND_DISPLAY_LABELS = Object.freeze({
  claude: 'Claude',
  codex: 'Codex',
  'gemini-desktop': 'Gemini Desktop',
  agy: 'Antigravity CLI'
});

export function freshProbes(cache) {
  const failed = Object.values(cache?.value || {}).some(p =>
    p?.available === false && p.implemented !== false && p.disabled !== true);
  const age = Date.now() - cache?.ts;
  return age >= 0 && age < (failed ? 10_000 : 60_000) ? cache.value : null;
}

function hasBackend(collection, key) {
  if (!collection) return true;
  if (collection instanceof Set) return collection.has(key);
  if (Array.isArray(collection)) return collection.includes(key);
  if (typeof collection === 'object') return Boolean(collection[key]);
  return true;
}

/**
 * Resolve the effective backend for a new (non-resume) session without mutating saved settings.
 *
 * Precedence:
 * 1. Explicit `requested` backend (always honored verbatim).
 * 2. Explicit `model` without `backend` (keeps `saved` default so model families never cross).
 * 3. `saved` default backend if enabled, registered, and not explicitly `probes[saved].available === false`
 *    (unknown/null probe does not trigger fallback, avoiding cold-start flicker).
 * 4. First backend in `FALLBACK_BACKEND_ORDER` that is enabled, registered, explicitly `available === true`,
 *    and not in quota cooldown.
 * 5. Otherwise: when `fallbackToFirstEnabled` is true (UI form mode), fall back to the first enabled backend
 *    (or '' if none enabled); when false (orchestrator mode), return `saved` so existing error paths run.
 */
export function pickBackend({
  requested = '',
  saved = 'codex',
  platforms = null,
  probes = null,
  availableBackends = null,
  isQuotaLimited = null,
  hasExplicitModel = false,
  requireKnownEnabled = false,
  fallbackToFirstEnabled = false,
  order = FALLBACK_BACKEND_ORDER
} = {}) {
  const req = typeof requested === 'string' ? requested.trim() : '';
  if (req) {
    return { backend: req, fallback: false, from: null, reason: null };
  }

  const defaultKey = (typeof saved === 'string' && saved.trim()) ? saved.trim() : 'codex';
  if (hasExplicitModel) {
    return { backend: defaultKey, fallback: false, from: null, reason: null };
  }

  const isEnabled = key => {
    if (!platforms || typeof platforms !== 'object') return true;
    if (Object.prototype.hasOwnProperty.call(platforms, key)) {
      return platforms[key]?.enabled === true;
    }
    return !requireKnownEnabled;
  };
  const isRegistered = key => hasBackend(availableBackends, key);
  const isExplicitlyUnavailable = key => Boolean(probes && probes[key] && probes[key].available === false);
  const isExplicitlyReady = key => Boolean(probes && probes[key] && probes[key].available === true);
  const isCoolingDown = key => (typeof isQuotaLimited === 'function' ? Boolean(isQuotaLimited(key)) : false);

  const defaultEnabled = isEnabled(defaultKey);
  const defaultRegistered = isRegistered(defaultKey);
  const defaultUnavailable = isExplicitlyUnavailable(defaultKey);

  if (defaultEnabled && defaultRegistered && !defaultUnavailable) {
    return { backend: defaultKey, fallback: false, from: null, reason: null };
  }

  const readyCandidate = order.find(key =>
    key !== defaultKey
    && isEnabled(key)
    && isRegistered(key)
    && isExplicitlyReady(key)
    && !isCoolingDown(key)
  );
  if (readyCandidate) {
    const reason = !defaultEnabled
      ? 'default-backend-disabled'
      : !defaultRegistered
        ? 'default-backend-unregistered'
        : 'default-backend-unavailable';
    return { backend: readyCandidate, fallback: true, from: defaultKey, reason };
  }

  if (fallbackToFirstEnabled) {
    if (defaultEnabled && defaultRegistered) {
      return { backend: defaultKey, fallback: false, from: null, reason: null };
    }
    const firstEnabled = order.find(key => isEnabled(key) && isRegistered(key)) || '';
    return { backend: firstEnabled, fallback: false, from: null, reason: null };
  }

  return { backend: defaultKey, fallback: false, from: null, reason: null };
}

export function backendFallbackNote(from, to, labels = BACKEND_DISPLAY_LABELS) {
  if (!from || !to || from === to) return '';
  const fromLabel = labels[from] || from;
  const toLabel = labels[to] || to;
  return `已临时改用 ${toLabel}（${fromLabel} 未检测到）· 仅本次`;
}
