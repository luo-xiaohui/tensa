import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ModelPricingService, estimateCost, findPrice, parsePrices } from '../src/core/model-pricing.mjs';
import { MODEL_PRICES } from '../src/shared/model-prices.mjs';

const HOUR = 3_600_000;
const catalog = (over = {}) => ({
  openai: { models: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`gpt-${i}`, { cost: { input: 1, output: 2, cache_read: 0.1 } }])) },
  anthropic: { models: { 'claude-x': { cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 } }, broken: { cost: { input: 'free', output: 1 } }, unpriced: {} } },
  other: { models: { 'gpt-elsewhere': { cost: { input: 9, output: 9 } } } },
  ...over
});
const reply = (body, { status = 200, etag = '"v1"' } = {}) => new Response(status === 304 ? null : JSON.stringify(body), { status, headers: { etag } });

function setup(t, answers) {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-prices-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requests = [];
  let time = Date.parse('2027-01-10');
  const options = {
    cachePath: join(dir, 'model-prices.json'), now: () => time,
    fetchImpl: async (url, init) => {
      requests.push([url, init]);
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer;
    }
  };
  return { options, requests, wait: ms => { time += ms; }, service: new ModelPricingService(options) };
}

test('only the plain prices of the providers Tensa runs are kept', () => {
  const prices = parsePrices(catalog());
  assert.deepEqual(prices['claude-x'], [4, 20, 0.2, 5]);
  assert.deepEqual(prices['gpt-1'], [1, 2, 0.1, null]);
  for (const id of ['broken', 'unpriced', 'gpt-elsewhere']) assert.equal(prices[id], undefined, id);
  assert.throws(() => parsePrices({ openai: { models: {} } }), { code: 'invalid-prices' });
});

test('a model is priced under its exact name first, then without effort, date or window suffix', () => {
  const prices = { 'gemini-4-neon': [3, 15, 0.15, null], 'claude-haiku-4-5': [1, 5, 0.1, 1.25], 'gpt-5-high': [7, 7, 7, 7], 'gpt-5': [1, 1, 1, 1] };
  const name = model => findPrice(prices, model)?.id ?? null;
  assert.equal(name('gemini-4-neon-xhigh'), 'gemini-4-neon');
  assert.equal(name('claude-haiku-4-5-20251001'), 'claude-haiku-4-5');
  assert.equal(name('Claude-Haiku-4-5[1m]'), 'claude-haiku-4-5');
  assert.equal(name('gpt-5-high'), 'gpt-5-high');
  for (const unknown of ['', null, 'active', 'gemini-4', 'constructor', '<synthetic>']) assert.equal(name(unknown), null, String(unknown));
});

test('the estimate matches what Claude itself reported for a month of real runs', () => {
  // 201 runs of claude-opus-5-5 with one-hour cache writes; Claude reported 369.62 dollars for 200 of them.
  const cost = estimateCost(MODEL_PRICES['claude-opus-5-5'], {
    input: 7936, cacheRead: 485_520_845, cacheCreate: 17_805_486, cacheCreate1h: 17_805_486, output: 6_266_193
  });
  assert.ok(Math.abs(cost - 369.62) / 369.62 < 0.02, String(cost));
  // Without a write price a five-minute write costs 1.25 times the input.
  assert.equal(estimateCost([4, 0, null, null], { input: 0, cacheRead: 1e6, cacheCreate: 1e6, cacheCreate1h: 0, output: 0 }), 4 + 5);
});

test('a refresh is saved, reused with its etag, and survives a restart', async t => {
  const { service, options, requests, wait } = setup(t, [reply(catalog()), reply(null, { status: 304 })]);
  assert.equal(service.status().stale, true, 'the shipped list has never been checked');
  assert.equal(findPrice(service.prices(), 'claude-x'), null);
  await service.refresh();
  assert.equal(service.status().stale, false);
  assert.ok(findPrice(service.prices(), 'claude-x'));
  assert.ok(findPrice(service.prices(), 'claude-opus-5-6'), 'models the download lacks keep their shipped price');
  assert.deepEqual(Object.keys(requests[0][1].headers), ['accept'], 'nothing about the user is sent');

  wait(25 * HOUR);
  const restarted = new ModelPricingService(options);
  assert.equal(restarted.status().stale, true);
  await restarted.refresh();
  assert.equal(requests[1][1].headers['if-none-match'], '"v1"');
  assert.equal(restarted.status().stale, false);
  assert.ok(findPrice(restarted.prices(), 'claude-x'));
});

test('a failed or damaged download keeps the last good prices and says so', async t => {
  const { service, options } = setup(t, [reply(catalog()), Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), reply({ openai: {} }), reply({}, { status: 500 })]);
  await service.refresh();
  for (const reason of [/ECONNREFUSED/, /不完整/, /HTTP 500/]) {
    const status = await service.refresh();
    assert.match(status.error, reason);
    assert.ok(findPrice(service.prices(), 'claude-x'));
  }
  assert.doesNotMatch(readFileSync(options.cachePath, 'utf8'), /ECONNREFUSED/);
  writeFileSync(options.cachePath, '{ half a file');
  assert.ok(findPrice(new ModelPricingService(options).prices(), 'gpt-6.3-astra'), 'a broken cache falls back to the shipped list');
});

test('turning automatic updates off is remembered', t => {
  const { service, options } = setup(t, []);
  service.setAuto(false);
  assert.equal(new ModelPricingService(options).status().auto, false);
});

test('reported costs stay as they are, unreported ones are estimated, and unknown models are counted', t => {
  const { service } = setup(t, []);
  const unpriced = { runs: 2, input: 1e6, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, output: 1e6 };
  const none = { ...unpriced, runs: 0, input: 0, output: 0 };
  const { cells, pricing } = service.apply({ cells: [
    { backend: 'claude', model: 'claude-opus-5-6', totalTokens: 10, costUsd: 1.5, unpriced: none },
    { backend: 'codex', model: 'gpt-6.2-sol', totalTokens: 2e6, costUsd: null, unpriced },
    { backend: 'codex', model: 'gpt-secret', totalTokens: 5, costUsd: null, unpriced },
    { backend: 'gemini-desktop', model: 'neon', totalTokens: 0, costUsd: null, unpriced: none }
  ] });
  assert.deepEqual(cells.map(c => [c.costUsd, c.estimatedCostUsd, c.unpricedRuns]), [[1.5, 0, 0], [12, 12, 0], [null, 0, 2], [null, 0, 0]]);
  assert.ok(cells.every(c => !('unpriced' in c)));
  assert.deepEqual(pricing.models.map(m => [m.model, m.pricedAs]), [['gpt-6.2-sol', 'gpt-6.2-sol'], ['claude-opus-5-6', 'claude-opus-5-6'], ['gpt-secret', '']]);
  assert.deepEqual(service.apply({ error: 'x' }), { error: 'x' });
});
