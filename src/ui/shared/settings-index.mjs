import { t } from '../../i18n/ui.mjs';
import { lineIcon } from './line-icon.mjs';

/** One settings page at a time, in the order people need them. */
export const SETTINGS_PAGES = Object.freeze([
  { id: 'health', get label() { return t('运行状态'); }, icon: 'pulse', get desc() { return t('四个后端能不能用、是什么版本、还剩多少额度。'); } },
  { id: 'usage', get label() { return t('用量'); }, icon: 'chart', get desc() { return t('Token、费用和耗时，可以按模型、后端或会话看。'); } },
  { id: 'global', get label() { return t('默认策略'); }, icon: 'sliders', get desc() { return t('派任务时没有写明的选项，按这里来。'); } },
  { id: 'backends', get label() { return t('后端配置'); }, icon: 'layers', get desc() { return t('每个后端自己的默认模型、推理强度和权限。'); } },
  { id: 'storage', get label() { return t('磁盘空间'); }, icon: 'disk', get desc() { return t('数据库、备份和独立工作区占了多少，哪些可以清掉。'); } },
  { id: 'advanced', get label() { return t('高级'); }, icon: 'terminal', get desc() { return t('Claude 的缓存、自动整理上限和沙箱，以及 Codex 的服务档位。'); } }
].map(page => Object.freeze(page)));

const listeners = new Set();
const notify = () => { for (const listener of listeners) listener(); };

/** The page on screen, shared by the sidebar and the view because each host places them in different parents. */
export const settingsPage = {
  id: 'health',
  // A problem on the status page that the user has not looked at yet.
  attention: false,
  // The backend whose card the status page scrolls to once.
  backend: '',
  openBackend(backend) {
    this.backend = backend;
    this.open('health');
  },
  open(id) {
    if (!SETTINGS_PAGES.some(page => page.id === id) || id === this.id) return;
    this.id = id;
    notify();
  },
  flag(attention) {
    if (this.attention === attention) return;
    this.attention = attention;
    notify();
  }
};

export function useSettingsPage(R) {
  const [, redraw] = R.useState(0);
  R.useEffect(() => {
    const listener = () => redraw(n => n + 1);
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, []);
  return settingsPage.id;
}

export function renderSideBrand(h, { brandIcon, onHome, onReturnHost, backLabel = t('返回对话') }) {
  return h('div', { className: 'asub-side-brand' },
    h('button', { type: 'button', title: t('回到主页'), 'data-testid': 'agysub-page-home', onClick: onHome }, brandIcon, 'Tensa'),
    onReturnHost && h('button', {
      type: 'button', className: 'asub-return-host', 'data-testid': 'agysub-page-back', onClick: onReturnHost
    }, lineIcon(h, 'back', 14), backLabel));
}

/**
 * Settings sidebar, the same shape as the one next to a session (Web Console & Native /subagents).
 * Accepts React as a factory dependency so Native builds reuse the host's React instance.
 */
export function createSettingsIndex(React) {
  const h = React.createElement;
  return function SettingsIndex({ brandIcon = null, onHome, onBack, onReturnHost, backLabel, status = null }) {
    const current = useSettingsPage(React);
    return h('aside', { className: 'asub-settings-side', 'aria-label': t('Tensa 设置'), 'data-testid': 'agysub-settings-index' },
      onHome && renderSideBrand(h, { brandIcon, onHome, onReturnHost, backLabel }),
      onBack && h('button', { type: 'button', className: 'asub-side-item', 'data-testid': 'agysub-settings-back', onClick: onBack },
        lineIcon(h, 'back', 17), t('返回')),
      h('nav', { 'aria-label': t('设置栏目') },
        h('span', { className: 'asub-side-label' }, t('设置')),
        ...SETTINGS_PAGES.map(({ id, label, icon }) => h('button', {
          type: 'button', key: id, className: 'asub-side-item', 'data-section': id,
          'aria-current': current === id ? 'page' : undefined, onClick: () => settingsPage.open(id)
        }, lineIcon(h, icon, 17), label,
          id === 'health' && settingsPage.attention && h('i', { className: 'asub-side-alert', 'data-testid': 'agysub-diagnostics-dot', 'aria-label': t('有异常') })))),
      status && h('div', { className: 'asub-side-foot' },
        h('span', { className: 'asub-side-foot-text' }, status.text),
        h('span', { className: 'asub-side-status', role: 'status', title: status.text, 'data-online': status.ok ? 'true' : 'false' }))
    );
  };
}
