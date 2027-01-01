// Mirror listSessions in db/worker. Legacy quota failures only carry their error code
// in run details, so a filtered server hit for the same turn is also authoritative.
export function matchesHistoryFilters(row, backend, status, pageHit) {
  if (backend && row.backend !== backend) return false;
  if (!status || row.status === 'archived') return true;
  switch (status) {
    case 'active': return ['queued', 'starting', 'running', 'cancelling'].includes(row.status);
    case 'attention':
      return ['failed', 'cancelled', 'interrupted', 'input_required', 'auth_required', 'cancel_unconfirmed', 'paused_quota'].includes(row.status)
        || ['waiting_approval', 'input_required', 'auth_required'].includes(row.latestStatusPhase);
    case 'completed': return row.status === 'idle' && row.turnCount > 0;
    case 'paused_quota': {
      if (row.status !== 'failed') return row.status === 'paused_quota';
      const code = row.latestErrorCode || row.errorCode;
      return code ? ['quota-exceeded', 'backend-quota-cooldown'].includes(code)
        : pageHit?.status === 'failed' && pageHit.latestRunId === row.latestRunId;
    }
    default: return row.status === status;
  }
}

// An overview push is a live summary, never the next page of a search.
// Each drawer owns two independent cursors. Invalidate stale replies on filter
// changes and retain loaded depth when refreshing after an overview update.
export function useHistory(R, store, { enabled, query, hostKind, conversationId, archived, revision, backend = '', status = '' }) {
  const key = JSON.stringify([query,hostKind,conversationId,archived,backend,status]);
  const cacheRef = R.useRef(null);
  if (!cacheRef.current) cacheRef.current = new Map();
  const [page, setPage] = R.useState(null);
  const [retry, setRetry] = R.useState(0);
  const cached = cacheRef.current.get(key) || null;
  const current = page?.key === key ? page : cached;
  const generation = R.useRef(0);
  const depth = R.useRef({key, count:1});
  const busy = R.useRef(false);
  const timerRef = R.useRef(null);
  async function fetchPage(append, id) {
    if (generation.current !== id) return;
    busy.current = true;
    const base = append ? current : null;
    // Never coerce undefined -> [] before first response arrives (prevents 3-frame blank flash on filter switch)
    setPage({key, rows:current?.rows, cursor:current?.cursor, cursors:current?.cursors, revision:current?.revision, total:current?.total, head:current?.head, pending:true});
    try {
      let cursor = base?.cursor || '';
      const rows = new Map((base?.rows || []).map(row => [row.sessionId,row]));
      const count = append ? 1 : depth.current.count;
      const seen = new Set(append ? base?.cursors : []);
      let head = base?.head;
      for (let i=0; i<count; ++i) {
        seen.add(cursor);
        const res = await store.request('sessions.list', {
          history:true, query, hostKind, conversationId, cursor, limit:60,
          backend, status:archived ? 'archived' : status
        });
        if (generation.current !== id) return;
        if (!Array.isArray(res?.sessions) || (res.nextCursor && seen.has(res.nextCursor))) throw Error();
        if (!cursor && Number.isInteger(res.archivedTotal)) store.setArchivedTotal?.(res.archivedTotal);
        for (const row of res.sessions) rows.set(row.sessionId,row);
        cursor = res.nextCursor;
        head ||= {rows:res.sessions, cursor, cursors:new Set(['']), total:res.total};
        if (!cursor) break;
      }
      depth.current.count=seen.size;
      const next = {key,rows:[...rows.values()],cursor,cursors:seen,revision,total:head.total,head};
      // Coming back to this list later starts from its first page again.
      cacheRef.current.delete(key);
      cacheRef.current.set(key, {key,revision,...head,head});
      if (cacheRef.current.size > 12) {
        const oldest = cacheRef.current.keys().next().value;
        if (oldest !== undefined) cacheRef.current.delete(oldest);
      }
      setPage(next);
    } catch (err) {
      if (generation.current===id) {
        const staleCache = Boolean(current && current.revision !== undefined && current.revision !== revision);
        if (staleCache) cacheRef.current.delete(key);
        setPage({
          key,
          rows: staleCache ? undefined : current?.rows,
          cursor: staleCache ? undefined : current?.cursor,
          cursors: staleCache ? undefined : current?.cursors,
          revision: staleCache ? undefined : current?.revision,
          total: staleCache ? undefined : current?.total,
          head: staleCache ? undefined : current?.head,
          error: err?.message || '未收到有效的会话列表'
        });
      }
    } finally {
      if (generation.current===id) busy.current=false;
    }
  }
  R.useEffect(()=>{
    if (depth.current.key!==key) depth.current={key,count:1};
    if (!enabled) return;
    const id=++generation.current;
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    timerRef.current=setTimeout(()=>{ timerRef.current = null; void fetchPage(false,id); },query ? 180 : 0);
    return ()=>{ if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; } generation.current++; busy.current=false; };
  },[enabled,key,revision,retry]);
  const showHostNative = store?.state?.settings?.global?.showHostNativeSubagents !== false;
  const liveById = Array.isArray(store?.state?.sessions)
    ? new Map(store.state.sessions.map(s => [s.sessionId, s]))
    : null;
  const visibleRows = current?.rows
    ? current.rows.filter(r => {
        if (!showHostNative && r?.origin === 'host-native') return false;
        if (store?.isDeletedLocally?.(r?.sessionId)) return false;
        const live = liveById?.get(r?.sessionId);
        if (!archived && live && (live.status === 'archived' || live.archived === true)) return false;
        if (archived && live && live.status !== 'archived' && live.archived !== true) return false;
        return true;
      })
    : current?.rows;
  return {
    rows:visibleRows,
    pending:enabled && (!current || current.pending),
    error:current?.error,
    cursor:current?.cursor,
    total:current?.total,
    // Back to the first page, for a list that is folded away.
    reset(){
      if (depth.current.count<2 && !busy.current) return;
      depth.current.count=1;
      if (current?.head) setPage({key,revision:current.revision,...current.head,head:current.head});
      // A page still on its way would put the longer list back.
      if (busy.current) { generation.current++; busy.current=false; setRetry(v=>v+1); }
    },
    more(){
      if (!enabled || busy.current) return;
      if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
      if (current?.error) setRetry(v=>v+1);
      else if (current?.cursor) void fetchPage(true,++generation.current);
    }
  };
}

