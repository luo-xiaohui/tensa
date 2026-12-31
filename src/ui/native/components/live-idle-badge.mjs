import { formatIdleBadge } from '../../shared/attention-inbox.mjs';

/** How long a running row has been quiet: the live clock, else its newest known sign of activity. */
export function sessionIdleMs(session, store) {
  const live = store.liveIdleMs?.(session.latestRunId);
  const reported = Number(session.latestEventAt) || 0;
  if (Number.isFinite(live)) return reported ? Math.min(live, Math.max(0, Date.now() - reported)) : live;
  // Antigravity's own summary stands still while its subagent works, so it says nothing about silence.
  if (session.nativeHost === 'antigravity' && !reported) return null;
  const at = Math.max(...[session.latestEventAt, session.updatedAt, session.latestStartedAt]
    .map(value => Number(value) || 0));
  return at > 0 ? Math.max(0, Date.now() - at) : null;
}

export function confirmedIdleBadge(session, store) {
  if (store.quietCheckedAt && Date.now() - store.quietCheckedAt(session.latestRunId) > 100_000) return null;
  return formatIdleBadge(sessionIdleMs(session, store), session.backend);
}

// Each running row owns its clock. A live event may reset the clock without changing the summary.
export function createLiveIdleBadge({ UI, store }) {
  const { R, h } = UI;
  return function LiveIdleBadge({ session }) {
    const [, tick] = R.useState(0);
    R.useEffect(() => {
      const check = () => { if (sessionIdleMs(session, store) >= 80_000) store.confirmQuiet?.(session.latestRunId); };
      check();
      const timer = setInterval(() => { check(); tick(n => n + 1); }, 15_000);
      timer?.unref?.();
      return () => clearInterval(timer);
    }, [session.latestRunId, session.latestEventAt, session.updatedAt, session.latestStartedAt, session.nativeHost]);
    const badge = confirmedIdleBadge(session, store);
    return badge && h('span', { className: 'asub-idle-pill', 'data-tone': badge.tone }, badge.text);
  };
}
