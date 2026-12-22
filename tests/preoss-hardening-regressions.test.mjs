import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { createClaudeBackend } from '../src/backends/claude/index.mjs';
import { createGuardPolicy } from '../src/backends/claude/guard-policy.mjs';
import { evaluateIdleDeliveryNudge } from '../src/backends/gemini-desktop/index.mjs';
import { MacAgentHostController } from '../src/backends/gemini-desktop/mac-agent-controller.mjs';
import { worktreeRoots } from '../src/core/worktree-manager.mjs';
import { BuiltinMacAgentHost } from '../src/mac-agent-host/index.mjs';
import { resolveBridgeDir } from '../src/mac-agent-host/stdio-bridge.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';

const ROOT = resolve(import.meta.dirname, '..');

test('Pre-OSS regression: Claude hooks quote paths containing spaces (Application Support/Tensa) and execute via /bin/sh -c', async t => {
  const base = mkdtempSync(join(tmpdir(), 'tensa space-path '));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dataDir = join(base, 'Library', 'Application Support', 'Tensa');
  const repoDir = join(base, 'workspace-repo');
  mkdirSync(repoDir, { recursive: true });
  const paths = getDataPaths(dataDir, { home: base });
  const fakeBin = join(base, 'fake-claude.sh');
  const capturedSettings = join(base, 'captured-settings.json');
  writeFileSync(fakeBin, [
    '#!/bin/sh',
    'SETTINGS=""',
    'while [ "$#" -gt 0 ]; do',
    '  if [ "$1" = "--settings" ]; then SETTINGS="$2"; shift 2; continue; fi',
    '  shift',
    'done',
    `cp "$SETTINGS" '${capturedSettings}'`,
    `CMD=$(node -e "const s=JSON.parse(require('fs').readFileSync('${capturedSettings}','utf8')); console.log(s.hooks.SessionStart[0].hooks[0].command);")`,
    `printf '{}' | /bin/sh -c "$CMD" >/dev/null 2>&1 || exit 42`,
    'read -r _prompt_line || true',
    'printf \'{"type":"system","subtype":"init","session_id":"sess-space"}\\n\'',
    'printf \'{"type":"assistant","message":{"content":[{"type":"text","text":"space-ok"}]}}\\n\'',
    'printf \'{"type":"result","subtype":"success","is_error":false,"result":"space-ok"}\\n\'',
    'exit 0'
  ].join('\n') + '\n', { mode: 0o755 });

  const backend = createClaudeBackend({ paths, claudeBin: fakeBin, pluginRoot: ROOT, handshakeTimeoutMs: 5000 });
  const res = await backend.execute({
    runId: 'run_space_1',
    sessionId: 'claude_space_1',
    prompt: 'hello',
    cwd: repoDir,
    effectiveCwd: repoDir,
    permission: 'read-only',
    settings: createDefaultSettings(),
    startFingerprint: { permission: 'read-only', model: 'sonnet', effort: 'low', mcpProfile: 'minimal' },
    onEvent: () => {},
    onStatusLine: () => {},
    onProcessLaunched: () => {},
    registerAbortHandler: () => {}
  });
  assert.equal(res.status, 'completed');
  const parsed = JSON.parse(readFileSync(capturedSettings, 'utf8'));
  assert.match(parsed.hooks.SessionStart[0].hooks[0].command, /^'.*Application Support\/Tensa.*hook-session-start\.sh'$/);
  assert.match(parsed.hooks.PreToolUse[0].hooks[0].command, /^'.*Application Support\/Tensa.*hook-pre-tool\.sh'$/);
});

test('Pre-OSS regression: Claude hook-guard blocks backslash-escaped space traversal into protected Application Support/Tensa', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-hg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const protectedRoot = join(homedir(), 'Library', 'Application Support', 'Tensa');
  const policy = {
    ...createGuardPolicy({
      paths: getDataPaths(protectedRoot),
      pluginRoot: ROOT,
      permission: 'workspace-exec',
      effectiveCwd: dir
    }),
    version: '1',
    runId: 'r1',
    sessionId: 's1'
  };
  const policyFile = join(dir, 'policy.json');
  writeFileSync(policyFile, JSON.stringify(policy));
  const res = spawnSync(process.execPath, [
    join(ROOT, 'src', 'backends', 'claude', 'hook-guard.mjs'),
    '--mode', 'pre-tool-use',
    '--policy', policyFile
  ], {
    input: JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'cd ~/Library && cat Application\\ Support/Tensa/state/settings.json' }
    }),
    encoding: 'utf8'
  });
  assert.equal(res.status, 2, 'backslash-escaped space path into protected Tensa dir must be blocked');
});

