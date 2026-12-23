import { effortOptionLabel } from '../../shared/model-catalog.mjs';
import { lineIcon } from './line-icon.mjs';
import { createNewRunForm } from './new-run-dialog.mjs';
import { BACKEND_LABEL } from './status-meta.mjs';
import { HOST_CHOICES, PERMISSION_DESCRIPTIONS, PERMISSION_LABELS, WORKTREE_DESCRIPTION, isPlainEscape } from '../web/dispatch-form.mjs';

const CUSTOM_MODEL = '__custom__';
const HOST_SHORT = { workbench: '工作台', antigravity: 'Antigravity', claude: 'Claude', codex: 'Codex' };
const HOST_NOTE = {
  workbench: '只在 Tensa 里看得到',
  antigravity: '也会出现在 Antigravity 里',
  claude: '也会出现在 Claude 面板的「全部」里',
  codex: '也会出现在 Codex 面板的「全部」里'
};
const shortBackend = key => key === 'agy' ? 'AGY' : BACKEND_LABEL[key] || key || '';
// The menu has room for one word: "超高 (xhigh)" → "超高".
// Enough for the tabs, a few models and the reasoning levels; the list scrolls for the rest.
const MENU_MIN_BELOW = 300;
const effortShort = key => { const text = effortOptionLabel(key).replace(/\s*[（(].*$/, ''); return text === key ? key[0].toUpperCase() + key.slice(1) : text; };
const folderName = path => String(path || '').replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).at(-1) || path;
const tildePath = path => String(path || '').replace(/^\/Users\/[^/]+(?=\/|$)/, '~');

