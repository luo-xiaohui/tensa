/**
 * Entrypoint for agy-subagents Native Antigravity UI v7.
 * Reuses Powertools' native React host architecture: subagents live attached to the current main
 * conversation (native Overview section + right Aux Pane tab with the docked workspace and
 * Anti-Squish Overview coordinator). The `/subagents` route only has two minimal modes:
 *   - `settings` (left sidebar entry): settings & three-backend diagnostics
 *   - `workspace` (expanded from the Aux Pane): temporary fullscreen workspace, dockable back
 *
 * Completely isolated from agy-powertools (`__agysubNative*`, `data-agysub-root`, `.asub-*`).
 */

import { resolveNativeBindings, createUiKit } from './bindings.mjs';
import { createHostAdapter } from './host-adapter.mjs';
import { ensureNativeStyles, STYLE_ID } from './styles.mjs';
import {
  createRpcStore,
  normalizeFullPageTab,
  readRememberedFullPageTab,
  useStoreSlices,
  writeRememberedFullPageTab
} from './rpc-store.mjs';
import { createSharedWidgets } from './shared.mjs';
import { createWorkspaceView } from './components/workspace.mjs';
import { createHostSurfaces } from './components/overview-and-aux.mjs';
import { createSettingsView } from './components/settings-view.mjs';
import { createSettingsIndex } from '../shared/settings-index.mjs';
import { createNewRunDialog, parseConversationIdFromPath } from '../shared/new-run-dialog.mjs';
import { createHomeComposer } from '../shared/home-composer.mjs';
import { createSubmission } from '../web/dispatch.mjs';

const NATIVE_UI_VERSION = 7;
const OWN_ROOT_SELECTOR = '[data-agysub-root]';

function closestOwnRoot(node) {
  const el = node && (node.nodeType === 1 ? node : node.parentElement);
  if (!el || typeof el.closest !== 'function') return null;
  try { return el.closest(OWN_ROOT_SELECTOR); } catch { return null; }
}

function isTextLike(node) {
  return node?.nodeType === 3 || node?.nodeType === 8; // text / comment
}

/**
 * A childList record that can never affect where our roots must be mounted:
 *  - its target lives inside one of our own `[data-agysub-root]` trees (our React commits), or
 *  - it only inserted our own root nodes / text, and only removed text.
 * Removal of one of our roots by the host is NOT ours: it must schedule a re-mount.
 */
export function isOwnMutation(record) {
  if (!record) return false;
  if (closestOwnRoot(record.target)) return true;
  const added = record.addedNodes || [];
  const removed = record.removedNodes || [];
  if (!added.length && !removed.length) return false;
  for (const node of added) {
    if (!isTextLike(node) && !(node?.nodeType === 1 && node.dataset?.agysubRoot)) return false;
  }
  for (const node of removed) {
    if (!isTextLike(node)) return false;
  }
  return true;
}

const SURFACE_META = Object.freeze({
  'sidebar-nav': { label: '侧栏入口', compact: true },
  'overview-subagents': { label: 'Tensa 概览', compact: false },
  'aux-tab': { label: 'Tensa 标签', compact: true },
  'aux-pane': { label: 'Tensa 工作台', compact: false },
  'subagents-page': { label: 'Tensa 页面', compact: false }
});

/**
 * Isolated per-surface React ErrorBoundary so a render error in any single native portal
 * or `/subagents` route never tears down the Antigravity host shell or sibling surfaces.
 */
