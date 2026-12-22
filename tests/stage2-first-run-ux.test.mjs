import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  initialBackend,
  initialBackendInfo,
  PERMISSION_DESCRIPTIONS,
  WORKTREE_DESCRIPTION
} from '../src/ui/web/dispatch-form.mjs';
import {
  describeGeminiDriver,
  describeRecoverableError,
  healthLabels
} from '../src/ui/shared/diagnostics-model.mjs';
import { formatRunStartError } from '../src/ui/shared/new-run-dialog.mjs';
import { panelFailure } from '../src/ui/web/panel-api.mjs';
import {
  buildGeminiMcpReadiness,
  buildSaveFeedbackMessage
} from '../src/ui/native/components/settings-view.mjs';
import {
  buildCrossReviewDraft,
  pickCrossFamilyBackend
} from '../src/ui/native/components/cross-review.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readSrc = rel => readFileSync(join(REPO_ROOT, rel), 'utf8');

test('single-backend auto-selection falls back with transient note and never mutates settings', () => {
  const settings = {
    global: { defaultBackend: 'codex' },
    platforms: {
      claude: { enabled: true },
      codex: { enabled: true },
      agy: { enabled: true },
      'gemini-desktop': { enabled: true }
    }
  };
  const probes = {
    codex: { available: false },
    claude: { available: true },
    agy: { available: false },
    'gemini-desktop': { available: false }
  };

  const info = initialBackendInfo(settings, '', probes);
  assert.equal(info.backend, 'claude');
  assert.equal(info.fallback, true);
  assert.equal(info.from, 'codex');
  assert.equal(info.note, '已临时改用 Claude Code（OpenAI Codex 未检测到）· 仅本次');
  assert.equal(initialBackend(settings, '', probes), 'claude');
  assert.equal(settings.global.defaultBackend, 'codex');

  // Explicit draft backend stays honored without fallback note
  const explicit = initialBackendInfo(settings, 'codex', probes);
  assert.equal(explicit.backend, 'codex');
  assert.equal(explicit.fallback, false);
  assert.equal(explicit.note, '');
});

test('permission levels and Git Worktree provide plain-language one-line descriptions', () => {
  for (const level of ['read-only', 'workspace-write', 'workspace-exec', 'full-access']) {
    assert.equal(typeof PERMISSION_DESCRIPTIONS[level], 'string');
    assert.ok(PERMISSION_DESCRIPTIONS[level].length > 5);
  }
  assert.equal(typeof WORKTREE_DESCRIPTION, 'string');
  assert.ok(WORKTREE_DESCRIPTION.includes('分支') || WORKTREE_DESCRIPTION.includes('副本'));
});

test('describeGeminiDriver covers auto -> hybrid/native/cua, unprobed auto, and explicit native/cua', () => {
  const autoHybrid = describeGeminiDriver('auto', { activeDriver: 'hybrid' });
  assert.equal(autoHybrid.short, '混合（Native+CUA）');
  assert.ok(autoHybrid.long.includes('auto → 混合'));
  assert.equal(autoHybrid.tone, 'ok');

  const autoCua = describeGeminiDriver('auto', { activeDriver: 'cua' });
  assert.equal(autoCua.short, 'CUA');
  assert.ok(autoCua.long.includes('auto → CUA'));
  assert.equal(autoCua.tone, 'warn');

  const autoNative = describeGeminiDriver('auto', { activeDriver: 'native' });
  assert.equal(autoNative.short, '原生驱动');
  assert.ok(autoNative.long.includes('auto → 原生驱动'));
  assert.equal(autoNative.tone, 'ok');

  const autoUnprobed = describeGeminiDriver('auto', null);
  assert.equal(autoUnprobed.short, '自动（未探测）');
  assert.equal(autoUnprobed.tone, 'neutral');

  const explicitNative = describeGeminiDriver('native', null);
  assert.equal(explicitNative.short, '原生驱动');
  assert.equal(explicitNative.tone, 'ok');

  const explicitCuaFail = describeGeminiDriver('cua', { checks: { cuaCompat: { ok: false } } });
  assert.equal(explicitCuaFail.short, 'CUA');
  assert.equal(explicitCuaFail.tone, 'warn');

  // healthLabels delegates to describeGeminiDriver
  const perms = [
    { value: 'read-only', title: '只读' },
    { value: 'workspace-write', title: '编辑' },
    { value: 'workspace-exec', title: '编辑与命令' },
    { value: 'full-access', title: '完全访问' }
  ];
  const labels = healthLabels(
    'gemini-desktop',
    { global: { permissionCeiling: 'full-access' }, platforms: { 'gemini-desktop': { desktopDriver: 'auto' } } },
    { activeDriver: 'cua' },
    perms
  );
  assert.ok(labels.includes('CUA'));
});

