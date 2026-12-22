export const SETTINGS_SECTION_META = Object.freeze([
  Object.freeze({ id: 'health', label: '后端诊断', mode: 'diagnostics' }),
  Object.freeze({ id: 'storage', label: '磁盘清理', mode: 'diagnostics' }),
  Object.freeze({ id: 'usage', label: '用量', mode: 'usage' }),
  Object.freeze({ id: 'global', label: '全局策略', mode: 'config' }),
  Object.freeze({ id: 'backends', label: '后端配置', mode: 'config' }),
  Object.freeze({ id: 'advanced', label: '高级设置', mode: 'config', autoOpen: true })
]);

export const SETTINGS_INDEX_SECTIONS = Object.freeze(
  SETTINGS_SECTION_META.map((section) => Object.freeze([section.id, section.label]))
);

export function getSettingsSectionMode(sectionId) {
  return SETTINGS_SECTION_META.find((section) => section.id === sectionId)?.mode || 'all';
}

const navigationListeners = new Set();

export function subscribeSettingsNavigation(listener) {
  if (typeof listener !== 'function') return () => {};
  navigationListeners.add(listener);
  return () => { navigationListeners.delete(listener); };
}

export function requestSettingsNavigation(payload) {
  for (const listener of navigationListeners) {
    try { listener(payload); } catch {}
  }
}

/**
 * Shared left-side table of contents for the Settings page (Web Console & Native /subagents).
 * Accepts React as a factory dependency so Native builds reuse the host's React instance.
 */
export function createSettingsIndex(React) {
  const h = React.createElement;
  return function SettingsIndex({
    scrollContainerRef,
    scrollSelector = '.settings-page',
    className = '',
    title = 'Tensa 设置',
    sections = SETTINGS_SECTION_META,
    activeSection,
    activeMode,
    onSelectSection,
    onRequestMode
  } = {}) {
    const normalizedSections = React.useMemo(() => {
      if (!Array.isArray(sections) || sections.length === 0) return SETTINGS_SECTION_META;
      return sections.map((entry) => (
        Array.isArray(entry)
          ? { id: entry[0], label: entry[1], mode: getSettingsSectionMode(entry[0]), autoOpen: entry[0] === 'advanced' }
          : entry
      ));
    }, [sections]);

    const [internalActive, setInternalActive] = React.useState(normalizedSections[0]?.id || 'health');
    const currentActive = activeSection ?? internalActive;
    const pendingRafRef = React.useRef(0);

    React.useEffect(() => () => {
      if (pendingRafRef.current) {
        try { globalThis.cancelAnimationFrame?.(pendingRafRef.current); } catch {}
        pendingRafRef.current = 0;
      }
    }, []);

    React.useEffect(() => {
      if (typeof document === 'undefined') return undefined;
      const parent = scrollContainerRef?.current || document.querySelector?.(scrollSelector);
      if (!parent || typeof parent.addEventListener !== 'function') return undefined;
      const update = () => {
        const top = (parent.getBoundingClientRect?.().top || 0) + 72;
        const found = normalizedSections.filter(({ id }) => {
          const el = parent.querySelector?.('#pref-' + id) || document.getElementById?.('pref-' + id);
          const rect = el?.getBoundingClientRect?.();
          return rect && rect.top <= top;
        });
        const nextId = found.at(-1)?.id || normalizedSections[0]?.id || 'health';
        setInternalActive(nextId);
        onSelectSection?.(nextId, { source: 'scroll' });
      };
      parent.addEventListener('scroll', update, true);
      return () => parent.removeEventListener('scroll', update, true);
    }, [scrollContainerRef, scrollSelector, normalizedSections, onSelectSection]);

    const cls = className ? `settings-index ${className}` : 'settings-index';
    return h('aside', { className: cls, 'aria-label': title, 'data-testid': 'agysub-settings-index' },
      h('strong', null, title),
      ...normalizedSections.map((section) => {
        const { id, label, mode, autoOpen } = section;
        return h('button', {
          type: 'button',
          key: id,
          'data-section': id,
          'data-target-mode': mode || 'all',
          'aria-current': currentActive === id ? 'location' : undefined,
          onClick: () => {
            setInternalActive(id);
            onSelectSection?.(id, { source: 'click', mode });

            const root = scrollContainerRef?.current;
            const target = typeof document !== 'undefined'
              ? (root?.querySelector?.('#pref-' + id) || document.getElementById?.('pref-' + id))
              : null;

            const needsModeSwitch = !target || (activeMode && activeMode !== 'all' && mode && activeMode !== mode);
            if (needsModeSwitch) {
              const targetMode = mode || getSettingsSectionMode(id);
              onRequestMode?.(targetMode, id);
              requestSettingsNavigation({ sectionId: id, mode: targetMode, autoOpen: Boolean(autoOpen) });
            } else if (autoOpen) {
              requestSettingsNavigation({ sectionId: id, mode: activeMode || 'all', autoOpen: true });
            }

            if (typeof document === 'undefined') return;
            const scope = root || document.querySelector?.(scrollSelector) || document;
            const scrollTarget = () => {
              pendingRafRef.current = 0;
              const sectionEl = scope.querySelector?.('#pref-' + id) || document.getElementById?.('pref-' + id);
              if (sectionEl && autoOpen && 'open' in sectionEl) sectionEl.open = true;
              sectionEl?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
            };

            if (!needsModeSwitch && target) {
              if (autoOpen && 'open' in target) target.open = true;
              target.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
              return;
            }

            if (pendingRafRef.current) {
              try { globalThis.cancelAnimationFrame?.(pendingRafRef.current); } catch {}
              pendingRafRef.current = 0;
            }
            if (typeof globalThis.requestAnimationFrame === 'function') {
              pendingRafRef.current = globalThis.requestAnimationFrame(scrollTarget) || 0;
            } else {
              scrollTarget();
            }
          }
        }, label);
      })
    );
  };
}
