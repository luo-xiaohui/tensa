/**
 * Turns token counts into an estimated cost for backends that report none.
 *
 * Prices ship with each version and can be refreshed from models.dev. The request carries nothing
 * about the user, and it is only made when the usage page asks for it.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { classifyNetworkError, formatNetworkErrorBrief } from '../shared/network-error.mjs';
import { createNetworkFetch } from '../shared/network-transport.mjs';
import { createSystemProxyCache } from '../shared/proxy-policy.mjs';
import { MODEL_PRICES, MODEL_PRICES_DATE } from '../shared/model-prices.mjs';

export const PRICE_SOURCE = 'models.dev';
const PRICE_URL = 'https://models.dev/api.json';
const PROVIDERS = ['anthropic', 'openai', 'google'];
const MAX_BYTES = 48 * 1024 * 1024;
const TIMEOUT_MS = 45_000;
const STALE_MS = 24 * 3_600_000;
const SHIPPED_AT = Date.parse(MODEL_PRICES_DATE);
const EFFORT_RE = /-(?:minimal|low|medium|high|xhigh|max|ultra)$/;
class PricingError extends Error {}

const price = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 100_000 ? value : null);

/** Keeps the plain per-token prices of the providers Tensa can run; everything else in the file is ignored. */
export function parsePrices(json) {
  const out = {};
  for (const provider of PROVIDERS) {
    for (const [id, model] of Object.entries(json?.[provider]?.models ?? {})) {
      const cost = model?.cost;
      const input = price(cost?.input), output = price(cost?.output);
      if (!/^[a-z0-9][a-z0-9._-]{1,80}$/i.test(id) || input == null || output == null) continue;
      out[id.toLowerCase()] = [input, output, price(cost.cache_read), price(cost.cache_write)];
    }
  }
  // A page that parses but lost our providers must not wipe good prices.
  if (Object.keys(out).length < 10) throw Object.assign(new PricingError('价目表内容不完整。'), { code: 'invalid-prices' });
  return out;
}

