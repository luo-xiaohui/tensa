import { createUnifiedModelPicker, shortBackend } from './unified-model-picker.mjs';
import { lineIcon } from './line-icon.mjs';
import { createNewRunForm } from './new-run-dialog.mjs';
import { HOST_CHOICES, PERMISSION_DESCRIPTIONS, PERMISSION_LABELS, WORKTREE_DESCRIPTION } from '../web/dispatch-form.mjs';

const HOST_SHORT = { workbench: '工作台', antigravity: 'Antigravity', claude: 'Claude', codex: 'Codex' };
const HOST_NOTE = {
  workbench: '只在 Tensa 里看得到',
  antigravity: '也会出现在 Antigravity 里',
  claude: '也会出现在 Claude 面板的「全部」里',
  codex: '也会出现在 Codex 面板的「全部」里'
};
const folderName = path => String(path || '').replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).at(-1) || path;
const tildePath = path => String(path || '').replace(/^\/Users\/[^/]+(?=\/|$)/, '~');

export function createHomeComposer({ UI, Widgets }) {
  const { R, h } = UI;
  const useNewRunForm = createNewRunForm({ React: R });
  // Text typed here survives opening a session and coming back.
  let saved = null;
  let revision = 0;
  const { UnifiedModelPicker, picker, row, mark } = createUnifiedModelPicker({ UI, Widgets });

  return function HomeComposer({ focusSignal = 0, attention = [], onOpenSession, firstRun, ...props }) {
    const { store, surface, returnConvId, pickDirectory } = props;
    const [initial] = R.useState(() => saved);
    const form = useNewRunForm({
      ...props, draft: initial, autoFocus: false,
      // Acceptance can arrive after unmount. Only navigation needs a live form.
      captureDraftCleanup: () => {
        const submitted = revision;
        return () => {
          if (revision === submitted) saved = null;
        };
      },
      onSubmitted: (result, payload) => {
        if (props.isHomeCurrent && !props.isHomeCurrent()) return;
        form.editPrompt('');
        props.onSubmitted?.(result, payload);
      }
    });
    const { prompt, cwd, backend, hostKind, effectivePermission, worktree, traffic, pending, picking, error, profile,
      promptInputRef, touchedRef, recentWorkspaces, firstRecentPath, effectiveLoadingConfig } = form;
    const touched = touchedRef.current;

    R.useLayoutEffect(() => {
      revision++;
      saved = {
        prompt, hostKind, linkConversation: form.linkConversation, allowWebSearch: form.allowWebSearch,
        ...(touched.permission ? { permission: effectivePermission } : {}),
        ...(touched.cwd ? { cwd } : {}), ...(touched.backend ? { backend } : {}),
        ...(touched.model && form.effectiveModel ? { model: form.effectiveModel } : {}),
        ...(touched.effort ? { effort: form.effectiveEffort } : {}), ...(worktree ? { worktree } : {})
      };
    }, [prompt, cwd, backend, form.effectiveModel, form.effectiveEffort, worktree, hostKind, effectivePermission, form.linkConversation, form.allowWebSearch]);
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
            h(UnifiedModelPicker, { form }),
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
