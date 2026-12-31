import {
  fmtBytes, needsForce, safeItem, selectable, stateLabels, storageDetail,
  storageSegments, supportsStorage, UPGRADE_NOTICE
} from '../../shared/diagnostics-model.mjs';

const CLEANUP_CODE_LABELS = Object.freeze({
  E_WORKTREE_ACTIVE: '会话运行中，无法清理',
  E_WORKTREE_ISOLATED: '槽位隔离保护中，无法清理',
  E_WORKTREE_DIRTY_CONFIRM_REQUIRED: '存在未合并改动，需确认强制清理',
  E_WORKTREE_SCAN: '目录状态异常或冲突，已跳过',
  E_BACKUP_PROTECTED: '受保护的日常或主库文件，已跳过',
  E_PATH_ESCAPE: '路径超出允许范围，已拦截',
  E_CLEANUP_BUSY: '已有清理任务正在执行，请稍后重试',
  E_CLEANUP_LIMIT: '超出单次批量清理数量上限'
});

const SR_ONLY_STYLE = {
  position: 'absolute',
  width: '1px',
  height: '1px',
  overflow: 'hidden',
  clipPath: 'inset(50%)',
  whiteSpace: 'nowrap'
};

function formatIssueReason(entry) {
  if (!entry || typeof entry !== 'object') return '未知原因';
  const msg = typeof entry.message === 'string' ? entry.message.trim() : '';
  if (msg) return msg;
  const code = typeof entry.code === 'string' ? entry.code.trim() : '';
  return CLEANUP_CODE_LABELS[code] || code || '未知原因';
}

function buildResultNotice(result = {}) {
  const freedBytesTotal = Number.isFinite(result?.freedBytesTotal) ? result.freedBytesTotal : 0;
  const deletedCount = Array.isArray(result?.deleted) ? result.deleted.length : 0;
  const skipped = Array.isArray(result?.skipped) ? result.skipped : [];
  const failed = Array.isArray(result?.failed) ? result.failed : [];
  const tone = failed.length > 0 && deletedCount === 0 && freedBytesTotal <= 0
    ? 'danger'
    : (failed.length > 0 || skipped.length > 0 ? 'warn' : 'ok');
  return { kind: 'result', tone, freedBytesTotal, skipped, failed };
}

function segColor(idx, fallback) {
  return `var(--asub-storage-${idx + 1}, ${fallback})`;
}

