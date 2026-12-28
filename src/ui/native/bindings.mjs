import { fitMenu } from '../shared/fit-menu.mjs';

/**
 * Fault-tolerant Antigravity Native UI Bindings Resolver (zero collision with agy-powertools).
 * Discovers Antigravity's own React UI primitives (Button, Switch, Icon,
 * Collapsible, Popover, NativeMarkdown) when present, and provides clean native-styled
 * React fallbacks for every optional primitive so future Antigravity updates never break the UI.
 */

export function resolveNativeBindings(declaredNames = []) {
  const R = globalThis.React;
  const h = R?.createElement;
  if (!R || !h) {
    throw new Error('Antigravity React runtime unavailable');
  }

  // Prefer already-resolved bindings if present (read-only), otherwise scan declared names
  const entries = Object.entries(Object.getOwnPropertyDescriptors(globalThis))
    .filter(([, d]) => 'value' in d)
    .map(([name, d]) => ({ name, value: d.value }));
  const seen = new Set(entries.map(e => e.name));
  if (Array.isArray(declaredNames)) {
    for (const name of declaredNames) {
      if (typeof name === 'string' && /^[A-Za-z_$][\w$]*$/.test(name) && !seen.has(name)) {
        try {
          entries.push({ name, value: (0, eval)(name) });
          seen.add(name);
        } catch {}
      }
    }
  }

  const callable = value => {
    try {
      let cur = value;
      for (let i = 0; i < 3 && cur && typeof cur !== 'function'; i++) {
        if (cur.$$typeof === Symbol.for('react.forward_ref')) cur = cur.render;
        else if (cur.$$typeof === Symbol.for('react.memo')) cur = cur.type;
        else return null;
      }
      return typeof cur === 'function' ? cur : null;
    } catch {
      return null;
    }
  };
  const body = value => {
    const fn = callable(value);
    return fn ? Function.prototype.toString.call(fn) : '';
  };

  const functions = entries
    .filter(e => !String(e.name || '').startsWith('__agy'))
    .map(e => ({ ...e, callable: callable(e.value), source: body(e.value) }))
    .filter(e => e.source);

  const bindings = { React: R };
  const findOpt = (key, test) => {
    try {
      const matches = functions.filter(e => test(e.source, e.value));
      const unique = [...new Map(matches.map(e => [e.callable, e])).values()];
      if (unique.length === 1) bindings[key] = unique[0].value;
    } catch {}
  };

  // UI Primitives (all optional — fallbacks below guarantee 100% resilience)
  findOpt('Uy', s => s.includes('paddingClassName:') && s.includes('computedAriaLabel:') && s.includes('asChild:'));
  findOpt('XP', s => s.includes('onCheckedChange:') && s.includes('aria-describedby') && s.includes('role:"switch"'));
  findOpt('dq', s => s.startsWith('({name:') && s.includes('google-symbols') && s.includes('Icon'));
  findOpt('k0', s => s.startsWith('({trigger:') && s.includes('triggerVisible:') && s.includes('onCollapseComplete:') && s.includes('defaultExpanded:'));
  findOpt('HC', s => s.includes('defaultOpen:') && s.includes('matchTriggerWidth:') && s.includes('disableMobileSheet:'));
  findOpt('IC', s => s.includes('startDragTracking:') && s.includes('popover-trigger-element') && s.includes('asChild:'));
  findOpt('JC', s => s.includes('arrowNavigable:') && s.includes('matchTriggerWidth:') && (s.includes('scrollContainerClassName:') || s.includes('collisionAvoidance:') || s.includes('contentRef.current=')));
  findOpt('markdown', s => s.includes('plannerResponse') && s.includes('disableBrowserPreview:') && s.includes('latexFeature'));

  if (typeof globalThis.createFileRoute === 'function') {
    bindings.createRoute = options => globalThis.createFileRoute('/subagents')(options);
  }

  return bindings;
}

export function isReactComponent(c) {
  return typeof c === 'function' || Boolean(
    c && typeof c === 'object' && (
      c.$$typeof === Symbol.for('react.memo')
      || c.$$typeof === Symbol.for('react.forward_ref')
    )
  );
}

/**
 * Wraps resolved Antigravity primitives with clean fallbacks so UI code can always
 * call `UI.Button`, `UI.Switch`, `UI.Icon`, `UI.Popover`, etc.
 */
