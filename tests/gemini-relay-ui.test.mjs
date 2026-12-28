import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { createUiKit } from '../src/ui/native/bindings.mjs';
import {
  GEMINI_RELAY_FOLDERS_MAX,
  createSettingsView,
  normalizeRelayFolders
} from '../src/ui/native/components/settings-view.mjs';

import {createMiniReact,findAll,findByTestId,textOf,createStore} from './gemini-settings-harness.mjs';

test('normalizeRelayFolders defaults to [], validates, NFC-lowercase dedupes/rejects nesting, and caps at 2', () => {
  assert.equal(GEMINI_RELAY_FOLDERS_MAX, 2);
  assert.deepEqual(normalizeRelayFolders(undefined), []);
  assert.deepEqual(normalizeRelayFolders(null), []);
  assert.deepEqual(normalizeRelayFolders('/Users/example/relay-1'), []);

  const nfcCafe = '/Users/example/caf\u00e9';
  const nfdCafeUpper = '/Users/example/CAFE\u0301';
  const raw = [
    `  ${nfcCafe}///  `,
    nfdCafeUpper,
    `/other${nfcCafe}`,
    `${nfcCafe}/nested`,
    'relative/relay',
    '/',
    '/Users/example/../secret',
    '/Users/example/relay-2/',
    '/Users/example/relay-3'
  ];
  assert.deepEqual(normalizeRelayFolders(raw), [nfcCafe, '/Users/example/relay-2']);
});

