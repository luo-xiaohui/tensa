import { msg } from '../../../i18n/core.mjs';
import { getUiLocale, t } from '../../../i18n/ui.mjs';
import {
  priceColumns,
  TOKEN_PARTS,
  USAGE_BACKENDS,
  USAGE_INSIGHTS_METHOD,
  usageMetrics,
  USAGE_PRICES_METHOD,
  usageRanges,
  USAGE_UPGRADE_NOTICE,
  backendDisplayName,
  backendShortName,
  coverageNote,
  fmtDuration,
  fmtPct,
  fmtPrice,
  fmtTokens,
  groupCells,
  isPartialCost,
  modelLabel, modelSortName,
  normalizeUsageDays,
  sortRows,
  sumCells,
  supportsUsageInsights,
  usageChart
} from '../../shared/usage-insights-model.mjs';
import { fmtRelTime, fmtUsageMetric } from '../shared.mjs';

const usageTabs = () => ([['model', t('按模型')], ['backend', t('按后端')], ['session', t('用量最高的会话')], ['price', t('模型单价')]]);

export function createUsageInsightsPanel({ R, h, store }) {
  const dot = backend => h('i', { className: 'asub-usage-dot', 'data-series': backend, 'aria-hidden': true });
  const dash = () => h('span', { className: 'asub-usage-na' }, '—');

  function Segments({ label, options, value, onChange, disabled, testId }) {
    return h('div', { className: 'asub-usage-ranges', role: 'group', 'aria-label': label },
      ...options.map(([id, text]) => h('button', {
        key: String(id), type: 'button', className: 'asub-usage-range-btn' + (value === id ? ' is-active' : ''),
        'aria-pressed': value === id, 'data-testid': `${testId}-${id || 'all'}`, disabled, onClick: () => onChange(id)
      }, text)));
  }

  function Chart({ cells, metric, range = {} }) {
    const [active, setActive] = R.useState(-1);
    const until = range.untilDay || range.untilMs || Date.now();
    let from = range.days > 0 ? range.fromDay : null;
    if (!from && range.days > 0) {
      if (typeof until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(until)) {
        from = new Date(Date.parse(until) - (range.days - 1) * 86_400_000).toISOString().slice(0, 10);
      } else {
        const end = new Date(until);
        from = new Date(end.getFullYear(), end.getMonth(), end.getDate() - range.days + 1);
      }
    }
    const chart = usageChart(cells, metric, until, from);
    if (!chart.bars.length) return null;
    const every = Math.max(1, Math.ceil(chart.bars.length / 8));
    const last = chart.bars.length - 1;
    const peakAt = chart.bars.findIndex(bar => bar.value === chart.peak && chart.peak > 0);
    const shown = chart.bars[active];
    const describe = bar => bar.parts.map(p => `${backendShortName(p.backend)} ${fmtUsageMetric(metric, p.value)}`).join(t('，')) || t('没有记录');
    const heading = label => chart.weekly ? t`每周的${label}` : t`每天的${label}`;
    const name = usageMetrics()[metric];
    const chartMetricName = getUiLocale().language === 'zh'
      ? name
      : name.charAt(0).toLowerCase() + name.slice(1);
    return h('div', { className: 'asub-usage-chart', 'data-testid': 'agysub-usage-trend' },
      h('div', { className: 'asub-usage-legend', 'data-testid': 'agysub-usage-legend' },
        h('span', null, (chart.series.length === 1 ? backendShortName(chart.series[0]) + ' ' : '') + heading(metric === 'tokens' && getUiLocale().language === 'zh' ? ' ' + chartMetricName : chartMetricName)),
        chart.series.length > 1 && h('span', { className: 'asub-usage-legend-items' },
          chart.series.map(b => h('span', { key: b, className: 'asub-usage-legend-item' }, dot(b), backendShortName(b))))),
      h('div', { className: 'asub-usage-plot', role: 'group', 'aria-label': heading(chartMetricName), tabIndex: 0,
        onFocus: e => { if (e.currentTarget.matches(':focus-visible')) setActive(0); }, onBlur: () => setActive(-1),
        onMouseLeave: e => { if (e.currentTarget !== document.activeElement) setActive(-1); },
        onKeyDown: e => {
          if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
          e.preventDefault();
          setActive(i => Math.max(0, Math.min(last, i + (e.key === 'ArrowLeft' ? -1 : 1))));
        }
      },
        ...chart.ticks.map(tick => h('div', { key: 't' + tick.value, className: 'asub-usage-tick', style: { bottom: `${tick.pct}%` }, 'aria-hidden': true }, h('span', null, tick.label))),
        h('div', { className: 'asub-usage-bars', 'data-hover': active >= 0 || undefined }, ...chart.bars.map((bar, i) => h('div', {
          key: bar.from, className: 'asub-usage-bar-col', 'data-active': active === i || undefined, role: 'img',
          'aria-label': t`${bar.title}：${describe(bar)}`, onMouseEnter: () => setActive(i)
        },
          h('div', { className: 'asub-usage-bar', 'data-empty': bar.value ? undefined : true, style: { height: `${bar.value / chart.max * 100}%` } },
            i === peakAt && h('span', { className: 'asub-usage-peak', 'data-testid': 'agysub-usage-peak' }, fmtUsageMetric(metric, bar.value)),
            bar.parts.toReversed().map(p => h('i', { key: p.backend, className: 'asub-usage-seg', 'data-series': p.backend, style: { flexGrow: p.value } }))),
          (last - i) % every === 0 && h('span', { className: 'asub-usage-bar-day', 'data-minor': (last - i) / every % 2 === 1 || undefined, 'aria-hidden': true }, bar.label)
        ))),
        shown && h('div', {
          className: 'asub-usage-tip', 'data-testid': 'agysub-usage-tip', role: 'status',
          'data-side': active > last / 2 ? 'left' : 'right',
          style: {
            '--peak-height': peakAt < 0 ? '100%' : `${chart.peak / chart.max * 100}%`,
            '--at': `${(active + 0.5) / chart.bars.length * 100}%`
          }
        },
          h('b', null, shown.title),
          shown.parts.length ? shown.parts.map(p => h('span', { key: p.backend }, dot(p.backend), `${backendShortName(p.backend)} ${fmtUsageMetric(metric, p.value)}`))
            : h('span', null, t('没有记录'))))
    );
  }

  /** Cached input is most of the tokens and the cheapest, so the total alone says little about the bill. */
  function TokenMix({ total }) {
    const parts = TOKEN_PARTS.filter(([key]) => total[key] > 0);
    if (!parts.length) return null;
    return h('div', { className: 'asub-usage-mix', 'data-testid': 'agysub-usage-mix' },
      h('div', { className: 'asub-usage-mix-bar', 'aria-hidden': true },
        ...parts.map(([key]) => h('i', { key, 'data-part': key, style: { flexGrow: total[key] } }))),
      h('div', { className: 'asub-usage-mix-list' }, ...parts.map(([key, label]) =>
        h('span', { key }, h('i', { 'data-part': key, 'aria-hidden': true }), label(), ' ', h('b', null, fmtTokens(total[key]))))));
  }

  /** Column heads that sort. The first click puts the largest on top, the next one turns it round. */
  function useSort(initial) {
    const [sort, setSort] = R.useState(initial);
    const head = (key, text, numeric = true) => {
      const on = sort.key === key;
      return h('th', { key, className: numeric ? 'is-num' : undefined, 'aria-sort': on ? (sort.descending ? 'descending' : 'ascending') : undefined },
        h('button', { type: 'button', className: 'asub-usage-sort', 'data-testid': 'agysub-usage-sort-' + key,
          title: on && sort.descending ? t('改为从小到大') : t('从大到小排'),
          onClick: () => setSort({ key, descending: on ? !sort.descending : numeric }) },
          text, h('svg', { width: 7, height: 11, viewBox: '0 0 7 11', 'aria-hidden': true },
            h('path', { d: 'M3.5 0 7 4H0z', 'data-on': on && !sort.descending || undefined }), h('path', { d: 'M3.5 11 0 7h7z', 'data-on': on && sort.descending || undefined }))));
    };
    return [sort, head];
  }

  function Table({ rows, head, name, sortName }) {
    const [sort, column] = useSort({ key: 'tokens', descending: true });
    const sorted = sortRows(rows, sort.key === 'name' ? sortName : row => row[sort.key], sort.descending);
    return h('div', { className: 'asub-table-scroll', 'data-testid': 'agysub-usage-table-scroll' },
      h('table', { className: 'asub-usage-table' },
        h('thead', null, h('tr', null, column('name', head, false),
          ...[['tokens', t('Token')], ['cost', t('费用')], ['runs', t('运行')], ['rate', t('完成率')], ['average', t('平均耗时')]].map(([key, text]) => column(key, text)))),
        h('tbody', null, ...sorted.map(row => h('tr', { key: row.backend + '|' + row.model, 'data-testid': 'agysub-usage-backend-' + row.backend },
          h('td', null, dot(row.backend), name(row)),
          h('td', { className: 'is-num is-strong' }, row.tokens == null ? dash() : fmtTokens(row.tokens)),
          h('td', { className: 'is-num' }, row.cost == null ? dash() : fmtUsageMetric('cost', row.cost) + (isPartialCost(row) ? t('（部分）') : '')),
          h('td', { className: 'is-num' }, fmtUsageMetric('runs', row.runs)),
          h('td', { className: 'is-num' }, row.rate == null ? dash() : fmtPct(row.rate)),
          h('td', { className: 'is-num' }, row.average == null ? dash() : fmtDuration(row.average)))))));
  }

  function Prices({ pricing, busy, onRefresh, onAuto }) {
    const [sort, column] = useSort({ key: '', descending: false });
    const PRICE_COLUMNS = priceColumns();
    const models = sort.key === '' ? pricing.models
      : sortRows(pricing.models, m => (sort.key === 'name' ? modelSortName(m.model) : m.price?.[sort.key]), sort.descending);
    return h('div', { className: 'asub-usage-prices', 'data-testid': 'agysub-usage-prices' },
      h('div', { className: 'asub-usage-prices-head' },
        h('span', null, t.nodes`单价来自 ${h('a', { key: 'prices', href: 'https://models.dev', target: '_blank', rel: 'noreferrer' }, pricing.source)} · ${fmtRelTime(pricing.updatedAt)}更新`),
        !store.hostScoped && h('label', null, h('input', { type: 'checkbox', checked: pricing.auto, disabled: busy, onChange: e => onAuto(e.target.checked) }), t('每天自动更新')),
        !store.hostScoped && h('button', { type: 'button', className: 'asub-btn asub-btn-ghost asub-btn-sm', 'data-testid': 'agysub-usage-prices-refresh', disabled: busy, onClick: onRefresh }, busy ? t('更新中…') : t('立即更新'))),
      pricing.error && h('div', { className: 'asub-usage-error', role: 'alert' }, t`${t.render(pricing.error)} 现在用的是上一份单价。`),
      h('div', { className: 'asub-table-scroll' }, h('table', { className: 'asub-usage-table' },
        h('thead', null, h('tr', null, column('name', t('用过的模型'), false), ...PRICE_COLUMNS.map((text, i) => column(i, text)))),
        h('tbody', null, ...models.map(m => h('tr', { key: m.backend + '|' + m.model },
          h('td', null, dot(m.backend), modelLabel(m.model),
            m.pricedAs && m.pricedAs !== m.model && h('small', { className: 'asub-usage-na' }, t` 按 ${m.pricedAs}`)),
          ...(m.price ? m.price.map((p, i) => h('td', { key: i, className: 'is-num' }, p == null ? dash() : fmtPrice(p)))
            : [h('td', { key: 'none', className: 'is-num asub-usage-na', colSpan: PRICE_COLUMNS.length }, t('没有公开单价，不计费用'))])))))));
  }

  return function UsageInsightsPanel({ onNavigateSession } = {}) {
    const [days, setDays] = R.useState(30);
    const [backend, setBackend] = R.useState('');
    const [picked, setPicked] = R.useState('tokens');
    const [tab, setTab] = R.useState('model');
    const [data, setData] = R.useState(null);
    const [loading, setLoading] = R.useState(false);
    const [pricingBusy, setPricingBusy] = R.useState(false);
    const [error, setError] = R.useState('');
    const reqRef = R.useRef(0), shownDays = R.useRef(null), pricesAsked = R.useRef(false);
    const mountedRef = R.useRef(true), daysRef = R.useRef(days);
    daysRef.current = days;
    R.useEffect(() => () => { mountedRef.current = false; reqRef.current += 1; }, []);

    const supported = supportsUsageInsights(store);

    async function load(targetDays = days) {
      const nextDays = normalizeUsageDays(targetDays);
      if (!supportsUsageInsights(store)) {
        setError(USAGE_UPGRADE_NOTICE);
        return null;
      }
      const seq = ++reqRef.current;
      const fail = message => {
        // The figures on screen still belong to the previous range.
        if (shownDays.current != null) setDays(shownDays.current);
        setError(/Unsupported RPC method/i.test(message) ? USAGE_UPGRADE_NOTICE : message);
        return null;
      };
      setLoading(true);
      setError('');
      try {
        const res = typeof store.loadUsageInsights === 'function'
          ? await store.loadUsageInsights({ days: nextDays })
          : await store.request(USAGE_INSIGHTS_METHOD, { days: nextDays });
        if (seq !== reqRef.current) return null;
        if (res?.error) return fail(res.error);
        if (res && !Array.isArray(res.cells)) return fail(USAGE_UPGRADE_NOTICE);
        setData(res || null);
        shownDays.current = nextDays;
        if (!store.hostScoped && res?.pricing?.auto && res.pricing.stale && !pricesAsked.current) void updatePrices({ refresh: true });
        return res || null;
      } catch (err) {
        return seq === reqRef.current ? fail(err?.message || String(err)) : null;
      } finally {
        if (seq === reqRef.current) setLoading(false);
      }
    }

    /** New prices change the figures, so they are read again; a failure only shows on the price tab. */
    async function updatePrices(params) {
      pricesAsked.current = true;
      setPricingBusy(true);
      try {
        const { pricing } = await store.request(USAGE_PRICES_METHOD, params, { timeoutMs: params.refresh ? 50_000 : 20_000 });
        if (!mountedRef.current) return;
        setData(prev => (prev?.pricing ? { ...prev, pricing: { ...prev.pricing, ...pricing } } : prev));
        if (params.refresh && !pricing.error) await load(daysRef.current);
      } catch (err) {
        if (mountedRef.current) {
          setData(prev => (prev?.pricing ? { ...prev, pricing: { ...prev.pricing, error: err?.message || msg('没能更新单价。') } } : prev));
        }
      } finally {
        if (mountedRef.current) setPricingBusy(false);
      }
    }

    R.useEffect(() => {
      if (supported && !data && !loading && !error) void load(days);
    }, [supported]);

    const all = data?.cells || [];
    const present = USAGE_BACKENDS.filter(b => all.some(c => c.backend === b));
    const only = present.includes(backend) ? backend : '';
    const cells = only ? all.filter(c => c.backend === only) : all;
    const total = sumCells(cells);
    // A metric nobody reported cannot be plotted, so the chart falls back to runs.
    const metric = total[picked] == null ? 'runs' : picked;
    const missing = only ? t`${backendShortName(only)} 不提供` : t('没有后端提供');
    const list = (...parts) => parts.filter(Boolean).join(' · ');
    const details = {
      tokens: total.tokens == null ? missing : list(total.hitRate != null && t`缓存命中率 ${fmtPct(total.hitRate)}`, coverageNote(cells, 'tokens')),
      cost: list(total.cost == null ? missing : total.estimated > 0 ? t('按 API 单价估算') : t('后端上报'),
        total.cost != null && coverageNote(cells, 'cost'), t('订阅不扣费'),
        isPartialCost(total) && t('有模型没有单价，只算了一部分')),
      runs: list(total.rate != null && t`完成率 ${fmtPct(total.rate)}`, total.unfinished > 0 && t`未完成 ${total.unfinished}`),
      duration: total.average == null ? '' : t`平均每次 ${fmtDuration(total.average)}`
    };
    const sessions = (only ? data?.topSessionsByBackend?.[only] : data?.topSessions) || [];
    const tabs = usageTabs().filter(([id]) => data?.pricing || id !== 'price');
    const notes = {
      session: t('按 Token 排序，含缓存命中。不提供 Token 的后端按耗时排序，请在上方单独选择。'),
      price: t('每百万 Token 的美元价格。没有计入长上下文加价。')
    };

    return h('div', { className: 'asub-usage-panel', 'data-testid': 'agysub-usage-panel' },
      h('div', { className: 'asub-usage-toolbar' },
        present.length > 1 && h(Segments, {
          label: t('后端'), options: [['', t.in('后端筛选', '全部')], ...present.map(b => [b, backendShortName(b)])], value: only, onChange: setBackend, testId: 'agysub-usage-only'
        }),
        h('span', { className: 'asub-usage-spacer' }),
        h(Segments, {
          label: t('统计时间范围'), options: usageRanges().map(o => [o.days, o.label]), value: days, disabled: loading || !supported,
          testId: 'agysub-usage-range', onChange: next => { setDays(normalizeUsageDays(next)); void load(next); }
        }),
        supported && h('button', {
          type: 'button', className: 'asub-btn asub-btn-ghost asub-btn-sm asub-usage-refresh', 'data-testid': 'agysub-usage-refresh',
          // The label keeps its width: the ranges beside it would jump with every click.
          disabled: loading, 'aria-busy': loading || undefined, onClick: () => { void load(days); }
        }, t('刷新'))
      ),
      !supported && h('div', { className: 'asub-usage-notice', 'data-testid': 'agysub-usage-unsupported' }, t.render(USAGE_UPGRADE_NOTICE)),
      error && supported && h('div', { className: 'asub-usage-error', role: 'alert', 'data-testid': 'agysub-usage-error' }, t.render(error)),
      loading && !data && h('div', { className: 'asub-usage-note', 'data-testid': 'agysub-usage-loading' }, t('正在统计…')),
      data && !all.length && h('div', { className: 'asub-usage-empty', 'data-testid': 'agysub-usage-empty' }, t('这段时间没有运行记录。')),
      all.length > 0 && h(R.Fragment, null,
        h('div', { className: 'asub-usage-kpis', role: 'group', 'aria-label': t('图表指标'), 'data-testid': 'agysub-usage-kpis' },
          ...Object.entries(usageMetrics()).map(([key, label]) => h('button', {
            key, type: 'button', className: 'asub-usage-kpi', 'aria-pressed': metric === key, disabled: total[key] == null,
            'data-testid': 'agysub-usage-kpi-' + key, onClick: () => setPicked(key)
          },
            h('span', { className: 'asub-usage-kpi-label' }, label),
            h('span', { className: 'asub-usage-kpi-value' }, (key === 'cost' && total.estimated > 0 ? '≈ ' : '') + fmtUsageMetric(key, total[key])),
            h('span', { className: 'asub-usage-kpi-detail' }, details[key])))),
        h('div', { className: 'asub-usage-card' },
          h(Chart, { key: metric + only + days, cells, metric, range: data.range }),
          metric === 'tokens' && h(TokenMix, { total })),
        h('div', { className: 'asub-usage-tabs', role: 'group', 'aria-label': t('明细') },
          ...tabs.map(([id, text]) => h('button', {
            key: id, type: 'button', 'aria-pressed': tab === id, 'data-testid': 'agysub-usage-tab-' + id, onClick: () => setTab(id)
          }, text))),
        tab === 'price' && data.pricing
          ? h(Prices, { pricing: data.pricing, busy: pricingBusy, onRefresh: () => { void updatePrices({ refresh: true }); }, onAuto: auto => { void updatePrices({ auto }); } })
          : tab === 'session'
            ? h('div', { className: 'asub-usage-sessions', 'data-testid': 'agysub-usage-top-sessions' },
              sessions.length === 0 && h('div', { className: 'asub-usage-empty' }, t('当前筛选条件下暂无会话用量记录')),
              ...sessions.map(row => {
                const title = String(row.title || row.sessionId).replace(/\s+/g, ' ');
                return h('button', {
                  key: row.sessionId, type: 'button', className: 'asub-usage-session-row', title,
                  'data-testid': 'agysub-usage-session-' + row.sessionId, onClick: () => onNavigateSession?.(row.sessionId)
                },
                  dot(row.backend),
                  h('span', { className: 'asub-usage-session-title' }, title),
                  h('span', { className: 'asub-usage-session-meta' }, t`${row.runs} 次 · ${fmtDuration(row.durationMs)}`),
                  h('span', { className: 'asub-usage-session-tokens' }, row.totalTokens > 0 ? fmtTokens(row.totalTokens) : '—'));
              }))
            : h('div', { 'data-testid': 'agysub-usage-backends' }, h(Table, {
              rows: groupCells(cells, tab === 'backend' ? 'backend' : 'model'), head: tab === 'backend' ? t('后端') : t('模型'),
              sortName: row => tab === 'backend' ? backendDisplayName(row.backend) : modelSortName(row.model),
              name: row => (tab === 'backend' ? backendDisplayName(row.backend) : modelLabel(row.model))
            })),
        h('p', { className: 'asub-usage-note' }, notes[tab]
          || t('“—”表示后端不提供这项数据。费用是按 API 单价折算的参考值，用订阅登录的不会按这个数扣费；Claude 自己上报了费用的，以上报为准。'))
      )
    );
  };
}
