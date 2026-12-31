export const USAGE_INSIGHTS_METHOD = 'usage.insights';
export const USAGE_PRICES_METHOD = 'usage.prices';

export const USAGE_UPGRADE_NOTICE = '后台服务版本较旧，不能统计用量。请升级或重启 Tensa。';

export const USAGE_RANGE_OPTIONS = Object.freeze([
  { days: 7, label: '7 天' },
  { days: 30, label: '30 天' },
  { days: 90, label: '90 天' },
  { days: 0, label: '全部' }
]);

const VALID_DAYS = new Set([0, 7, 30, 90]);

export function normalizeUsageDays(days) {
  const n = Number(days);
  return Number.isInteger(n) && VALID_DAYS.has(n) ? n : 30;
}

export function supportsUsageInsights(store) {
  if (!store) return false;
  const list = store.state?.status?.supportedMethods;
  if (Array.isArray(list)) return list.includes(USAGE_INSIGHTS_METHOD);
  if (typeof store.supportsMethod === 'function') return Boolean(store.supportsMethod(USAGE_INSIGHTS_METHOD));
  return typeof store.request === 'function' || typeof store.loadUsageInsights === 'function';
}

export function fmtTokens(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 1 : 2)}K`;
  return String(Math.round(n));
}

export function fmtPct(ratio) {
  const n = Number(ratio);
  if (!Number.isFinite(n) || n <= 0) return '0%';
  const clamped = Math.min(1, Math.max(0, n)) * 100;
  return clamped >= 10 || Number.isInteger(clamped)
    ? `${clamped.toFixed(clamped === Math.round(clamped) ? 0 : 1)}%`
    : `${clamped.toFixed(1)}%`;
}

export function fmtUsd(value) {
  if (value == null) return '—';
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n > 0 && n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const BACKEND_LABELS = Object.freeze({
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
  agy: 'Antigravity CLI',
  'gemini-desktop': 'Gemini Desktop'
});

export function backendDisplayName(backend) {
  const key = String(backend || '').trim();
  return BACKEND_LABELS[key] || key || '未知';
}

/** Fixed order: a filter never recolors or reorders the backends that remain. */
export const USAGE_BACKENDS = Object.freeze(['gemini-desktop', 'codex', 'claude', 'agy']);
const SHORT_LABELS = Object.freeze({ 'gemini-desktop': 'Gemini', codex: 'Codex', claude: 'Claude', agy: 'AGY' });
export const backendShortName = backend => SHORT_LABELS[backend] || backendDisplayName(backend);

/** What the headline figures show and the chart can plot, most asked for first. */
export const USAGE_METRICS = Object.freeze({
  tokens: 'Token', cost: '费用', runs: '运行次数', duration: '总耗时'
});

export function fmtDuration(ms) {
  const minutes = Number(ms) / 60_000;
  if (!Number.isFinite(minutes) || minutes <= 0) return '0 分';
  if (minutes < 1) return '不到 1 分';
  const whole = Math.round(minutes);
  if (whole < 60) return `${whole} 分`;
  const hours = Math.floor(whole / 60);
  return whole % 60 && hours < 100 ? `${hours} 小时 ${whole % 60} 分` : `${hours} 小时`;
}

export function fmtMetric(metric, value) {
  if (value == null) return '—';
  if (metric === 'duration') return fmtDuration(value);
  if (metric === 'tokens') return fmtTokens(value);
  if (metric === 'cost') return fmtUsd(value);
  return Number(value).toLocaleString('en-US');
}

/**
 * Totals of some cells. `tokens` and `cost` are null, not zero, when no run reported any.
 * Runs that were stopped or are still going say nothing about success, so the rate leaves them out.
 */
export function sumCells(cells) {
  const out = {
    runs: 0, completed: 0, unfinished: 0, stopped: 0, duration: 0, tokens: null, cost: null,
    estimated: 0, unpriced: 0, input: 0, cacheRead: 0, cacheCreate: 0
  };
  for (const c of cells) {
    out.runs += c.runs;
    out.completed += c.completed;
    out.unfinished += c.unfinished;
    out.stopped += c.stopped;
    out.duration += c.durationMs;
    if (c.totalTokens > 0) out.tokens = (out.tokens ?? 0) + c.totalTokens;
    if (c.costUsd != null) out.cost = (out.cost ?? 0) + c.costUsd;
    out.estimated += c.estimatedCostUsd || 0;
    out.unpriced += c.unpricedRuns || 0;
    out.input += c.inputTokens || 0;
    out.cacheRead += c.cacheReadTokens || 0;
    out.cacheCreate += c.cacheCreateTokens || 0;
  }
  const judged = out.completed + out.unfinished, ended = judged + out.stopped;
  const prompt = out.input + out.cacheRead + out.cacheCreate;
  return {
    ...out,
    output: Math.max(0, (out.tokens ?? 0) - prompt),
    hitRate: prompt ? out.cacheRead / prompt : null,
    rate: judged ? out.completed / judged : null,
    // Runs still going have no duration yet and would pull the average down.
    average: ended ? out.duration / ended : null
  };
}

/** What the tokens were spent on. The four never overlap and add up to the total. */
export const TOKEN_PARTS = Object.freeze([
  ['cacheRead', '缓存命中'], ['input', '新增输入'], ['cacheCreate', '缓存写入'], ['output', '输出']
]);

/** Whom a total covers, said the shorter way: "只含 Claude" or "不含 Gemini"; empty when all or none reported it. */
export function coverageNote(cells, metric) {
  const used = USAGE_BACKENDS.filter(b => cells.some(c => c.backend === b));
  const missing = used.filter(b => sumCells(cells.filter(c => c.backend === b))[metric] == null);
  if (!missing.length || missing.length === used.length) return '';
  const present = used.filter(b => !missing.includes(b));
  const [word, list] = missing.length < present.length ? ['不含', missing] : ['只含', present];
  return `${word} ${list.map(backendShortName).join('、')}`;
}

/** Some runs used a model without a known price, so the total is a lower bound. */
export const isPartialCost = total => total.cost != null && total.unpriced > 0;

export function groupCells(cells, key) {
  const groups = new Map();
  for (const c of cells) {
    const id = key === 'model' ? `${c.backend}|${c.model}` : c.backend;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(c);
  }
  return [...groups.values()].map(list => ({ backend: list[0].backend, model: list[0].model, ...sumCells(list) }))
    .sort((a, b) => (b.tokens ?? 0) - (a.tokens ?? 0) || b.runs - a.runs || a.backend.localeCompare(b.backend) || a.model.localeCompare(b.model));
}

/** Rows by one column. What a backend does not report stays at the end either way. */
export function sortRows(rows, value, descending) {
  return rows.toSorted((a, b) => {
    const x = value(a), y = value(b);
    if (x == null || y == null) return (x == null) - (y == null);
    const order = typeof x === 'string' ? x.localeCompare(y, 'zh-CN') : x - y;
    return descending ? -order : order;
  });
}

export const modelLabel = model => (model === 'active' ? '桌面端当前所选' : model === '<synthetic>' ? 'Claude 自动消息' : model || '未记录');

/** One heading per price, in the order prices are stored. All are per million tokens. */
export const PRICE_COLUMNS = Object.freeze(['输入', '输出', '缓存命中', '缓存写入']);
export const fmtPrice = value => (value == null ? '—' : `$${Number(value.toFixed(4))}`);

const DAY = 86_400_000;
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);

// Dates from the service already name local days. Older services only supply timestamps.
function calendarDay(value) {
  if (typeof value === 'string') return Date.parse(value);
  const date = new Date(value);
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

export function usageBuckets(cells, until, maxDays = 45, start = null) {
  const dates = cells.map(c => c.day).filter(day => /^\d{4}-\d{2}-\d{2}$/.test(day));
  if (!dates.length) return [];
  const last = calendarDay(until);
  let first = calendarDay(start ?? dates.reduce((a, b) => a < b ? a : b));
  const weekly = (last - first) / DAY + 1 > maxDays;
  if (weekly) first -= ((new Date(first).getUTCDay() + 6) % 7) * DAY;
  const step = weekly ? 7 * DAY : DAY, out = [];
  for (let t = first; t <= last; t += step) {
    const from = isoDay(t), to = isoDay(t + step - DAY);
    out.push({ from, to, label: from.slice(5), title: weekly ? `${from.slice(5)} 至 ${to.slice(5)}` : from.slice(5), cells: [] });
  }
  for (const c of cells) {
    const slot = out[Math.floor((Date.parse(c.day) - first) / step)];
    if (slot) slot.cells.push(c);
  }
  return out;
}

const HOUR = 3_600_000, MINUTE = 60_000;
/** Below an hour the axis counts minutes, or its labels would all round to the same number. */
const axisUnit = (max, metric) => (metric !== 'duration' ? 1 : max < HOUR ? MINUTE : HOUR);

function axisStep(max, metric) {
  const unit = axisUnit(max, metric);
  const rough = max / unit / 3;
  const power = 10 ** Math.floor(Math.log10(rough > 0 ? rough : 1));
  const step = [1, 2, 5, 10].map(f => f * power).find(f => f >= rough) * unit;
  return metric === 'runs' || unit === MINUTE ? Math.max(unit, step) : step;
}

/** Axis labels are round numbers, so trailing zeros only add noise: "500M", not "500.0M". */
const axisLabel = (metric, v, unit) => (metric === 'duration' ? `${Number((v / unit).toFixed(1))} ${unit === MINUTE ? '分' : '时'}`
  : metric === 'cost' ? `$${Number(v.toFixed(4))}`
    : metric === 'tokens' ? fmtTokens(v).replace(/\.0+(?=\D|$)|(\.\d*?[1-9])0+(?=\D|$)/, '$1')
      : fmtMetric(metric, v));

/** Bars for one metric, stacked by backend. */
export function usageChart(cells, metric, until, from = null) {
  const buckets = usageBuckets(cells, until, 45, from);
  const series = USAGE_BACKENDS.filter(b => sumCells(cells.filter(c => c.backend === b))[metric]);
  const bars = buckets.map(bucket => {
    const parts = series.map(backend => ({ backend, value: sumCells(bucket.cells.filter(c => c.backend === backend))[metric] || 0 }))
      .filter(part => part.value > 0);
    return { ...bucket, parts, value: parts.reduce((n, part) => n + part.value, 0) };
  });
  const peak = Math.max(0, ...bars.map(b => b.value));
  const step = axisStep(peak, metric);
  const max = Math.max(step, Math.ceil(peak / step - 1e-9) * step);
  const ticks = Array.from({ length: Math.round(max / step) + 1 }, (_, i) => ({ value: i * step, pct: i * step / max * 100, label: axisLabel(metric, i * step, axisUnit(peak, metric)) }));
  return { series, bars, max, peak, ticks, weekly: buckets.length > 0 && buckets[0].from !== buckets[0].to };
}