export function createHomeComposer({ UI, Widgets }) {
  const { R, h } = UI;
  const useNewRunForm = createNewRunForm({ React: R });
  // Text typed here survives opening a session and coming back.
  let saved = null;
  const mark = (backend, size = 14) => Widgets?.BackendMark
    ? h(Widgets.BackendMark, { backend, size })
    : h('span', { className: 'asub-backend-dot', 'data-backend': backend, 'aria-hidden': true });

  /** A pill that opens a menu. The menu opens downward and scrolls if it has to; it only flips up when there is little room below. */
  function Picker({ label, ariaLabel, title, icon, tone, width = 260, testId, content }) {
    const [open, setOpen] = R.useState(false);
    const wrap = R.useRef(null);
    const menu = R.useRef(null);
    const trigger = R.useRef(null);
    const close = (focus = true) => { setOpen(false); if (focus) trigger.current?.focus?.(); };
    R.useEffect(() => {
      if (!open) return undefined;
      const doc = globalThis.document;
      const box = menu.current;
      const page = box?.closest?.('.asub-home');
      if (box?.getBoundingClientRect && page) {
        const edge = page.getBoundingClientRect();
        const at = trigger.current.getBoundingClientRect();
        const rect = box.getBoundingClientRect();
        const below = edge.bottom - at.bottom - 18;
        const above = at.top - edge.top - 18;
        const up = below < Math.min(rect.height, MENU_MIN_BELOW) && above > below;
        if (up) { box.style.top = 'auto'; box.style.bottom = 'calc(100% + 6px)'; }
        box.style.maxHeight = `${Math.max(180, up ? above : below)}px`;
        const over = rect.right - edge.right + 12;
        if (over > 0) box.style.left = `${-over}px`;
      }
      (box?.querySelector?.('[aria-checked="true"]') || box?.querySelector?.('button,input'))?.focus?.({ preventScroll: true });
      const outside = e => { if (!wrap.current?.contains?.(e.target)) setOpen(false); };
      doc?.addEventListener?.('pointerdown', outside, true);
      return () => doc?.removeEventListener?.('pointerdown', outside, true);
    }, [open]);
    function onKeyDown(e) {
      if (!open) return;
      if (isPlainEscape(e)) { e.preventDefault(); e.stopPropagation(); close(); return; }
      if (!['ArrowDown', 'ArrowUp'].includes(e.key) || e.target?.tagName === 'INPUT') return;
      const items = [...(menu.current?.querySelectorAll?.('.asub-pick-row') || [])];
      if (!items.length) return;
      e.preventDefault();
      const at = items.indexOf(globalThis.document?.activeElement);
      items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus?.();
    }
    return h('span', { className: 'asub-pick', ref: wrap, onKeyDown },
      h('button', {
        ref: trigger, type: 'button', className: 'asub-pick-btn', 'data-testid': testId, 'data-tone': tone || undefined,
        'aria-haspopup': 'dialog', 'aria-expanded': open, 'aria-label': ariaLabel, title,
        onClick: () => setOpen(v => !v)
      }, icon, h('span', { className: 'asub-pick-label' }, label), lineIcon(h, 'chevron', 13)),
      open && h('div', { ref: menu, className: 'asub-pick-menu', role: 'dialog', 'aria-label': ariaLabel, style: { width: `${width}px` } },
        content(close))
    );
  }

  const picker = (props, content) => h(Picker, { ...props, content });

  const row = ({ key, active, title, note, icon, onClick, disabled, tone }) => h('button', {
    key, type: 'button', className: 'asub-pick-row', role: 'menuitemradio', 'aria-checked': active ? 'true' : 'false',
    'data-tone': tone || undefined, disabled, onClick
  },
    icon,
    h('span', { className: 'asub-pick-copy' }, h('span', { className: 'asub-pick-title' }, title), note && h('small', null, note)),
    active && lineIcon(h, 'check', 15));

  const segmented = (label, options, active, choose) => h('div', {
    className: 'asub-seg', role: 'group', 'aria-label': label, 'data-many': options.length > 7 ? 'true' : undefined
  },
    ...options.map(o => h('button', {
      key: o.key, type: 'button', 'aria-pressed': o.key === active, disabled: o.disabled, title: o.title, onClick: () => choose(o.key)
    }, o.icon, o.label)));

  function ModelPicker({ form }) {
    const { backend, choices, profile, traffic, modelSelect, isCustomModel, customModel, modelOptions, defaultModelText,
      effortOptions, effectiveEffort } = form;
    const known = modelOptions.some(m => m.id === profile.model);
    const chosen = isCustomModel ? customModel.trim() || '自定义模型'
      : modelOptions.find(m => m.id === modelSelect)?.label || defaultModelText;
    const isActive = id => !isCustomModel && (modelSelect ? modelSelect === id : profile.model === id);
    return picker({
      testId: 'agysub-home-model', width: 320, ariaLabel: '后端、模型和推理强度', icon: mark(backend),
      label: [shortBackend(backend) || '选择后端', chosen, effectiveEffort && effortShort(effectiveEffort)].filter(Boolean).join(' · ')
    }, close => h(R.Fragment, null,
      segmented('后端', choices.map(c => ({
        key: c.key, label: shortBackend(c.key), icon: mark(c.key, 13), disabled: !c.enabled,
        title: c.enabled ? c.label : `${c.label}（已停用，可在设置里启用）`
      })), backend, key => form.chooseBackend(key)),
      (traffic.tone !== 'ok' || traffic.detail) && h('p', { className: 'asub-pick-status', 'data-tone': traffic.tone },
        traffic.label, traffic.detail && ` · ${traffic.detail}`),
      profile.modelOverride
        ? h('div', { className: 'asub-pick-list', role: 'menu', 'aria-label': '模型' },
            !known && row({ key: 'default', active: !modelSelect, title: defaultModelText, note: '设置里的默认模型', onClick: () => { form.chooseModel(''); close(); } }),
            ...modelOptions.map(m => row({
              key: m.id, active: isActive(m.id), title: m.label, note: m.id === profile.model ? '默认' : '',
              onClick: () => { form.chooseModel(m.id === profile.model ? '' : m.id); close(); }
            })),
            row({ key: CUSTOM_MODEL, active: isCustomModel, title: '自定义模型 ID…', onClick: () => form.chooseModel(CUSTOM_MODEL) }))
        : h('p', { className: 'asub-pick-status' }, '设置里锁定了默认模型。'),
      profile.modelOverride && isCustomModel && h('input', {
        className: 'asub-pick-input', value: customModel, placeholder: '输入模型 ID', 'aria-label': '自定义模型 ID',
        onChange: e => form.editCustomModel(e.target.value),
        onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); close(); } }
      }),
      effortOptions.length > 0 && h('div', { className: 'asub-pick-foot' },
        h('span', null, '推理强度'),
        segmented('推理强度', [{ key: '', label: '默认' }, ...effortOptions.map(key => ({ key, label: effortShort(key) }))],
          effectiveEffort, form.chooseEffort))
    ));
  }

  return function HomeComposer({ focusSignal = 0, attention = [], onOpenSession, firstRun, ...props }) {
    const { store, surface, returnConvId, pickDirectory } = props;
    const [initial] = R.useState(() => saved);
    const form = useNewRunForm({
      ...props, draft: initial, autoFocus: false,
      onSubmitted: (result, payload) => {
        saved = null;
        form.editPrompt('');
        props.onSubmitted?.(result, payload);
      }
    });
    const { prompt, cwd, backend, hostKind, effectivePermission, worktree, traffic, pending, picking, error, profile,
      promptInputRef, touchedRef, recentWorkspaces, firstRecentPath, effectiveLoadingConfig } = form;
    const touched = touchedRef.current;

    R.useEffect(() => {
      saved = {
        prompt,
        ...(touched.cwd ? { cwd } : {}), ...(touched.backend ? { backend } : {}),
        ...(touched.model && form.effectiveModel ? { model: form.effectiveModel } : {}),
        ...(touched.effort ? { effort: form.effectiveEffort } : {}), ...(worktree ? { worktree } : {})
      };
    }, [prompt, cwd, backend, form.effectiveModel, form.effectiveEffort, worktree]);
    // The folder used last is almost always the one wanted next; it stays visible below the input.
    R.useEffect(() => {
      if (!touched.cwd && !cwd && firstRecentPath) form.chooseCwd(firstRecentPath);
    }, [firstRecentPath]);
    R.useEffect(() => {
      if (!globalThis.matchMedia?.('(hover:none)')?.matches) promptInputRef.current?.focus?.({ preventScroll: true });
    }, [focusSignal]);
    R.useEffect(() => {
      const input = promptInputRef.current;
      if (!input?.style) return;
      input.style.height = 'auto';
      input.style.height = `${Math.min(Math.max(input.scrollHeight, 76), 320)}px`;
    }, [prompt]);

    const ready = Boolean(prompt.trim() && cwd.trim()) && !pending && !picking && !effectiveLoadingConfig && profile.enabled && props.canSubmit !== false;
    return h('div', { className: 'asub-home', 'data-testid': 'agysub-home' },
      h('div', { className: 'asub-home-col' },
        h('div', { className: 'asub-home-head' },
          h('div', { className: 'asub-home-brand' }, h(UI.Icon, { name: 'subagents', size: 36 }), h('span', null, 'Tensa')),
          h('h1', null, '派什么任务？')),
        h('form', {
          ref: el => { form.formRef.current = el; }, className: 'asub-home-card', noValidate: true, 'aria-label': '新建任务',
          onSubmit: e => { e.preventDefault(); void form.handleSubmit(); }
        },
          h('textarea', {
            ref: promptInputRef, className: 'asub-home-input', name: 'prompt', rows: 3, value: prompt, 'aria-label': '任务内容',
            placeholder: '描述任务，例如：只读检查登录流程，列出可能的漏洞',
            onChange: e => form.editPrompt(e.target.value),
            onKeyDown: e => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.isComposing && !e.nativeEvent?.isComposing && e.keyCode !== 229 && !e.repeat) {
                e.preventDefault();
                void form.handleSubmit();
              }
            }
          }),
          h('div', { className: 'asub-home-bar' },
            h(ModelPicker, { form }),
            picker({
              testId: 'agysub-home-host', ariaLabel: '归属平台', icon: lineIcon(h, 'layers', 15), width: 300,
              label: `归属 ${HOST_SHORT[hostKind] || hostKind}`
            }, close => h('div', { role: 'menu', 'aria-label': '归属平台' }, ...HOST_CHOICES.map(c => row({
              key: c.key, active: c.key === hostKind, title: HOST_SHORT[c.key], note: HOST_NOTE[c.key],
              onClick: () => { form.chooseHost(c.key); close(); }
            })))),
            h('span', { className: 'asub-home-hint', 'aria-hidden': true }, pending ? '派发中…' : '⌘↵'),
            h('button', { type: 'submit', className: 'asub-home-send', disabled: !ready, title: '派发（⌘↵）', 'aria-label': pending ? '派发中' : '派发' },
              lineIcon(h, 'send', 17)))),
        h('div', { className: 'asub-home-context' },
          picker({
            testId: 'agysub-home-cwd', ariaLabel: '工作目录', title: cwd || undefined, icon: lineIcon(h, 'folder', 15), width: 340,
            label: cwd ? folderName(cwd) : '选择工作目录'
          }, close => h(R.Fragment, null,
            recentWorkspaces.length > 0 && h('div', { role: 'menu', 'aria-label': '最近的目录' }, ...recentWorkspaces.map(w => row({
              key: w.path, active: w.path === cwd.trim(), title: w.label, note: tildePath(w.path),
              onClick: () => { form.chooseCwd(w.path); close(); }
            }))),
            pickDirectory && row({ key: 'pick', title: picking ? '选择中…' : '选择文件夹…', icon: lineIcon(h, 'plus', 15), disabled: picking,
              onClick: () => { close(); void form.handlePickDirectory(); } }),
            h('input', {
              ref: form.cwdInputRef, className: 'asub-pick-input', value: cwd, placeholder: '或输入完整路径，/Users/…', 'aria-label': '工作目录路径',
              onChange: e => form.chooseCwd(e.target.value),
              onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); close(); } }
            }))),
          picker({
            testId: 'agysub-home-permission', ariaLabel: '权限', icon: lineIcon(h, 'shield', 15), width: 300,
            tone: effectivePermission === 'full-access' ? 'warn' : '', label: PERMISSION_LABELS[effectivePermission] || effectivePermission
          }, close => h(R.Fragment, null,
            h('div', { role: 'menu', 'aria-label': '权限' }, ...profile.options.map(key => row({
              key, active: key === effectivePermission, title: PERMISSION_LABELS[key] || key, note: PERMISSION_DESCRIPTIONS[key],
              tone: key === 'full-access' ? 'warn' : '', onClick: () => { form.choosePermission(key); close(); }
            }))),
            h('p', { className: 'asub-pick-status' }, form.permissionNote))),
          h('button', {
            type: 'button', className: 'asub-pick-btn', 'aria-pressed': worktree, title: WORKTREE_DESCRIPTION, 'data-testid': 'agysub-home-worktree',
            onClick: () => form.toggleWorktree(!worktree)
          }, lineIcon(h, 'branch', 15), h('span', { className: 'asub-pick-label' }, '独立 Worktree')),
          form.showWebSearch && h('button', {
            type: 'button', className: 'asub-pick-btn', 'aria-pressed': form.allowWebSearch, title: '允许联网检索',
            onClick: () => form.toggleWebSearch(!form.allowWebSearch)
          }, lineIcon(h, 'globe', 15), h('span', { className: 'asub-pick-label' }, '联网')),
          form.showLinkConv && h('button', {
            type: 'button', className: 'asub-pick-btn', 'aria-pressed': form.linkConversation, title: '完成后可以通知当前对话',
            onClick: () => form.toggleLinkConversation(!form.linkConversation)
          }, h('span', { className: 'asub-pick-label' }, '关联到当前对话'))),
        (traffic.tone !== 'ok' && !effectiveLoadingConfig) && h('p', { className: 'asub-home-note', 'data-tone': traffic.tone, role: 'status' },
          `${shortBackend(backend)} ${traffic.label}${traffic.detail ? ` · ${traffic.detail}` : ''}`,
          form.canClearBackendCooldown && h('button', {
            type: 'button', disabled: form.clearingCooldown, onClick: () => { void form.handleClearBackendCooldown(); }
          }, form.clearingCooldown ? '解除中…' : '已切号，解除冷却')),
        form.matchedReceipt && h('p', { className: 'asub-home-note', role: 'status' }, '与上次未确认的请求相同，派发会复用同一请求，不会重复创建。'),
        error && h('p', { className: 'asub-home-note', 'data-tone': 'err', role: 'alert' }, error),
        firstRun && h('p', { className: 'asub-home-note' }, '第一次用？', h('button', { type: 'button', 'data-testid': 'agysub-ws-trial-run', onClick: firstRun }, '试跑一次（只读）')),
        attention.length > 0 && h('section', { className: 'asub-home-list', 'aria-label': '需要你处理' },
          h('h2', null, '需要你处理'),
          ...attention.slice(0, 4).map(item => h('button', { key: item.id, type: 'button', onClick: () => onOpenSession?.(item.id) },
            mark(item.backend), h('span', { className: 'asub-home-list-title' }, item.title),
            item.status && h('span', { className: 'asub-home-list-status', 'data-tone': item.tone || undefined }, item.status),
            h('span', { className: 'asub-home-list-time' }, item.time))))
      )
    );
  };
}