test('describeRecoverableError covers composer-cleanup-required, 401, 403, network, and run-start errors', () => {
  const cleanup = describeRecoverableError({ kind: 'session-detail', code: 'composer-cleanup-required' });
  assert.equal(cleanup.detailCode, 'composer-cleanup-required');
  assert.ok(cleanup.cause.includes('残留'));
  assert.ok(cleanup.nextStep.includes('清空'));
  assert.equal(cleanup.action.id, 'retry');

  const err401 = describeRecoverableError({ status: 401 });
  assert.equal(err401.detailCode, 'HTTP_401');
  assert.ok(err401.title.includes('凭证'));

  const err403 = describeRecoverableError({ status: 403, code: 'host-scope-denied' });
  assert.equal(err403.detailCode, 'host-scope-denied');
  assert.ok(err403.title.includes('权限'));

  const net = describeRecoverableError({ kind: 'disconnect' });
  assert.ok(net.title.includes('断开') || net.title.includes('中断'));

  const formatted = formatRunStartError({ code: 'invalid-cwd' });
  assert.ok(formatted.includes('工作目录无效'));
});

test('Gemini MCP 3-step readiness reflects real state and invalidates verify snapshot on change', () => {
  const baseHost = { ok: true, mode: 'builtin', port: 43120, armed: true };
  const verified = {
    ok: true,
    mode: 'builtin',
    port: 43120,
    rttMs: 18,
    _snapshot: { mode: 'builtin', port: 43120, connectorId: 'mac-agent-host' }
  };

  const stepsOk = buildGeminiMcpReadiness({
    macHost: baseHost,
    hostVerifyResult: verified,
    connectorId: 'mac-agent-host'
  });
  assert.equal(stepsOk.length, 3);
  assert.equal(stepsOk[0].text, '✓ 宿主在线 · 端口 43120');
  assert.equal(stepsOk[1].text, '✓ 桥接已挂载');
  assert.equal(stepsOk[2].text, '✓ 本次连通验证通过 · 18 ms');
  assert.ok(!stepsOk.some(s => s.text.includes('首调已验通')));

  // Port change invalidates step 3 automatically
  const stepsPortChanged = buildGeminiMcpReadiness({
    macHost: { ...baseHost, port: 43121 },
    hostVerifyResult: verified,
    connectorId: 'mac-agent-host'
  });
  assert.equal(stepsPortChanged[2].ready, false);
  assert.equal(stepsPortChanged[2].text, '○ 尚未验证');

  // Connector ID change invalidates step 3 automatically
  const stepsConnectorChanged = buildGeminiMcpReadiness({
    macHost: baseHost,
    hostVerifyResult: verified,
    connectorId: 'custom-host'
  });
  assert.equal(stepsConnectorChanged[2].ready, false);
  assert.equal(stepsConnectorChanged[2].text, '○ 尚未验证');

  // External host armed -> 外部主机可用
  const stepsExternal = buildGeminiMcpReadiness({
    macHost: { ok: true, mode: 'external', port: 43200, armed: true },
    hostVerifyResult: null,
    connectorId: 'mac-agent-host'
  });
  assert.equal(stepsExternal[1].text, '✓ 外部主机可用');
  assert.equal(stepsExternal[2].text, '○ 尚未验证');

  // Offline host
  const stepsOffline = buildGeminiMcpReadiness({ macHost: { ok: false, mode: 'unavailable' } });
  assert.equal(stepsOffline[0].text, '○ 宿主未就绪');
  assert.equal(stepsOffline[1].text, '○ 等待 Gemini 挂载');
});

test('honest save feedback never claims immediate effect and warns on active-work fallback', () => {
  const normal = buildSaveFeedbackMessage({ saveResult: { ok: true } });
  assert.equal(normal.tone, 'ok');
  assert.equal(normal.text, '已保存，新任务将使用新设置');
  assert.ok(!normal.text.includes('立即生效'));

  const deferred = buildSaveFeedbackMessage({
    saveResult: { macAgentHost: { fallbackReason: 'active-work' } }
  });
  assert.equal(deferred.tone, 'warn');
  assert.ok(deferred.text.includes('任务结束后切换'));
  assert.ok(!deferred.text.includes('立即生效'));
});

test('cross-review copy uses 另一家模型复核 and workspace-header Fork title is plain-language', () => {
  const missing = pickCrossFamilyBackend({
    sourceBackend: 'codex',
    settings: { platforms: { codex: { enabled: true }, claude: { enabled: false }, agy: { enabled: false }, 'gemini-desktop': { enabled: false } } }
  });
  assert.ok(missing.unavailableReason.includes('另一家模型复核'));

  const draft = buildCrossReviewDraft({
    session: { sessionId: 's1', title: 'Demo', backend: 'codex', cwd: '/tmp/demo' },
    run: { backend: 'codex', finalText: 'done' },
    targetBackend: 'claude'
  });
  assert.ok(draft.title.startsWith('另一家模型复核 · '));

  const headerSrc = readSrc('src/ui/native/components/workspace-header.mjs');
  assert.ok(headerSrc.includes('复制当前上下文开一个新会话，原会话不受影响'));
});

