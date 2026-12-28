import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { createUiKit } from '../src/ui/native/bindings.mjs';
import {
  GEMINI_VISION_FOLDERS_MAX,
  createSettingsView,
  normalizeVisionFolderPath,
  normalizeVisionFolders
} from '../src/ui/native/components/settings-view.mjs';

import {createMiniReact,findAll,findByTestId,textOf,createStore} from './gemini-settings-harness.mjs';

test('normalizeVisionFolderPath and normalizeVisionFolders validate, dedupe, and cap at 12', () => {
  assert.equal(GEMINI_VISION_FOLDERS_MAX, 12);
  assert.equal(normalizeVisionFolderPath('/Users/example/Pictures/shots///'), '/Users/example/Pictures/shots');
  assert.equal(normalizeVisionFolderPath('  /Users/example//中文 目录/  '), '/Users/example/中文 目录');
  assert.equal(normalizeVisionFolderPath('relative/dir'), '');
  assert.equal(normalizeVisionFolderPath('/'), '');
  assert.equal(normalizeVisionFolderPath('/Users/example/../secret'), '');
  assert.equal(normalizeVisionFolderPath('/Users/example/\nshots'), '');

  const many = Array.from({ length: 15 }, (_, i) => `/Users/example/img-${i}/`);
  many.splice(2, 0, '/Users/example/img-0', 'bad/relative', '/');
  const normalized = normalizeVisionFolders(many);
  assert.equal(normalized.length, 12);
  assert.equal(normalized[0], '/Users/example/img-0');
  assert.equal(normalized[11], '/Users/example/img-11');
});

