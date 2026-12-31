/**
 * Antigravity Host Adapter (read-only Fiber discovery, TanStack Router `/subagents` route
 * registration, Overview & Aux Pane DOM chrome discovery, and Anti-Squish Coordinator).
 */

import { isReactComponent } from './bindings.mjs';

export function createHostAdapter(bindings) {
  const R = bindings.React;
  const h = R.createElement;

  function fiberOf(element) {
    if (!element) return null;
    const key = Object.keys(element).find(k => k.startsWith('__reactFiber$'));
    return key ? element[key] : null;
  }

  function providers(element) {
    const result = [];
    for (let node = fiberOf(element); node; node = node.return) {
      if (node.tag === 10 && node.memoizedProps?.value !== undefined) {
        result.push({ type: node.type, value: node.memoizedProps.value });
      }
    }
    return result;
  }

  function pageSource() {
    return document.querySelector('[aria-label="Message input"],[data-agy-original-aria-label="Message input"]')
      || document.querySelector('a[href="/customizations"]')
      || document.querySelector('[data-testid="sidebar-navigation-items"]')
      || document.querySelector('#root')?.firstElementChild
      || document.body?.firstElementChild
      || null;
  }

  function router() {
    return providers(pageSource())
      .map(p => p.value)
      .find(v => typeof v?.navigate === 'function' && typeof v?.buildRouteTree === 'function') || null;
  }

  function store() {
    return providers(pageSource())
      .map(p => p.value?.store)
      .find(s => typeof s?.getState === 'function') || null;
  }

  function toTimestampMs(v) {
    if (v == null) return 0;
    if (typeof v === 'number' && Number.isFinite(v)) {
      return v > 0 && v < 1e12 ? Math.round(v * 1000) : Math.round(v);
    }
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (!trimmed) return 0;
      const num = Number(trimmed);
      if (Number.isFinite(num)) return num > 0 && num < 1e12 ? Math.round(num * 1000) : Math.round(num);
      const parsed = Date.parse(trimmed);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    if (typeof v === 'object' && v.seconds != null) {
      const sec = Number(v.seconds);
      const nanos = Number(v.nanos || 0);
      if (Number.isFinite(sec)) return Math.round(sec * 1000 + (Number.isFinite(nanos) ? nanos / 1e6 : 0));
    }
    return 0;
  }

  function collectRunningIds(st) {
    const out = new Set();
    const raw = st?.trajectorySummaries?.runningCascadeIds ?? st?.runningCascadeIds;
    if (!raw) return out;
    if (raw instanceof Set || Array.isArray(raw)) {
      for (const id of raw) {
        if (typeof id === 'string' && id) out.add(id);
      }
      return out;
    }
    if (typeof raw === 'object') {
      for (const [id, active] of Object.entries(raw)) {
        if (id && active) out.add(id);
      }
    }
    return out;
  }

  const TERMINAL_REASONS = new Set([1, 2, 3, 6, 11]);

  function resolveNativeStatus(entry, id, runningIds) {
    if (entry?.killed) return 'interrupted';
    const rawStr = String(entry?.status ?? '').trim();
    const numericStatus = typeof entry?.status === 'number'
      ? entry.status
      : (/^\d+$/.test(rawStr) ? Number(rawStr) : NaN);
    const waiting = Array.isArray(entry?.waitingSteps) && entry.waitingSteps.length > 0;
    const reason = entry?.executorMetadata?.terminationReason
      ?? entry?.latestExecutorTerminationReason
      ?? entry?.terminationReason;
    const rawStatus = rawStr.toLowerCase();
    if (
      runningIds.has(id)
      || entry?.isRunning === true
      || entry?.running === true
      || waiting
      || numericStatus === 2
      || numericStatus === 3
      || numericStatus === 4
      || (numericStatus === 1 && !TERMINAL_REASONS.has(reason) && Boolean(entry?.notFullyIdle))
      || /(?:^|[^a-z])(running|in_progress|active|pending|queued|starting|canceling|cancelling|stopping|waiting)(?:$|[^a-z])/.test(rawStatus)
    ) {
      return 'running';
    }
    if (/(?:^|[^a-z])(cancel|cancelled|canceled|interrupt|interrupted|abort|aborted|stop|stopped|kill|killed)(?:$|[^a-z])/.test(rawStatus)) return 'interrupted';
    if (/(?:^|[^a-z])(fail|failed|error)(?:$|[^a-z])/.test(rawStatus)) return 'failed';
    return 'completed';
  }

  function nativeSubagents(conversationId = '') {
    const convId = String(conversationId || '').trim();
    if (!convId) return [];
    const st = (() => {
      try { return store()?.getState?.() || null; } catch { return null; }
    })();
    const summaries = st?.trajectorySummaries?.summaries;
    const summaryMap = summaries && typeof summaries === 'object' ? summaries : {};
    const runningIds = collectRunningIds(st);

    const parentOf = entry => String(
      entry?.parentConversationId
      || entry?.trajectoryMetadata?.parentConversationId
      || entry?.parentCascadeId
      || ''
    ).trim();
    const rootOf = entry => String(
      entry?.trajectoryMetadata?.rootConversationId
      || entry?.rootConversationId
      || ''
    ).trim();
    const isSideQuestion = entry => Boolean(
      entry?.isSideQuestion
      || entry?.trajectoryMetadata?.isSideQuestion
      || entry?.trajectoryMetadata?.subagentSpec?.isSideQuestion
    );
    const belongsToConversation = (id, entry) => {
      if (!id || id === convId) return false;
      if (rootOf(entry) === convId) return true;
      const visited = new Set([id]);
      let curParent = parentOf(entry);
      for (let hops = 0; hops < 8 && curParent; hops += 1) {
        if (curParent === convId) return true;
        if (visited.has(curParent)) break;
        visited.add(curParent);
        const parentEntry = summaryMap[curParent];
        if (!parentEntry || typeof parentEntry !== 'object') break;
        if (rootOf(parentEntry) === convId) return true;
        curParent = parentOf(parentEntry);
      }
      return false;
    };

    const byId = new Map();
    const excludedIds = new Set([convId]);
    for (const [id, entry] of Object.entries(summaryMap)) {
      if (!id || !entry || typeof entry !== 'object') continue;
      if (!belongsToConversation(id, entry) || isSideQuestion(entry)) {
        excludedIds.add(id);
        continue;
      }
      const spec = entry.trajectoryMetadata?.subagentSpec || {};
      const title = String(spec.role || entry.summary || spec.typeName || '子智能体').trim() || '子智能体';
      const role = String(spec.role || spec.typeName || '').trim();
      const typeName = String(spec.typeName || '').trim();
      const status = resolveNativeStatus(entry, id, runningIds);
      const stepCount = Number(entry.stepCount || 0) || 0;
      const createdAt = toTimestampMs(entry.createdTime ?? entry.createdAt ?? entry.trajectoryMetadata?.createdTime);
      const updatedAt = toTimestampMs(entry.lastModifiedTime ?? entry.updatedAt ?? entry.trajectoryMetadata?.lastModifiedTime) || createdAt;
      const rawModel = String(entry.model || spec.model || entry.trajectoryMetadata?.model || '').trim();
      const model = /^\d+$/.test(rawModel) ? '' : rawModel;
      byId.set(id, {
        id,
        parentId: parentOf(entry) || convId,
        rootConversationId: rootOf(entry) || convId,
        title,
        role,
        typeName,
        status,
        stepCount,
        createdAt,
        updatedAt,
        model,
        isSideQuestion: false
      });
    }

    // DOM fallback: include visible `[data-testid="subagent-node"][data-cascade-id]` nodes genuinely missing from Redux
    const domNodes = (() => {
      try {
        return [...(globalThis.document?.querySelectorAll?.('[data-testid="subagent-node"][data-cascade-id]') || [])];
      } catch {
        return [];
      }
    })();
    for (const el of domNodes) {
      const id = String(el?.dataset?.cascadeId || el?.getAttribute?.('data-cascade-id') || '').trim();
      if (!id || byId.has(id) || excludedIds.has(id)) continue;
      const rawTitle = String(el?.getAttribute?.('aria-label') || el?.textContent || '').trim().split(/\r?\n/)[0].trim();
      const rawSt = String(el?.dataset?.status || el?.getAttribute?.('data-status') || '').toLowerCase();
      const domRunning = !rawSt && Boolean(el?.querySelector?.('.animate-spin,[role="progressbar"]'));
      const status = resolveNativeStatus({ status: rawSt, isRunning: domRunning }, id, runningIds);
      byId.set(id, {
        id,
        parentId: convId,
        rootConversationId: convId,
        title: rawTitle || '子智能体',
        role: '',
        typeName: '',
        status,
        stepCount: 0,
        createdAt: 0,
        updatedAt: 0,
        model: '',
        isSideQuestion: false
      });
    }

    return [...byId.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || a.id.localeCompare(b.id));
  }

  function openNativeSubagent(id = '', { allowMainNav = false } = {}) {
    const targetId = String(id || '').trim();
    if (!targetId) return false;
    try {
      const grouped = [...(globalThis.document?.querySelectorAll?.('[data-testid="subagent-group-collapsible"] [data-testid="subagent-node"][data-cascade-id]') || [])];
      const matchGrouped = grouped.find(el => (el?.dataset?.cascadeId || el?.getAttribute?.('data-cascade-id')) === targetId);
      if (matchGrouped && typeof matchGrouped.click === 'function') {
        matchGrouped.click();
        return true;
      }
      const nodes = [...(globalThis.document?.querySelectorAll?.('[data-testid="subagent-node"][data-cascade-id]') || [])];
      const match = nodes.find(el => (el?.dataset?.cascadeId || el?.getAttribute?.('data-cascade-id')) === targetId);
      if (match && typeof match.click === 'function') {
        match.click();
        return true;
      }
    } catch {}
    if (!allowMainNav) return false;
    try {
      const r = router();
      if (typeof r?.navigate === 'function') {
        const res = r.navigate({ to: '/c/' + encodeURIComponent(targetId) });
        if (res && typeof res.then === 'function') {
          return res.then(() => true, () => false);
        }
        return true;
      }
    } catch {}
    return false;
  }

  function wrapWithProviders(child, element) {
    const list = providers(element || pageSource());
    return list.reduce((tree, p) => h(p.type, { value: p.value }, tree), child);
  }

  function currentConversationId() {
    const m = String(globalThis.location?.pathname || '').match(/^\/c\/([^/?#]+)/);
    return m ? m[1] : '';
  }

  function installSubagentsRoute(component) {
    const r = router();
    if (!r || typeof bindings.createRoute !== 'function') return false;
    const routeId = '/manager-layout/manager-landing-layout/subagents';
    const existing = r.routesById?.[routeId];
    if (existing) {
      existing.update({ component });
      if (location.pathname === '/subagents') {
        void r.navigate({ to: '/customizations', replace: true })
          .then(() => r.navigate({ to: '/subagents', replace: true }))
          .catch(() => {});
      }
      return true;
    }
    const parent = r.routesById?.['/manager-layout/manager-landing-layout'];
    if (!parent) return false;
    const children = Array.isArray(parent.children) ? parent.children : [];
    const pending = children.find(rt => rt?.options?.path === '/subagents');
    if (pending) {
      pending.update({ component });
    } else {
      parent.addChildren([
        ...children,
        bindings.createRoute({ getParentRoute: () => parent, path: '/subagents', component })
      ]);
    }
    r.routeTree = null;
    r.update({ routeTree: r.options.routeTree });
    if (location.pathname === '/subagents') {
      void r.load?.();
    }
    return true;
  }

  function navigateToSubagents() {
    const r = router();
    if (r?.navigate) {
      void r.navigate({ to: '/subagents' });
      return true;
    }
    return false;
  }

  function navigateBack(returnPath = '') {
    const r = router();
    const target = typeof returnPath === 'string' && returnPath && returnPath !== '/subagents'
      ? returnPath
      : '';
    if (target && r?.navigate) {
      void r.navigate({ to: target });
      return true;
    }
    if (globalThis.history?.length > 1) {
      try {
        globalThis.history.back();
        return true;
      } catch {}
    }
    if (r?.navigate) {
      void r.navigate({ to: '/' });
      return true;
    }
    return false;
  }

  // --- Cached host element lookups -------------------------------------------------------------
  // mount() runs on every (filtered) DOM mutation frame. Key host elements are cached and only
  // re-queried once they are detached (`!el.isConnected`), so steady-state mounts do no selector work.
  const queryCache = new Map(); // key -> Element

  function queryCached(key, selector) {
    const cached = queryCache.get(key);
    if (cached && cached.isConnected !== false) return cached;
    const next = document.querySelector(selector);
    if (next) queryCache.set(key, next);
    else queryCache.delete(key);
    return next || null;
  }

  function isPluginRoot(el) {
    if (!el) return false;
    if (el.dataset?.agysubRoot || el.getAttribute?.('data-agysub-root')) return true;
    const ds = el.dataset;
    if (ds && typeof ds === 'object') {
      for (const k of Object.keys(ds)) {
        if (/^agy[A-Za-z0-9]*Root$/.test(k) && ds[k]) return true;
      }
    }
    const attrs = el.attributes;
    if (attrs && typeof attrs.length === 'number') {
      for (let i = 0; i < attrs.length; i++) {
        if (/^data-agy[a-z0-9-]*-root$/i.test(attrs[i]?.name || '')) return true;
      }
    }
    return false;
  }

  function isInsidePluginRoot(el) {
    if (!el) return false;
    if (typeof el.closest === 'function') {
      try {
        if (el.closest('[data-agysub-root]')) return true;
      } catch {}
    }
    for (let cur = el; cur; cur = cur.parentElement) {
      if (isPluginRoot(cur)) return true;
    }
    return false;
  }

  function isResizeHandle(el) {
    if (!el) return false;
    if (
      el.hasAttribute?.('data-panel-resize-handle-id')
      || el.hasAttribute?.('data-resize-handle')
      || el.hasAttribute?.('data-resize-handle-state')
    ) return true;
    const testId = String(el.getAttribute?.('data-testid') || el.dataset?.testid || '').toLowerCase();
    if (/(?:^|[-_])(sash|resize[-_]?handle|drag[-_]?handle|resizer)(?:$|[-_])/.test(testId)) return true;
    const cls = typeof el.className === 'string' ? el.className : String(el.getAttribute?.('class') || '');
    if (/\b(sash|resize[-_]?handle|drag[-_]?handle)\b|cursor-(?:col|ew|ns|row)-resize/i.test(cls)) return true;
    const role = String(el.getAttribute?.('role') || '').toLowerCase();
    if (role === 'separator') {
      // Static horizontal section dividers inside the Overview scroll body also use role="separator";
      // only interactive / vertical window splitters are resize handles.
      const orient = String(el.getAttribute?.('aria-orientation') || '').toLowerCase();
      if (orient === 'vertical') return true;
      if (
        el.hasAttribute?.('aria-valuenow')
        || el.hasAttribute?.('aria-controls')
        || el.hasAttribute?.('tabindex')
      ) return true;
    }
    return false;
  }

  function hasResizeOrDragHandle(el) {
    if (!el) return false;
    if (isResizeHandle(el)) return true;
    try {
      if (el.querySelector?.(
        '[data-testid*="sash"], [data-testid*="resize-handle"], [data-testid*="drag-handle"], [data-panel-resize-handle-id], [data-resize-handle], [data-resize-handle-state]'
      )) {
        return true;
      }
      const seps = typeof el.querySelectorAll === 'function'
        ? el.querySelectorAll('[role="separator"]')
        : (el.querySelector?.('[role="separator"]') ? [el.querySelector('[role="separator"]')] : []);
      for (const sep of seps) {
        if (isResizeHandle(sep)) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  function hasCustomizeTrigger(el) {
    if (!el) return false;
    const testId = el.getAttribute?.('data-testid') || el.dataset?.testid || '';
    if (testId === 'overview-panel-customize-trigger') return true;
    try {
      return Boolean(el.querySelector?.('[data-testid="overview-panel-customize-trigger"]'));
    } catch {
      return false;
    }
  }

  function isScrollableOverviewContainer(el) {
    if (!el) return false;
    if (el.hasAttribute?.('data-radix-scroll-area-viewport') || el.hasAttribute?.('data-agy-ov-native-scroll')) return true;
    const cls = typeof el.className === 'string' ? el.className : String(el.getAttribute?.('class') || '');
    if (/(?:^|\s)overflow(?:-y)?-(?:auto|scroll|overlay)(?:\s|$)/.test(cls)) return true;
    const inlineOy = String(el.style?.overflowY || '').toLowerCase();
    if (inlineOy === 'auto' || inlineOy === 'scroll' || inlineOy === 'overlay') return true;
    try {
      const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      const oy = String(cs?.overflowY || '').toLowerCase();
      if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return true;
      if (
        oy && oy !== 'hidden' && oy !== 'clip' && oy !== 'visible'
        && Number(el.clientHeight) > 0
        && Number(el.scrollHeight) > Number(el.clientHeight) + 2
      ) return true;
    } catch {}
    return false;
  }

  function isValidOverviewScrollHost(el, panel, { allowCustomize = false } = {}) {
    if (!el || el === panel) return false;
    if (isInsidePluginRoot(el) || hasResizeOrDragHandle(el)) return false;
    if (!allowCustomize && hasCustomizeTrigger(el)) return false;
    return isScrollableOverviewContainer(el);
  }

  function containerContainsNode(container, node) {
    if (!container || !node) return false;
    if (container === node) return true;
    if (typeof container.contains === 'function') {
      try { return Boolean(container.contains(node)); } catch {}
    }
    for (let cur = node.parentElement; cur; cur = cur.parentElement) {
      if (cur === container) return true;
    }
    return false;
  }

  let overviewCache = { panel: null, contentHost: null };
  function resolveOverviewHost() {
    const panel = queryCached('overview-panel', '[data-testid="overview-panel"]');
    if (!panel) {
      overviewCache = { panel: null, contentHost: null };
      return overviewCache;
    }
    const cachedHost = overviewCache.panel === panel ? overviewCache.contentHost : null;
    if (
      cachedHost
      && cachedHost !== panel
      && cachedHost.isConnected !== false
      && !isInsidePluginRoot(cachedHost)
      && !hasResizeOrDragHandle(cachedHost)
      && !hasCustomizeTrigger(cachedHost)
      && (typeof panel.contains !== 'function' || panel.contains(cachedHost))
    ) {
      return overviewCache;
    }
    let scrollHost = null;
    // 0. If a verified native overview scroll host marker is already present inside panel, prefer it
    //    so Tensa mounts inside the exact same scroll container as sibling Overview sections.
    if (typeof panel.querySelector === 'function') {
      try {
        const marked = panel.querySelector('[data-agy-ov-native-scroll]');
        if (marked && marked !== panel && !isInsidePluginRoot(marked) && !hasResizeOrDragHandle(marked)) {
          scrollHost = marked;
        }
      } catch {}
    }
    // 1. Walk upward from native overview rows all the way to `panel`, picking the outermost
    //    valid native scroll container that encompasses all native rows (never stopping at an inner row scroll box).
    if (!scrollHost) {
      const nativeRows = (() => {
        try {
          if (typeof panel.querySelectorAll === 'function') {
            return [...panel.querySelectorAll('[data-testid^="overview-panel-row-"], [data-testid="subagent-group-collapsible"]')];
          }
          const single = panel.querySelector?.('[data-testid^="overview-panel-row-"], [data-testid="subagent-group-collapsible"]');
          return single ? [single] : [];
        } catch {
          return [];
        }
      })();
      const validNativeRows = nativeRows.filter(row => row && !isInsidePluginRoot(row));
      let outermostAllRows = null;
      let outermostAnyRow = null;
      let outermostAllRowsWithCustomize = null;
      for (const row of validNativeRows) {
        let localAll = null;
        let localAny = null;
        let localAllWithCustomize = null;
        for (let cur = row.parentElement; cur && cur !== panel; cur = cur.parentElement) {
          if (isInsidePluginRoot(cur)) break;
          if (isValidOverviewScrollHost(cur, panel)) {
            localAny = cur;
            if (validNativeRows.every(r => containerContainsNode(cur, r))) {
              localAll = cur;
            }
          } else if (
            isValidOverviewScrollHost(cur, panel, { allowCustomize: true })
            && validNativeRows.every(r => containerContainsNode(cur, r))
          ) {
            localAllWithCustomize = cur;
          }
        }
        if (localAll) {
          outermostAllRows = localAll;
          break;
        }
        if (!outermostAnyRow && localAny) {
          outermostAnyRow = localAny;
        }
        if (!outermostAllRowsWithCustomize && localAllWithCustomize) {
          outermostAllRowsWithCustomize = localAllWithCustomize;
        }
      }
      scrollHost = outermostAllRows || outermostAnyRow || outermostAllRowsWithCustomize;
    }
    // 2. Fallback: recursively scan native children for a scrollable container
    if (!scrollHost) {
      const queue = [...(panel.children || [])];
      for (let i = 0; i < queue.length; i++) {
        const el = queue[i];
        if (!el || isPluginRoot(el) || isResizeHandle(el)) continue;
        const testId = el.getAttribute?.('data-testid') || el.dataset?.testid || '';
        if (testId === 'overview-panel-customize-trigger') continue;
        if (isValidOverviewScrollHost(el, panel)) {
          scrollHost = el;
          break;
        }
        if (el.children?.length) {
          for (const child of el.children) queue.push(child);
        }
      }
    }
    // 2b. Compatible selector fallback (still excludes plugin roots, customize trigger, and resize/drag handles)
    if (!scrollHost && typeof panel.querySelector === 'function') {
      try {
        const queried = panel.querySelector('[class*="overflow-y-auto"], [class*="overflow-auto"], [data-radix-scroll-area-viewport]');
        if (queried && queried !== panel && !isInsidePluginRoot(queried) && !hasResizeOrDragHandle(queried) && !hasCustomizeTrigger(queried)) {
          scrollHost = queried;
        }
      } catch {}
    }
    // 3. Never fall back to panel.lastElementChild (may be a plugin root -> unmount/remount loop)
    const nextHost = scrollHost || panel;
    const panelScrollable = nextHost === panel ? isScrollableOverviewContainer(panel) : true;
    if (
      overviewCache.panel === panel
      && overviewCache.contentHost === nextHost
      && overviewCache.fallbackUnscrollable === (!panelScrollable)
      && panel.isConnected !== false
    ) {
      return overviewCache;
    }
    const resolved = { panel, contentHost: nextHost, fallbackUnscrollable: !panelScrollable };
    overviewCache = panel.isConnected !== false ? resolved : { panel: null, contentHost: null, fallbackUnscrollable: false };
    return resolved;
  }

  function inspectAuxSplitState(auxSplit) {
    const splitRect = auxSplit?.getBoundingClientRect?.();
    const splitW = splitRect && Number.isFinite(splitRect.width) && splitRect.width > 0
      ? splitRect.width
      : (Number(auxSplit?.clientWidth) || globalThis.innerWidth || 1280);
    const nativeChildren = [...(auxSplit?.children || [])].filter(
      el => el && !el.dataset?.agysubRoot && !el.dataset?.agyPowertoolsRoot
    );
    const nativeAux = nativeChildren[2] || null;
    let nativeAuxWidth = 0;
    if (nativeAux) {
      const cs = (() => { try { return getComputedStyle(nativeAux); } catch { return null; } })();
      const hidden = Boolean(cs && (cs.display === 'none' || cs.visibility === 'hidden'));
      if (!hidden) {
        const r = nativeAux.getBoundingClientRect?.();
        const rawW = r && Number.isFinite(r.width) ? r.width : (Number(nativeAux.offsetWidth) || 0);
        if (rawW > 4) {
          nativeAuxWidth = splitRect && Number.isFinite(splitRect.right) && r && Number.isFinite(r.left) && splitRect.right - r.left > 4
            ? Math.round(splitRect.right - r.left)
            : Math.round(rawW);
        }
      }
    }
    return { splitW, nativeAux, nativeAuxOpen: nativeAuxWidth > 4, nativeAuxWidth };
  }

  function findNativeAuxPaneChrome(auxSplit) {
    const info = inspectAuxSplitState(auxSplit);
    const nativeAux = info.nativeAux;
    if (!nativeAux || typeof nativeAux.querySelector !== 'function') {
      return { ...info, tabBar: null, tabStrip: null, auxBody: null };
    }
    const tabBar = nativeAux.querySelector('.agy-layout-vars.border-b')
      || nativeAux.querySelector('[class*="border-b"]')
      || null;
    const tabStrip = tabBar?.querySelector?.('.overflow-x-auto') || tabBar || null;
    const auxBody = tabBar?.nextElementSibling || null;
    return { ...info, tabBar, tabStrip, auxBody };
  }

  // --- Layout-read-free Aux chrome for mount() --------------------------------------------------
  // `findNativeAuxPaneChrome` reads getBoundingClientRect/getComputedStyle. Called from mount() on
  // every mutation frame while the chat streams, that forced a synchronous reflow per frame. The
  // measured chrome is now cached and only re-measured when a ResizeObserver reported a size change
  // of the split / native aux pane (RO callbacks run after layout, so nothing is forced) or when the
  // cached DOM identity no longer matches (cheap, layout-free checks).
  let chromeCache = null; // { split, nativeAux, chrome, dirty }
  let chromeObserver = null;
  let chromeObserved = { split: null, aux: null };
  let layoutListener = null;

  function setLayoutListener(fn) {
    layoutListener = typeof fn === 'function' ? fn : null;
  }

  function observeChrome(split, nativeAux) {
    if (typeof globalThis.ResizeObserver !== 'function') return false;
    if (!chromeObserver) {
      chromeObserver = new globalThis.ResizeObserver(() => {
        if (chromeCache) chromeCache.dirty = true;
        try { layoutListener?.(); } catch {}
      });
    }
    if (chromeObserved.split !== split || chromeObserved.aux !== nativeAux) {
      try { chromeObserver.disconnect(); } catch {}
      chromeObserved = { split, aux: nativeAux };
      try { if (split) chromeObserver.observe(split); } catch {}
      try { if (nativeAux) chromeObserver.observe(nativeAux); } catch {}
    }
    return true;
  }

  function nativeAuxChild(auxSplit) {
    let index = 0;
    for (const el of auxSplit?.children || []) {
      if (!el || el.dataset?.agysubRoot || el.dataset?.agyPowertoolsRoot) continue;
      if (index === 2) return el;
      index += 1;
    }
    return null;
  }

  /** Cheap, layout-free sign that something was mounted inside the pane. */
  const auxShape = el => el.getElementsByTagName?.('*').length ?? 0;

  function chromeStillValid(cache, auxSplit) {
    if (!cache || cache.dirty || cache.split !== auxSplit || auxSplit.isConnected === false) return false;
    if (nativeAuxChild(auxSplit) !== cache.nativeAux) return false;
    const { tabBar, tabStrip, auxBody } = cache.chrome;
    if (tabBar && (tabBar.isConnected === false || (auxBody && tabBar.nextElementSibling !== auxBody))) return false;
    if (tabStrip && tabStrip.isConnected === false) return false;
    if (auxBody && auxBody.isConnected === false) return false;
    // The host may fill an open pane later without resizing it.
    if (cache.nativeAux && (!tabBar || !auxBody) && auxShape(cache.nativeAux) !== cache.shape) return false;
    return true;
  }

  function getAuxChrome(auxSplit) {
    if (!auxSplit) return { splitW: 0, nativeAux: null, nativeAuxOpen: false, nativeAuxWidth: 0, tabBar: null, tabStrip: null, auxBody: null };
    if (chromeStillValid(chromeCache, auxSplit)) return chromeCache.chrome;
    const chrome = findNativeAuxPaneChrome(auxSplit);
    const cacheable = observeChrome(auxSplit, chrome.nativeAux);
    chromeCache = { split: auxSplit, nativeAux: chrome.nativeAux, chrome, dirty: !cacheable,
      shape: chrome.nativeAux ? auxShape(chrome.nativeAux) : 0 };
    return chrome;
  }

  function invalidateAuxChrome() {
    if (chromeCache) chromeCache.dirty = true;
  }

  const positionedBodies = new WeakSet();
  /** Give the native aux body a positioning context once (one style read per element, not per frame). */
  function ensurePositioned(el) {
    if (!el || positionedBodies.has(el)) return;
    positionedBodies.add(el);
    try {
      if (getComputedStyle(el).position === 'static') el.style.position = 'relative';
    } catch {}
  }

  // Anti-squish coordinator: temporarily collapse pinned Overview if opening Aux Pane would
  // squeeze main chat below 520px, and restore it automatically when Aux Pane closes.
  let autoCollapsedOverview = false;
  let antiSquishObserver = null;
  let observedAux = null;

  function isOverviewPinnedOpen() {
    const ov = document.querySelector('[data-testid="overview-panel"]');
    if (!ov) return false;
    const r = ov.getBoundingClientRect?.();
    return Boolean(r && r.width > 120 && r.height > 80);
  }

  function maybeCollapseOverviewForAux() {
    if (autoCollapsedOverview) return;
    const ov = document.querySelector('[data-testid="overview-panel"]');
    if (!ov) return;
    const ovRect = ov.getBoundingClientRect?.();
    if (!ovRect || ovRect.width < 120) return;
    const auxSplit = document.querySelector('[data-testid="aux-pane-split"]');
    const splitW = auxSplit?.getBoundingClientRect?.()?.width || (globalThis.innerWidth - 260);
    const projectedAuxW = Math.min(Math.max(440, Math.round(splitW * 0.42)), 580);
    const projectedChatW = splitW - ovRect.width - projectedAuxW;
    if (projectedChatW < 520) {
      const toggleBtn = document.querySelector('[data-testid="toggle-overview-panel"]');
      if (toggleBtn && typeof toggleBtn.click === 'function') {
        autoCollapsedOverview = true;
        try { toggleBtn.click(); } catch {}
      }
    }
  }

  function restoreOverviewIfAutoCollapsed() {
    if (!autoCollapsedOverview) return;
    autoCollapsedOverview = false;
    if (!isOverviewPinnedOpen()) {
      const toggleBtn = document.querySelector('[data-testid="toggle-overview-panel"]');
      if (toggleBtn && typeof toggleBtn.click === 'function') {
        try { toggleBtn.click(); } catch {}
      }
    }
  }

  function watchAuxForOverviewRestore() {
    const auxSplit = document.querySelector('[data-testid="aux-pane-split"]');
    const info = auxSplit ? inspectAuxSplitState(auxSplit) : null;
    const auxEl = info?.nativeAux || null;
    if (!auxEl || auxEl === observedAux) return;
    if (antiSquishObserver) {
      try { antiSquishObserver.disconnect(); } catch {}
      antiSquishObserver = null;
    }
    observedAux = auxEl;
    if (typeof globalThis.ResizeObserver === 'function') {
      antiSquishObserver = new globalThis.ResizeObserver(() => {
        if (!autoCollapsedOverview) return;
        const latest = auxSplit ? inspectAuxSplitState(auxSplit) : null;
        if (!latest?.nativeAuxOpen) {
          restoreOverviewIfAutoCollapsed();
        }
      });
      try { antiSquishObserver.observe(auxEl); } catch {}
    }
  }

  function disposeAntiSquish() {
    if (antiSquishObserver) {
      try { antiSquishObserver.disconnect(); } catch {}
      antiSquishObserver = null;
    }
    observedAux = null;
    restoreOverviewIfAutoCollapsed();
  }

  function disposeLayoutCache() {
    if (chromeObserver) {
      try { chromeObserver.disconnect(); } catch {}
      chromeObserver = null;
    }
    chromeObserved = { split: null, aux: null };
    chromeCache = null;
    layoutListener = null;
    queryCache.clear();
    overviewCache = { panel: null, contentHost: null };
  }

  function getBindingSummary() {
    const b = bindings && typeof bindings === 'object' ? bindings : {};
    const items = [
      { key: 'React', ok: Boolean(b.React) },
      { key: 'Button', ok: isReactComponent(b.Uy) },
      { key: 'Switch', ok: isReactComponent(b.XP) },
      { key: 'Icon', ok: isReactComponent(b.dq) },
      { key: 'Collapsible', ok: isReactComponent(b.k0) },
      { key: 'Popover', ok: Boolean(isReactComponent(b.HC) && isReactComponent(b.IC) && isReactComponent(b.JC)) },
      { key: 'Markdown', ok: isReactComponent(b.markdown) },
      { key: 'Router', ok: typeof b.createRoute === 'function' }
    ];
    const matched = items.filter(it => it.ok).length;
    return { matched, total: items.length, items };
  }

  return {
    router,
    store,
    nativeSubagents,
    openNativeSubagent,
    getBindingSummary,
    wrapWithProviders,
    currentConversationId,
    installSubagentsRoute,
    navigateToSubagents,
    navigateBack,
    queryCached,
    resolveOverviewHost,
    inspectAuxSplitState,
    findNativeAuxPaneChrome,
    getAuxChrome,
    invalidateAuxChrome,
    setLayoutListener,
    ensurePositioned,
    disposeLayoutCache,
    maybeCollapseOverviewForAux,
    restoreOverviewIfAutoCollapsed,
    watchAuxForOverviewRestore,
    disposeAntiSquish
  };
}