test('Web panel 401/403 split, no hardcoded plugin path, and copy fallback', () => {
  assert.equal(panelFailure({ status: 401 }), 'unauthorized');
  assert.equal(panelFailure({ status: 403 }), 'denied');
  assert.equal(panelFailure({ code: 'host-scope-denied' }), 'denied');

  const panelSrc = readSrc('src/ui/web/panel.mjs');
  assert.ok(panelSrc.includes("next==='unauthorized'"));

  const mainSrc = readSrc('src/ui/web/main.mjs');
  assert.ok(!mainSrc.includes('DEFAULT_OPEN_SCRIPT'));
  assert.ok(!mainSrc.includes('config/plugins/agy-subagents'));
  assert.ok(mainSrc.includes('onAuthError'));
  assert.ok(mainSrc.includes('浏览器不允许复制，请手动选中上方命令'));
  assert.ok(mainSrc.includes("userSelect:'all'"));
  assert.ok(mainSrc.includes('打开方式：⌘ 空格搜索「Subagents」'));

  const navSrc = readSrc('src/ui/web/navigation.mjs');
  assert.ok(!navSrc.includes('config/plugins/agy-subagents'));
  assert.ok(navSrc.includes("terminalSettingsCmd='tensa settings'"));
});

test('workspace empty state trial run, native example copy, liveEventsVersion, and settings folding wiring', () => {
  const wsSrc = readSrc('src/ui/native/components/workspace.mjs');
  assert.ok(wsSrc.includes('试跑一次（只读）'));
  assert.ok(wsSrc.includes('lockPermission: true'));
  assert.ok(wsSrc.includes('在主对话里说「让子智能体只读看看这个项目」即可'));
  assert.ok(wsSrc.includes('复制示例说法'));
  assert.ok(!wsSrc.includes('让智能体调用 subagent_run'));
  assert.ok(wsSrc.includes('liveEventsVersion'));

  const dialogSrc = readSrc('src/ui/shared/new-run-dialog.mjs');
  assert.ok(dialogSrc.includes('initialBackendInfo'));
  assert.ok(dialogSrc.includes('draft?.lockPermission'));
  assert.ok(dialogSrc.includes('disabled: lockedPermSupported'));
  assert.ok(dialogSrc.includes('touchedRef.current.backend || touchedRef.current.model || touchedRef.current.effort'));
  assert.ok(dialogSrc.includes('agysub-backend-fallback-note'));
  assert.ok(dialogSrc.includes('PERMISSION_DESCRIPTIONS'));
  assert.ok(dialogSrc.includes('WORKTREE_DESCRIPTION'));

  const settingsSrc = readSrc('src/ui/native/components/settings-view.mjs');
  assert.ok(settingsSrc.includes('describeGeminiDriver'));
  assert.ok(settingsSrc.includes('verifiedConnectorId'));
  assert.ok(!settingsSrc.includes('立即生效'));
  assert.ok(settingsSrc.includes('未检测到的平台（'));
  assert.ok(settingsSrc.includes('agysub-default-backend-quick-switch'));
  assert.ok(settingsSrc.includes('agysub-gemini-mcp-readiness'));
  assert.ok(settingsSrc.includes('agysub-gemini-mcp-fields'));

  const daemonSrc = readSrc('src/core/daemon.mjs');
  assert.ok(daemonSrc.includes('macAgentHost: this.macAgentController?.snapshot() ?? null'));
  assert.ok(wsSrc.includes('eventsGeneration: liveEventsVersion'));
});

test('forced-colors high-contrast focus ring rules exist in both native and web stylesheets', () => {
  const nativeCss = readSrc('src/ui/native/styles.mjs');
  const webCss = readSrc('src/ui/web/styles.css');
  for (const [name, css] of [['native/styles.mjs', nativeCss], ['web/styles.css', webCss]]) {
    assert.ok(css.includes('@media (forced-colors: active)'), `${name} defines @media (forced-colors: active)`);
    assert.ok(css.includes('outline:2px solid Highlight!important'), `${name} restores 2px solid Highlight outline`);
    assert.ok(css.includes('outline-offset:1px!important'), `${name} sets outline-offset:1px!important`);
    assert.ok(css.includes('.asub-ov-abort:focus-visible'), `${name} covers .asub-ov-abort:focus-visible`);
    assert.ok(css.includes('.asub-ov-row:focus-visible'), `${name} covers .asub-ov-row:focus-visible`);
  }
});