test('Gemini vision folders UI with injected pickDirectory: add, cancel, remove, toggle, long-path truncation, and save', async () => {
  const prevDoc = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  try {
    const { R, expand } = createMiniReact();
    const UI = createUiKit({ React: R });
    const { store, saves } = createStore({ folderAccess: 'workspace' });
    const longPath = '/Users/example/Documents/very-long-workspace-name/sub-folder/screenshots/gemini-vision-dedicated-images';
    const queue = [
      { path: `${longPath}/` },
      { cancelled: true },
      { path: '/Users/example/Pictures/ui-shots' }
    ];
    let pickCalls = 0;
    const pickDirectory = async () => {
      pickCalls += 1;
      return queue.shift() || null;
    };

    settingsPage.open('backends');
    const { SettingsView } = createSettingsView({ UI, store, pickDirectory });
    const render = () => expand(R.createElement(SettingsView, {}));
    findByTestId(render(), 'agysub-gemini-image-folders-toggle').props.onClick();
    let tree = render();

    const geminiCard = findByTestId(tree, 'agysub-backend-card-gemini-desktop');
    assert.ok(geminiCard);
    assert.equal(findByTestId(geminiCard, 'agysub-gemini-guard-tz').props.placeholder, '留空关闭，如 ~/.config/my-tz');
    const cardText = textOf(geminiCard);
    assert.match(cardText, /Gemini Task → Folders/);
    assert.match(cardText, /图片专用目录/);
    assert.match(cardText, /允许 Gemini 修改目录内容/);
    assert.match(cardText, /仅在看图时连接/);

    const approvalNote = findByTestId(geminiCard, 'agysub-gemini-approval-note');
    assert.ok(approvalNote);
    assert.match(textOf(approvalNote), /撤销授权/);
    assert.match(textOf(approvalNote), /移除登记只停止自动连接/);

    // Defaults: visionAutoConnect=true, visionFolders=[], picker button shown, manual input hidden
    const autoSwitch = findByTestId(geminiCard, 'agysub-gemini-vision-autoconnect');
    assert.equal(autoSwitch.props['aria-checked'], true);
    assert.ok(findByTestId(geminiCard, 'agysub-gemini-vision-empty'));
    assert.equal(findByTestId(geminiCard, 'agysub-gemini-vision-manual-input'), null);

    const flushAsync = () => new Promise(resolve => setImmediate(resolve));

    // Add via pickDirectory
    const addBtn = findByTestId(geminiCard, 'agysub-gemini-vision-add-btn');
    addBtn.props.onClick();
    await flushAsync();
    tree = render();
    assert.equal(pickCalls, 1);

    const pathNodes = findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-vision-folder-path');
    assert.equal(pathNodes.length, 1);
    assert.equal(textOf(pathNodes[0]), longPath);
    assert.equal(pathNodes[0].props.title, longPath);
    assert.equal(pathNodes[0].props.style.minWidth, 0);
    assert.equal(pathNodes[0].props.style.overflow, 'hidden');
    assert.equal(pathNodes[0].props.style.textOverflow, 'ellipsis');
    assert.equal(pathNodes[0].props.style.whiteSpace, 'nowrap');

    // Cancel pickDirectory -> no change
    findByTestId(tree, 'agysub-gemini-vision-add-btn').props.onClick();
    await flushAsync();
    tree = render();
    assert.equal(findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-vision-folder-item').length, 1);

    // Add second directory, then remove first
    findByTestId(tree, 'agysub-gemini-vision-add-btn').props.onClick();
    await flushAsync();
    tree = render();
    assert.equal(findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-vision-folder-item').length, 2);

    const removeBtns = findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-vision-remove-btn');
    removeBtns[0].props.onClick();
    tree = render();
    const remaining = findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-vision-folder-path').map(textOf);
    assert.deepEqual(remaining, ['/Users/example/Pictures/ui-shots']);

    // Toggle visionAutoConnect off
    findByTestId(tree, 'agysub-gemini-vision-autoconnect').props.onClick();
    tree = render();
    assert.equal(findByTestId(tree, 'agysub-gemini-vision-autoconnect').props['aria-checked'], false);

    // Save persists via store.saveSettings
    findByTestId(tree, 'agysub-settings-save').props.onClick();
    await flushAsync();
    assert.equal(saves.length, 1);
    assert.deepEqual(saves[0].platforms['gemini-desktop'].visionFolders, ['/Users/example/Pictures/ui-shots']);
    assert.equal(saves[0].platforms['gemini-desktop'].visionAutoConnect, false);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Gemini vision folders fallback manual input preserves unsaved drafts and enforces 12-item cap', () => {
  const prevDoc = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  try {
    const { R, expand, flushEffects } = createMiniReact();
    const UI = createUiKit({ React: R });
    const initialFolders = Array.from({ length: 11 }, (_, i) => `/Users/example/shots-${i}`);
    const { store } = createStore({ folderAccess: 'workspace', visionFolders: initialFolders, visionAutoConnect: true });

    settingsPage.open('backends');
    const { SettingsView } = createSettingsView({ UI, store });
    const render = () => expand(R.createElement(SettingsView, {}));
    findByTestId(render(), 'agysub-gemini-image-folders-toggle').props.onClick();
    let tree = render();
    flushEffects();

    // Typing into manual input is NOT overwritten when liveSettings refreshes while !dirty
    const input = findByTestId(tree, 'agysub-gemini-vision-manual-input');
    assert.ok(input);
    input.props.onChange({ target: { value: 'relative/not-valid' } });
    tree = render();

    store.state.settings = structuredClone(store.state.settings);
    tree = render();
    flushEffects();
    tree = render();
    assert.equal(findByTestId(tree, 'agysub-gemini-vision-manual-input').props.value, 'relative/not-valid');

    // Submitting invalid relative path shows error and keeps input draft intact
    findByTestId(tree, 'agysub-gemini-vision-manual-add-btn').props.onClick();
    tree = render();
    assert.ok(findByTestId(tree, 'agysub-gemini-vision-error'));
    assert.equal(findByTestId(tree, 'agysub-gemini-vision-manual-input').props.value, 'relative/not-valid');

    // Edit gemini maxConcurrent draft, then add 12th folder -> maxConcurrent draft is NOT overwritten
    findByTestId(tree, 'agysub-gemini-max-concurrent').props.onChange({ target: { value: '5' } });
    findByTestId(tree, 'agysub-gemini-vision-manual-input').props.onChange({ target: { value: '/Users/example/shots-11/' } });
    tree = render();
    findByTestId(tree, 'agysub-gemini-vision-manual-add-btn').props.onClick();
    tree = render();

    assert.equal(findByTestId(tree, 'agysub-gemini-max-concurrent').props.value, '5');
    assert.equal(findByTestId(tree, 'agysub-gemini-vision-manual-input').props.value, '');
    assert.equal(findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-vision-folder-item').length, 12);
    assert.equal(findByTestId(tree, 'agysub-gemini-vision-manual-input').props.disabled, true);
    assert.equal(findByTestId(tree, 'agysub-gemini-vision-manual-add-btn').props.disabled, true);
  } finally {
    globalThis.document = prevDoc;
  }
});