export function createSurfaceErrorBoundary(R, h = R?.createElement) {
  if (!R?.Component || typeof h !== 'function') {
    return function PassthroughErrorBoundary({ children }) {
      return children ?? null;
    };
  }
  return class SurfaceErrorBoundary extends R.Component {
    constructor(props) {
      super(props);
      this.state = { error: null, resetCount: 0 };
      this.handleRetry = () => {
        this.setState(prev => ({ error: null, resetCount: prev.resetCount + 1 }));
      };
    }

    static getDerivedStateFromError(error) {
      return { error: error || new Error('组件渲染异常') };
    }

    componentDidCatch(error, info) {
      if (typeof this.props.onError === 'function') {
        try { this.props.onError(error, info); } catch {}
      }
    }

    render() {
      if (this.state.error) {
        const surface = this.props.surface || 'surface';
        const label = this.props.label || 'Tensa';
        const compact = this.props.compact === true;
        const msg = this.state.error?.message ? String(this.state.error.message) : '渲染异常';
        return h(compact ? 'span' : 'div', {
          className: compact ? 'asub-err-boundary is-compact' : 'asub-err-boundary',
          role: 'alert',
          'data-testid': `agysub-error-boundary-${surface}`,
          style: compact
            ? { display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '2px 6px', fontSize: '12px', color: 'var(--error, #c93b3b)' }
            : { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', padding: '8px 10px', margin: '4px 0', borderRadius: '8px', border: '1px solid var(--border, currentColor)', fontSize: '12px', color: 'var(--foreground, inherit)', background: 'var(--card, transparent)' }
        },
          h('span', {
            className: 'asub-err-boundary-msg',
            title: msg,
            style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
          }, compact ? `${label}异常` : `${label}加载失败：${msg}`),
          h('button', {
            type: 'button',
            className: 'asub-err-boundary-retry',
            'data-testid': 'agysub-error-boundary-retry',
            onClick: this.handleRetry,
            style: { flexShrink: 0, padding: '2px 8px', borderRadius: '6px', border: '1px solid var(--border, currentColor)', background: 'transparent', color: 'inherit', fontSize: '12px', cursor: 'pointer' }
          }, '重试')
        );
      }
      return h(R.Fragment, { key: this.state.resetCount }, this.props.children);
    }
  };
}

globalThis.__agysubBootNativeUi = function bootNativeUi({ declaredNames = [], actionNonce = '', bundleHash = '' } = {}) {
  if (
    globalThis.__agysubNative?.version === NATIVE_UI_VERSION
    && (!bundleHash || globalThis.__agysubNative?.bundleHash === bundleHash)
    && globalThis.__agysubNative?.active
  ) {
    globalThis.__agysubNative.reconnect?.(actionNonce);
    globalThis.__agysubNative.mount?.();
    return { ok: true, alreadyInstalled: true, version: NATIVE_UI_VERSION };
  }
  if (!document.head || !document.body || !globalThis.React || !globalThis.ReactDOM?.createRoot) {
    return { ok: false, reason: 'react-not-ready' };
  }

  let prevSnap = null;
  if (globalThis.__agysubNative?.active === true) {
    try { prevSnap = globalThis.__agysubNative.getSnapshot?.() || null; } catch {}
    try { globalThis.__agysubNative.dispose?.({ keepStyles: true }); } catch {}
  }

  const bindings = resolveNativeBindings(declaredNames);
  const UI = createUiKit(bindings);
  const adapter = createHostAdapter(bindings);
  const store = createRpcStore({ actionNonce, getConversationId: adapter.currentConversationId });
  // Preserve active full-page / aux state across hot-reinject so users never flash to Settings
  if (prevSnap && typeof prevSnap === 'object') {
    if (prevSnap.fullPageTab) store.state.fullPageTab = normalizeFullPageTab(prevSnap.fullPageTab);
    if (prevSnap.fullPageSessionId) store.state.fullPageSessionId = String(prevSnap.fullPageSessionId);
    if (prevSnap.fullPageConvId) store.state.fullPageConvId = String(prevSnap.fullPageConvId);
    if (prevSnap.returnPath) store.state.returnPath = String(prevSnap.returnPath);
    if (prevSnap.auxByConv instanceof Map || Array.isArray(prevSnap.auxByConv)) {
      for (const [convId, entry] of prevSnap.auxByConv) {
        if (convId && entry && typeof entry === 'object' && entry.sessionId) {
          store.state.auxByConv.set(String(convId), {
            sessionId: String(entry.sessionId),
            selected: Boolean(entry.selected),
            role: String(entry.role || ''),
            status: String(entry.status || 'completed')
          });
        }
      }
    }
    if (prevSnap.overviewUiByConv instanceof Map || Array.isArray(prevSnap.overviewUiByConv)) {
      for (const [convId, entry] of prevSnap.overviewUiByConv) {
        if (convId && entry && typeof entry === 'object') {
          const hx = entry.historyExtra && typeof entry.historyExtra === 'object' ? entry.historyExtra : null;
          store.state.overviewUiByConv.set(String(convId), {
            open: entry.open !== false,
            expandedAll: Boolean(entry.expandedAll),
            showSwept: Boolean(entry.showSwept),
            historyExtra: hx
              ? {
                  convId: String(hx.convId || ''),
                  rows: Array.isArray(hx.rows) ? [...hx.rows] : [],
                  cursor: String(hx.cursor || ''),
                  pending: false
                }
              : { convId: '', rows: [], cursor: '', pending: false }
          });
        }
      }
    }
    const curConvId = String(adapter.currentConversationId() || '');
    const snapAuxConvId = String(prevSnap.auxConvId || '');
    if (prevSnap.auxSessionId && curConvId === snapAuxConvId) {
      store.state.auxSessionId = String(prevSnap.auxSessionId);
      store.state.auxSelected = Boolean(prevSnap.auxSelected);
      store.state.auxConvId = snapAuxConvId;
      store.state.auxRole = String(prevSnap.auxRole || '');
      store.state.auxStatus = String(prevSnap.auxStatus || 'completed');
      if (snapAuxConvId) {
        store.state.auxByConv.set(snapAuxConvId, {
          sessionId: store.state.auxSessionId,
          selected: store.state.auxSelected,
          role: store.state.auxRole,
          status: store.state.auxStatus
        });
      }
    }
  } else if (location.pathname === '/subagents') {
    store.state.fullPageTab = readRememberedFullPageTab();
  }
  const Widgets = createSharedWidgets(UI);
  ensureNativeStyles();

  // Wire global CDP callbacks
  globalThis.__agysubNativeReceive = (id, reply) => store.receive(id, reply);
  globalThis.__agysubNativeReceiveChunk = (id, index, total, chunk) => store.receiveChunk(id, index, total, chunk);
  globalThis.__agysubNativePush = msg => store.handlePush(msg);

  const AUX_WIDTH_STORAGE_KEY = 'agysub:aux-width-px';
  const clampAuxWidth = w => {
    const maxW = Math.max(480, (globalThis.innerWidth || 1280) - 360);
    return Math.max(360, Math.min(Math.round(Number(w) || 520), maxW));
  };
  const roots = new Map(); // key -> { root, mount, parent, sig, kind }
  let disposed = false;
  let auxWidthPx = 520;
  try {
    const savedW = Number(globalThis.localStorage?.getItem?.(AUX_WIDTH_STORAGE_KEY));
    if (Number.isFinite(savedW) && savedW > 0) auxWidthPx = clampAuxWidth(savedW);
  } catch {}
  let auxOpenedNativePane = false;
  let auxSawNativeOpen = false;
  let auxRetryTimer = null;
  let overviewUnmountTimer = null;
  let auxTabBarEl = null;
  let auxTabBarCleanup = null;
  let auxDocCleanup = null;
  let auxBodyHostEl = null;
  let auxTabStripEl = null;
  let auxNativeObserver = null;
  let routeInstalled = false;
  let pendingDock = null; // { sessionId, until } -> re-open docked Aux Pane once the conversation route renders

  const { R, h } = UI;
  const SurfaceErrorBoundary = createSurfaceErrorBoundary(R, h);
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter });
  const pickDirectory = store.pickDirectory;
  const { SettingsView } = createSettingsView({ UI, store, adapter, pickDirectory });

  function renderRoot(key, parent, beforeNode, providerAnchor, renderFn, kind, sig, configureMount) {
    if (!parent || disposed) return null;
    const renderSurface = () => {
      const meta = SURFACE_META[kind] || { label: '子智能体', compact: false };
      return adapter.wrapWithProviders(
        h(SurfaceErrorBoundary, { surface: kind, label: meta.label, compact: meta.compact }, renderFn()),
        providerAnchor || parent
      );
    };
    const existing = roots.get(key);
    if (existing) {
      if (existing.root && existing.mount) {
        try {
          const needsAttach = existing.parent !== parent
            || (existing.mount.parentElement && existing.mount.parentElement !== parent)
            || existing.mount.isConnected === false;
          if (needsAttach) {
            const refNode = beforeNode && beforeNode.parentElement === parent && beforeNode !== existing.mount
              ? beforeNode
              : null;
            if (typeof parent.insertBefore === 'function') {
              parent.insertBefore(existing.mount, refNode);
            } else if (typeof parent.appendChild === 'function') {
              parent.appendChild(existing.mount);
            }
            existing.parent = parent;
          }
          if (typeof configureMount === 'function') configureMount(existing.mount);
          if (existing.sig !== sig) {
            existing.sig = sig;
            existing.root.render(renderSurface());
          }
          return existing;
        } catch {}
      }
      try { existing.root.unmount(); } catch {}
      try { existing.mount.remove(); } catch {}
      roots.delete(key);
    }
    const mountEl = document.createElement(kind === 'aux-tab' ? 'span' : 'div');
    mountEl.dataset.agysubRoot = kind;
    if (typeof configureMount === 'function') configureMount(mountEl);
    if (beforeNode && beforeNode.parentElement === parent) {
      parent.insertBefore(mountEl, beforeNode);
    } else {
      parent.appendChild(mountEl);
    }
    const root = globalThis.ReactDOM.createRoot(mountEl);
    root.render(renderSurface());
    const entry = { root, mount: mountEl, parent, sig, kind };
    roots.set(key, entry);
    return entry;
  }

  function unmountKey(key) {
    const entry = roots.get(key);
    if (!entry) return;
    try { entry.root.unmount(); } catch {}
    try { entry.mount.remove(); } catch {}
    roots.delete(key);
  }

  function unmountAuxBodyOnly() {
    unmountKey('aux-pane');
    if (auxBodyHostEl) {
      auxBodyHostEl.removeAttribute('data-agysub-aux-body');
      auxBodyHostEl = null;
    }
    if (auxTabStripEl) auxTabStripEl.removeAttribute('data-agysub-tab-active');
  }

  function unmountAuxAll() {
    unmountAuxBodyOnly();
    unmountKey('aux-tab');
    if (auxNativeObserver) {
      try { auxNativeObserver.disconnect(); } catch {}
      auxNativeObserver = null;
    }
  }

  function syncAuxConvState() {
    const convId = store.state.auxConvId || adapter.currentConversationId();
    if (!convId) return;
    if (store.state.auxSessionId) {
      store.state.auxByConv.set(convId, {
        sessionId: store.state.auxSessionId,
        selected: Boolean(store.state.auxSelected),
        role: store.state.auxRole || '',
        status: store.state.auxStatus || 'completed'
      });
    } else {
      store.state.auxByConv.delete(convId);
    }
  }

  const notifyUi = (...slices) => {
    if (typeof store.notifySlices === 'function') store.notifySlices(...(slices.includes('ui:aux') ? [...slices, 'status'] : slices));
    else store.emit();
  };

  function attachAuxListeners(tabBar, tabStrip) {
    if (auxTabBarEl !== tabBar) {
      if (auxTabBarCleanup) { try { auxTabBarCleanup(); } catch {} auxTabBarCleanup = null; }
      auxTabBarEl = tabBar || null;
      if (tabBar) {
        const onBarClick = e => {
          if (!store.state.auxSelected) return;
          if (e.target?.closest?.('[data-testid="agysub-aux-tab"], [data-agysub-root="aux-tab"]')) return;
          // User switched to a native tab (Files/Terminal/Browser/etc.) -> hide our body, keep our tab pill!
          store.state.auxSelected = false;
          syncAuxConvState();
          mount();
          notifyUi('ui:aux');
        };
        tabBar.addEventListener('click', onBarClick, true);
        auxTabBarCleanup = () => tabBar.removeEventListener('click', onBarClick, true);
      }
    }
    auxTabStripEl = tabStrip || null;
    if (!auxDocCleanup) {
      const onDocClick = e => {
        if (!store.state.auxSelected) return;
        const t = e.target;
        if (!t?.closest || t.closest('[data-testid="agysub-overview-panel"]')) return;
        if (t.closest('[data-testid^="overview-panel-row-"], [data-testid="subagent-group-collapsible"] button')) {
          store.state.auxSelected = false;
          syncAuxConvState();
          mount();
          notifyUi('ui:aux');
        }
      };
      document.addEventListener('click', onDocClick, true);
      auxDocCleanup = () => document.removeEventListener('click', onDocClick, true);
    }
  }

  const actions = {
    openFullPage({ tab, sessionId = '', draft = null } = {}) {
      const curPath = `${location.pathname || ''}${location.search || ''}`;
      if (curPath && location.pathname !== '/subagents') {
        store.state.returnPath = curPath;
      }
      const pageTab = tab != null ? normalizeFullPageTab(tab) : readRememberedFullPageTab();
      if (tab != null) writeRememberedFullPageTab(pageTab);
      store.state.fullPageTab = pageTab;
      store.state.fullPageSessionId = pageTab === 'workspace' ? (sessionId || '') : '';
      store.state.fullPageConvId = pageTab === 'workspace' ? (store.state.auxConvId || adapter.currentConversationId() || '') : '';
      if (draft && typeof draft === 'object') {
        store.state.pendingNewRunDraft = draft;
      }
      pendingDock = null;
      notifyUi('ui:nav');
      adapter.navigateToSubagents();
    },
    exitFullPage() {
      const target = store.state.returnPath || '';
      store.state.fullPageSessionId = '';
      store.state.fullPageConvId = '';
      adapter.navigateBack(target);
    },
    dockToAuxPane(sessionId = '') {
      // Fullscreen workspace -> back to the owning conversation with the session docked in the Aux Pane
      const sid = sessionId || store.state.fullPageSessionId || store.state.auxSessionId || '';
      pendingDock = sid ? { sessionId: sid, until: Date.now() + 5000 } : null;
      actions.exitFullPage();
      scheduleMount();
    },
    openInAuxPane(sessionId, { role = '', status = 'completed' } = {}) {
      // Prefetch session detail immediately so the docked workspace renders without a loading flash
      if (sessionId && !store.state.details.has(sessionId) && !store.isDetailLoading?.(sessionId)) {
        void store.loadSessionDetail(sessionId).catch(() => {});
      }
      // Already open & active for the same session -> avoid redundant remount/re-emit flicker
      if (
        sessionId
        && store.state.auxSessionId === sessionId
        && store.state.auxSelected
        && roots.has('aux-pane')
      ) {
        return;
      }

      const convId = adapter.currentConversationId();
      store.state.auxSessionId = sessionId;
      store.state.auxSelected = true;
      store.state.auxConvId = convId;
      store.state.auxRole = role;
      store.state.auxStatus = status;
      syncAuxConvState();

      // Anti-squish: collapse pinned Overview if remaining chat width would drop below 520px
      adapter.maybeCollapseOverviewForAux();

      // Open Antigravity's native right Aux Pane if currently collapsed
      const auxSplit = document.querySelector('[data-testid="aux-pane-split"]');
      const chrome = auxSplit ? adapter.findNativeAuxPaneChrome(auxSplit) : null;
      if (chrome && chrome.nativeAux && !chrome.nativeAuxOpen) {
        const toggleBtn = document.querySelector('[data-testid="toggle-aux-sidebar"]');
        if (toggleBtn && typeof toggleBtn.click === 'function') {
          auxOpenedNativePane = true;
          auxSawNativeOpen = false;
          try { toggleBtn.click(); } catch {}
          adapter.invalidateAuxChrome();
          if (auxRetryTimer) clearTimeout(auxRetryTimer);
          auxRetryTimer = setTimeout(() => {
            auxRetryTimer = null;
            if (!disposed && store.state.auxSessionId) {
              adapter.invalidateAuxChrome();
              adapter.watchAuxForOverviewRestore();
              if (!(auxSawNativeOpen && roots.has('aux-pane'))) {
                mount();
                notifyUi('ui:aux');
              }
            }
          }, 110);
          notifyUi('ui:aux');
          return;
        }
      } else {
        adapter.watchAuxForOverviewRestore();
      }
      mount();
      notifyUi('ui:aux');
    },
    activateAuxTab() {
      if (!store.state.auxSessionId) return;
      store.state.auxSelected = true;
      syncAuxConvState();
      mount();
      notifyUi('ui:aux');
    },
    selectAuxSession(sessionId) {
      store.state.auxSessionId = sessionId || '';
      if (!store.state.auxConvId) store.state.auxConvId = adapter.currentConversationId();
      syncAuxConvState();
      notifyUi('ui:aux');
    },
    closeAuxPane() {
      const convId = store.state.auxConvId || adapter.currentConversationId();
      if (convId) store.state.auxByConv.delete(convId);
      store.state.auxSessionId = '';
      store.state.auxSelected = false;
      store.state.auxConvId = '';
      store.state.auxRole = '';
      store.state.auxStatus = 'completed';
      auxOpenedNativePane = false;
      auxSawNativeOpen = false;
      unmountAuxAll();
      adapter.restoreOverviewIfAutoCollapsed();
      notifyUi('ui:aux');
    },
    getAuxWidth() {
      return auxWidthPx;
    },
    setAuxWidth(w) {
      const clamped = clampAuxWidth(w);
      auxWidthPx = clamped;
      try { globalThis.localStorage?.setItem?.(AUX_WIDTH_STORAGE_KEY, String(clamped)); } catch {}
      const entry = roots.get('aux-pane');
      if (entry?.mount && entry.mount.dataset.auxMode !== 'native-tab') {
        entry.mount.style.width = `${clamped}px`;
        if (entry.mount.dataset.auxMode === 'split') entry.mount.style.flex = `0 0 ${clamped}px`;
      }
      return clamped;
    },
    requestExitFullPage() {
      if (typeof fullPageLeaveGuard === 'function') {
        fullPageLeaveGuard(actions.exitFullPage);
        return;
      }
      actions.exitFullPage();
    }
  };
  let fullPageLeaveGuard = null;
  const rawNativeSubmission = createSubmission(store);
  const nativeSubmission = Object.assign(
    data => Promise.resolve(rawNativeSubmission(data)).finally(() => {
      notifyUi('ui:nav');
    }),
    {
      unconfirmed: () => rawNativeSubmission.unconfirmed(),
      needsReceipt: data => rawNativeSubmission.needsReceipt(data),
      hasPendingReceipt: data => rawNativeSubmission.hasPendingReceipt(data)
    }
  );

  const { SidebarNavLink, OverviewSubagents, AuxSubagentTab, DockedSubagentPane } = createHostSurfaces({
    UI, Widgets, store, adapter, SubagentWorkspaceView, actions
  });
  const SettingsIndex = createSettingsIndex(R);
  const NewRunDialog = createNewRunDialog({ React: R });

  const HomeComposer = createHomeComposer({ UI, Widgets });
  function NativeHomeComposer(props) {
    useStoreSlices(R, store, ['status']);
    return h(HomeComposer, {
      ...props, store, surface: 'native', submission: nativeSubmission,
      pickDirectory: store.supportsMethod('workspaces.pickDirectory') ? pickDirectory : undefined
    });
  }

  // Only the open dialog needs to react to a late capability handshake.
  function NativeNewRunDialog(props) {
    useStoreSlices(R, store, ['status']);
    return h(NewRunDialog, {
      ...props, store, surface: 'native', embedded: false,
      pickDirectory: store.supportsMethod('workspaces.pickDirectory') ? pickDirectory : undefined
    });
  }

  // Full-Page `/subagents` Component: dual-view (会话 | 设置) + shared NewRunDialog & SettingsIndex
  function SubagentsPage() {
    useStoreSlices(R, store, ['probes', 'settings']);
    useStoreSlices(R, store, ['ui:nav']);
    const mode = normalizeFullPageTab(store.state.fullPageTab);
    const [newRunDraft, setNewRunDraft] = R.useState(() => {
      const initial = store.state.pendingNewRunDraft;
      if (initial && typeof initial === 'object') {
        store.state.pendingNewRunDraft = null;
        return Object.keys(initial).length ? initial : null;
      }
      return null;
    });
    const newRunOpen = Boolean(newRunDraft);
    const [homeSignal, goHome] = R.useState(0);
    // A blank task starts on the home page; the dialog is for prepared drafts such as recovery or cross review.
    const openDraft = draft => {
      if (Object.keys(draft || {}).length) setNewRunDraft(draft);
      else goHome(n => n + 1);
    };
    const pendingDraft = store.state.pendingNewRunDraft;

    R.useEffect(() => {
      if (pendingDraft && typeof pendingDraft === 'object') {
        store.state.pendingNewRunDraft = null;
        openDraft(pendingDraft);
      }
    }, [pendingDraft]);

    R.useEffect(() => {
      void store.refreshSessions().catch(() => {});
      void store.loadStatus().catch(() => {});
    }, []);

    const hasConvReturn = /^\/c\//.test(store.state.returnPath || '');
    const returnConvId = parseConversationIdFromPath(store.state.returnPath || '');
    const backLabel = hasConvReturn ? '返回对话' : '返回';
    const isWorkspace = mode === 'workspace';
    const backGuardRef = R.useRef(null);
    const pendingExitRef = R.useRef(null);

    const applyTab = nextTab => {
      const normalized = normalizeFullPageTab(nextTab);
      writeRememberedFullPageTab(normalized);
      store.state.fullPageTab = normalized;
      notifyUi('ui:nav');
    };

    const requestLeaveSettings = targetAction => {
      const next = typeof targetAction === 'function' ? targetAction : actions.exitFullPage;
      if (!isWorkspace && typeof backGuardRef.current === 'function') {
        pendingExitRef.current = next;
        backGuardRef.current();
        return;
      }
      pendingExitRef.current = null;
      next();
    };

    const handleSettingsLeave = () => {
      const fn = pendingExitRef.current || actions.exitFullPage;
      pendingExitRef.current = null;
      fn();
    };

    const handleSettingsCancelLeave = () => {
      pendingExitRef.current = null;
    };

    const handleNavigateSession = sid => {
      pendingExitRef.current = null;
      if (sid) store.state.fullPageSessionId = sid;
      applyTab('workspace');
    };

    const handlePageBack = () => {
      requestLeaveSettings(actions.exitFullPage);
    };

    const openHome = () => {
      const home = () => { applyTab('workspace'); goHome(n => n + 1); };
      if (isWorkspace) home(); else requestLeaveSettings(home);
    };

    const handleSwitchTab = nextTab => {
      const normalized = normalizeFullPageTab(nextTab);
      if (normalized === mode) {
        if (isWorkspace) goHome(n => n + 1);
        return;
      }
      if (!isWorkspace && normalized === 'workspace') {
        requestLeaveSettings(() => applyTab('workspace'));
        return;
      }
      applyTab(normalized);
    };

    const leaveGuardRef = R.useRef(requestLeaveSettings);
    leaveGuardRef.current = requestLeaveSettings;
    R.useEffect(() => {
      const guardFn = target => leaveGuardRef.current(target);
      fullPageLeaveGuard = guardFn;
      return () => {
        if (fullPageLeaveGuard === guardFn) fullPageLeaveGuard = null;
      };
    }, []);

    const closeNewRunDialog = () => {
      setNewRunDraft(null);
      setTimeout(() => {
        const el = document.querySelector?.('[data-testid="agysub-new-run-btn"]');
        el?.focus?.();
      }, 0);
    };
    const unconfirmedDrafts = nativeSubmission.unconfirmed();

    return h('div', { className: 'asub-page', 'data-testid': 'agysub-page', 'data-page-mode': mode },
      h('div', { className: 'asub-header-wrap' },
        h('header', { className: 'asub-header' },
          h('div', { className: 'asub-brand' },
            h('button', {
              type: 'button',
              className: 'asub-back-pill',
              'data-testid': 'agysub-page-back',
              title: backLabel,
              onClick: handlePageBack
            }, h(UI.Icon, { name: 'arrow_back', size: 14 }), backLabel),
            h('span', { className: 'asub-header-sep', 'aria-hidden': true }),
            h('button', { type: 'button', className: 'asub-brand-home', title: '回到主页', 'data-testid': 'agysub-page-home', onClick: openHome },
              h('span', { className: 'asub-brand-icon', 'aria-hidden': true }, h(UI.Icon, { name: 'subagents', size: 22 })),
              h('h1', null, 'Tensa')),
            h('div', { className: 'asub-page-tabs', role: 'tablist', 'aria-label': 'Tensa 视图' },
              h('button', {
                type: 'button',
                role: 'tab',
                className: 'asub-page-tab',
                'aria-selected': isWorkspace,
                'data-active': isWorkspace ? 'true' : undefined,
                'data-testid': 'agysub-tab-workspace',
                onClick: () => handleSwitchTab('workspace')
              }, '会话'),
              h('button', {
                type: 'button',
                role: 'tab',
                className: 'asub-page-tab',
                'aria-selected': !isWorkspace,
                'data-active': !isWorkspace ? 'true' : undefined,
                'data-testid': 'agysub-tab-settings',
                onClick: () => handleSwitchTab('settings')
              }, '设置')
            )
          ),
          h('div', { className: 'asub-toolbar' },
            isWorkspace && hasConvReturn && store.state.fullPageSessionId && h(UI.Button, {
              variant: 'ghost',
              size: 'sm',
              'data-testid': 'agysub-page-dock',
              title: '收回到当前对话的右侧侧栏',
              onClick: () => actions.dockToAuxPane()
            }, h(UI.Icon, { name: 'close_fullscreen', size: 14 }), '收回到侧栏')
          )
        )
      ),
      isWorkspace && !newRunOpen && unconfirmedDrafts.length > 0 && h('div', {
        className: 'asub-receipts',
        role: 'status',
        'data-testid': 'agysub-native-receipts'
      },
        h('span', null, '派发未确认，请先检查会话。'),
        ...unconfirmedDrafts.map((draft, i) => h('button', {
          key: i,
          type: 'button',
          onClick: () => setNewRunDraft(draft)
        }, `恢复填写 · ${draft.backend || 'default'} · ${String(draft.prompt || '').slice(0, 28)}`))
      ),
      h('div', { className: 'asub-page-content' },
        isWorkspace
          ? h(SubagentWorkspaceView, {
              initialSessionId: store.state.fullPageSessionId,
              homeSignal,
              conversationId: store.state.fullPageConvId,
              mode: 'fullscreen',
              dialogOpen: newRunOpen,
              onOpenNewRunDraft: openDraft,
              renderHome: extra => h(NativeHomeComposer, {
                ...extra, returnConvId,
                onSubmitted: result => {
                  if (!result?.sessionId) return;
                  store.state.fullPageSessionId = result.sessionId;
                  notifyUi('ui:nav');
                }
              }),
              onSelectionChange: sid => {
                const next = sid || '';
                if (store.state.fullPageSessionId !== next) {
                  store.state.fullPageSessionId = next;
                  notifyUi('ui:nav');
                }
              }
            })
          : h('div', { className: 'asub-settings-layout' },
              h(SettingsIndex, {}),
              h(SettingsView, {
                onBack: handleSettingsLeave,
                onCancelLeave: handleSettingsCancelLeave,
                onNavigateSession: handleNavigateSession,
                registerBackGuard: fn => { backGuardRef.current = fn; }
              })
            )
      ),
      newRunOpen && h(NativeNewRunDialog, {
        draft: newRunDraft,
        returnConvId,
        submission: nativeSubmission,
        onClose: closeNewRunDialog,
        onSubmitted: result => {
          if (result?.sessionId) {
            store.state.fullPageSessionId = result.sessionId;
            notifyUi('ui:nav');
          }
        }
      })
    );
  }

  function GuardedSubagentsPage(props) {
    const meta = SURFACE_META['subagents-page'];
    return h(SurfaceErrorBoundary, {
      surface: 'subagents-page',
      label: meta.label,
      compact: meta.compact
    }, h(SubagentsPage, props));
  }

  let lastOverviewConversationId;
  function mount() {
    if (disposed) return;

    // Finish a pending "收回到侧栏" once the owning conversation's Aux Pane split is back in the DOM
    if (pendingDock && location.pathname !== '/subagents') {
      if (Date.now() > pendingDock.until) {
        pendingDock = null;
      } else if (adapter.queryCached('aux-pane-split', '[data-testid="aux-pane-split"]')) {
        const sid = pendingDock.sessionId;
        pendingDock = null;
        actions.openInAuxPane(sid);
        return;
      }
    }

    // Track last non-/subagents route so Return/Close always knows which conversation to go back to
    if (location.pathname && location.pathname !== '/subagents') {
      store.state.returnPath = `${location.pathname}${location.search || ''}`;
    }

    const overviewConversationId = adapter.currentConversationId();
    if (location.pathname !== '/subagents' && overviewConversationId !== lastOverviewConversationId) {
      const prevConvId = lastOverviewConversationId;
      lastOverviewConversationId = overviewConversationId;
      if (prevConvId !== undefined) {
        const saved = overviewConversationId ? store.state.auxByConv.get(overviewConversationId) : null;
        if (saved && saved.sessionId) {
          store.state.auxSessionId = saved.sessionId;
          store.state.auxSelected = Boolean(saved.selected);
          store.state.auxConvId = overviewConversationId;
          store.state.auxRole = saved.role || '';
          store.state.auxStatus = saved.status || 'completed';
        } else {
          store.state.auxSessionId = '';
          store.state.auxSelected = false;
          store.state.auxConvId = '';
          store.state.auxRole = '';
          store.state.auxStatus = 'completed';
          auxOpenedNativePane = false;
          auxSawNativeOpen = false;
          unmountAuxAll();
        }
        notifyUi('ui:aux');
      }
      void store.refreshSessions().catch(() => {});
    }

    // 1. Register `/subagents` native route
    if (!routeInstalled) {
      routeInstalled = adapter.installSubagentsRoute(GuardedSubagentsPage);
    }

    // 2. Mount Left Sidebar Nav Link cleanly right below Powertools (or Plugins)
    const nav = adapter.queryCached('sidebar-nav', '[data-testid="sidebar-navigation-items"]');
    if (nav) {
      const ptEntry = nav.querySelector('[data-agy-powertools-root="sidebar"], a[href="/powertools"]')?.closest('[data-agy-powertools-root], a') || null;
      const beforeNode = ptEntry?.parentElement === nav ? ptEntry.nextSibling : null;
      renderRoot('sidebar-nav', nav, beforeNode, nav, () => h(SidebarNavLink, { container: nav }), 'sidebar-nav', `${location.pathname === '/subagents' ? 1 : 0}`);
    } else {
      unmountKey('sidebar-nav');
    }

    // 3. Mount Overview Native Section inside Antigravity's Overview panel.
    // Visual bottom pinning is handled purely via CSS flex `order: 9999` (see styles.mjs)
    // instead of DOM tail-reordering, preventing MutationObserver ping-pong with sibling
    // Overview extensions (e.g. progress panels) that also append into ovHost.
    const { panel: ovPanel, contentHost: ovHost, fallbackUnscrollable } = adapter.resolveOverviewHost();
    if (ovPanel && ovHost) {
      if (overviewUnmountTimer) {
        clearTimeout(overviewUnmountTimer);
        overviewUnmountTimer = null;
      }
      renderRoot(
        'overview-subagents',
        ovHost,
        null,
        ovPanel,
        () => h(OverviewSubagents),
        'overview-subagents',
        adapter.currentConversationId() || 'root',
        el => {
          if (fallbackUnscrollable) el.dataset.ovFallback = '1';
          else delete el.dataset.ovFallback;
        }
      );
    } else if (roots.has('overview-subagents') && !overviewUnmountTimer) {
      overviewUnmountTimer = setTimeout(() => {
        overviewUnmountTimer = null;
        if (disposed) return;
        const latest = adapter.resolveOverviewHost();
        if (!latest.panel || !latest.contentHost) {
          unmountKey('overview-subagents');
        } else {
          mount();
        }
      }, 250);
      overviewUnmountTimer?.unref?.();
    }

    // 4. Mount Native Right Aux Pane Tab & Docked Workspace (exact Powertools integration)
    const auxSid = store.state.auxSessionId;
    if (auxSid && location.pathname !== '/subagents') {
      const auxSplit = adapter.queryCached('aux-pane-split', '[data-testid="aux-pane-split"]');
      // Cached, ResizeObserver-invalidated measurement: no forced reflow per streamed mutation frame
      const chrome = auxSplit ? adapter.getAuxChrome(auxSplit) : { nativeAux: null, nativeAuxOpen: false, tabBar: null, tabStrip: null, auxBody: null };

      if (auxSawNativeOpen && auxSplit && chrome.nativeAux && !chrome.nativeAuxOpen) {
        actions.closeAuxPane();
      } else if (chrome.nativeAuxOpen && chrome.tabStrip && chrome.auxBody) {
        auxSawNativeOpen = true;
        attachAuxListeners(chrome.tabBar, chrome.tabStrip);
        const tabSig = `${auxSid}|${store.state.auxSelected ? 1 : 0}`;
        renderRoot('aux-tab', chrome.tabStrip, null, chrome.tabStrip, () => h(AuxSubagentTab, { sessionId: auxSid }), 'aux-tab', tabSig);

        if (store.state.auxSelected) {
          if (auxBodyHostEl && auxBodyHostEl !== chrome.auxBody) auxBodyHostEl.removeAttribute('data-agysub-aux-body');
          auxBodyHostEl = chrome.auxBody;
          chrome.auxBody.setAttribute('data-agysub-aux-body', '1');
          chrome.tabStrip.setAttribute('data-agysub-tab-active', '1');
          adapter.ensurePositioned(chrome.auxBody);
          renderRoot(
            'aux-pane',
            chrome.auxBody,
            null,
            chrome.auxBody,
            () => h(DockedSubagentPane, { sessionId: auxSid, conversationId: store.state.auxConvId || adapter.currentConversationId(), nativeTab: true }),
            'aux-pane',
            `native-tab|${auxSid}`,
            el => {
              el.dataset.auxMode = 'native-tab';
              el.style.width = '';
              el.style.flex = '';
            }
          );
        } else {
          unmountAuxBodyOnly();
        }

        if (!auxNativeObserver && typeof ResizeObserver === 'function' && chrome.nativeAux) {
          auxNativeObserver = new ResizeObserver(() => {
            if (disposed || !store.state.auxSessionId) return;
            adapter.invalidateAuxChrome();
            const latest = adapter.findNativeAuxPaneChrome(auxSplit);
            if (auxSawNativeOpen && latest.nativeAux && !latest.nativeAuxOpen) {
              actions.closeAuxPane();
            }
          });
          try { auxNativeObserver.observe(chrome.nativeAux); } catch {}
        }
      } else if (!auxOpenedNativePane && !chrome.nativeAuxOpen) {
        // Fallback split/overlay dock if native aux tab bar is absent
        const host = auxSplit || document.querySelector('main') || document.body;
        if (host) {
          renderRoot(
            'aux-pane',
            host,
            null,
            host,
            () => h(DockedSubagentPane, { sessionId: auxSid, conversationId: store.state.auxConvId || adapter.currentConversationId(), nativeTab: false }),
            'aux-pane',
            `split|${auxSid}`,
            el => {
              el.dataset.auxMode = auxSplit ? 'split' : 'fallback';
              el.style.width = `${auxWidthPx}px`;
              el.style.flex = auxSplit ? `0 0 ${auxWidthPx}px` : '';
            }
          );
        }
      }
    } else {
      unmountAuxAll();
    }
  }

  // Observe DOM & URL transitions cleanly (debounced via rAF)
  let rafId = 0;
  const scheduleMount = () => {
    if (disposed || rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      mount();
    });
  };
  // Size changes of the host Aux split / native pane (ResizeObserver, post-layout) re-run mount
  adapter.setLayoutListener(scheduleMount);

  const mo = new MutationObserver(records => {
    // Our own React commits (and pure text churn) can never require a re-mount: skip them so the
    // streaming workspace does not re-run mount() on every rendered frame.
    if (records && records.length && records.every(isOwnMutation)) return;
    scheduleMount();
  });
  mo.observe(document.body, { childList: true, subtree: true });
  window.addEventListener('popstate', scheduleMount);

  // Clean up any legacy v5 isolated-world or removed inline badge DOM nodes if present
  try {
    document.getElementById('agysub-cdp-overlay')?.remove?.();
    document.querySelectorAll('[data-agysub-root="overview-card"], [data-agysub-root="sidebar-conv-badge"]').forEach(n => n.remove());
  } catch {}

  mount();
  void store.loadStatus().catch(() => {});

  function getSnapshot() {
    const auxByConv = new Map();
    for (const [convId, entry] of store.state.auxByConv.entries()) {
      if (convId && entry && typeof entry === 'object') {
        auxByConv.set(convId, { ...entry });
      }
    }
    const overviewUiByConv = new Map();
    if (store.state.overviewUiByConv instanceof Map) {
      for (const [convId, entry] of store.state.overviewUiByConv.entries()) {
        if (convId && entry && typeof entry === 'object') {
          const hx = entry.historyExtra && typeof entry.historyExtra === 'object' ? entry.historyExtra : null;
          overviewUiByConv.set(convId, {
            open: entry.open !== false,
            expandedAll: Boolean(entry.expandedAll),
            showSwept: Boolean(entry.showSwept),
            historyExtra: hx
              ? {
                  convId: String(hx.convId || ''),
                  rows: Array.isArray(hx.rows) ? [...hx.rows] : [],
                  cursor: String(hx.cursor || ''),
                  pending: false
                }
              : { convId: '', rows: [], cursor: '', pending: false }
          });
        }
      }
    }
    return {
      fullPageTab: store.state.fullPageTab,
      fullPageSessionId: store.state.fullPageSessionId,
      fullPageConvId: store.state.fullPageConvId,
      returnPath: store.state.returnPath,
      auxSessionId: store.state.auxSessionId,
      auxSelected: store.state.auxSelected,
      auxConvId: store.state.auxConvId,
      auxRole: store.state.auxRole,
      auxStatus: store.state.auxStatus,
      auxByConv,
      overviewUiByConv
    };
  }

  function dispose({ keepStyles = false } = {}) {
    disposed = true;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (auxRetryTimer) { clearTimeout(auxRetryTimer); auxRetryTimer = null; }
    if (overviewUnmountTimer) { clearTimeout(overviewUnmountTimer); overviewUnmountTimer = null; }
    mo.disconnect();
    window.removeEventListener('popstate', scheduleMount);
    if (auxTabBarCleanup) { try { auxTabBarCleanup(); } catch {} auxTabBarCleanup = null; }
    if (auxDocCleanup) { try { auxDocCleanup(); } catch {} auxDocCleanup = null; }
    unmountAuxAll();
    for (const key of [...roots.keys()]) unmountKey(key);
    adapter.disposeAntiSquish();
    adapter.disposeLayoutCache();
    store.dispose();
    if (!keepStyles) document.getElementById(STYLE_ID)?.remove?.();
    delete globalThis.__agysubNativeReceive;
    delete globalThis.__agysubNativeReceiveChunk;
    delete globalThis.__agysubNativePush;
    if (globalThis.__agysubNative) globalThis.__agysubNative.active = false;
  }

  globalThis.__agysubNative = {
    version: NATIVE_UI_VERSION,
    bundleHash,
    active: true,
    isConnection: store.isConnection,
    reconnect: store.reconnect,
    getSnapshot,
    mount,
    dispose,
    openFullPage: actions.openFullPage,
    dockToAuxPane: actions.dockToAuxPane,
    openInAuxPane: actions.openInAuxPane,
    closeAuxPane: actions.closeAuxPane
  };

  return { ok: true, installed: true, version: NATIVE_UI_VERSION, routeInstalled };
};
