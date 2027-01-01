import { t } from '../../../i18n/ui.mjs';
import { isPlainEscape, PERMISSION_LABELS, trapTab } from '../../web/dispatch-form.mjs';
import { BACKEND_LABEL } from '../shared.mjs';

// Keep focus on the same card through loading, editing and submission.
const focusCard = node => { node?.focus?.({ preventScroll: true }); };

export function renderHandoffDialog({ h, R }, {
  mode, turn, permission, loading, busy, disabled, controls, warning, notes = [], error,
  text, edit, cancel, submit, dialog
}) {
  const panelId = mode === 'context' ? 'agysub-context-handoff-panel'
    : mode === 'quota' ? 'agysub-quota-handoff-panel' : 'agysub-workspace-handoff';
  const prefix = panelId.replace(/-panel$/, '');
  const title = mode === 'quota' ? t('带摘要另开')
    : mode === 'context' || !turn ? t('带摘要开新会话') : t`第 ${turn} 轮交接`;
  const close = () => { if (!busy) cancel(); };
  const blocked = busy || disabled || !text?.trim();
  return h('div', {
    className: 'asub-dialog-shade asub-handoff-shade',
    onClick: e => { if (e.target === e.currentTarget) close(); }
  }, h('section', {
    className: 'asub-dialog-card asub-handoff-dialog',
    role: 'dialog', 'aria-modal': 'true', 'aria-label': title,
    'data-testid': panelId,
    ref: focusCard, tabIndex: -1,
    onKeyDown: e => {
      if (trapTab(e, e.currentTarget)) return;
      if (isPlainEscape(e)) {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    }
  },
    h('header', { className: 'asub-dialog-head' },
      h('h2', null, title),
      !loading && h('span', { className: 'asub-handoff-permission' }, PERMISSION_LABELS[permission] || t('默认权限')),
      h('button', { type: 'button', className: 'asub-dialog-close', 'aria-label': t('关闭'), disabled: busy, onClick: close }, '×')
    ),
    h('div', { className: 'asub-handoff-body' },
      loading ? h('div', { role: 'status' }, loading) : h(R.Fragment, null,
        controls,
        warning && h('div', { className: 'asub-handoff-warning', role: 'status' }, warning),
        notes.length > 0 && h('details', { className: 'asub-handoff-notes' },
          h('summary', null, t`交接前注意（${notes.length} 项）`),
          h('ul', null, ...notes.map((note, i) => h('li', { key: i }, note)))),
        h('textarea', {
          'data-testid': prefix + '-input', 'aria-label': t('交接草稿'), rows: 8,
          value: text, disabled: busy, onChange: e => edit(e.target.value)
        }),
        error
      )
    ),
    !loading && h('footer', { className: 'asub-dialog-foot' },
      dialog && h('button', { type: 'button', className: 'asub-handoff-more', 'data-testid': prefix + '-dialog',
        disabled: blocked, onClick: dialog }, t('更多配置')),
      h('button', { type: 'button', disabled: busy, onClick: close }, t('取消')),
      h('button', { type: 'button', className: 'primary', 'data-testid': prefix + '-submit',
        disabled: blocked, onClick: submit }, t('开始新会话'))
    )
  ));
}

// Older daemons support summary-only continuation on the original backend.
export function renderSummaryDialog(UI, handoff, { quota, busy, disabled, backend, permission, error }) {
  const { draft } = handoff;
  const notes = new Set((draft?.warnings || []).filter(note => typeof note === 'string' && note.trim())
    .map(note => note.replace(/worktree/gi, t.in('交接说明', '独立工作区'))));
  if (draft?.isolated) notes.add(t('将创建新的独立工作区，未合并的改动保留在原目录。'));
  return renderHandoffDialog(UI, {
    mode: quota ? 'quota' : 'context',
    loading: handoff.loading && t('正在生成交接草稿…'),
    permission, busy, disabled, error, text: draft?.text, notes: [...notes],
    controls: UI.h('div', { className: 'asub-form-subnote' }, t`目标后端 · ${BACKEND_LABEL[backend] || t('原后端')}`),
    edit: handoff.edit, cancel: handoff.cancel, dialog: handoff.dialog, submit: handoff.submit
  });
}