test('Gemini relay folders UI with pickDirectory: add, cancel, duplicate, error, 2-item cap, remove, and save', async () => {
  const prevDoc = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  try {
    const { R, expand } = createMiniReact();
    const UI = createUiKit({ React: R });
    const { store, saves } = createStore({ folderAccess: 'workspace' });
    const longPath = '/Users/example/Documents/gemini-relay-slots/dedicated-empty-slot-alpha-01';
    const queue = [
      { path: `${longPath}/` },
      { cancelled: true },
      { canceled: true },
      { path: longPath.toUpperCase() },
      new Error('Picker unavailable'),
      { path: '/Users/example/Documents/gemini-relay-beta/' }
    ];
    let pickCalls = 0;
    const pickDirectory = async () => {
      pickCalls += 1;
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return next || null;
    };

    settingsPage.open('backends');
    const { SettingsView } = createSettingsView({ UI, store, pickDirectory });
    const render = () => expand(R.createElement(SettingsView, {}));
    findByTestId(render(), 'agysub-gemini-image-folders-toggle').props.onClick();
    let tree = render();

    const geminiCard = findByTestId(tree, 'agysub-backend-card-gemini-desktop');
    assert.ok(geminiCard);
    const cardText = textOf(geminiCard);
    assert.match(cardText, /同时控制图片目录与中转目录/);
    assert.match(cardText, /图片中转目录（0\/2）/);
    assert.match(cardText, /项目外/);
    assert.match(cardText, /专用空目录/);
    assert.match(cardText, /一次只供一个任务/);
    assert.match(cardText, /完成后清理/);
    assert.match(cardText, /日常看图无需设置中转目录/);

    assert.ok(findByTestId(geminiCard, 'agysub-gemini-relay-empty'));
    assert.equal(findByTestId(geminiCard, 'agysub-gemini-relay-manual-input'), null);

    const flushAsync = () => new Promise(resolve => setImmediate(resolve));

    // 1. Add first relay folder
    findByTestId(tree, 'agysub-gemini-relay-add-btn').props.onClick();
    await flushAsync();
    tree = render();
    assert.equal(pickCalls, 1);

    const pathNodes = findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-relay-folder-path');
    assert.equal(pathNodes.length, 1);
    assert.equal(textOf(pathNodes[0]), longPath);
    assert.equal(pathNodes[0].props.title, longPath);
    assert.equal(pathNodes[0].props.style.overflow, 'hidden');
    assert.equal(pathNodes[0].props.style.textOverflow, 'ellipsis');

    // 2. Cancel picker (cancelled & canceled) -> no change, no error
    findByTestId(tree, 'agysub-gemini-relay-add-btn').props.onClick();
    await flushAsync();
    tree = render();
    findByTestId(tree, 'agysub-gemini-relay-add-btn').props.onClick();
    await flushAsync();
    tree = render();
    assert.equal(findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-relay-folder-item').length, 1);
    assert.equal(findByTestId(tree, 'agysub-gemini-relay-error'), null);

    // 3. Case-insensitive duplicate path -> error shown, list unchanged
    findByTestId(tree, 'agysub-gemini-relay-add-btn').props.onClick();
    await flushAsync();
    tree = render();
    assert.equal(findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-relay-folder-item').length, 1);
    assert.match(textOf(findByTestId(tree, 'agysub-gemini-relay-error')), /已在图片中转目录列表中/);

    // 4. Picker failure -> error shown
    findByTestId(tree, 'agysub-gemini-relay-add-btn').props.onClick();
    await flushAsync();
    tree = render();
    assert.match(textOf(findByTestId(tree, 'agysub-gemini-relay-error')), /Picker unavailable/);

    // 5. Add second relay folder -> cap (2/2) reached, button disabled, error cleared
    findByTestId(tree, 'agysub-gemini-relay-add-btn').props.onClick();
    await flushAsync();
    tree = render();
    assert.equal(findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-relay-folder-item').length, 2);
    assert.equal(findByTestId(tree, 'agysub-gemini-relay-error'), null);
    assert.equal(findByTestId(tree, 'agysub-gemini-relay-add-btn').props.disabled, true);
    assert.match(textOf(findByTestId(tree, 'agysub-backend-card-gemini-desktop')), /图片中转目录（2\/2）/);

    // 6. Remove first folder -> re-enabled, count 1/2
    const removeBtns = findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-relay-remove-btn');
    removeBtns[0].props.onClick();
    tree = render();
    assert.equal(findByTestId(tree, 'agysub-gemini-relay-add-btn').props.disabled, false);
    assert.deepEqual(
      findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-relay-folder-path').map(textOf),
      ['/Users/example/Documents/gemini-relay-beta']
    );

    // 7. Save persists platforms['gemini-desktop'].relayFolders
    findByTestId(tree, 'agysub-settings-save').props.onClick();
    await flushAsync();
    assert.equal(saves.length, 1);
    assert.deepEqual(saves[0].platforms['gemini-desktop'].relayFolders, ['/Users/example/Documents/gemini-relay-beta']);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Gemini folder conflict validation: NFC lowercase & nesting blocked for relay, vision-vs-vision nesting allowed, reset works', async () => {
  const prevDoc = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  try {
    const { R, expand, flushEffects } = createMiniReact();
    const UI = createUiKit({ React: R });
    const nfcVision = '/Users/example/Pictures/Caf\u00e9';
    const nfdVisionLower = '/Users/example/pictures/cafe\u0301';
    const { store, saves } = createStore({
      folderAccess: 'workspace',
      visionFolders: [nfcVision],
      relayFolders: ['/Users/example/relay-1/', '/Users/example/relay-1', '/Users/example/relay-2', '/Users/example/relay-3']
    });

    const queue = [
      // Attempt 1 (relay): same path as visionFolders (NFD + lowercase) -> conflict error
      { path: nfdVisionLower },
      // Attempt 2 (relay): child of visionFolders -> conflict error
      { path: `${nfcVision}/sub` },
      // Attempt 3 (relay): parent of visionFolders -> conflict error
      { path: '/Users/example/Pictures' },
      // Attempt 4 (relay): child of existing relay-1 (case-insensitive) -> conflict error
      { path: '/Users/example/RELAY-1/inner' },
      // Attempt 5 (relay): valid disjoint folder -> succeeds
      { path: '/Users/example/relay-clean' },
      // Attempt 6 (vision): same path as relay-1 (case-insensitive) -> conflict error
      { path: '/Users/example/RELAY-1' },
      // Attempt 7 (vision): child of relay-clean -> conflict error
      { path: '/Users/example/relay-clean/child' },
      // Attempt 8 (vision): parent of relay-clean -> conflict error
      { path: '/Users/example' },
      // Attempt 9 (vision): nested inside existing vision folder -> allowed
      { path: `${nfcVision}/sub-shots` }
    ];
    const pickDirectory = async () => queue.shift() || null;

    settingsPage.open('backends');
    const { SettingsView } = createSettingsView({ UI, store, pickDirectory });
    const render = () => expand(R.createElement(SettingsView, {}));
    findByTestId(render(), 'agysub-gemini-image-folders-toggle').props.onClick();
    let tree = render();
    flushEffects();

    // Echoes normalized & capped relayFolders independently from visionFolders
    assert.deepEqual(
      findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-relay-folder-path').map(textOf),
      ['/Users/example/relay-1', '/Users/example/relay-2']
    );
    assert.deepEqual(
      findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-vision-folder-path').map(textOf),
      [nfcVision]
    );

    const flushAsync = () => new Promise(resolve => setImmediate(resolve));

    // Remove second relay folder so relay slot is open (1/2)
    findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-relay-remove-btn')[1].props.onClick();
    tree = render();

    // Attempts 1-3: relay conflicts with vision (same NFC lowercase, child, parent)
    for (let i = 0; i < 3; i += 1) {
      findByTestId(tree, 'agysub-gemini-relay-add-btn').props.onClick();
      await flushAsync();
      tree = render();
      assert.match(textOf(findByTestId(tree, 'agysub-gemini-relay-error')), /路径冲突/);
      assert.deepEqual(
        findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-relay-folder-path').map(textOf),
        ['/Users/example/relay-1']
      );
    }

    // Attempt 4: relay nested inside existing relay-1
    findByTestId(tree, 'agysub-gemini-relay-add-btn').props.onClick();
    await flushAsync();
    tree = render();
    assert.match(textOf(findByTestId(tree, 'agysub-gemini-relay-error')), /路径冲突/);
    assert.deepEqual(
      findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-relay-folder-path').map(textOf),
      ['/Users/example/relay-1']
    );

    // Attempt 5: disjoint relay folder succeeds
    findByTestId(tree, 'agysub-gemini-relay-add-btn').props.onClick();
    await flushAsync();
    tree = render();
    assert.equal(findByTestId(tree, 'agysub-gemini-relay-error'), null);
    assert.deepEqual(
      findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-relay-folder-path').map(textOf),
      ['/Users/example/relay-1', '/Users/example/relay-clean']
    );

    // Attempts 6-8: vision conflicts with relay (same, child, parent)
    for (let i = 0; i < 3; i += 1) {
      findByTestId(tree, 'agysub-gemini-vision-add-btn').props.onClick();
      await flushAsync();
      tree = render();
      assert.match(textOf(findByTestId(tree, 'agysub-gemini-vision-error')), /路径冲突/);
      assert.deepEqual(
        findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-vision-folder-path').map(textOf),
        [nfcVision]
      );
    }

    // Attempt 9: vision-vs-vision nesting is allowed
    findByTestId(tree, 'agysub-gemini-vision-add-btn').props.onClick();
    await flushAsync();
    tree = render();
    assert.equal(findByTestId(tree, 'agysub-gemini-vision-error'), null);
    assert.deepEqual(
      findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-vision-folder-path').map(textOf),
      [nfcVision, `${nfcVision}/sub-shots`]
    );

    // Save persists both independently
    findByTestId(tree, 'agysub-settings-save').props.onClick();
    await flushAsync();
    assert.equal(saves.length, 1);
    assert.deepEqual(saves[0].platforms['gemini-desktop'].visionFolders, [nfcVision, `${nfcVision}/sub-shots`]);
    assert.deepEqual(saves[0].platforms['gemini-desktop'].relayFolders, ['/Users/example/relay-1', '/Users/example/relay-clean']);

    // Remove a relay folder then click 还原 -> restores saved relayFolders
    tree = render();
    findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-relay-remove-btn')[0].props.onClick();
    tree = render();
    const resetBtn = findAll(tree, n => n?.type === 'button' && textOf(n) === '还原')[0];
    assert.ok(resetBtn);
    resetBtn.props.onClick();
    tree = render();
    assert.deepEqual(
      findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-relay-folder-path').map(textOf),
      ['/Users/example/relay-1', '/Users/example/relay-clean']
    );
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Shared Finder picker ref blocks double-click and disables both add buttons while open', async () => {
  const prevDoc = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  try {
    const { R, expand } = createMiniReact();
    const UI = createUiKit({ React: R });
    const { store } = createStore({ folderAccess: 'workspace' });

    let resolvePick;
    let pickCalls = 0;
    const pickDirectory = () => {
      pickCalls += 1;
      return new Promise(resolve => {
        resolvePick = resolve;
      });
    };

    settingsPage.open('backends');
    const { SettingsView } = createSettingsView({ UI, store, pickDirectory });
    const render = () => expand(R.createElement(SettingsView, {}));
    findByTestId(render(), 'agysub-gemini-image-folders-toggle').props.onClick();
    let tree = render();

    const relayBtn = findByTestId(tree, 'agysub-gemini-relay-add-btn');
    const visionBtn = findByTestId(tree, 'agysub-gemini-vision-add-btn');

    // Synchronous double-click on relay + immediate click on vision before re-render
    relayBtn.props.onClick();
    relayBtn.props.onClick();
    visionBtn.props.onClick();
    assert.equal(pickCalls, 1);

    // While picker is open, BOTH buttons are disabled; only active button shows 选择中…
    tree = render();
    assert.equal(findByTestId(tree, 'agysub-gemini-relay-add-btn').props.disabled, true);
    assert.equal(findByTestId(tree, 'agysub-gemini-vision-add-btn').props.disabled, true);
    assert.equal(textOf(findByTestId(tree, 'agysub-gemini-relay-add-btn')), '选择中…');
    assert.equal(textOf(findByTestId(tree, 'agysub-gemini-vision-add-btn')), '添加目录');

    // Resolve picker -> both buttons re-enabled
    resolvePick({ path: '/Users/example/relay-slot-1' });
    await new Promise(resolve => setImmediate(resolve));
    tree = render();
    assert.equal(findByTestId(tree, 'agysub-gemini-relay-add-btn').props.disabled, false);
    assert.equal(findByTestId(tree, 'agysub-gemini-vision-add-btn').props.disabled, false);
    assert.deepEqual(
      findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-relay-folder-path').map(textOf),
      ['/Users/example/relay-slot-1']
    );
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Gemini relay folders fallback manual input validates and enforces 2-item cap', () => {
  const prevDoc = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  try {
    const { R, expand, flushEffects } = createMiniReact();
    const UI = createUiKit({ React: R });
    const { store } = createStore({ folderAccess: 'workspace', relayFolders: ['/Users/example/relay-1'] });

    settingsPage.open('backends');
    const { SettingsView } = createSettingsView({ UI, store });
    const render = () => expand(R.createElement(SettingsView, {}));
    findByTestId(render(), 'agysub-gemini-image-folders-toggle').props.onClick();
    let tree = render();
    flushEffects();

    // Invalid relative path -> error shown, input preserved
    const input = findByTestId(tree, 'agysub-gemini-relay-manual-input');
    assert.ok(input);
    input.props.onChange({ target: { value: 'relative/relay' } });
    tree = render();
    findByTestId(tree, 'agysub-gemini-relay-manual-add-btn').props.onClick();
    tree = render();
    assert.ok(findByTestId(tree, 'agysub-gemini-relay-error'));
    assert.equal(findByTestId(tree, 'agysub-gemini-relay-manual-input').props.value, 'relative/relay');

    // Add valid second folder -> cap reached, input cleared and disabled
    findByTestId(tree, 'agysub-gemini-relay-manual-input').props.onChange({ target: { value: '/Users/example/relay-2/' } });
    tree = render();
    findByTestId(tree, 'agysub-gemini-relay-manual-add-btn').props.onClick();
    tree = render();

    assert.equal(findByTestId(tree, 'agysub-gemini-relay-error'), null);
    assert.equal(findByTestId(tree, 'agysub-gemini-relay-manual-input').props.value, '');
    assert.equal(findByTestId(tree, 'agysub-gemini-relay-manual-input').props.disabled, true);
    assert.equal(findByTestId(tree, 'agysub-gemini-relay-manual-add-btn').props.disabled, true);
    assert.deepEqual(
      findAll(tree, n => n?.props?.['data-testid'] === 'agysub-gemini-relay-folder-path').map(textOf),
      ['/Users/example/relay-1', '/Users/example/relay-2']
    );
  } finally {
    globalThis.document = prevDoc;
  }
});
