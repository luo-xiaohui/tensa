import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createSharedWidgets, classifyToolKind, toolIconName } from '../src/ui/native/shared.mjs';
import { shortToolAction, isPatchToolName } from '../src/ui/shared/status-meta.mjs';
import { buildActivityTrace, classifyTraceToolKind } from '../src/ui/native/activity-trace.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { icon as webNavIcon } from '../src/ui/web/navigation.mjs';
import { findGeminiProtectedPath } from '../src/backends/gemini-desktop/index.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function createHarness() {
  const states = [];
  const refs = [];
  let si = 0;
  let ri = 0;
  const R = {
    Fragment: Symbol.for('react.fragment'),
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false);
      return { type, props: { ...(props || {}), children: flat.length <= 1 ? flat[0] : flat } };
    },
    cloneElement(el, props) {
      return { ...el, props: { ...(el?.props || {}), ...(props || {}) } };
    },
    useState(init) {
      const idx = si++;
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
      return [states[idx], v => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
    },
    useRef(init) {
      const idx = ri++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx];
    },
    useMemo(fn) { return fn(); },
    useCallback(fn) { return fn; },
    useEffect() {},
    useLayoutEffect() {},
    useSyncExternalStore: (_sub, getSnap) => getSnap()
  };
  const render = (fn, props = {}) => { si = 0; ri = 0; return fn(props); };
  return { R, render };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const x of node) findAll(x, pred, out); return out; }
  if (pred(node)) out.push(node);
  if (node.props && 'children' in node.props) findAll(node.props.children, pred, out);
  return out;
}

function textOf(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node.props?.children);
}

