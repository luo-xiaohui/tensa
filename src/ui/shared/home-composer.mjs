import { createUnifiedModelPicker, shortBackend } from './unified-model-picker.mjs';
import { renderQuotaStrip } from '../native/components/quota-strip.mjs';
import { lineIcon } from './line-icon.mjs';
import { createNewRunForm, dirtyChoice, verifyPanel, verifyToggle, formatRunStartError } from './new-run-dialog.mjs';
import {
  HOST_CHOICES,
  PERMISSION_DESCRIPTIONS,
  PERMISSION_LABELS,
  WORKTREE_DESCRIPTION,
  isPlainEscape,
  trapTab
} from '../web/dispatch-form.mjs';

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
  // Text typed here survives opening a session and coming back, isolated per conversation key.
  const savedByKey = new Map();
  const revisions = new Map();
  const draftBucket = key => (key ? String(key) : '__default__');
  const { UnifiedModelPicker, picker, row, mark } = createUnifiedModelPicker({ UI, Widgets });

  function HomeComposerInner({ draftKey = '', focusSignal = 0, attention = [], onOpenSession, firstRun, onOpenHealth, ...props }) {
    const { store, pickDirectory } = props;
    const bucket = draftBucket(draftKey);
    const prevBucketRef = R.useRef(bucket);
    const [initial] = R.useState(() => savedByKey.get(bucket) || null);
    const form = useNewRunForm({
      ...props, draft: initial, autoFocus: false, templateMenu: true,
      // Acceptance can arrive after unmount. Only navigation needs a live form.
      captureDraftCleanup: () => {
        const targetKey = draftBucket(draftKey);
        const submitted = revisions.get(targetKey) || 0;
        return () => {
          if ((revisions.get(targetKey) || 0) === submitted) savedByKey.delete(targetKey);
        };
      },
      onSubmitted: (result, payload) => {
        if (props.isHomeCurrent && !props.isHomeCurrent()) return;
        form.editPrompt('');
        props.onSubmitted?.(result, payload);
      }
    });
    const { prompt, cwd, backend, hostKind, effectivePermission, worktree, traffic, pending, picking, error, profile,
      promptInputRef, touchedRef, recentWorkspaces, firstRecentPath, effectiveLoadingConfig, templatesEnabled,
      activeTemplate, verifyText, verifyError, worktreeBase, needsWorktreeBaseChoice, setTemplates } = form;
    const touched = touchedRef.current;

    const templates = form.templates || [];
    const templateTrigger = R.useRef(null);
    const deleteFocus = R.useRef(null);
    const deleteOrigin = R.useRef(null);
    const [confirmDeleteId, setConfirmDeleteId] = R.useState('');
    const [deletingId, setDeletingId] = R.useState('');
    const [saveModalOpen, setSaveModalOpen] = R.useState(false);
    const [saveName, setSaveName] = R.useState('');
    const [saveWhen, setSaveWhen] = R.useState('');
    const [saveInstructions, setSaveInstructions] = R.useState('');
    const [savingTemplate, setSavingTemplate] = R.useState(false);
    const [saveError, setSaveError] = R.useState('');
    const saveModalRef = R.useRef(null);

    R.useEffect(() => {
      if (!saveModalOpen) return;
      saveModalRef.current?.querySelector?.('[name="templateName"]')?.focus?.();
      return () => templateTrigger.current?.focus?.({ preventScroll: true });
    }, [saveModalOpen]);

    R.useLayoutEffect(() => {
      deleteFocus.current?.focus?.({ preventScroll: true });
      deleteOrigin.current = confirmDeleteId;
    }, [confirmDeleteId]);

    async function handleConfirmDelete(tpl) {
      if (deletingId || typeof store?.request !== 'function') return;
      setDeletingId(tpl.id);
      form.setError('');
      try {
        await store.request('templates.remove', { id: tpl.id });
        setTemplates(prev => prev?.filter(item => item.id !== tpl.id));
        setConfirmDeleteId('');
      } catch (err) {
        form.setError(formatRunStartError(err));
      } finally {
        setDeletingId('');
      }
    }

    async function handleSaveTemplate(e) {
      e?.preventDefault?.();
      if (savingTemplate || typeof store?.request !== 'function') return;
      const name = saveName.trim();
      if (!name) {
        setSaveError('请填写模板名称。');
        return;
      }
      if (name.length > 60) {
        setSaveError('模板名称最多 60 个字。');
        return;
      }
      setSavingTemplate(true);
      setSaveError('');
      try {
        const res = await store.request('templates.save', {
          name,
          whenToUse: saveWhen.trim(),
          instructions: saveInstructions,
          backend,
          model: form.effectiveModel || '',
          effort: form.effectiveEffort || '',
          permission: effectivePermission,
          worktree: Boolean(worktree)
        });
        setTemplates(prev => [res.template, ...(prev || [])]);
        setSaveModalOpen(false);
        setSaveName('');
        setSaveWhen('');
        setSaveInstructions('');
      } catch (err) {
        setSaveError(formatRunStartError(err));
      } finally {
        setSavingTemplate(false);
      }
    }

    R.useLayoutEffect(() => {
      if (prevBucketRef.current !== bucket) {
        // Adopting an initial empty-to-bound draft moves it out of the default bucket.
        savedByKey.delete(prevBucketRef.current);
        prevBucketRef.current = bucket;
      }
      revisions.set(bucket, (revisions.get(bucket) || 0) + 1);
      savedByKey.set(bucket, {
        prompt, hostKind, linkConversation: form.linkConversation, allowWebSearch: form.allowWebSearch,
        ...(touched.permission ? { permission: effectivePermission } : {}),
        ...(touched.cwd ? { cwd } : {}), ...(touched.backend ? { backend } : {}),
        ...(touched.model && form.effectiveModel ? { model: form.effectiveModel } : {}),
        ...(touched.effort ? { effort: form.effectiveEffort } : {}),
        ...(worktree ? { worktree } : {}),
        ...(worktreeBase ? { worktreeBase } : {}),
        ...(verifyText ? { verifyText } : {}),
        ...(activeTemplate ? { activeTemplate } : {})
      });
    }, [bucket, prompt, cwd, backend, form.effectiveModel, form.effectiveEffort, worktree, worktreeBase, verifyText, activeTemplate, hostKind, effectivePermission, form.linkConversation, form.allowWebSearch]);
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

    const builtinTemplates = templates.filter(t => t.builtin);
    const userTemplates = templates.filter(t => !t.builtin);
    const ready = Boolean(prompt.trim() && cwd.trim()) && !pending && !picking && !effectiveLoadingConfig
      && !form.templateBusy && profile.enabled && props.canSubmit !== false && !verifyError && !needsWorktreeBaseChoice;

    function renderTemplateItem(tpl, close) {
      const isConfirming = confirmDeleteId === tpl.id;
      const isActive = activeTemplate?.id === tpl.id;
      return h('div', { key: tpl.id, className: 'asub-tpl-item' },
        h('button', {
          type: 'button',
          className: 'asub-pick-row asub-tpl-main',
          role: 'menuitemradio',
          'aria-checked': isActive ? 'true' : 'false',
          'aria-label': tpl.name,
          'data-testid': `agysub-template-item-${tpl.id}`,
          disabled: form.resolving || pending || Boolean(deletingId),
          onClick: () => { void form.selectTemplate(tpl, close); }
        },
          h('span', { className: 'asub-pick-copy' },
            h('span', { className: 'asub-pick-title' }, tpl.name),
            tpl.whenToUse && h('small', null, tpl.whenToUse)
          ),
          isActive && lineIcon(h, 'check', 15)
        ),
        !tpl.builtin && (!props.embedded || store.supportsMethod?.('templates.remove')) && !isConfirming && h('button', {
          type: 'button',
          className: 'asub-tpl-del',
          ref: el => { if (deleteOrigin.current === tpl.id) el?.focus?.({ preventScroll: true }); },
          'aria-label': `删除模板 ${tpl.name}`,
          'data-testid': `agysub-template-delete-${tpl.id}`,
          title: '删除模板',
          disabled: Boolean(deletingId) || form.resolving || pending,
          onClick: e => {
            e?.stopPropagation?.();
            form.setError('');
            setConfirmDeleteId(tpl.id);
          }
        }, lineIcon(h, 'trash', 14)),
        !tpl.builtin && isConfirming && h('div', { className: 'asub-tpl-confirm', role: 'group', 'aria-label': '确认删除模板' },
          h('button', {
            type: 'button',
            className: 'asub-tpl-confirm-btn',
            'aria-label': `确认删除模板 ${tpl.name}`,
            'data-testid': `agysub-template-delete-confirm-${tpl.id}`,
            disabled: Boolean(deletingId) || form.resolving || pending,
            onClick: e => {
              e?.stopPropagation?.();
              void handleConfirmDelete(tpl);
            }
          }, deletingId === tpl.id ? '删除中…' : '确认删除'),
          h('button', {
            type: 'button',
            className: 'asub-tpl-cancel-btn', ref: deleteFocus,
            'aria-label': '取消删除',
            onClick: e => {
              e?.stopPropagation?.();
              setConfirmDeleteId('');
            }
          }, '取消')
        )
      );
    }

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
            templatesEnabled && picker({
              testId: 'agysub-home-template', triggerRef: templateTrigger, onClose: () => setConfirmDeleteId(''),
              ariaLabel: activeTemplate ? `模板：${activeTemplate.name}` : '模板',
              icon: lineIcon(h, 'bookmark', 15),
              width: 320,
              label: activeTemplate ? `模板：${activeTemplate.name}` : '模板'
            }, close => h('div', {
              className: 'asub-tpl-menu',
              onKeyDown: e => {
                if (confirmDeleteId && isPlainEscape(e)) {
                  e.preventDefault();
                  e.stopPropagation();
                  setConfirmDeleteId('');
                }
              }
            },
              h('div', { className: 'asub-tpl-list', role: 'menu', 'aria-label': '模板列表' },
                builtinTemplates.length > 0 && h('div', { className: 'asub-tpl-section' },
                  h('span', { className: 'asub-tpl-section-title' }, '内置'),
                  ...builtinTemplates.map(tpl => renderTemplateItem(tpl, close))
                ),
                h('div', { className: 'asub-tpl-section' },
                  h('span', { className: 'asub-tpl-section-title' }, '我的模板'),
                  form.templates === false ? h('button', { type: 'button', className: 'asub-pick-row', onClick: form.retryTemplates }, '重新加载模板')
                  : userTemplates.length > 0
                    ? userTemplates.map(tpl => renderTemplateItem(tpl, close))
                    : h('p', { className: 'asub-pick-status' }, !form.templates ? '正在加载模板…' : '还没有自定义模板。')
                ),
                h('button', {
                  type: 'button',
                  className: 'asub-pick-row',
                  role: 'menuitemradio',
                  'aria-checked': !activeTemplate ? 'true' : 'false',
                  'aria-label': '不用模板',
                  'data-testid': 'agysub-template-clear',
                  onClick: () => {
                    form.clearTemplate();
                    setConfirmDeleteId('');
                    close();
                  }
                },
                  h('span', { className: 'asub-pick-copy' }, h('span', { className: 'asub-pick-title' }, '不用模板')),
                  !activeTemplate && lineIcon(h, 'check', 15)
                )
              ),
              (!props.embedded || store.supportsMethod?.('templates.save')) && h('div', { className: 'asub-pick-foot' },
                h('button', {
                  type: 'button',
                  className: 'asub-pick-row',
                  'aria-label': '把当前设置存为模板',
                  'data-testid': 'agysub-template-save-open', disabled: form.resolving || !form.templates,
                  onClick: () => {
                    setConfirmDeleteId('');
                    form.setError('');
                    setSaveError('');
                    close(false);
                    setSaveModalOpen(true);
                  }
                },
                  lineIcon(h, 'plus', 15),
                  h('span', { className: 'asub-pick-copy' }, h('span', { className: 'asub-pick-title' }, '把当前设置存为模板…'))
                )
              )
            )),
            h(UnifiedModelPicker, { form }),
            props.embedded ? h('span', {className:'asub-home-hint'}, '归属 ' + (HOST_SHORT[hostKind] || '本宿主')) : picker({
              testId: 'agysub-home-host', disabled: form.lockHost, ariaLabel: '归属平台', icon: lineIcon(h, 'layers', 15), width: 300,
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
            disabled: form.lockedPermSupported,
            tone: effectivePermission === 'full-access' ? 'warn' : '', label: PERMISSION_LABELS[effectivePermission] || effectivePermission
          }, close => h(R.Fragment, null,
            h('div', { role: 'menu', 'aria-label': '权限' }, ...profile.options.map(key => row({
              key, active: key === effectivePermission, title: PERMISSION_LABELS[key] || key, note: PERMISSION_DESCRIPTIONS[key],
              tone: key === 'full-access' ? 'warn' : '', onClick: () => { form.choosePermission(key); close(); }
            }))),
            h('p', { className: 'asub-pick-status' }, form.permissionNote))),
          h('button', {
            type: 'button', className: 'asub-pick-btn', 'aria-pressed': worktree, title: WORKTREE_DESCRIPTION, 'data-testid': 'agysub-home-worktree',
            'aria-label': '独立 Worktree', disabled: !form.canWorktree,
            onClick: () => form.toggleWorktree(!worktree)
          }, lineIcon(h, 'branch', 15), h('span', { className: 'asub-pick-label' }, '独立 Worktree')),
          verifyToggle(h, form, lineIcon(h, 'terminal', 15)),
          form.showWebSearch && h('button', {
            type: 'button', className: 'asub-pick-btn', 'aria-pressed': form.allowWebSearch, title: '允许联网检索', 'aria-label': '联网',
            onClick: () => form.toggleWebSearch(!form.allowWebSearch)
          }, lineIcon(h, 'globe', 15), h('span', { className: 'asub-pick-label' }, '联网')),
          form.showLinkConv && h('button', {
            type: 'button', className: 'asub-pick-btn', 'aria-pressed': form.linkConversation, title: '完成后可以通知当前对话', 'aria-label': '关联到当前对话',
            onClick: () => form.toggleLinkConversation(!form.linkConversation)
          }, h('span', { className: 'asub-pick-label' }, '关联到当前对话'))),
        form.lockHost && h('p', {
          className: 'asub-home-note',
          role: 'status',
          'data-testid': 'agysub-template-lock-note'
        }, '跨家审查已锁定只读权限并隔离记忆。', !form.lockBackend && '没有主代理，按默认后端选，可切换后端。'),
        dirtyChoice(h, form),
        verifyPanel(h, form),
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
            h('span', { className: 'asub-home-list-time' }, item.time), item.mark))),
        !props.embedded && renderQuotaStrip(h, { backendHealth: store.state.status?.backendHealth, displayMode: store.state.settings?.global?.quotaDisplayMode, onOpen: onOpenHealth })
      ),
      saveModalOpen && h('div', {
        className: 'shade asub-dialog-shade asub-tpl-modal-shade',
        onClick: e => { if (e.target === e.currentTarget && !savingTemplate) setSaveModalOpen(false); }
      },
        h('form', {
          ref: saveModalRef,
          className: 'asub-dialog-card asub-tpl-modal',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': '把当前设置存为模板',
          'data-testid': 'agysub-save-template-modal',
          noValidate: true,
          onKeyDown: e => {
            if (trapTab(e, saveModalRef.current)) return;
            if (isPlainEscape(e) && !savingTemplate) {
              e.preventDefault();
              e.stopPropagation();
              setSaveModalOpen(false);
            }
          },
          onSubmit: handleSaveTemplate
        },
          h('header', { className: 'asub-dialog-head' },
            h('h2', null, '把当前设置存为模板'),
            h('button', {
              type: 'button',
              className: 'asub-dialog-close',
              'aria-label': '关闭',
              disabled: savingTemplate,
              onClick: () => setSaveModalOpen(false)
            }, '×')
          ),
          h('label', { className: 'asub-form-field' },
            h('span', { className: 'asub-form-label' }, '名称'),
            h('input', {
              name: 'templateName',
              required: true,
              maxLength: 60,
              value: saveName,
              placeholder: '例如：上线前安全巡检（最多 60 字）',
              onChange: e => setSaveName(e.target.value)
            })
          ),
          h('label', { className: 'asub-form-field' },
            h('span', { className: 'asub-form-label' }, '什么时候用'),
            h('input', {
              name: 'whenToUse',
              maxLength: 200,
              value: saveWhen,
              placeholder: '简短说明适用场景（可选，最多 200 字）',
              onChange: e => setSaveWhen(e.target.value)
            })
          ),
          h('label', { className: 'asub-form-field' },
            h('span', { className: 'asub-form-label' }, '附加要求'),
            h('textarea', {
              name: 'instructions',
              rows: 4,
              maxLength: 4000,
              value: saveInstructions,
              placeholder: '派发时会自动加在任务内容前面（可选，最多 4000 字）',
              onChange: e => setSaveInstructions(e.target.value)
            })
          ),
          saveError && h('p', { className: 'err', role: 'alert' }, saveError),
          h('footer', { className: 'asub-dialog-foot' },
            h('button', {
              type: 'button',
              'aria-label': '取消',
              disabled: savingTemplate,
              onClick: () => setSaveModalOpen(false)
            }, '取消'),
            h('button', {
              type: 'submit',
              className: 'primary',
              'aria-label': '保存模板',
              disabled: savingTemplate
            }, savingTemplate ? '保存中…' : '保存模板')
          )
        )
      )
    );
  }

  return function HomeComposer({ draftKey = '', ...props }) {
    const prevRef = R.useRef(draftKey);
    const seenConvRef = R.useRef(Boolean(draftKey));
    const epochRef = R.useRef(0);
    if (draftKey !== prevRef.current) {
      const prev = prevRef.current;
      prevRef.current = draftKey;
      // Only a real conversation switch (or leaving one) remounts; the first empty->bound transition adopts the draft.
      if (prev || seenConvRef.current) epochRef.current++;
      if (draftKey) seenConvRef.current = true;
    }
    return h(HomeComposerInner, { key: epochRef.current, draftKey, ...props });
  };
}