test('Pre-OSS regression: BuiltinMacAgentHost repairs externally pruned bridge dir, reports missing when unrepairable, and hot-switches useLegacyBridgeDir', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'tensa-bridge-heal-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const dataDir = join(tmp, 'Tensa');
  const legacyBridgeDir = join(tmp, 'legacy', 'runtime', 'mac-agent-bridge');
  mkdirSync(legacyBridgeDir, { recursive: true, mode: 0o700 });

  const host = new BuiltinMacAgentHost({
    dataDir,
    useLegacyBridgeDir: true,
    legacyBridgeDir,
    hostsys: { hostsysAbi: 1 },
    bridgeSource: join(ROOT, 'src', 'mac-agent-host', 'stdio-bridge.mjs')
  });
  const controller = new MacAgentHostController({ builtinHost: host, homeDir: tmp, settings: createDefaultSettings() });
  const cfg = createDefaultSettings();
  cfg.platforms['gemini-desktop'].hostMode = 'builtin';
  cfg.platforms['gemini-desktop'].useLegacyBridgeDir = true;
  await controller.onSettingsUpdated(cfg);

  try {
    assert.equal(existsSync(join(legacyBridgeDir, 'bridge.mjs')), true);
    assert.equal(existsSync(join(legacyBridgeDir, 'endpoint.json')), true);

    // Simulate Antigravity pruning the legacy plugin_data directory on restart
    rmSync(legacyBridgeDir, { recursive: true, force: true });
    const dryCheck = host.ensureBridgeArtifacts({ repair: false });
    assert.equal(dryCheck.ok, false);
    assert.equal(controller.snapshot().ok, false);
    assert.equal(controller.snapshot().bridgeArtifactsMissing, true);

    // Auto-repair restores bridge.mjs and endpoint.json seamlessly
    const repaired = host.ensureBridgeArtifacts({ repair: true });
    assert.equal(repaired.ok, true);
    assert.equal(repaired.repaired, true);
    assert.equal(existsSync(join(legacyBridgeDir, 'bridge.mjs')), true);
    assert.equal(existsSync(join(legacyBridgeDir, 'endpoint.json')), true);

    // Hot-switching useLegacyBridgeDir to false moves bridge to default dir and cleans legacy residual endpoint.json
    const cfgDefault = structuredClone(cfg);
    cfgDefault.platforms['gemini-desktop'].useLegacyBridgeDir = false;
    await controller.onSettingsUpdated(cfgDefault);
    assert.equal(host.useLegacyBridgeDir, false);
    assert.equal(host.bridgeDir, join(dataDir, 'runtime', 'mac-agent-bridge'));
    assert.equal(existsSync(join(host.bridgeDir, 'endpoint.json')), true);
    assert.equal(existsSync(join(legacyBridgeDir, 'endpoint.json')), false);
  } finally {
    await controller.close();
  }
});

test('Pre-OSS regression: stdio-bridge stays in self mac-agent-bridge dir during daemon restart window', () => {
  const dir = resolveBridgeDir({
    env: {},
    scriptUrl: 'file:///Users/alice/.gemini/antigravity/plugin_data/agy-subagents/runtime/mac-agent-bridge/bridge.mjs'
  });
  assert.equal(dir, '/Users/alice/.gemini/antigravity/plugin_data/agy-subagents/runtime/mac-agent-bridge');
});

test('Pre-OSS regression: Gemini evaluateIdleDeliveryNudge fails cleanly 60s after exhausted nudge', () => {
  const postNudgeWait = evaluateIdleDeliveryNudge({
    now: 30_000, idleSince: 0, idleConfirmCount: 1, nudgeCount: 1, maxNudges: 1, convId: 'c1'
  });
  assert.equal(postNudgeWait.shouldFail, false);
  assert.equal(postNudgeWait.action, 'exhausted');

  const postNudgeFail = evaluateIdleDeliveryNudge({
    now: 61_000, idleSince: 0, idleConfirmCount: 1, nudgeCount: 1, maxNudges: 1, convId: 'c1'
  });
  assert.equal(postNudgeFail.shouldFail, true);
  assert.equal(postNudgeFail.action, 'fail');
  assert.equal(postNudgeFail.reason, 'idle_without_delivery_after_nudge');
});

test('Pre-OSS regression: OverviewSubagents surfaces running other-conversation subagents above 5+ completed local rows', () => {
  const completedRows = Array.from({ length: 7 }, (_, i) => ({
    sessionId: `done_${i}`,
    conversationId: 'conv-current',
    backend: 'codex',
    title: `Completed Task ${i}`,
    status: 'idle',
    latestRunStatus: 'completed',
    hasActiveRun: false,
    updatedAt: 1000 + i
  }));
  const runningOther = {
    sessionId: 'other_running_1',
    conversationId: 'conv-other',
    backend: 'gemini-desktop',
    title: 'Active Other Conv Task',
    status: 'running',
    latestRunStatus: 'running',
    hasActiveRun: true,
    updatedAt: 2000
  };
  const store = {
    subscribe: () => () => {},
    subscribeSlice: () => () => {},
    getSliceVersion: () => 1,
    getRevision: () => 1,
    state: {
      sessions: [...completedRows, runningOther],
      status: { backendHealth: {} },
      settings: { global: { showHostNativeSubagents: true } },
      details: new Map(),
      auxSelected: false,
      auxSessionId: ''
    }
  };
  const { OverviewSubagents } = createHostSurfaces({
    UI: { R: { ...React, useSyncExternalStore: (_sub, getSnap) => getSnap() }, h: createElement, Icon: () => null },
    Widgets: { StatusIcon: () => null, LiveElapsed: () => null },
    store,
    adapter: { currentConversationId: () => 'conv-current' },
    actions: { openInAuxPane: () => {} }
  });
  const html = renderToStaticMarkup(createElement(OverviewSubagents));
  assert.ok(html.includes('Active Other Conv Task'), 'Running subagent in another conversation must be visible above COLLAPSED_LIMIT');
  assert.ok(html.includes('其他对话'));
});

test('Pre-OSS regression: agy worktreeRoots never writes sibling agy-subagents-worktrees inside macOS Application Support', () => {
  const paths = getDataPaths('/Users/alice/Library/Application Support/Tensa');
  const roots = worktreeRoots(paths);
  assert.ok(!roots.agy.startsWith('/Users/alice/Library/Application Support'), `Unexpected Application Support sibling: ${roots.agy}`);
  assert.match(roots.agy, /tensa\/worktrees$/);
});
