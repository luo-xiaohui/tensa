import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCodexBackend, parseCodexModelsCache } from '../src/backends/codex/index.mjs';
import { ModelWindowRegistry } from '../src/shared/context-window.mjs';
import { MODEL_CATALOG } from '../src/shared/model-catalog.mjs';

test('parseCodexModelsCache filters hidden/unsafe models, sorts by priority, and preserves efforts', () => {
  const parsed = parseCodexModelsCache(JSON.stringify({
    models: [
      {
        slug: 'gpt-6.2-sol',
        display_name: 'GPT-6.2-Sol',
        visibility: 'list',
        priority: 2,
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'ultra' }]
      },
      {
        slug: 'gpt-reserve',
        display_name: 'GPT-Reserve',
        visibility: 'hide',
        priority: 1,
        supported_reasoning_levels: [{ effort: 'high' }]
      },
      {
        slug: 'gpt-6.3-astra',
        display_name: 'GPT-6.3-Astra',
        visibility: 'list',
        priority: 1,
        supported_reasoning_levels: [
          { effort: 'low' },
          { effort: 'xhigh' },
          { effort: 'persistent' },
          { effort: '--bad' }
        ]
      },
      {
        slug: '--inject',
        display_name: 'Bad',
        visibility: 'list',
        priority: 0,
        supported_reasoning_levels: [{ effort: 'low' }]
      }
    ]
  }));

  assert.deepEqual(parsed, [
    { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['low', 'xhigh', 'persistent'] },
    { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: ['low', 'high', 'ultra'] }
  ]);
  assert.deepEqual(parseCodexModelsCache('not json'), []);
  assert.deepEqual(parseCodexModelsCache({ models: [] }), []);
});

test('createCodexBackend().getModels() reads CODEX_HOME/models_cache.json, refreshes on mtime change, and falls back safely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-models-'));
  const prevCodexHome = process.env.CODEX_HOME;
  try {
    process.env.CODEX_HOME = dir;
    const backend = createCodexBackend();

    // Missing cache file falls back to static MODEL_CATALOG.codex (which now includes gpt-6.3-astra)
    const fallback = backend.getModels({});
    assert.ok(fallback.some(m => m.id === 'gpt-6.3-astra'));
    assert.deepEqual(fallback, MODEL_CATALOG.codex);

    const cachePath = join(dir, 'models_cache.json');
    writeFileSync(cachePath, JSON.stringify({
      models: [
        { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', priority: 1, supported_reasoning_levels: [{ effort: 'high' }, { effort: 'persistent' }] }
      ]
    }), 'utf8');
    const first = backend.getModels({});
    assert.deepEqual(first, [{ id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['high', 'persistent'] }]);

    // Updating the file refreshes the mtime/size cache automatically
    writeFileSync(cachePath, JSON.stringify({
      models: [
        { slug: 'gpt-6.4-nova', display_name: 'GPT-6.4-Nova', visibility: 'list', priority: 1, supported_reasoning_levels: [{ effort: 'xhigh' }] },
        { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', priority: 2, supported_reasoning_levels: [{ effort: 'high' }] }
      ]
    }), 'utf8');
    const future = new Date(Date.now() + 5000);
    utimesSync(cachePath, future, future);
    const second = backend.getModels({});
    assert.deepEqual(second.map(m => m.id), ['gpt-6.4-nova', 'gpt-6.3-astra']);
  } finally {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ModelWindowRegistry resolves family defaults for gpt-6.3-astra (272k) and gpt-6.2-sol (500k)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-win-'));
  try {
    const reg = new ModelWindowRegistry(join(dir, 'model-windows.json'));
    assert.equal(reg.resolve('codex', 'gpt-6.3-astra').contextWindow, 272_000);
    assert.equal(reg.resolve('codex', 'gpt-6.2-sol').contextWindow, 500_000);
    assert.equal(reg.resolve('codex', 'gpt-6.1-terra').contextWindow, 500_000);
    assert.equal(reg.resolve('codex', 'gpt-6-luna').contextWindow, 272_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
