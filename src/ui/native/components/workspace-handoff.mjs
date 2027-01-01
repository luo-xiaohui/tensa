import { translatedFailureHint } from '../../shared/diagnostics-model.mjs';
import { getUiLocale, t } from '../../../i18n/ui.mjs';
import { renderHandoffDialog } from './handoff-dialog.mjs';
import { supportsWorktreeDerivation } from '../../../shared/handoff-contract.mjs';
import { backendChoices, backendProfile } from '../../web/dispatch-form.mjs';
import { resetCrossBackendHandoffParams } from './handoff-params.mjs';

function sourceWarning(pkg, running, status) {
  const codes = [...(pkg.reasonCodes || []), ...(pkg.continuation?.reasonCodes || [])];
  const states = [status, pkg.status, pkg.agentStatus, pkg.source?.status];
  if (states.includes('cancel_unconfirmed') || codes.includes('handoff-source-unconfirmed')) return t('原任务是否停止仍待确认，请先核实。');
  if (running || codes.includes('handoff-source-busy') || states.some(s => ['running', 'queued', 'starting', 'cancelling'].includes(s))) return t('原任务仍在运行，请等它结束后再继承改动。');
  return '';
}

export function inheritanceReason(pkg, targetBackend, running, status) {
  if (!supportsWorktreeDerivation(targetBackend)) return t('Gemini 桌面端只能带摘要继续。');
  const warning = sourceWarning(pkg, running, status);
  if (warning) return warning;
  const allowed = pkg.canInheritWorktree ?? pkg.continuation?.canInheritWorktree;
  if (allowed !== true || pkg.continuation?.canInheritWorktree === false) {
    return [pkg.errorCode, pkg.continuation?.errorCode, ...(pkg.reasonCodes || []), ...(pkg.continuation?.reasonCodes || [])]
      .map(code => translatedFailureHint(code, '', () =>
        code === 'handoff-worktree-unavailable' || code === 'handoff-worktree-unsupported'
          ? t`请选择「${t('仅带摘要继续')}」。` : '')).find(Boolean)
      || t('这一轮没有可安全继承的独立工作区。');
  }
  if (!/^[a-f0-9]{12,64}$/i.test(reviewedHash(pkg) || '')) return t('缺少改动记录，请重新打开交接面板。');
  return '';
}

export function reviewedHash(pkg) {
  return pkg.expectedSnapshotHash || pkg.continuation?.expectedSnapshotHash
    || pkg.continuation?.sourceSnapshotHash || pkg.sourceSnapshotHash
    || pkg.snapshotHash || pkg.snapshot?.expectedSnapshotHash || pkg.snapshot?.snapshotHash;
}

function changeCount(pkg) {
  const changes = { ...pkg, ...pkg.stats, ...pkg.changes };
  const count = changes.changedFileCount ?? changes.fileCount ?? changes.changeCount;
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

function verificationLabel(check) {
  return {
    planned: t('验证待执行'), passed: t('验证通过'), failed: t('验证未通过'), timed_out: t('验证超时'),
    running: t('验证进行中'), skipped: t('验证已跳过'), cancelled: t('验证已取消'), permission_denied: t('验证权限不足')
  }[check?.status] || '';
}

export function renderWorkspaceHandoff(UI, { draft, settings, running, status, busy, update, cancel, submit, dialog, error }) {
  const { h, R } = UI;
  if (!draft) return null;
  const { mode, turn } = draft;
  if (draft.loading) return renderHandoffDialog(UI, { mode, turn, busy, cancel, loading: t('正在读取交接信息…') });
  const { pkg, source, targetBackend, text } = draft;
  const reason = inheritanceReason(pkg, targetBackend, running, status);
  const inherit = !reason && Boolean(draft.inheritWorktree);
  const profile = backendProfile(settings, targetBackend);
  const locked = pkg.continuation?.canStartWritable === false || pkg.canStartWritable === false;
  const params = resetCrossBackendHandoffParams({ ...source, prompt: text, canStartWritable: !locked }, targetBackend, profile, inherit);
  const count = changeCount(pkg);
  const overview = [count && t`${count} 个文件改动`, verificationLabel(pkg.verification)].filter(Boolean).join(' · ');
  const sourceRisk = sourceWarning(pkg, running, status);
  const staged = pkg.hasStagedChanges || pkg.snapshot?.hasStagedChanges || pkg.snapshot?.hasUniqueStagedChanges;
  const unmerged = count || staged || pkg.changes?.cumulativeChanges?.length;
  const warning = [sourceRisk, source.isolated && unmerged && !inherit && t('仅带摘要时，新会话看不到原独立工作区中未合并的改动。')]
    .filter(Boolean).join(getUiLocale().language === 'zh' ? '' : ' ');
  const warnings = new Set();
  if (pkg.verification?.freshness === 'stale') warnings.add(t('文件已变化，请重新验证。'));
  if (pkg.mixedOwnership || pkg.changes?.mixedOwnership) warnings.add(t('可能包含其他任务的改动，请先核对。'));
  if (pkg.verification?.evidenceState === 'incomplete') warnings.add(t('验证记录不完整，请重新验证。'));
  if (staged) warnings.add(t('原工作区有暂存的改动，请核对将要继承的内容。'));
  if (pkg.incomplete || pkg.evidenceState === 'incomplete' || pkg.truncated || pkg.nextOffset != null || pkg.changes?.coverage === 'partial') warnings.add(t('记录不完整，请对照原任务补齐内容。'));
  if (pkg.hasImages) warnings.add(t('摘要只含文字，请另行补充图片。'));
  if (pkg.requiresOriginal) warnings.add(t('部分内容已隐藏，请核对原任务。'));
  if (pkg.warnings?.some(code => !['shared-workspace','historical-run'].includes(code)) || (!pkg.warnings && pkg.warningCount)) warnings.add(t('原任务有注意事项，请对照原记录审阅草稿。'));
  const option = (value, label) => h('label', null, h('input', {
    type: 'radio', name: 'handoff-mode', checked: inherit === value, disabled: busy || (value && Boolean(reason)),
    onChange: () => update({ inheritWorktree: value })
  }), label);
  const controls = h(R.Fragment, null,
    h('label', { className: 'asub-handoff-target' }, t('目标后端'), h('select', { value: targetBackend, disabled: busy,
      onChange: e => {
        const next = e.target.value;
        update({ targetBackend: next, inheritWorktree: inherit && supportsWorktreeDerivation(next) });
      }
    }, ...backendChoices(settings).map(({ key, enabled, label }) =>
      h('option', { key, value: key, disabled: !enabled }, key === 'gemini-desktop' ? t('Gemini 桌面端') : label)))),
    overview && h('div', { className: 'asub-form-subnote' }, overview),
    (source.isolated || !reason) && h('div', { className: 'asub-handoff-options' },
      option(false, t('仅带摘要继续')), option(true, t('继承未合并改动（独立工作区）')),
      reason && reason !== sourceRisk && h('div', { className: 'asub-form-subnote' }, reason))
  );
  return renderHandoffDialog(UI, {
    mode, turn, permission: params.permission, busy, disabled: !profile.enabled, controls, warning,
    notes: [...warnings], error, text, edit: value => update({ text: value }), cancel,
    submit: () => submit(params),
    dialog: dialog && (() => dialog(locked ? { ...params, lockPermission: 'read-only' } : params))
  });
}