export function createUiKit(bindings) {
  const R = bindings.React;
  const h = R.createElement;

  const NativeButton = isReactComponent(bindings.Uy) ? bindings.Uy : null;
  const NativeSwitch = isReactComponent(bindings.XP) ? bindings.XP : null;
  const NativeIcon = isReactComponent(bindings.dq) ? bindings.dq : null;
  const NativeCollapsible = isReactComponent(bindings.k0) ? bindings.k0 : null;
  const NativeMarkdown = isReactComponent(bindings.markdown) ? bindings.markdown : null;
  const hasPopover = isReactComponent(bindings.HC) && isReactComponent(bindings.IC) && isReactComponent(bindings.JC);

  function Icon({ name, size = 16, className = '', style, ...rest }) {
    if (name === 'subagents') {
      return h('svg', {viewBox:'0 0 24 24', width:size, height:size, fill:'none',
        'aria-hidden':true, className:'asub-mark '+className, style:{flexShrink:0,...style}, ...rest},
        h('path',{d:'M12 5 4.5 18h15Z',stroke:'currentColor',opacity:0.45,strokeWidth:2,strokeLinejoin:'round'}),
        h('circle',{cx:12,cy:5,r:3.75,fill:'var(--asub-brand-claude,#d97757)'}),
        h('circle',{cx:4.5,cy:18,r:3.75,fill:'var(--asub-brand-codex,#2563eb)'}),
        h('circle',{cx:19.5,cy:18,r:3.75,fill:'var(--asub-brand-gemini,#10a37f)'}));
    }
    if (name === 'arrow_back') {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 20 20',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        className: className || undefined,
        style: { flexShrink: 0, display: 'block', ...style },
        'aria-hidden': true,
        ...rest
      },
        h('path', { d: 'M12.5 4.5L7 10l5.5 5.5' }),
        h('line', { x1: 7.5, y1: 10, x2: 16, y2: 10 })
      );
    }
    if (name === 'cleaning_services') {
      // Inline broom + sparkle: never depends on Antigravity's google-symbols subset (no ligature text fallback)
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 20 20',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        className: className || undefined,
        style: { flexShrink: 0, display: 'block', ...style },
        'aria-hidden': true,
        ...rest
      },
        h('path', { d: 'M10 2.5v5' }),
        h('rect', { x: 6.5, y: 7.5, width: 7, height: 3, rx: 1 }),
        h('path', { d: 'M6.5 10.5L5 17.5h10l-1.5-7' }),
        h('path', { d: 'M8.7 13.3l-.4 4.2M11.3 13.3l.4 4.2' }),
        h('path', { d: 'M16.3 2.6v2.6M15 3.9h2.6', strokeWidth: 1.3 })
      );
    }
    if (name === 'account_tree') {
      // Full-proportion 24x24 multi-agent node constellation aligned with native sidebar icons
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.75,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        className: className || undefined,
        style: { flexShrink: 0, display: 'block', ...style },
        'aria-hidden': true,
        ...rest
      },
        h('circle', { cx: 12, cy: 5.5, r: 2.6 }),
        h('circle', { cx: 5.6, cy: 18.2, r: 2.5 }),
        h('circle', { cx: 18.4, cy: 18.2, r: 2.5 }),
        h('path', { d: 'M12 8.1v3.4' }),
        h('path', { d: 'M5.6 15.7v-1.2a3 3 0 0 1 3-3h6.8a3 3 0 0 1 3 3v1.2' })
      );
    }
    if (name === 'shield') {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 20 20',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        className: className || undefined,
        style: { flexShrink: 0, display: 'block', ...style },
        'aria-hidden': true,
        ...rest
      },
        h('path', { d: 'M10 2.5L4 5v4.6c0 3.7 2.55 6.65 6 7.9 3.45-1.25 6-4.2 6-7.9V5l-6-2.5z' }),
        h('path', { d: 'M7.6 10.1l1.7 1.7 3.3-3.4' })
      );
    }
    if (name === 'visibility') {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 20 20',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        className: className || undefined,
        style: { flexShrink: 0, display: 'block', ...style },
        'aria-hidden': true,
        ...rest
      },
        h('path', { d: 'M2.5 10s2.8-4.8 7.5-4.8S17.5 10 17.5 10s-2.8 4.8-7.5 4.8S2.5 10 2.5 10z' }),
        h('circle', { cx: 10, cy: 10, r: 2.2 })
      );
    }
    if (name === 'edit') {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 20 20',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        className: className || undefined,
        style: { flexShrink: 0, display: 'block', ...style },
        'aria-hidden': true,
        ...rest
      },
        h('path', { d: 'M13.6 3.4a1.9 1.9 0 0 1 2.7 2.7l-8.4 8.4-3.6.9.9-3.6 8.4-8.4z' }),
        h('path', { d: 'M11.8 5.2l2.7 2.7' })
      );
    }
    if (name === 'warning') {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 20 20',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        className: className || undefined,
        style: { flexShrink: 0, display: 'block', ...style },
        'aria-hidden': true,
        ...rest
      },
        h('path', { d: 'M10 4.75v6.75', strokeWidth: 2 }),
        h('circle', { cx: 10, cy: 15.1, r: 1.15, fill: 'currentColor', stroke: 'none' })
      );
    }
    if (name === 'arrow_upward') {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 20 20',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.9,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        className: className || undefined,
        style: { flexShrink: 0, display: 'block', ...style },
        'aria-hidden': true,
        ...rest
      },
        h('path', { d: 'M10 15.5V4.5' }),
        h('path', { d: 'M5.5 9L10 4.5 14.5 9' })
      );
    }
    if (name === 'stop_circle') {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 20 20',
        fill: 'currentColor',
        className: className || undefined,
        style: { flexShrink: 0, display: 'block', ...style },
        'aria-hidden': true,
        ...rest
      },
        h('rect', { x: 4, y: 4, width: 12, height: 12, rx: 2.6 })
      );
    }
    const inlineSvg20 = {
      description: () => [
        h('path', { key: 'a', d: 'M5.5 2.75h6l3.5 3.5v10a1 1 0 0 1-1 1h-8.5a1 1 0 0 1-1-1v-12.5a1 1 0 0 1 1-1z' }),
        h('path', { key: 'b', d: 'M11.5 2.75v3.5h3.5' }),
        h('path', { key: 'c', d: 'M7.25 10.5h5.5' }),
        h('path', { key: 'd', d: 'M7.25 13.5h3.5' })
      ],
      search: () => [
        h('circle', { key: 'a', cx: 8.75, cy: 8.75, r: 5 }),
        h('path', { key: 'b', d: 'M12.5 12.5l4 4' })
      ],
      terminal: () => [
        h('rect', { key: 'a', x: 2.75, y: 4, width: 14.5, height: 12, rx: 2.2 }),
        h('path', { key: 'b', d: 'M6.25 8l2.5 2-2.5 2' }),
        h('path', { key: 'c', d: 'M10.5 12h3.25' })
      ],
      web: () => [
        h('circle', { key: 'a', cx: 10, cy: 10, r: 6.75 }),
        h('path', { key: 'b', d: 'M3.25 10h13.5' }),
        h('path', { key: 'c', d: 'M10 3.25c2 2 3 4.25 3 6.75s-1 4.75-3 6.75c-2-2-3-4.25-3-6.75s1-4.75 3-6.75z' })
      ],
      build: () => [
        h('path', { key: 'a', d: 'M13.8 3.6a3.6 3.6 0 0 0-4.6 4.6L4.3 13.1a1.5 1.5 0 0 0 2.1 2.1l4.9-4.9a3.6 3.6 0 0 0 4.6-4.6l-2.1 2.1-1.9-.3-.3-1.9 2.2-2z' })
      ],
      chevron_right: () => [
        h('path', { key: 'a', d: 'M7.75 5.25L12.5 10l-4.75 4.75' })
      ],
      content_copy: () => [
        h('rect', { key: 'a', x: 7.25, y: 7.25, width: 9.25, height: 9.25, rx: 1.8 }),
        h('path', { key: 'b', d: 'M12.75 7.25V5.2a1.7 1.7 0 0 0-1.7-1.7H5.2a1.7 1.7 0 0 0-1.7 1.7v5.85a1.7 1.7 0 0 0 1.7 1.7h2.05' })
      ],
      check: () => [
        h('path', { key: 'a', d: 'M4.5 10.5l3.6 3.6 7.4-7.8' })
      ],
      agy_orbit: () => [
        h('ellipse', { key: 'a', cx: 10, cy: 10, rx: 7.2, ry: 3.4, transform: 'rotate(-28 10 10)' }),
        h('circle', { key: 'b', cx: 10, cy: 10, r: 2.1 }),
        h('circle', { key: 'c', cx: 15.2, cy: 6.7, r: 1.15, fill: 'currentColor', stroke: 'none' })
      ],
      orbit: () => [
        h('ellipse', { key: 'a', cx: 10, cy: 10, rx: 7.2, ry: 3.4, transform: 'rotate(-28 10 10)' }),
        h('circle', { key: 'b', cx: 10, cy: 10, r: 2.1 }),
        h('circle', { key: 'c', cx: 15.2, cy: 6.7, r: 1.15, fill: 'currentColor', stroke: 'none' })
      ],
      arrow_downward: () => [
        h('path', { key: 'a', d: 'M10 4.5v11' }),
        h('path', { key: 'b', d: 'M5.5 11L10 15.5 14.5 11' })
      ],
      progress_activity: () => [
        h('circle', { key: 'a', cx: 10, cy: 10, r: 6.5, strokeDasharray: '28 13' })
      ],
      error: () => [
        h('path', { key: 'a', d: 'M10 4.75v6.75', strokeWidth: 2 }),
        h('circle', { key: 'b', cx: 10, cy: 15.1, r: 1.15, fill: 'currentColor', stroke: 'none' })
      ],
      block: () => [
        h('circle', { key: 'a', cx: 10, cy: 10, r: 7 }),
        h('path', { key: 'b', d: 'M5.3 5.3l9.4 9.4' })
      ]
    };
    const renderInline20 = inlineSvg20[name];
    if (renderInline20) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 20 20',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        className: className || undefined,
        style: { flexShrink: 0, display: 'block', ...style },
        'aria-hidden': true,
        ...rest
      }, ...renderInline20());
    }
    if (NativeIcon) {
      return h(NativeIcon, { name, size, className: className || undefined, style, ...rest });
    }
    const glyphMap = {
      close: '✕',
      check: '✓',
      check_circle: '✓',
      error: '!',
      warning: '!',
      chevron_right: '›',
      expand_more: '▾',
      expand_less: '▴',
      arrow_downward: '↓',
      open_in_full: '⤢',
      close_fullscreen: '⤡',
      dock_to_right: '◫',
      arrow_upward: '↑',
      refresh: '↻',
      terminal: '>_',
      content_copy: '⎘',
      add: '+',
      fork_right: '⑂',
      archive: '⌸',
      unarchive: '⌹',
      tune: '⚙',
      account_tree: '⑃',
      progress_activity: '◌',
      schedule: '◷',
      block: '⊘',
      visibility: '◉',
      edit: '✎',
      shield: '◈',
      description: '▤',
      search: '⌕',
      web: '⊕',
      build: '⚒',
      agy_orbit: '◎',
      orbit: '◎'
    };
    return h('span', {
      className: `asub-ico-fb ${className}`.trim(),
      'aria-hidden': true,
      style: { fontSize: `${Math.max(11, size - 1)}px`, width: `${size}px`, height: `${size}px`, ...style },
      ...rest
    }, glyphMap[name] || '•');
  }

  function Button({ variant = 'ghost', size = 'sm', className = '', children, ...rest }) {
    if (NativeButton) {
      return h(NativeButton, { variant, size, className: className || undefined, ...rest }, children);
    }
    return h('button', {
      type: rest.type || 'button',
      className: `asub-btn asub-btn-${variant} asub-btn-${size} ${className}`.trim(),
      ...rest
    }, children);
  }

  function Switch({ checked, onCheckedChange, disabled, ...rest }) {
    if (NativeSwitch) {
      return h(NativeSwitch, { checked: Boolean(checked), onCheckedChange, disabled, ...rest });
    }
    return h('button', {
      type: 'button',
      role: 'switch',
      'aria-checked': Boolean(checked),
      disabled,
      className: `asub-switch ${checked ? 'is-on' : ''}`,
      onClick: () => { if (!disabled) onCheckedChange?.(!checked); },
      ...rest
    }, h('span', { className: 'asub-switch-thumb' }));
  }

  function Popover({
    open,
    onOpenChange,
    placement = 'top-start',
    align = 'start',
    collisionPadding = 12,
    avoidCollisions = true,
    local = false,
    anchored = '',
    trigger,
    content,
    contentClassName = '',
    contentStyle,
    ariaLabel = ''
  }) {
    const isContainerAnchored = anchored === 'container';
    const isTriggerAnchored = anchored === 'trigger';
    const useLocal = Boolean(local || isTriggerAnchored || isContainerAnchored || !hasPopover);
    const wrapRef = R.useRef(null);
    const triggerRef = R.useRef(null);
    const menuRef = R.useRef(null);
    (R.useLayoutEffect || R.useEffect)(() => {
      if (!open || !isTriggerAnchored) return;
      const menu = menuRef.current;
      const stopFit = fitMenu(menu, triggerRef.current, true);
      (menu?.querySelector?.('[aria-current="true"]:enabled') || menu)?.focus?.({ preventScroll: true });
      return stopFit;
    }, [open, isTriggerAnchored]);
    R.useEffect(() => {
      if (!useLocal || !open) return undefined;
      const onPointerDown = e => {
        const host = wrapRef.current;
        if (host && e.target && !host.contains(e.target)) {
          onOpenChange?.(false);
        }
      };
      const onKeyDown = e => {
        if (e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation?.();
          const host = wrapRef.current;
          const hadFocus = Boolean(host && document.activeElement && host.contains(document.activeElement));
          onOpenChange?.(false);
          if (hadFocus) triggerRef.current?.focus?.({ preventScroll: true });
        }
      };
      document.addEventListener('pointerdown', onPointerDown, true);
      document.addEventListener('click', onPointerDown, true);
      document.addEventListener('keydown', onKeyDown);
      return () => {
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('click', onPointerDown, true);
        document.removeEventListener('keydown', onKeyDown);
      };
    }, [useLocal, open, onOpenChange]);

    if (!useLocal) {
      return h(bindings.HC, { open, onOpenChange, placement, disableMobileSheet: true },
        h(bindings.IC, { asChild: true }, trigger),
        h(bindings.JC, {
          className: `asub-popover ${contentClassName}`.trim(),
          style: contentStyle,
          align,
          collisionPadding,
          avoidCollisions,
          role: 'dialog',
          'aria-label': ariaLabel || undefined
        }, content)
      );
    }
    const existingTriggerRef = trigger?.props?.ref ?? trigger?.ref;
    return h('span', { className: isContainerAnchored ? 'asub-pop-wrap asub-pop-wrap-anchored' : 'asub-pop-wrap', ref: wrapRef },
      R.cloneElement(trigger, {
        ref: node => {
          triggerRef.current = node;
          if (typeof existingTriggerRef === 'function') existingTriggerRef(node);
          else if (existingTriggerRef && typeof existingTriggerRef === 'object') existingTriggerRef.current = node;
        },
        'aria-expanded': trigger.props?.['aria-expanded'] !== undefined ? trigger.props['aria-expanded'] : Boolean(open),
        'aria-haspopup': trigger.props?.['aria-haspopup'] || 'dialog',
        onClick: e => {
          trigger.props?.onClick?.(e);
          onOpenChange?.(!open);
        }
      }),
      open && h('div', {
        ref: menuRef,
        tabIndex: isTriggerAnchored ? -1 : undefined,
        className: `asub-popover ${isContainerAnchored || isTriggerAnchored ? 'asub-composer-popover' : 'asub-popover-fb'} ${contentClassName}`.trim(),
        style: contentStyle,
        role: 'dialog',
        'aria-label': ariaLabel || undefined
      }, content)
    );
  }

  const ErrorBoundary = R.Component ? class extends R.Component {
    constructor(props) {
      super(props);
      this.state = { failed: false, lastText: props.text };
    }
    static getDerivedStateFromError() { return { failed: true }; }
    static getDerivedStateFromProps(props, state) {
      if (state.failed && props.text !== state.lastText) return { failed: false, lastText: props.text };
      return null;
    }
    componentDidCatch() {}
    render() {
      return this.state.failed ? this.props.fallback() : this.props.children;
    }
  } : null;

  return {
    R,
    h,
    Icon,
    Button,
    Switch,
    Popover,
    NativeCollapsible,
    NativeMarkdown,
    ErrorBoundary,
    hasPopover
  };
}
