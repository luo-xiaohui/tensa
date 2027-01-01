import { t } from '../../../i18n/ui.mjs';
import { BACKEND_LABEL } from '../shared.mjs';

export function createQuotaReminder({ UI, store }) {
  return function QuotaReminder({ backend, health, card = false, disabled, onMessage }) {
    const [pending, setPending] = UI.R.useState(false);
    const pendingRef = UI.R.useRef(false);
    const [now, setNow] = UI.R.useState(() => Date.now());
    const resetAtMs = Number(health?.resetAtMs || 0);
    const isCooling = health?.state === 'cooldown' && resetAtMs > 0;
    UI.R.useEffect(() => {
      if (!isCooling) return undefined;
      const remaining = resetAtMs - Date.now();
      if (remaining <= 0) {
        setNow(Date.now());
        return undefined;
      }
      const delay = Math.min(2_147_483_647, remaining + 50);
      const timer = setTimeout(() => setNow(Date.now()), delay);
      timer?.unref?.();
      return () => clearTimeout(timer);
    }, [isCooling, resetAtMs]);
    const supportsQuotaReminder = store.supportsMethod?.('backend.scheduleQuotaReminder')
      && store.supportsMethod?.('backend.cancelQuotaReminder');
    const currentNow = Math.max(now, Date.now());
    if (!supportsQuotaReminder || !isCooling || health.temporary || !(resetAtMs > currentNow)) return null;
    const scheduled = Boolean(health.reminderScheduled);
    const backendName = BACKEND_LABEL[backend] || backend;
    const label = pending
      ? t('处理中…')
      : (scheduled ? (card ? t('取消提醒') : t('已设提醒 · 取消')) : t('到点提醒我'));
    return UI.h('button', {
      type: 'button',
      disabled: disabled || pending,
      'aria-busy': pending || undefined,
      'aria-pressed': scheduled,
      'aria-label': pending
        ? t`${backendName} 限额提醒处理中`
        : (scheduled ? t`取消 ${backendName} 到点提醒` : t`设置 ${backendName} 到点提醒`),
      className: card ? 'asub-daemon-chip asub-daemon-chip-btn' : 'asub-btn asub-btn-ghost asub-btn-sm',
      'data-testid': card ? 'agysub-health-remind-' + backend : 'agysub-quota-remind',
      title: t('到点只发送提醒，不会自动续跑'),
      onClick: async e => {
        e?.stopPropagation();
        if (pendingRef.current || pending || disabled) return;
        pendingRef.current = true;
        setPending(true);
        try {
          if (scheduled) await store.cancelQuotaReminder(backend);
          else await store.scheduleQuotaReminder(backend);
          onMessage?.({ tone: 'ok', text: scheduled
            ? t`${backendName} 已取消提醒。` : t`${backendName} 已设到点提醒，不会自动续跑。` });
        } catch (err) {
          onMessage?.({ tone: 'err', text: err?.message || t('更新限额提醒失败。') });
        } finally {
          pendingRef.current = false;
          setPending(false);
        }
      }
    }, label);
  };
}
