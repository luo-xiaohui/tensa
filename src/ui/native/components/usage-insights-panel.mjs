import {
  USAGE_INSIGHTS_METHOD,
  USAGE_RANGE_OPTIONS,
  USAGE_UPGRADE_NOTICE,
  backendCostLabel,
  backendDisplayName,
  backendSourceSummary,
  dailyTrendBars,
  fmtPct,
  fmtTokens,
  fmtUsd,
  kpiSummary,
  normalizeUsageDays,
  supportsUsageInsights
} from '../../shared/usage-insights-model.mjs';

export function createUsageInsightsPanel({ R, h, store }) {
  return function UsageInsightsPanel({ focused = false, onNavigateSession } = {}) {
    const [expanded, setExpanded] = R.useState(false);
    const [days, setDays] = R.useState(30);
    const [data, setData] = R.useState(null);
    const [loading, setLoading] = R.useState(false);
    const [error, setError] = R.useState('');
    const reqRef = R.useRef(0);
    R.useEffect(() => () => { reqRef.current += 1; }, []);

    const open = Boolean(expanded || focused);
    const supported = supportsUsageInsights(store);

    async function load(targetDays = days) {
      const nextDays = normalizeUsageDays(targetDays);
      if (!supportsUsageInsights(store)) {
        setError(USAGE_UPGRADE_NOTICE);
        return null;
      }
      const seq = ++reqRef.current;
      setLoading(true);
      setError('');
      try {
        const res = typeof store.loadUsageInsights === 'function'
          ? await store.loadUsageInsights({ days: nextDays })
          : await store.request(USAGE_INSIGHTS_METHOD, { days: nextDays });
        if (seq !== reqRef.current) return null;
        if (res?.error) {
          const msg = /Unsupported RPC method/i.test(res.error) ? USAGE_UPGRADE_NOTICE : res.error;
          setError(msg);
          return null;
        }
        setData(res || null);
        return res || null;
      } catch (err) {
        if (seq !== reqRef.current) return null;
        const raw = err?.message || String(err);
        setError(/Unsupported RPC method/i.test(raw) ? USAGE_UPGRADE_NOTICE : raw);
        return null;
      } finally {
        if (seq === reqRef.current) setLoading(false);
      }
    }

    R.useEffect(() => {
      if (open && supported && !data && !loading && !error) {
        void load(days);
      }
    }, [open, supported]);

    function handleSelectDays(nextDays) {
      const normalized = normalizeUsageDays(nextDays);
      setDays(normalized);
      void load(normalized);
    }

    if (!open) {
      return h('div', { className: 'asub-usage-collapsed', 'data-testid': 'agysub-usage-panel' },
        h('span', { className: 'asub-pref-sub' }, '按需聚合跨会话 Token、缓存命中率与已上报费用，展开查看近期用量统计。'),
        h('button', {
          type: 'button',
          className: 'asub-btn asub-btn-ghost asub-btn-sm',
          'data-testid': 'agysub-usage-expand',
          onClick: () => setExpanded(true)
        }, '查看用量洞察')
      );
    }

    const kpis = kpiSummary(data);
    const byBackend = Array.isArray(data?.byBackend) ? data.byBackend : [];
    const bars = dailyTrendBars(data?.byDay, 14);
    const peakBar = bars.reduce((best, bar) => (!best || bar.totalTokens > best.totalTokens ? bar : best), null);
    const topSessions = Array.isArray(data?.topSessions) ? data.topSessions : [];
    const hasRuns = Number(data?.totals?.runs || 0) > 0;

    return h('div', { className: 'asub-usage-panel', 'data-testid': 'agysub-usage-panel' },
      h('div', { className: 'asub-usage-toolbar' },
        h('div', { className: 'asub-usage-ranges', role: 'group', 'aria-label': '统计时间范围' },
          ...USAGE_RANGE_OPTIONS.map(opt => h('button', {
            key: opt.days,
            type: 'button',
            className: 'asub-usage-range-btn' + (days === opt.days ? ' is-active' : ''),
            'aria-pressed': days === opt.days,
            'data-testid': 'agysub-usage-range-' + opt.days,
            disabled: loading || !supported,
            onClick: () => handleSelectDays(opt.days)
          }, opt.label))
        ),
        supported && h('button', {
          type: 'button',
          className: 'asub-btn asub-btn-ghost asub-btn-sm',
          'data-testid': 'agysub-usage-refresh',
          disabled: loading,
          onClick: () => { void load(days); }
        }, loading ? '加载中…' : '刷新')
      ),
      !supported && h('div', { className: 'asub-usage-notice', 'data-testid': 'agysub-usage-unsupported' }, USAGE_UPGRADE_NOTICE),
      error && supported && h('div', { className: 'asub-usage-error', 'data-testid': 'agysub-usage-error' }, error),
      loading && !data && h('div', { className: 'asub-pref-sub', 'data-testid': 'agysub-usage-loading' }, '正在聚合跨会话用量…'),
      data && !hasRuns && h('div', { className: 'asub-usage-empty', 'data-testid': 'agysub-usage-empty' }, '所选时间范围内暂无用量记录。'),
      data && hasRuns && h(R.Fragment, null,
        h('div', { className: 'asub-usage-kpis', 'data-testid': 'agysub-usage-kpis' },
          ...kpis.map(item => h('div', {
            key: item.key,
            className: 'asub-usage-kpi' + (item.incomplete ? ' is-warn' : ''),
            'data-testid': 'agysub-usage-kpi-' + item.key
          },
            h('div', { className: 'asub-usage-kpi-label' }, item.label),
            h('div', { className: 'asub-usage-kpi-value' }, item.value),
            h('div', { className: 'asub-usage-kpi-detail' }, item.detail)
          ))
        ),
        byBackend.length > 0 && h('div', { className: 'asub-usage-section', 'data-testid': 'agysub-usage-backends' },
          h('div', { className: 'asub-usage-section-title' }, '按后端汇总'),
          h('div', { className: 'asub-table-scroll', 'data-testid': 'agysub-usage-table-scroll' },
            h('table', { className: 'asub-usage-table' },
              h('thead', null,
                h('tr', null,
                  h('th', null, '后端'),
                  h('th', { className: 'is-num' }, '运行'),
                  h('th', { className: 'is-num' }, '总 Token'),
                  h('th', { className: 'is-num' }, '缓存命中'),
                  h('th', { className: 'is-num' }, '账单 / 来源')
                )
              ),
              h('tbody', null,
                ...byBackend.map(row => h('tr', {
                  key: row.backend,
                  'data-testid': 'agysub-usage-backend-' + row.backend
                },
                  h('td', null, backendDisplayName(row.backend)),
                  h('td', { className: 'is-num' }, `${row.runs} / ${row.sessions} 会话`),
                  h('td', { className: 'is-num' }, fmtTokens(row.totalTokens)),
                  h('td', { className: 'is-num' }, fmtPct(row.cacheHitRatio)),
                  h('td', { className: 'is-num' },
                    h('span', { className: 'asub-usage-cost-cell' }, backendCostLabel(row)),
                    h('span', { className: 'asub-usage-source-tag' }, backendSourceSummary(row))
                  )
                ))
              )
            )
          )
        ),
        bars.length > 0 && h('div', { className: 'asub-usage-section', 'data-testid': 'agysub-usage-trend' },
          h('div', { className: 'asub-usage-section-title' }, `最近每日趋势（${bars.length} 天）`),
          h('div', { className: 'asub-usage-legend', 'data-testid': 'agysub-usage-legend' },
            h('span', { className: 'asub-usage-legend-item' },
              h('i', { className: 'asub-usage-legend-swatch is-total', 'aria-hidden': true }),
              '总 Token'),
            h('span', { className: 'asub-usage-legend-item' },
              h('i', { className: 'asub-usage-legend-swatch is-cache', 'aria-hidden': true }),
              '缓存命中'),
            peakBar && peakBar.totalTokens > 0 && h('span', {
              className: 'asub-usage-legend-peak',
              'data-testid': 'agysub-usage-peak'
            }, `峰值 ${fmtTokens(peakBar.totalTokens)}（${peakBar.shortDay}）`)
          ),
          h('div', { className: 'asub-usage-bars' },
            ...bars.map(bar => h('div', {
              key: bar.day,
              className: 'asub-usage-bar-col',
              title: `${bar.day} · ${bar.runs} 次 · ${fmtTokens(bar.totalTokens)} Token · 缓存 ${fmtTokens(bar.cacheReadTokens)}${bar.costUsd > 0 ? ' · ' + fmtUsd(bar.costUsd) : ''}`
            },
              h('div', { className: 'asub-usage-bar-track' },
                h('div', { className: 'asub-usage-bar-fill', style: { height: `${bar.heightPct}%` } },
                  bar.cachePct > 0 && h('div', { className: 'asub-usage-bar-cache', style: { height: `${bar.cachePct}%` } })
                )
              ),
              h('div', { className: 'asub-usage-bar-day' }, bar.shortDay)
            ))
          )
        ),
        topSessions.length > 0 && h('div', { className: 'asub-usage-section', 'data-testid': 'agysub-usage-top-sessions' },
          h('div', { className: 'asub-usage-section-title' }, '高用量会话（Top 10）'),
          h('div', { className: 'asub-usage-sessions' },
            ...topSessions.map(row => h('button', {
              key: row.sessionId,
              type: 'button',
              className: 'asub-usage-session-row',
              'data-testid': 'agysub-usage-session-' + row.sessionId,
              onClick: () => onNavigateSession?.(row.sessionId)
            },
              h('div', { className: 'asub-usage-session-main' },
                h('span', { className: 'asub-usage-session-title' }, row.title || row.sessionId),
                h('span', { className: 'asub-usage-session-meta' },
                  `${backendDisplayName(row.backend)}${row.model ? ' · ' + row.model : ''} · ${row.runs} 次`
                )
              ),
              h('div', { className: 'asub-usage-session-stats' },
                h('span', { className: 'asub-usage-session-tokens' }, fmtTokens(row.totalTokens)),
                h('span', { className: 'asub-usage-session-sub' },
                  `命中 ${fmtPct(row.cacheHitRatio)} · ${row.costUsd != null ? fmtUsd(row.costUsd) : '费用未上报'}`
                )
              )
            ))
          )
        )
      )
    );
  };
}