test('Track A/B CSS parity: zero backdrop-filter in both Web & Native, dark mode vars & segmented tabs intact', () => {
  const webCss = readFileSync(join(REPO_ROOT, 'src/ui/web/styles.css'), 'utf8');
  const histCss = readFileSync(join(REPO_ROOT, 'src/ui/web/history.css'), 'utf8');
  assert.doesNotMatch(NATIVE_STYLES, /backdrop-filter/);
  assert.doesNotMatch(webCss, /backdrop-filter/);
  assert.match(webCss, /--asub-ctx-danger:\s*light-dark\(#9b2c2c,\s*#c45252\)/);
  assert.match(webCss, /--side:\s*268px/);
  assert.doesNotMatch(webCss, /#app \.asub-ws-side\{[^}]*margin-top:\s*0/, 'web sidebar must start below header like Antigravity so scrolled rows never overlap toggle');
  assert.match(histCss, /#app \.asub-ws\[data-history\] \.asub-ws-header\{padding-left:48px\}/);
  assert.doesNotMatch(histCss, /#app \.asub-hist-hosts\{display:grid;grid-template-columns:1fr 1fr/);
  assert.match(NATIVE_STYLES, /@keyframes asub-reveal-up/);
  assert.match(NATIVE_STYLES, /\.asub-ov-row:focus-visible\{outline:none!important;box-shadow:inset 0 0 0 1\.5px/);
  assert.match(NATIVE_STYLES, /\.asub-md-code-head \.asub-pre-copy\{position:static;opacity:1\}/);
  assert.match(NATIVE_STYLES, /\.asub-md-code-diff\{--asub-diff-bg:var\(--asub-surface-2\);display:grid;overflow-x:auto/);
  assert.match(webCss, /background:light-dark\(var\(--card\),#34343a\)/);
  assert.match(NATIVE_STYLES, /\.asub-perm-head\{/);
});

test('Track B primitives: 4 new 20x20 inline SVGs, nav strokeWidth 1.9, and fallback Popover aria-expanded', () => {
  const h = createHarness();
  const UI = createUiKit({ React: h.R });
  for (const name of ['arrow_downward', 'progress_activity', 'error', 'block']) {
    const el = UI.Icon({ name, size: 15 });
    assert.equal(el.type, 'svg', `${name} must render inline SVG instead of Unicode glyph`);
    assert.equal(el.props.viewBox, '0 0 20 20');
  }
  const errSvg = UI.Icon({ name: 'error', size: 15 });
  const errCircles = findAll(errSvg, n => n.type === 'circle');
  assert.equal(errCircles.length, 1, 'minimal error icon has only the exclamation dot, no outer ring');
  assert.ok(Number(errCircles[0].props.r) <= 1.5, 'error dot radius stays compact');
  const navSvg = webNavIcon('chat', 14);
  assert.equal(navSvg.props.strokeWidth, 1.9);

  const pop = h.render(UI.Popover, {
    open: true,
    onOpenChange: () => {},
    trigger: h.R.createElement('button', { type: 'button' }, 'open'),
    content: h.R.createElement('div', null, 'body')
  });
  const btn = findAll(pop, n => n.type === 'button')[0];
  assert.equal(btn.props['aria-expanded'], true);
  assert.equal(btn.props['aria-haspopup'], 'dialog');
});

test('Track B Markdown: code header + copy + diff lines, CJK paragraph join, blockquote/hr/em/del, table align', () => {
  const h = createHarness();
  const UI = createUiKit({ React: h.R });
  const Widgets = createSharedWidgets(UI);
  const md = [
    '# 主标题',
    '### 小节',
    '第一行中文，',
    '第二行中文和 *斜体* 以及 ~~删除线~~，还有 2 * 3 * 4 与 src/*.mjs 和 lib/*.js',
    '',
    '> 引用内容',
    '',
    '---',
    '',
    '| 列A | 列B |',
    '| :---: | ---: |',
    '| 左 | 42 |',
    '',
    '```diff',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    '```'
  ].join('\n');
  const tree = h.render(Widgets.NativeMarkdownView, { markdown: md });
  assert.equal(findAll(tree, n => n.type === 'h3').length, 1);
  assert.equal(findAll(tree, n => n.type === 'h4').length, 1);
  assert.equal(findAll(tree, n => n.type === 'blockquote').length, 1);
  assert.equal(findAll(tree, n => n.type === 'hr').length, 1);
  assert.equal(findAll(tree, n => n.type === 'em').length, 1);
  assert.equal(findAll(tree, n => n.type === 'del').length, 1);
  const para = findAll(tree, n => n.type === 'p')[0];
  assert.ok(textOf(para).includes('第一行中文，第二行中文'), 'CJK soft-wrap with punctuation joins without spurious space');
  assert.ok(textOf(para).includes('2 * 3 * 4') && textOf(para).includes('src/*.mjs'), 'math & globs are not mangled into italics');
  const ths = findAll(tree, n => n.type === 'th');
  assert.equal(ths[0].props.style?.textAlign, 'center');
  assert.equal(ths[1].props.style?.textAlign, 'right');

  const codeBlockEl = findAll(tree, n => typeof n.type === 'function')[0];
  const renderedCode = h.render(codeBlockEl.type, codeBlockEl.props);
  assert.equal(textOf(findAll(renderedCode, n => n.props?.className === 'asub-md-lang')[0]), 'diff');
  assert.equal(findAll(renderedCode, n => n.props?.className === 'asub-pre-copy').length, 1);
  const diffKinds = findAll(renderedCode, n => n.props?.className === 'asub-diff-line').map(n => n.props['data-kind']);
  assert.deepEqual(diffKinds, ['hunk', 'del', 'add']);
});

test('Composer permission popover deduplicates startup lock message on Codex rows', () => {
  const h = createHarness();
  const UI = createUiKit({ React: h.R });
  const Widgets = createSharedWidgets(UI);
  const session = {
    sessionId: 'codex-1', backendSessionId: 'native',
    conversationId: 'conv-1',
    backend: 'codex',
    title: 'Codex Session',
    status: 'idle',
    latestRunStatus: 'completed',
    permission: 'read-only',
    updatedAt: 5000
  };
  const store = {
    state: {
      sessions: [session],
      details: new Map([[session.sessionId, { session, runs: [{ runId: 'r1', permission: 'read-only', status: 'completed' }] }]]),
      runEvents: new Map(),
      queuedBySession: new Map(),
      settings: { global: { permissionCeiling: 'full-access' }, backends: {} }
    },
    subscribe: () => () => {},
    getRevision: () => 0,
    emit() {},
    request: async () => ({ ok: true }),
    refreshSessions: async () => ({}),
    loadSessionDetail: async () => null,
    loadRunEvents: async () => []
  };
  const { SubagentWorkspaceView } = createWorkspaceView({
    UI, Widgets, store, adapter: { currentConversationId: () => 'conv-1' }
  });
  const tree = h.render(SubagentWorkspaceView, { mode: 'docked', initialSessionId: 'codex-1', sessionId: 'codex-1' });
  const permPopover = findAll(tree, n => n.props?.ariaLabel === '会话权限')[0];
  const permPop = permPopover?.props?.content;
  assert.ok(permPop, 'permission popover content exists');
  assert.equal(textOf(findAll(permPop, n => n.props?.className === 'asub-perm-head-tag')[0]), '逐轮可调');
  const reasons = findAll(permPop, n => n.props?.className === 'asub-perm-reason').map(textOf);
  assert.ok(reasons.includes('Codex 不支持此权限模式'), 'workspace-write incompatibility renders inline');
  assert.ok(reasons.some(r => /缓存/.test(r)), 'cross-permission Codex rows show cache rebuild hint');
});

test('Track C: findGeminiProtectedPath blocks mac-agent-host secret roots and allows isolated worktrees', () => {
  const home = homedir();
  assert.ok(findGeminiProtectedPath(join(home, '.gemini/config/plugins/agy-subagents'), { home }));
  assert.ok(findGeminiProtectedPath(join(home, '.ssh'), { home }));
  assert.ok(findGeminiProtectedPath(join(home, '.claude/projects'), { home }));
  assert.ok(findGeminiProtectedPath(join(home, '.gemini/antigravity/plugin_data/agy-subagents/state'), { home }));
  assert.equal(findGeminiProtectedPath(join(home, '.gemini/antigravity/plugin_data/agy-subagents/worktrees/wt-1'), { home }), '');
  assert.equal(findGeminiProtectedPath(join(home, 'Downloads/project-x'), { home }), '');
  assert.ok(findGeminiProtectedPath('/tmp/custom-agy-data/state/nested', { home, pluginDataDir: '/tmp/custom-agy-data' }));
  assert.equal(findGeminiProtectedPath('/tmp/custom-agy-data/worktrees/wt-2', { home, pluginDataDir: '/tmp/custom-agy-data' }), '');
});

test('C6-3: unified isPatchToolName matches apply_patch/ApplyPatch/PatchFile/mcp:fs:patch without matching dispatch', () => {
  for (const patchTool of ['patch', 'apply_patch', 'ApplyPatch', 'PatchFile', 'mcp:fs:patch']) {
    assert.equal(isPatchToolName(patchTool), true, `isPatchToolName(${patchTool})`);
    assert.equal(shortToolAction(patchTool), '编辑', `shortToolAction(${patchTool})`);
    assert.equal(classifyTraceToolKind(patchTool), 'edit', `classifyTraceToolKind(${patchTool})`);
    assert.equal(classifyToolKind(patchTool), 'edit', `classifyToolKind(${patchTool})`);
    assert.equal(toolIconName(patchTool), 'edit', `toolIconName(${patchTool})`);
  }
  for (const nonPatch of ['gemini_desktop_dispatch', 'dispatch_task', 'DispatchPatcher', 'gemini_desktop_resume']) {
    assert.equal(isPatchToolName(nonPatch), false, `isPatchToolName(${nonPatch})`);
  }
  assert.equal(shortToolAction('gemini_desktop_dispatch'), '派发');
  assert.equal(shortToolAction('gemini_desktop_resume'), '续聊');
  assert.equal(classifyTraceToolKind('gemini_desktop_dispatch'), 'other');
  assert.equal(classifyTraceToolKind('gemini_desktop_resume'), 'other');
  assert.equal(classifyToolKind('gemini_desktop_dispatch'), 'explore');
  assert.equal(toolIconName('gemini_desktop_dispatch'), 'build');

  // Historical failed dispatch event without explicit toolKind/actionLabel
  const trace = buildActivityTrace([{
    type: 'toolGroup',
    key: 'tg-1',
    events: [{
      itemId: 'dispatch:1',
      type: 'tool_call_update',
      status: 'error',
      payload: { name: 'gemini_desktop_dispatch', target: 'tree-incomplete', isError: true }
    }]
  }]);
  assert.equal(trace.length, 1);
  assert.equal(trace[0].counts.edit, 0);
  assert.equal(trace[0].counts.other, 1);
  assert.equal(trace[0].counts.error, 1);
});

test('C7: TurnView renders memory-isolated folder notice without authorize button', () => {
  const h = createHarness();
  const UI = createUiKit({ React: h.R });
  const Widgets = createSharedWidgets(UI);
  const session = {
    sessionId: 'gd-iso', backendSessionId: 'conv-iso',
    conversationId: 'conv-1',
    backend: 'gemini-desktop',
    title: 'Isolated Session',
    status: 'idle',
    latestRunStatus: 'completed',
    permission: 'read-only',
    updatedAt: 5000
  };
  const run = { runId: 'r-iso', turn: 1, backend: 'gemini-desktop', permission: 'read-only', status: 'completed', finalText: 'done' };
  const events = [{
    itemId: 'dispatch:1',
    type: 'tool_call_update',
    status: 'ok',
    payload: {
      name: 'gemini_desktop_dispatch',
      folderAccess: { mode: 'host', reason: 'memory-isolated' }
    }
  }];
  const store = {
    state: {
      sessions: [session],
      details: new Map([[session.sessionId, { session, runs: [run] }]]),
      runEvents: new Map([[run.runId, events]]),
      queuedBySession: new Map(),
      settings: { global: { permissionCeiling: 'full-access' }, platforms: { 'gemini-desktop': { folderAccess: 'workspace' } }, backends: {} }
    },
    subscribe: () => () => {},
    getRevision: () => 0,
    supportsMethod: () => true,
    emit() {},
    request: async () => ({ ok: true }),
    refreshSessions: async () => ({}),
    loadSessionDetail: async () => null,
    loadRunEvents: async () => events
  };
  const { SubagentWorkspaceView } = createWorkspaceView({
    UI, Widgets, store, adapter: { currentConversationId: () => 'conv-1' }
  });
  const tree = h.render(SubagentWorkspaceView, { mode: 'docked', initialSessionId: 'gd-iso', sessionId: 'gd-iso' });
  const turnEls = findAll(tree, n => typeof n.type === 'function' && n.props?.run?.runId === 'r-iso');
  assert.equal(turnEls.length, 1, 'expected TurnView element for r-iso');
  const renderedTurn = h.render(turnEls[0].type, turnEls[0].props);
  const allText = textOf(renderedTurn);
  assert.ok(
    allText.includes('已开启记忆隔离：本轮未连接本地文件夹，改用本机工具访问工作区（避免暴露主目录及客户端记忆）。'),
    `expected memory-isolated notice in rendered TurnView, got: ${allText}`
  );
  assert.ok(!allText.includes('授权后，Gemini 就能直接访问这个项目'), 'must not render FolderPrompt authorize UI');
});
