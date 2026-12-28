function createMiniReact() {
  const instances = new Map();
  let currentId = null;
  let hookIdx = 0;

  function ensureInstance(id) {
    let inst = instances.get(id);
    if (!inst) {
      inst = { states: [], refs: [], memos: [], effects: [] };
      instances.set(id, inst);
    }
    return inst;
  }

  const R = {
    Fragment: Symbol.for('mini.fragment'),
    createElement(type, props, ...children) {
      return {
        type,
        props: props || {},
        children: children.flat(Infinity).filter(c => c != null && c !== false && c !== true)
      };
    },
    cloneElement(el, props, ...children) {
      if (!el || typeof el !== 'object') return el;
      return {
        ...el,
        props: { ...(el.props || {}), ...(props || {}) },
        children: children.length
          ? children.flat(Infinity).filter(c => c != null && c !== false && c !== true)
          : el.children
      };
    },
    useState(init) {
      const inst = ensureInstance(currentId);
      const i = hookIdx++;
      if (!(i in inst.states)) inst.states[i] = typeof init === 'function' ? init() : init;
      return [
        inst.states[i],
        next => {
          inst.states[i] = typeof next === 'function' ? next(inst.states[i]) : next;
        }
      ];
    },
    useRef(init) {
      const inst = ensureInstance(currentId);
      const i = hookIdx++;
      if (!(i in inst.refs)) inst.refs[i] = { current: init };
      return inst.refs[i];
    },
    useMemo(fn, deps) {
      const inst = ensureInstance(currentId);
      const i = hookIdx++;
      const prev = inst.memos[i];
      if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        inst.memos[i] = { value: fn(), deps };
      }
      return inst.memos[i].value;
    },
    useCallback(fn) {
      return fn;
    },
    useEffect(fn, deps) {
      const inst = ensureInstance(currentId);
      const i = hookIdx++;
      const prev = inst.effects[i];
      if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        inst.effects[i] = { fn, deps, pending: true, cleanup: prev?.cleanup };
      }
    },
    useLayoutEffect(fn, deps) {
      return R.useEffect(fn, deps);
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot();
    },
    memo(comp) {
      return comp;
    }
  };

  function expand(node, path = 'root') {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((c, idx) => expand(c, `${path}[${idx}]`));
    if (node.type === R.Fragment) {
      return { type: 'fragment', props: {}, children: (node.children || []).map((c, idx) => expand(c, `${path}.f${idx}`)) };
    }
    if (typeof node.type === 'function') {
      const key = node.props?.key != null ? `k:${node.props.key}` : node.type.name || 'fn';
      const id = `${path}/${key}`;
      const prevId = currentId;
      const prevIdx = hookIdx;
      currentId = id;
      hookIdx = 0;
      const out = node.type({ ...(node.props || {}), children: node.children });
      currentId = prevId;
      hookIdx = prevIdx;
      return expand(out, id);
    }
    return {
      type: node.type,
      props: node.props || {},
      children: (node.children || []).map((c, idx) => expand(c, `${path}.${idx}`))
    };
  }

  function flushEffects() {
    for (const inst of instances.values()) {
      for (const eff of inst.effects) {
        if (eff && eff.pending) {
          eff.pending = false;
          if (typeof eff.cleanup === 'function') eff.cleanup();
          eff.cleanup = eff.fn() || null;
        }
      }
    }
  }

  function unmount() {
    for (const inst of instances.values()) {
      for (const effect of inst.effects) effect?.cleanup?.();
    }
    instances.clear();
  }

  return { R, expand, flushEffects, unmount };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const n of node) findAll(n, pred, out);
    return out;
  }
  if (pred(node)) out.push(node);
  for (const c of node.children || []) findAll(c, pred, out);
  return out;
}

function findByTestId(node, id) {
  return findAll(node, n => n?.props?.['data-testid'] === id)[0] || null;
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') return (node.children || []).map(textOf).join('');
  return '';
}

function createStore(geminiOverrides = {}) {
  const saves = [];
  const store = {
    state: {
      settings: {
        version: 1,
        global: {
          defaultBackend: 'codex',
          permissionCeiling: 'full-access',
          defaultPermission: 'workspace-exec',
          allowCallerModelOverride: true,
          maxConcurrent: 6
        },
        platforms: {
          claude: { enabled: true, defaultModel: 'claude-opus-5-5', defaultEffort: 'high', defaultPermission: 'workspace-exec', permissionCeiling: 'full-access' },
          codex: { enabled: true, defaultModel: 'gpt-5.4', defaultEffort: 'high', defaultPermission: 'workspace-exec', permissionCeiling: 'full-access' },
          agy: { enabled: true, defaultModel: 'default', defaultEffort: '', defaultPermission: 'workspace-exec', permissionCeiling: 'full-access', maxConcurrent: 3 },
          'gemini-desktop': {
            enabled: true,
            defaultModel: 'neon',
            defaultEffort: '',
            defaultPermission: 'workspace-exec',
            permissionCeiling: 'full-access',
            maxConcurrent: 2,
            autoLaunch: true,
            ...geminiOverrides
          }
        },
        worktree: { copyDependencies: [] }
      },
      probes: {
        claude: { available: true, version: '2.1.0' },
        codex: { available: true, version: '0.40.0' },
        agy: { available: true, version: '1.0.0' },
        'gemini-desktop': { available: true, version: '1.2.0' }
      },
      probing: false,
      probeError: '',
      status: null
    },
    subscribe: () => () => {},
    getRevision: () => 1,
    getSliceVersion: () => 1,
    loadSettings: async () => {},
    loadProbes: async () => {},
    loadStatus: async () => {},
    saveSettings: async settings => {
      saves.push(structuredClone(settings));
      store.state.settings = { ...store.state.settings, ...structuredClone(settings), version: (store.state.settings.version || 1) + 1 };
    }
  };
  return { store, saves };
}

export {createMiniReact,findAll,findByTestId,textOf,createStore};
