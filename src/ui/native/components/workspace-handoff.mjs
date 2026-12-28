import { contextPanelFocus } from './context-handoff.mjs';
import { supportsWorktreeDerivation } from '../../../shared/handoff-contract.mjs';
import { backendChoices, backendProfile, PERMISSION_LABELS } from '../../web/dispatch-form.mjs';
import { failureHint } from '../../../shared/failure-guide.mjs';
import { resetCrossBackendHandoffParams } from './handoff-params.mjs';

export function inheritanceReason(pkg, targetBackend, running, status) {
  if (!supportsWorktreeDerivation(targetBackend)) return 'Gemini 桌面端只能带摘要继续。';
  const states = [status, pkg.status, pkg.agentStatus, pkg.source?.status];
  if (states.includes('cancel_unconfirmed')) return '原任务是否停止仍待确认，请先核实。';
  if (running || states.some(s => ['running', 'queued', 'starting', 'cancelling'].includes(s))) return '原任务仍在运行，请等它结束后再继承改动。';
  const allowed = pkg.canInheritWorktree ?? pkg.continuation?.canInheritWorktree;
  if (allowed !== true || pkg.continuation?.canInheritWorktree === false) {
    return [pkg.errorCode, pkg.continuation?.errorCode, ...(pkg.reasonCodes || []), ...(pkg.continuation?.reasonCodes || [])]
      .map(code => failureHint(code)).find(Boolean)
      || '这一轮没有可安全继承的独立工作区。';
  }
  if (!/^[a-f0-9]{12,64}$/i.test(reviewedHash(pkg) || '')) return '缺少改动记录，请重新打开交接面板。';
  return '';
}

export function reviewedHash(pkg) {
  return pkg.expectedSnapshotHash || pkg.continuation?.expectedSnapshotHash
    || pkg.continuation?.sourceSnapshotHash || pkg.sourceSnapshotHash
    || pkg.snapshotHash || pkg.snapshot?.expectedSnapshotHash || pkg.snapshot?.snapshotHash;
}

function overview(pkg) {
  const changes = { ...pkg, ...pkg.stats, ...pkg.changes };
  if (changes.changeCount === null) return '改动统计不可用';
  const count = changes.changedFileCount ?? changes.fileCount ?? changes.changeCount ?? pkg.changedFileCount;
  const groups = [
    ['本轮改动', count], ['新增行', changes.additions], ['删除行', changes.deletions],
    ['未跟踪文件', changes.untrackedFileCount], ['已忽略文件', changes.ignoredFileCount]
  ].filter(([, value]) => Number.isSafeInteger(value));
  return groups.map(([label, value]) => label + ' ' + value).join(' · ') || '暂无改动统计';
}

function verificationLabel(check) {
  const status = { passed: '通过', failed: '未通过', timed_out: '超时', running: '进行中',
    skipped: '已跳过', cancelled: '已取消', permission_denied: '权限不足' }[check?.status];
  const count = Number.isInteger(check?.passed) && Number.isInteger(check?.total)
    ? '（通过 ' + check.passed + '/' + check.total + '）' : '';
  return (status || '暂无结果') + count + (check?.freshness === 'stale' ? '，文件已变化，请重新验证' : '');
}