/** `gemini-4-neon-high`, `claude-haiku-4-5-20251001` and `claude-opus-5-6[1m]` are priced like their base model. */
export function findPrice(prices, model) {
  let id = String(model || '').trim().toLowerCase().replace(/^.*\//, '').replace(/\[[^\]]*\]$/, '');
  for (let i = 0; id && i < 3; i++) {
    if (Object.hasOwn(prices, id)) return { id, price: prices[id] };
    const shorter = id.replace(EFFORT_RE, '');
    const next = shorter !== id ? shorter : id.replace(/-\d{8}$/, '');
    if (next === id) break;
    id = next;
  }
  return null;
}

/** Cost of tokens nobody priced. A one-hour cache write costs twice the input, a five-minute one 1.25 times. */
export function estimateCost([input, output, cacheRead, cacheWrite], t) {
  const shortWrite = cacheWrite ?? input * 1.25;
  const long = Math.min(t.cacheCreate1h, t.cacheCreate);
  return (t.input * input + t.output * output + t.cacheRead * (cacheRead ?? input)
    + (t.cacheCreate - long) * shortWrite + long * input * 2) / 1e6;
}

export class ModelPricingService {
  constructor({ cachePath = '', fetchImpl, env = process.env, systemProxyCache = null, now = () => Date.now() } = {}) {
    Object.assign(this, { cachePath, env, now, pending: null });
    this.fetchImpl = fetchImpl ?? null;
    this.systemProxyCache = systemProxyCache || createSystemProxyCache({ ttlMs: 30000 });
    this.cache = { etag: '', updatedAt: 0, checkedAt: 0, auto: true, error: '', prices: null };
    try {
      const saved = JSON.parse(readFileSync(cachePath, 'utf8'));
      const prices = Object.fromEntries(Object.entries(saved.prices ?? {}).filter(([, p]) =>
        Array.isArray(p) && p.length === 4 && price(p[0]) != null && price(p[1]) != null));
      this.cache.auto = saved.auto !== false;
      if (Object.keys(prices).length && saved.updatedAt > 0) {
        Object.assign(this.cache, { prices, updatedAt: saved.updatedAt, checkedAt: saved.checkedAt || saved.updatedAt, etag: String(saved.etag || '') });
      }
    } catch {}
  }

  /** The newer of the downloaded and the shipped list; the shipped one fills in models the other lacks. */
  prices() {
    const { prices, updatedAt } = this.cache;
    if (!prices) return MODEL_PRICES;
    return updatedAt >= SHIPPED_AT ? { ...MODEL_PRICES, ...prices } : { ...prices, ...MODEL_PRICES };
  }

  status() {
    const { auto, error, checkedAt, updatedAt } = this.cache;
    return { source: PRICE_SOURCE, auto, error, updatedAt: Math.max(updatedAt, SHIPPED_AT), stale: this.now() - checkedAt > STALE_MS };
  }

  setAuto(auto) {
    this.cache.auto = Boolean(auto);
    this.save();
  }

  save() {
    if (!this.cachePath) return;
    const temp = `${this.cachePath}.tmp.${process.pid}`;
    try {
      mkdirSync(dirname(this.cachePath), { recursive: true, mode: 0o700 });
      const { error: _error, ...data } = this.cache;
      writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
      renameSync(temp, this.cachePath);
    } catch { rmSync(temp, { force: true }); }
  }

  refresh() {
    this.pending ??= this.download().finally(() => { this.pending = null; });
    return this.pending;
  }

  async download() {
    try {
      const fetchImpl = this.fetchImpl ?? createNetworkFetch({
        env: this.env, resource: 'pricing', systemProxyCache: this.systemProxyCache
      });
      const headers = { accept: 'application/json' };
      if (this.cache.etag && this.cache.prices) headers['if-none-match'] = this.cache.etag;
      const response = await fetchImpl(PRICE_URL, {
        redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(TIMEOUT_MS), headers
      });
      if (response.status === 304) {
        if (!this.cache.prices || !headers['if-none-match']) throw new PricingError('意外收到 HTTP 304。');
        this.cache.updatedAt = this.now();
      } else {
        if (response.status !== 200) {
          await response.body?.cancel?.().catch(() => {});
          throw new PricingError(`HTTP ${Number(response.status)}`);
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.length;
          if (size > MAX_BYTES) throw new PricingError('价目表过大。');
          chunks.push(chunk);
        }
        let catalog;
        try { catalog = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { throw new PricingError('价目表格式无效。'); }
        this.cache.prices = parsePrices(catalog);
        this.cache.etag = response.headers.get('etag') || '';
        this.cache.updatedAt = this.now();
      }
      this.cache.checkedAt = this.now();
      this.cache.error = '';
      this.save();
    } catch (error) {
      const reason = error instanceof PricingError ? error.message
        : formatNetworkErrorBrief(classifyNetworkError(error, { targetHost: PRICE_SOURCE, resource: 'pricing' }));
      this.cache.error = `没能更新单价：${reason}`;
    }
    return this.status();
  }

  /** Adds the estimate to every day/backend/model cell and lists the price each used model gets. */
  apply(insights) {
    if (!Array.isArray(insights?.cells)) return insights;
    const prices = this.prices(), models = new Map();
    const cells = insights.cells.map(({ unpriced, ...cell }) => {
      const found = findPrice(prices, cell.model);
      if (cell.totalTokens > 0) {
        const key = `${cell.backend}|${cell.model}`;
        const seen = models.get(key) ?? { backend: cell.backend, model: cell.model, pricedAs: found?.id ?? '', price: found?.price ?? null, totalTokens: 0 };
        seen.totalTokens += cell.totalTokens;
        models.set(key, seen);
      }
      if (!found || !unpriced?.runs) return { ...cell, estimatedCostUsd: 0, unpricedRuns: unpriced?.runs || 0 };
      const estimate = estimateCost(found.price, unpriced);
      return { ...cell, costUsd: (cell.costUsd ?? 0) + estimate, estimatedCostUsd: estimate, unpricedRuns: 0 };
    });
    return { ...insights, cells, pricing: { ...this.status(), models: [...models.values()].sort((a, b) => b.totalTokens - a.totalTokens) } };
  }
}
