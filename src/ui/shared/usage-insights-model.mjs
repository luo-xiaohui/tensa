export const USAGE_INSIGHTS_METHOD = 'usage.insights';

export const USAGE_UPGRADE_NOTICE = '当前运行的守护进程尚未支持跨会话用量聚合，请先完成安全升级或重启。';

export const USAGE_RANGE_OPTIONS = Object.freeze([
  { days: 7, label: '7天' },
  { days: 30, label: '30天' },
  { days: 90, label: '90天' },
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
  if (n === 0) return '$0.00';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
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

const SOURCE_LABELS = Object.freeze({
  reported: '后端上报用量',
  derived: 'Token 统计',
  estimated: '估算'
});

export function usageSourceLabel(source) {
  const key = String(source || '').trim();
  return SOURCE_LABELS[key] || '未标注';
}

export function costStatusText(totals) {
  if (!totals || !totals.runs) return '暂无运行记录';
  if (totals.costComplete) return '费用已完整上报';
  return '仅含已上报费用，部分后端未上报账单';
}

export function backendCostLabel(row) {
  if (!row || !row.runs) return '—';
  if (!row.reportedCostRuns) return '费用未上报';
  return row.costComplete ? fmtUsd(row.costUsd) : `${fmtUsd(row.costUsd)}（部分）`;
}

export function backendSourceSummary(row) {
  const sources = Array.isArray(row?.usageSources) ? row.usageSources.filter(Boolean) : [];
  if (!sources.length) return row?.reportedCostRuns ? '后端上报用量' : '无账单数据';
  return sources.map(usageSourceLabel).join(' / ');
}

export function kpiSummary(data) {
  const t = data?.totals || {};
  const runs = Number(t.runs || 0);
  const sessions = Number(t.sessions || 0);
  const reportedCostRuns = Number(t.reportedCostRuns || 0);
  const incomplete = runs > 0 && !t.costComplete;
  return [
    {
      key: 'tokens',
      label: '总 Token',
      value: fmtTokens(t.totalTokens),
      detail: `输入 ${fmtTokens(t.inputTokens)} · 输出 ${fmtTokens(t.outputTokens)}`
    },
    {
      key: 'cache',
      label: '缓存命中与节省',
      value: fmtPct(t.cacheHitRatio),
      detail: `缓存读取 ${fmtTokens(t.cacheSavedTokens ?? t.cacheReadTokens)}`
    },
    {
      key: 'cost',
      label: '已上报费用',
      value: reportedCostRuns > 0 ? fmtUsd(t.costUsd) : '—',
      detail: costStatusText(t),
      incomplete
    },
    {
      key: 'runs',
      label: '运行与会话',
      value: `${runs} 次`,
      detail: `${sessions} 个会话`
    }
  ];
}

export function dailyTrendBars(byDay, maxBars = 14) {
  const list = Array.isArray(byDay) ? byDay.slice(-Math.max(1, maxBars)) : [];
  if (!list.length) return [];
  const maxTokens = Math.max(1, ...list.map(d => Math.max(0, Number(d?.totalTokens || 0))));
  return list.map(item => {
    const day = String(item?.day || '');
    const totalTokens = Math.max(0, Number(item?.totalTokens || 0));
    const cacheReadTokens = Math.max(0, Number(item?.cacheReadTokens || 0));
    const runs = Math.max(0, Number(item?.runs || 0));
    const costUsd = item?.costUsd != null && Number.isFinite(Number(item.costUsd)) ? Number(item.costUsd) : 0;
    const heightPct = totalTokens > 0 ? Math.max(8, Math.round((totalTokens / maxTokens) * 100)) : 4;
    const cachePct = totalTokens > 0 ? Math.min(100, Math.round((cacheReadTokens / totalTokens) * 100)) : 0;
    return {
      day,
      shortDay: day.length >= 10 ? day.slice(5) : day,
      runs,
      totalTokens,
      cacheReadTokens,
      costUsd,
      heightPct,
      cachePct
    };
  });
}