export function renderWorkspaceHandoff(UI, { draft, settings, running, status, busy, update, cancel, submit, dialog }) {
  const { h, Button } = UI;
  if (!draft) return null;
  const focus = draft.mode === 'context' ? contextPanelFocus : null;
  if (draft.loading) return h('section', { ...focus, role: 'status' }, '正在读取交接信息…');
  const { pkg, source, targetBackend, text } = draft;
  const reason = inheritanceReason(pkg, targetBackend, running, status);
  const inherit = !reason && draft.inheritWorktree;
  const profile = backendProfile(settings, targetBackend);
  const locked = pkg.continuation?.canStartWritable === false || pkg.canStartWritable === false;
  const params = resetCrossBackendHandoffParams({ ...source, prompt: text, canStartWritable: !locked }, targetBackend, profile, inherit);
  const disabled = busy || !text.trim() || !profile.enabled;
  const warnings = new Set();
  if (source.isolated && !inherit) warnings.add('仅带摘要时默认只读，新会话看不到原独立工作区中未合并的改动。');
  if (pkg.mixedOwnership || pkg.changes?.mixedOwnership) warnings.add('可能包含其他任务的改动，请先核对。');
  if (pkg.verification?.evidenceState === 'incomplete') warnings.add('验证记录不完整，请重新验证。');
  if (pkg.hasStagedChanges || pkg.snapshot?.hasStagedChanges) warnings.add('原工作区有暂存的改动，请核对将要继承的内容。');
  if (pkg.incomplete || pkg.truncated || pkg.nextOffset != null || pkg.changes?.coverage === 'partial') warnings.add('记录不完整，请对照原任务补齐内容。');
  if (pkg.hasImages) warnings.add('摘要只含文字，请另行补充图片。');
  if (pkg.requiresOriginal) warnings.add('部分内容已隐藏，请核对原任务。');
  if (pkg.warnings?.some(code => !['shared-workspace','historical-run'].includes(code)) || (!pkg.warnings && pkg.warningCount)) warnings.add('原任务有注意事项，请对照原记录审阅草稿。');
  const option = (value, label) => h('label', null, h('input', {
    type: 'radio', name: 'handoff-mode', checked: inherit === value, disabled: busy || (value && Boolean(reason)),
    onChange: () => update({ inheritWorktree: value })
  }), label);
  const modePrefix = draft.mode === 'quota' ? 'agysub-quota-handoff'
    : draft.mode === 'context' ? 'agysub-context-handoff' : 'agysub-workspace-handoff';
  const panelTestId = draft.mode === 'quota' || draft.mode === 'context' ? modePrefix + '-panel' : modePrefix;
  return h('section', { ...focus, className: 'asub-handoff asub-transfer', 'aria-label': '交接任务', 'data-testid': panelTestId },
    h('strong', null, draft.turn ? '审阅第 ' + draft.turn + ' 轮交接草稿' : '审阅交接草稿'),
    h('div', null, overview(pkg)),
    h('div', null, '验证情况 · ' + verificationLabel(pkg.verification)),
    h('label', null, '目标后端 ', h('select', { value: targetBackend, disabled: busy,
      onChange: e => {
        const next = e.target.value;
        update({ targetBackend: next, inheritWorktree: inherit && supportsWorktreeDerivation(next) });
      }
    }, ...backendChoices(settings).map(({ key, enabled, label }) =>
      h('option', { key, value: key, disabled: !enabled }, key === 'gemini-desktop' ? 'Gemini 桌面端' : label)))),
    option(false, '仅带摘要继续'), option(true, '继承改动并在独立工作区继续'),
    reason && h('div', null, reason),
    ...Array.from(warnings, warning => h('div', { key: warning, className: 'asub-handoff-warning' }, warning)),
    h('textarea', { rows: 4, 'aria-label': '交接草稿', 'data-testid': modePrefix + '-input', value: text, disabled: busy, onChange: e => update({ text: e.target.value }) }),
    h('div', { className: 'asub-composer-actions' },
      h('span', null, PERMISSION_LABELS[params.permission]),
      h(Button, { size: 'sm', 'data-testid': modePrefix + '-submit', disabled, onClick: () => submit(params) }, '立即交接启动'),
      dialog && h(Button, { size: 'sm', variant: 'secondary', disabled, onClick: () => dialog(locked ? { ...params, lockPermission: 'read-only' } : params) }, '在新建配置中调整'),
      h(Button, { size: 'sm', variant: 'ghost', disabled: busy, onClick: cancel }, '取消')
    )
  );
}
