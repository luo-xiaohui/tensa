/**
 * Shared Isolated Slots Notice card rendered in both OverviewSubagents and SettingsView.
 * Displays clear Chinese copy for cancel_unconfirmed slots occupying concurrency seats,
 * supports one-click release-all (with inline confirmation) and per-slot release when
 * daemon advertises `slots.releaseIsolated`, and gracefully degrades for legacy daemons,
 * missing sessionId, null slots, or unknown backend identifiers.
 */

import { t } from '../../../i18n/ui.mjs';
import { BACKEND_LABEL } from '../shared.mjs';

export function createIsolatedSlotsNotice({ UI, store }) {
  const { R, h } = UI;

  return function IsolatedSlotsNotice({
    slots = [],
    maxItems = 3,
    compact = false,
    testId = 'agysub-isolated-slots-notice',
    jumpTestId = 'agysub-isolated-jump',
    backendLabels = BACKEND_LABEL,
    disabled = false,
    onJump
  }) {
    const [confirmAll, setConfirmAll] = R.useState(false);
    const [armedKey, setArmedKey] = R.useState('');
    const [busyKey, setBusyKey] = R.useState('');
    const [releaseError, setReleaseError] = R.useState('');
    const armTimerRef = R.useRef(null);
    const mountedRef = R.useRef(true);

    R.useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        if (armTimerRef.current) {
          clearTimeout(armTimerRef.current);
          armTimerRef.current = null;
        }
      };
    }, []);

    const list = (Array.isArray(slots) ? slots : []).filter(slot => slot && typeof slot === 'object');
    if (list.length === 0) return null;

    const canRelease = Boolean(
      typeof store?.supportsMethod === 'function'
      && store.supportsMethod('slots.releaseIsolated')
      && typeof store?.releaseIsolatedSlots === 'function'
    );
    const sessions = Array.isArray(store?.state?.sessions) ? store.state.sessions : [];

    const clearArmTimer = () => {
      if (armTimerRef.current) {
        clearTimeout(armTimerRef.current);
        armTimerRef.current = null;
      }
    };

    const runRelease = async (key, params) => {
      if (disabled || busyKey) return;
      clearArmTimer();
      setArmedKey('');
      setReleaseError('');
      setBusyKey(key);
      try {
        const res = await store.releaseIsolatedSlots(params);
        if (res?.ok === false) {
          throw new Error(res.error || t('清理未响应任务失败，请重试。'));
        }
        if (mountedRef.current) setConfirmAll(false);
      } catch (err) {
        if (mountedRef.current) {
          setReleaseError(err?.message || t('清理未响应任务失败，请重试。'));
        }
      } finally {
        if (mountedRef.current) setBusyKey('');
      }
    };

    const handleReleaseOneClick = (e, slot, key) => {
      e?.stopPropagation?.();
      if (disabled || busyKey) return;
      if (armedKey === key) {
        const params = slot.runId
          ? { runId: slot.runId, ...(slot.sessionId ? { sessionId: slot.sessionId } : {}) }
          : (slot.sessionId ? { sessionId: slot.sessionId } : { all: true });
        void runRelease(key, params);
        return;
      }
      clearArmTimer();
      setArmedKey(key);
      armTimerRef.current = setTimeout(() => {
        armTimerRef.current = null;
        if (mountedRef.current) {
          setArmedKey(prev => (prev === key ? '' : prev));
        }
      }, 3500);
      armTimerRef.current?.unref?.();
    };

    const limit = Number.isInteger(maxItems) && maxItems > 0 ? maxItems : 3;
    const shown = list.slice(0, limit);
    const overflow = Math.max(0, list.length - shown.length);
    // In Overview compact mode with release support, keep the bar to a single slim line
    // (individual rows already expose per-row 移除 and the Overview broom clears all non-running tasks).
    const showActionChips = !compact || !canRelease;

    return h('div', {
      className: 'asub-isolated-notice',
      'data-compact': compact ? 'true' : undefined,
      role: 'status',
      'data-testid': testId
    },
      h('div', { className: 'asub-isolated-head' },
        h('span', { className: 'asub-isolated-text' }, t`${list.length} 个后台任务停止未响应`),
        canRelease && !confirmAll && h('button', {
          type: 'button',
          className: 'asub-isolated-release-all',
          'data-testid': 'agysub-isolated-release-all',
          disabled: disabled || Boolean(busyKey),
          title: t('清理所有未响应任务（标记为已中止并保留历史记录）'),
          onClick: e => {
            e?.stopPropagation?.();
            setReleaseError('');
            setConfirmAll(true);
          }
        }, t('全部清理'))
      ),
      canRelease && confirmAll && h('div', {
        className: 'asub-isolated-confirm',
        'data-testid': 'agysub-isolated-release-all-confirm'
      },
        h('span', { className: 'asub-isolated-confirm-hint' }, t('将标记为已中止并保留历史记录；若后台进程仍在运行需自行关闭')),
        h('div', { className: 'asub-isolated-confirm-actions' },
          h('button', {
            type: 'button',
            className: 'asub-isolated-confirm-btn',
            'data-testid': 'agysub-isolated-release-all-confirm-btn',
            disabled: disabled || Boolean(busyKey),
            onClick: e => {
              e?.stopPropagation?.();
              void runRelease('__all__', { all: true });
            }
          }, busyKey === '__all__' ? t.in('隔离槽位', '清理中…') : t.in('隔离槽位', '确认清理')),
          h('button', {
            type: 'button',
            className: 'asub-isolated-cancel-btn',
            'data-testid': 'agysub-isolated-release-all-cancel-btn',
            disabled: busyKey === '__all__',
            onClick: e => {
              e?.stopPropagation?.();
              setConfirmAll(false);
            }
          }, t('取消'))
        )
      ),
      releaseError && h('div', {
        className: 'asub-isolated-error',
        role: 'alert',
        'data-testid': 'agysub-isolated-release-error'
      },
        h('span', null, releaseError),
        h('button', {
          type: 'button',
          className: 'asub-isolated-error-close',
          'aria-label': t('关闭清理错误提示'),
          onClick: e => {
            e?.stopPropagation?.();
            setReleaseError('');
          }
        }, '×')
      ),
      showActionChips && h('div', { className: 'asub-isolated-actions' },
        ...shown.map((slot, i) => {
          const matched = slot.sessionId
            ? sessions.find(s => s && s.sessionId === slot.sessionId)
            : null;
          const backendText = slot.backend ? (backendLabels?.[slot.backend] || slot.backend) : '';
          const label = matched?.title || matched?.role || backendText || slot.sessionId || t`任务 ${i + 1}`;
          const itemKey = String(slot.runId || slot.sessionId || `slot-${i}`);
          const isArmed = armedKey === itemKey;
          const isBusy = busyKey === itemKey;
          const releaseBtn = canRelease && h('button', {
            type: 'button',
            className: 'asub-isolated-release-btn',
            'data-testid': 'agysub-isolated-release-one',
            'data-armed': isArmed ? 'true' : undefined,
            disabled: disabled || Boolean(busyKey),
            title: isArmed ? t('再次点击确认移除此未响应任务') : t`移除未响应任务 ${label}`,
            onClick: e => handleReleaseOneClick(e, slot, itemKey)
          }, isBusy ? t('移除中…') : isArmed ? t('确认移除?') : t('移除'));

          if (!slot.sessionId) {
            return h('span', { key: itemKey, className: 'asub-isolated-chip-group' },
              h('span', {
                className: 'asub-isolated-label',
                'data-testid': 'agysub-isolated-label',
                title: t('无关联会话记录，可点击全部清理或重启后台服务')
              }, label),
              releaseBtn
            );
          }
          return h('span', { key: itemKey, className: 'asub-isolated-chip-group' },
            h('button', {
              type: 'button',
              className: 'asub-isolated-jump',
              'data-testid': jumpTestId,
              title: t('查看对应会话'),
              onClick: e => {
                e?.stopPropagation?.();
                if (!disabled) onJump?.(slot, label);
              }
            }, t`查看 ${label}`),
            releaseBtn
          );
        }),
        overflow > 0 && h('span', {
          className: 'asub-isolated-overflow',
          'data-testid': 'agysub-isolated-overflow',
          title: t`另有 ${overflow} 个未响应任务`
        }, `+${overflow}`)
      )
    );
  };
}
