import { formatIdleBadge } from '../../shared/attention-inbox.mjs';

// Each running row owns its clock. A live event may reset the clock without changing the summary.
export function createLiveIdleBadge({ UI, store }) {
  const { R, h } = UI;
  return function LiveIdleBadge({ session }) {
    const [, tick] = R.useState(0);
    R.useEffect(() => {
      const timer = setInterval(() => tick(n => n + 1), 15_000);
      timer?.unref?.();
      return () => clearInterval(timer);
    }, []);
    const live = store.liveIdleMs?.(session.latestRunId);
    const updated = Number(session.updatedAt || 0);
    const started = Number(session.latestStartedAt || 0);
    const fallbackAt = Math.max(
      Number.isFinite(updated) && updated > 0 ? updated : 0,
      Number.isFinite(started) && started > 0 ? started : 0
    );
    const idleMs = Number.isFinite(live) ? live
      : fallbackAt > 0 ? Math.max(0, Date.now() - fallbackAt) : null;
    const badge = formatIdleBadge(idleMs, session.backend);
    return badge && h('span', { className: 'asub-idle-pill', 'data-tone': badge.tone }, badge.text);
  };
}
