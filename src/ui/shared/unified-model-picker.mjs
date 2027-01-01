import { t } from '../../i18n/ui.mjs';
import { fitMenu } from './fit-menu.mjs';
import { effortOptionLabel } from '../../shared/model-catalog.mjs';
import { backendChoices, backendProfile, modelOptionLabel, modelOptionsForBackend, isPlainEscape } from '../web/dispatch-form.mjs';
import { describeBackendTrafficLight } from './attention-inbox.mjs';
import { lineIcon } from './line-icon.mjs';
import { BACKEND_LABEL } from './status-meta.mjs';

const CUSTOM_MODEL = '__custom__';
export const shortBackend = key => key === 'agy' ? 'AGY' : BACKEND_LABEL[key] || key || '';
// The menu has room for one word: "超高 (xhigh)" → "超高".
const effortShort = key => {
  const text = effortOptionLabel(key).replace(/\s*[（(].*$/, '');
  if (text === key) return key[0].toUpperCase() + key.slice(1);
  return t.group('effort', text);
};

export function createUnifiedModelPicker({ UI, Widgets }) {
  const { R, h } = UI;
  const mark = (backend, size = 14) => Widgets?.BackendMark
    ? h(Widgets.BackendMark, { backend, size })
    : h('span', { className: 'asub-backend-dot', 'data-backend': backend, 'aria-hidden': true });

  /** A pill that opens a menu. The menu opens downward and scrolls if it has to; it only flips up when there is little room below. */
  function Picker({ onClose, triggerRef, workspace, disabled, label, ariaLabel, title, icon, tone, width = 260, testId, content }) {
    const [open, setOpen] = R.useState(false);
    R.useEffect(() => { if (disabled && open) setOpen(false); }, [disabled, open]);
    const wrap = R.useRef(null);
    const menu = R.useRef(null);
    const fallback = R.useRef(null);
    const trigger = triggerRef || fallback;
    R.useEffect(() => { if (!open) onClose?.(); }, [open]);
    const close = (focus = true) => { setOpen(false); if (focus) trigger.current?.focus?.({ preventScroll: true }); };
    (R.useLayoutEffect || R.useEffect)(() => {
      if (!open) return undefined;
      const doc = globalThis.document;
      const box = menu.current;
      const stopFit = fitMenu(box, trigger.current, workspace);
      (box?.querySelector?.('[aria-checked="true"]') || box?.querySelector?.('button,input'))?.focus?.({ preventScroll: true });
      const outside = e => { if (!wrap.current?.contains?.(e.target)) setOpen(false); };
      const escape = e => {
        if (!isPlainEscape(e)) return;
        e.preventDefault();
        e.stopPropagation();
        close();
      };
      doc?.addEventListener?.('keydown', escape);
      doc?.addEventListener?.('pointerdown', outside, true);
      doc?.addEventListener?.('click', outside, true);
      return () => {
        stopFit();
        doc?.removeEventListener?.('keydown', escape);
        doc?.removeEventListener?.('pointerdown', outside, true);
        doc?.removeEventListener?.('click', outside, true);
      };
    }, [open, workspace]);
    function onKeyDown(e) {
      if (!open) return;
      if (!['ArrowDown', 'ArrowUp'].includes(e.key) || e.target?.tagName === 'INPUT') return;
      const items = [...(menu.current?.querySelectorAll?.('.asub-pick-row:not(:disabled)') || [])];
      if (!items.length) return;
      e.preventDefault();
      const at = items.indexOf(globalThis.document?.activeElement);
      items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus?.();
    }
    return h('span', { className: 'asub-pick', ref: wrap, onKeyDown },
      h('button', {
        ref: trigger, disabled, type: 'button', className: 'asub-pick-btn no-focus-ring', 'data-testid': testId, 'data-tone': tone || undefined,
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

  function UnifiedModelPicker({ form, workspace = false }) {
    const { backend, choices, profile, traffic, modelSelect, isCustomModel, customModel, modelOptions, defaultModelText,
      effortOptions, effectiveEffort } = form;
    const known = modelOptions.some(m => m.id === profile.model);
    const selectedOption = modelOptions.find(m => m.id === modelSelect);
    const chosen = isCustomModel ? customModel.trim() || t('自定义模型')
      : (selectedOption ? modelOptionLabel(backend, selectedOption.id, selectedOption.label) : defaultModelText);
    const backendPrefix = shortBackend(backend);
    const displayChosen = !isCustomModel && (selectedOption || (!modelSelect && known))
      && backendPrefix && chosen.toLowerCase().startsWith(backendPrefix.toLowerCase() + ' ')
      ? chosen.slice(backendPrefix.length + 1).trim()
      : chosen;
    const isActive = id => !isCustomModel && (modelSelect ? modelSelect === id : profile.model === id);
    return picker({
      workspace, disabled: form.disabled, testId: workspace ? 'agysub-workspace-model' : 'agysub-home-model', width: 320, ariaLabel: t('后端、模型和推理强度'), icon: mark(backend),
      label: workspace ? h(R.Fragment, null,
        h('span', { className: 'asub-picker-backend' }, backendPrefix, ' · '),
        displayChosen, effectiveEffort && ' · ' + effortShort(effectiveEffort)) : [backendPrefix || t('选择后端'), displayChosen, effectiveEffort && effortShort(effectiveEffort)].filter(Boolean).join(' · ')
    }, close => h(R.Fragment, null,
      segmented(t('后端'), choices.map(c => ({
        key: c.key, label: shortBackend(c.key), icon: mark(c.key, 13), disabled: form.lockBackend || !c.enabled,
        title: c.enabled ? c.label : t`${c.label}（已停用，可在设置里启用）`
      })), backend, key => form.chooseBackend(key)),
      (traffic.tone !== 'ok' || traffic.detail) && h('p', { className: 'asub-pick-status', 'data-tone': traffic.tone },
        traffic.label, traffic.detail && ` · ${traffic.detail}`),
      profile.modelOverride
        ? h('div', { className: 'asub-pick-list', role: 'menu', 'aria-label': t('模型') },
            !known && row({ key: 'default', active: !modelSelect, title: defaultModelText, note: t('设置里的默认模型'), onClick: () => { form.chooseModel(''); close(); } }),
            ...modelOptions.map(m => row({
              key: m.id, active: isActive(m.id), title: modelOptionLabel(backend, m.id, m.label), note: m.id === profile.model ? t('默认') : '',
              onClick: () => { form.chooseModel(m.id === profile.model ? '' : m.id); close(); }
            })),
            row({ key: CUSTOM_MODEL, active: isCustomModel, title: t('自定义模型 ID…'), onClick: () => form.chooseModel(CUSTOM_MODEL) }))
        : h('p', { className: 'asub-pick-status' }, t('设置里锁定了默认模型。')),
      profile.modelOverride && isCustomModel && h('input', {
        className: 'asub-pick-input', value: customModel, placeholder: t('输入模型 ID'), 'aria-label': t('自定义模型 ID'),
        onChange: e => form.editCustomModel(e.target.value),
        onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); close(); } }
      }),
      profile.modelOverride && effortOptions.length > 0 && h('div', { className: 'asub-pick-foot' },
        h('span', null, t('推理强度')),
        segmented(t('推理强度'), [{ key: '', label: t('默认') }, ...effortOptions.map(key => ({ key, label: effortShort(key) }))],
          effectiveEffort, form.chooseEffort))
    ));
  }

  return { UnifiedModelPicker, picker, row, mark };
}

// Keep the selection in the workspace, so changing sessions never submits or loses a choice.
export function workspaceRoute(state, session, selection, update, canResume, permission, disabled, cleanRetry = false) {
  const { settings, modelCatalog, status, probes } = state;
  const backend = selection?.backend || session.backend;
  const profile = backendProfile(settings, backend);
  const modelOptions = modelOptionsForBackend(modelCatalog, backend);
  const base = session.model ?? session.startFingerprint?.model ?? profile.model ?? '';
  const model = selection?.model ?? base;
  const entry = modelOptions.find(item => item.id === model);
  const effortOptions = entry?.efforts || [];
  const previous = session.effort ?? session.startFingerprint?.effort ?? '';
  const requested = selection?.effort ?? previous;
  const effort = !entry || effortOptions.includes(requested) ? requested : '';
  const cross = backend !== session.backend;
  const changed = Boolean(cross || model !== base || (selection && effort !== previous));
  const fresh = !canResume || cross || (changed && !['codex', 'claude'].includes(backend));
  const isolated = session.worktreePath || session.worktree || session.startFingerprint?.worktree;
  const adapted = fresh && (isolated || !profile.options.includes(permission)) ? 'read-only' : permission;
  const chosenPermission = profile.options.includes(selection?.permission) ? selection.permission : adapted;
  const patch = fields => update({ ...selection, backend, model, effort, ...fields });
  const form = {
    backend, profile, modelOptions, choices: backendChoices(settings), disabled,
    traffic: describeBackendTrafficLight({ backend, model, profile: settings?.platforms?.[backend] || {}, status, probes }),
    modelSelect: model, customModel: model, isCustomModel: Boolean(selection?.custom || (model && !entry)),
    defaultModelText: profile.model || t('默认模型'), effectiveEffort: effort, effortOptions,
    chooseBackend(key) {
      if (key === backend) return;
      if (key === session.backend) return update(null);
      const cfg = settings?.platforms?.[key];
      update({ backend: key, model: cfg?.defaultModel || '', effort: cfg?.defaultEffort || '' });
    },
    chooseModel(id) {
      if (id === CUSTOM_MODEL) return patch({ model: '', custom: true, effort: '' });
      const next = id || profile.model;
      const options = modelOptions.find(item => item.id === next)?.efforts || [];
      patch({ model: next, custom: false, effort: options.includes(effort) ? effort : '' });
    },
    editCustomModel(value) { patch({ model: value, custom: true, effort: '' }); },
    chooseEffort(value) { patch({ effort: value }); }
  };
  const baseLabel = entry ? modelOptionLabel(backend, entry.id, entry.label) : (model || t('默认模型'));
  const label = effort ? t`${baseLabel}（${effortShort(effort)}）` : baseLabel;
  const hint = cleanRetry ? t('重新发起（不附带摘要）') : cross ? t`发送时将携上下文切换至 ${shortBackend(backend)} · ${label}`
    : !canResume ? t('发送时将带摘要新开会话')
    : !changed ? '' : fresh ? t`发送时将携上下文新开会话使用 ${label}` : t`下轮将改用 ${label}`;
  return { form, fresh, cleanRetry, cross, changed, hint, selection, invalid: selection?.custom && !model.trim(),
    reset: () => update(null), choosePermission: permission => patch({ permission }),
    permission: chosenPermission, adapted: adapted !== permission && !selection?.permission,
    params: { model: model.trim(), effort } };
}