export function useArchivePreview(R, store, conversationId, scope, hostKind = '') {
  const normHost = hostKind || '';
  const [preview, setPreview] = R.useState(null);
  R.useEffect(()=>{
    setPreview(null);
  },[scope,conversationId,normHost]);
  R.useEffect(()=>{
    if (!preview) return;
    const t=setTimeout(()=>setPreview(null),3500);
    return ()=>clearTimeout(t);
  },[preview]);
  const armed=preview?.scope===scope && preview.conversationId===conversationId && preview.hostKind===normHost;
  return {
    count:armed ? preview.eligibleCount : 0,
    async activate(){
      const params={};
      if (conversationId) params.conversationId=conversationId;
      if (normHost) params.hostKind=normHost;
      if (!armed) {
        const result=await store.request('sessions.previewArchive',params);
        if (!result?.digest || !result.eligibleCount) throw Object.assign(Error('no-archivable-sessions'), { code: 'no-archivable-sessions' });
        setPreview({scope,conversationId,hostKind:normHost,digest:result.digest,eligibleCount:result.eligibleCount});
        return false;
      }
      setPreview(null);
      const result=await store.request('sessions.clearFinished',{...params,expectedDigest:preview.digest});
      if (Array.isArray(result?.clearedSessionIds) && result.clearedSessionIds.length > 0) {
        store.applyArchiveLocal?.(result.clearedSessionIds, true);
      }
      void store.refreshSessions().catch(()=>{});
      return result;
    }
  };
}