export function createStorageCleanupPanel({ R, h, store }) {
  const button = (text, id, onClick, disabled = false, extra = {}) => h('button', {
    type: 'button', className: 'asub-storage-btn', 'data-testid': 'agysub-storage-' + id, onClick, disabled, ...extra
  }, text);

  return function StorageCleanupPanel({ focused }) {
    const supported = supportsStorage(store);
    const [expanded, setExpanded] = R.useState(false);
    const [busy, setBusy] = R.useState(false);
    const busyRef = R.useRef(false);
    const [selected, setSelected] = R.useState([]);
    const [pending, setPending] = R.useState(null);
    const [notice, setNotice] = R.useState(null);
    const inventory = store.state.storageInventory;
    const prevInventoryRef = R.useRef(inventory);
    const totals = inventory?.totals || store.state.status?.storage || {};
    const segments = storageSegments(totals);
    const hasMeasuredBytes = segments.some(([, bytes]) => Number.isFinite(bytes) && bytes > 0);
    const open = expanded || focused;

    const reset = () => {
      setPending(null);
      setSelected([]);
    };
    async function load(refresh) {
      if (!supported || busyRef.current) return;
      busyRef.current = true;
      reset();
      setBusy(true);
      setNotice(null);
      try {
        await store.loadStorageInventory({ refresh });
      } catch (error) {
        setNotice({ kind: 'error', tone: 'danger', message: error?.message || String(error) });
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    }
    R.useEffect(() => {
      if (open && supported) void load(false);
    }, [open, supported]);
    R.useEffect(() => {
      const prev = prevInventoryRef.current;
      prevInventoryRef.current = inventory;
      if (prev !== inventory) reset();
      if (prev && !inventory && open && supported) void load(false);
    }, [inventory, open, supported]);

    function renderNotice() {
      if (!notice) return null;
      if (notice.kind === 'error') {
        return h('div', {
          role: 'status',
          className: 'asub-storage-result',
          'data-tone': notice.tone || 'danger',
          'data-testid': 'agysub-storage-result'
        }, notice.message);
      }
      const issues = [
        ...notice.skipped.map(e => ({ ...e, kind: 'skipped' })),
        ...notice.failed.map(e => ({ ...e, kind: 'failed' }))
      ];
      return h('div', {
        role: 'status',
        className: 'asub-storage-result',
        'data-tone': notice.tone,
        'data-testid': 'agysub-storage-result'
      },
      h('div', { className: 'asub-storage-result-summary' },
        h('span', { className: 'asub-storage-result-stat' }, '已释放 ' + fmtBytes(notice.freedBytesTotal)),
        h('span', { className: 'asub-storage-result-sep', 'aria-hidden': true }, ' · '),
        h('span', { className: 'asub-storage-result-stat' }, '跳过 ' + notice.skipped.length + ' 项'),
        h('span', { className: 'asub-storage-result-sep', 'aria-hidden': true }, ' · '),
        h('span', { className: 'asub-storage-result-stat' }, '失败 ' + notice.failed.length + ' 项'),
        issues.length > 0 && h('span', { 'aria-hidden': true, style: SR_ONLY_STYLE }, ' · ')
      ),
      issues.length > 0 && h('ul', {
        className: 'asub-storage-result-list',
        'data-testid': 'agysub-storage-result-list'
      }, ...issues.map((entry, idx) => h('li', {
        key: `${entry.kind}-${entry.id || idx}`,
        'data-kind': entry.kind
      },
      entry.id && h('strong', null, entry.id),
      entry.id ? ' ' : '',
      h('span', null, formatIssueReason(entry))))));
    }

    function confirmBar(key) {
      if (!pending || pending.key !== key || inventory !== pending.inventory) return null;
      const { rows, batch, worktrees, agreed } = pending;
      const dirty = rows.some(needsForce);
      const remove = async () => {
        if (busyRef.current || (dirty && !agreed) || !supportsStorage(store) || inventory !== store.state.storageInventory) return;
        busyRef.current = true;
        setBusy(true);
        setNotice(null);
        const ids = rows.map(row => row.id);
        try {
          const result = worktrees
            ? await store.cleanupWorktrees({
                ids,
                allowDirty: dirty && agreed,
                items: rows.map(row => ({
                  id: row.id,
                  force: needsForce(row) && agreed,
                  ...(row.snapshotHash ? { expectedSnapshotHash: row.snapshotHash } : {}),
                  ...(row.cleanupHash ? { expectedCleanupHash: row.cleanupHash } : {})
                }))
              })
            : await store.cleanupBackups({ ids });
          setNotice(buildResultNotice(result));
        } catch (error) {
          setNotice({ kind: 'error', tone: 'danger', message: error?.message || String(error) });
        } finally {
          reset();
          busyRef.current = false;
          setBusy(false);
        }
      };
      return h('div', { className: 'asub-storage-confirm', role: 'group', 'data-testid': 'agysub-storage-confirmation' },
        h('span', null, '将永久删除 ' + rows.length + ' 项，' + fmtBytes(rows.reduce((sum, row) => sum + (Number.isFinite(row.bytes) ? row.bytes : 0), 0))),
        dirty && h('label', null,
          h('input', { type: 'checkbox', checked: agreed, disabled: busy, 'data-testid': 'agysub-storage-force',
            onChange: e => setPending(prev => (prev ? { ...prev, agreed: e.target.checked } : null)) }),
          batch ? '包含未合并改动，确认强制清理' : '我确认放弃未合并改动'),
        button('确认删除', 'confirm', remove, busy || (dirty && !agreed), { 'data-danger': true }),
        button('取消', 'cancel', () => setPending(null), busy));
    }

    function group(key, title) {
      const worktrees = key === 'worktrees';
      const limit = worktrees ? 50 : 100;
      const rows = Array.isArray(inventory?.[key]) ? inventory[key] : [];
      const picked = rows.filter(row => selectable(row) && selected.includes(row.id));
      const choose = ids => {
        setPending(null);
        setSelected([...selected.filter(id => !rows.some(row => row.id === id)), ...ids]);
      };
      const ask = (targetKey, targets, batch) => setPending({ key: targetKey, rows: targets, batch, worktrees, agreed: false, inventory });
      return h('div', { className: 'asub-storage-group', 'data-testid': 'agysub-storage-' + key },
        h('div', { className: 'asub-storage-line' },
          h('strong', null, title + ' · ' + rows.length),
          rows.length > 0 && button('全选安全项', key + '-safe', () => choose(rows.filter(safeItem).slice(0, limit).map(row => row.id)),
            busy || !rows.some(safeItem)),
          rows.length > 0 && picked.length > 0 && button('取消选择', key + '-clear', () => choose([]), busy),
          rows.length > 0 && button('清理所选（' + picked.length + '）', key + '-batch', () => ask(key, picked, true), busy || !picked.length)),
        rows.length === 0 && h('div', {
          className: 'asub-storage-empty',
          'data-testid': 'agysub-storage-' + key + '-empty'
        }, '暂无可清理项'),
        rows.length > limit && h('small', null, '每次最多选择 ' + limit + ' 项'),
        confirmBar(key),
        ...rows.map(row => {
          const checked = selected.includes(row.id);
          const name = row.dirName || row.name;
          return h('div', { key: row.id, className: 'asub-storage-entry', 'data-testid': 'agysub-storage-row-' + row.id },
            h('div', { className: 'asub-storage-line' },
              h('input', { type: 'checkbox', 'aria-label': '选择 ' + name, checked,
                disabled: busy || !selectable(row) || (!checked && picked.length >= limit),
                onChange: e => {
                  setPending(null);
                  setSelected(e.target.checked ? [...selected, row.id] : selected.filter(id => id !== row.id));
                } }),
              h('div', { className: 'asub-storage-name' },
                h('div', null, [name, row.sessionTitle].filter(Boolean).join(' · ')),
                h('small', null, storageDetail(row))),
              h('span', { className: 'asub-daemon-chip', 'data-tone': needsForce(row) ? 'warn' : undefined },
                stateLabels[row.state || row.kind] || row.state || row.kind),
              button('清理', 'delete-' + row.id, () => ask(row.id, [row], false), busy || !selectable(row))),
            confirmBar(row.id));
        }));
    }

    return h('div', { className: 'asub-storage', 'data-testid': 'agysub-storage' },
      hasMeasuredBytes
        ? h('div', { className: 'asub-storage-bar', 'aria-hidden': true },
          ...segments.map(([name, bytes, color], idx) => h('span', {
            key: name,
            style: { flex: bytes || 0, backgroundColor: segColor(idx, color) }
          })))
        : h('div', { className: 'asub-storage-empty', 'data-testid': 'agysub-storage-empty' }, '当前暂无可统计占用'),
      h('div', { className: 'asub-storage-legend' }, ...segments.map(([name, bytes, color], idx) =>
        h('span', { key: name }, h('i', { style: { backgroundColor: segColor(idx, color) } }), name + ' ' + fmtBytes(bytes)))),
      store.hostScoped ? h('div', {role:'status'}, '显示后台最近一次统计。清理列表和操作在工作台。')
        : !supported ? h('div', { role: 'status' }, UPGRADE_NOTICE) :
        h(R.Fragment, null,
          h('div', { className: 'asub-storage-line' },
            !focused && button(open ? '收起清理列表' : '展开清理列表', 'expand', () => {
              reset();
              setExpanded(!open);
            }, busy, { 'aria-expanded': open }),
            open && button('重新统计', 'refresh', () => load(true), busy),
            busy && h('span', { role: 'status' }, '处理中…'),
            !busy && open && inventory && h('small', null, '统计于 ' + new Date(inventory.scannedAt).toLocaleTimeString('zh-CN'))),
          renderNotice(),
          open && inventory && group('worktrees', 'Worktrees'),
          open && inventory && group('backups', '升级前的旧备份')));
  };
}
