/**
 * `/subagents` default page body: Subagent Settings & Diagnostics.
 * Powertools-style native `UP`/`XP`/`VP` settings rows + live three-backend health diagnostics.
 * The probe trigger lives in the page header and shares the store's diagnostic state.
 */

import { geminiModelLabel } from '../../../shared/gemini-models.mjs';
import {
  BACKEND_FULL_LABEL,
  MODEL_CATALOG,
  PERMISSION_OPTIONS,
  backendIconName,
  formatModelLabel,
  fmtRelTime
} from '../shared.mjs';
import { formatQuotaHealthPills, isActiveCooldown, quotaUsedPercent, quotaWindows } from '../../shared/attention-inbox.mjs';
import { quotaPlaceholder } from './quota-strip.mjs';
import { createQuotaReminder } from './quota-reminder.mjs';
import { failureHint } from '../../../shared/failure-guide.mjs';
import { DEFAULT_HOST_CONNECTOR_ID, LEGACY_HOST_CONNECTOR_ID, shSingleQuote } from '../../../shared/host-contract.mjs';
import { folderCompareKey, foldersOverlap } from '../../../shared/relay-folders.mjs';
import { AGY_DEFAULT_MODEL, effortLabel, effortOptionLabel } from '../../../shared/model-catalog.mjs';
import { renderReleaseInfo } from '../../shared/release-info.mjs';
import { createStorageCleanupPanel } from './storage-cleanup-panel.mjs';
import { createUsageInsightsPanel } from './usage-insights-panel.mjs';
import { createIsolatedSlotsNotice } from './isolated-slots.mjs';
import { appBaseName, describeGeminiDriver, fmtBytes, formatMacAgentHostDetails, hasGeminiTechnicalText, localToolsState, healthLabels, geminiChecks, cooldownLabel } from '../../shared/diagnostics-model.mjs';
import { isEmbedConsole } from '../../shared/api.mjs';
import { SETTINGS_PAGES, settingsPage, useSettingsPage } from '../../shared/settings-index.mjs';
import { lineIcon } from '../../shared/line-icon.mjs';
import { renderStatusMark } from '../../shared/status-mark.mjs';
import { useStoreSlices } from '../rpc-store.mjs';
import { versionCheckText } from '../../../shared/gemini-version.mjs';
import { CONFIRM_WINDOW_MS } from './workspace-helpers.mjs';
import { createClaudeWake, createCodexReminder } from './claude-wake.mjs';
import { createGeminiSpace, useGeminiSpace } from './gemini-space.mjs';
import { createFolderAuthorize } from './folder-authorize.mjs';

// The daemon redacts credentials before publishing maintenance health. Also hide
// home paths and legacy inline credentials in diagnostic text on screen.
function maintenanceText(value) {
  return String(value || '').slice(0, 300)
    .replace(/\/(?:Users|home)\/[^/\s]+/g, '~')
    .replace(/\b(?:bearer\s+|(?:[\w-]*token|password|secret|api[_-]?key)\s*[:=]\s*)\S+/gi, '<redacted>');
}

// Shared model catalog fallback for older bridges without modelCatalog.
const SETTINGS_TOAST_MS = 4000;
export const MODEL_OPTIONS = MODEL_CATALOG;

/** A native modal closes on the same Escape keydown, so the page behind it must not react. */
export const hasOpenDialog = doc => Boolean(doc?.querySelector?.('dialog[open]'));

export function buildSaveFeedbackMessage({ saveResult = null, probes = null, daemonStatus = null } = {}) {
  const macHost = saveResult?.macAgentHost
    || daemonStatus?.macAgentHost
    || probes?.['gemini-desktop']?.checks?.macAgentHost
    || null;
  if (macHost?.fallbackReason === 'active-work') {
    return {
      tone: 'warn',
      text: '已保存。当前仍有运行中的宿主任务，Gemini 连接方式将在任务结束后切换；新任务暂不可用新模式'
    };
  }
  return { tone: 'ok', text: '已保存，新任务将使用新设置' };
}

export const BACKEND_KEYS = ['claude', 'codex', 'agy', 'gemini-desktop'];
export const GEMINI_VISION_FOLDERS_MAX = 12;
export const GEMINI_RELAY_FOLDERS_MAX = 2;
export const GEMINI_HOST_MODE_OPTIONS = Object.freeze([
  { value: 'auto', label: '自动（保留已有连接，新安装使用内置工具）' },
  { value: 'builtin', label: '使用内置工具' },
  { value: 'external', label: '使用已安装的外部工具' }
]);
const GEMINI_HOST_MODE_SET = new Set(GEMINI_HOST_MODE_OPTIONS.map(option => option.value));

// Diagnostics and copied values come from the local service. Keep the original for copying.
function geminiDisplayText(text, fallback = '请检查 Gemini 连接后重试。') {
  if (text === LEGACY_HOST_CONNECTOR_ID) return '旧版名称';
  return hasGeminiTechnicalText(text) ? fallback : text;
}
const AGY_DEFAULT_CONCURRENCY = 3;
const AGY_MAX_CONCURRENCY = 32;
const BACKEND_TIMEOUT_DEFAULT_LABEL = Object.freeze({
  claude: { hard: '默认（60 分钟）', idle: '默认（11 分钟）' },
  codex: { hard: '默认（60 分钟）', idle: '默认（11 分钟）' },
  agy: { hard: '默认（10 分钟）', idle: '默认（5 分钟）' },
  'gemini-desktop': { hard: '默认（60 分钟）', idle: '默认（20 分钟）' }
});
const HARD_TIMEOUT_PRESETS_MS = Object.freeze([
  5 * 60_000, 10 * 60_000, 20 * 60_000, 30 * 60_000, 60 * 60_000, 120 * 60_000, 240 * 60_000
]);
const IDLE_TIMEOUT_PRESETS_MS = Object.freeze([
  2 * 60_000, 5 * 60_000, 11 * 60_000, 15 * 60_000, 20 * 60_000, 30 * 60_000, 60 * 60_000
]);
function formatTimeoutPresetLabel(ms) {
  const mins = Math.round(ms / 60_000);
  return mins >= 60 && mins % 60 === 0 ? `${mins / 60} 小时` : `${mins} 分钟`;
}
const HEALTH_SUBTITLES = Object.freeze({
  claude: '命令行。能续聊、分叉，自己上报费用',
  codex: '命令行。自带沙箱，能直接看图',
  agy: '命令行。Antigravity 的命令行版本',
  'gemini-desktop': '后台操作 Gemini 桌面应用，用的是桌面端额度'
});
const DEFAULT_LAUNCH_GUARDS = Object.freeze({
  launcherAppPath: '',
  requireTunPrefix: '',
  timezoneFile: ''
});
const DEFAULT_PLATFORM_POLICY = Object.freeze({
  claude: { enabled: true, defaultModel: '', defaultEffort: '', defaultPermission: 'workspace-exec', permissionCeiling: 'full-access' },
  codex: { enabled: true, defaultModel: '', defaultEffort: '', defaultPermission: 'workspace-exec', permissionCeiling: 'full-access' },
  agy: { enabled: true, defaultModel: 'default', defaultEffort: '', defaultPermission: 'workspace-exec', permissionCeiling: 'full-access', maxConcurrent: AGY_DEFAULT_CONCURRENCY },
  'gemini-desktop': {
    enabled: true,
    defaultModel: '',
    defaultEffort: '',
    defaultPermission: 'workspace-exec',
    permissionCeiling: 'full-access',
    maxConcurrent: 2,
    autoLaunch: true,
    desktopDriver: 'native',
    hostMode: 'auto',
    hostPort: 0,
    hostConnectorId: DEFAULT_HOST_CONNECTOR_ID,
    hostStrictSession: false,
    autoImages: true,
    structuredDelivery: true,
    processPatrol: false,
    processPatrolSec: 30,
    visionFolders: [],
    relayFolders: [],
    visionAutoConnect: true,
    folderAccess: 'off',
    folderAccessReadOnly: false,
    launchGuards: { ...DEFAULT_LAUNCH_GUARDS }
  }
});

export function normalizeLaunchGuards(raw, { trim = true } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const clean = val => (typeof val === 'string' ? (trim ? val.trim() : val) : '');
  return {
    launcherAppPath: clean(src.launcherAppPath),
    requireTunPrefix: clean(src.requireTunPrefix),
    timezoneFile: clean(src.timezoneFile)
  };
}

export function normalizeGeminiDesktopDriver(_raw) {
  return 'native';
}

export function normalizeGeminiHostMode(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return GEMINI_HOST_MODE_SET.has(value) ? value : 'auto';
}

function normalizeGeminiHostPort(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && (n === 0 || (n >= 1024 && n <= 65535)) ? n : 0;
}

function normalizeGeminiHostConnectorId(raw, { trim = true } = {}) {
  if (typeof raw !== 'string') return DEFAULT_HOST_CONNECTOR_ID;
  return trim ? (raw.trim() || DEFAULT_HOST_CONNECTOR_ID) : raw;
}

export function buildGeminiDiagnostics({ policy, probe, probing = false, probeError = '' } = {}) {
  const driver = normalizeGeminiDesktopDriver(policy?.desktopDriver);
  const autoImages = policy?.autoImages !== false;
  const structuredDelivery = policy?.structuredDelivery !== false;

  let statusLabel = '待探测';
  let statusTone = 'muted';
  if (probing) {
    statusLabel = '探测中';
    statusTone = 'muted';
  } else if (probeError) {
    statusLabel = '探测失败';
    statusTone = 'warn';
  } else if (probe) {
    if (probe.available) {
      const ver = probe.version
        ? (/^\d/.test(String(probe.version)) ? `v${probe.version}` : String(probe.version))
        : '';
      statusLabel = ver ? `就绪 ${ver}` : '已就绪';
      statusTone = 'ok';
    } else {
      statusLabel = '未就绪';
      statusTone = 'warn';
    }
  }

  const driverInfo = describeGeminiDriver(driver, probe);
  const driverLabel = driverInfo.long;
  const driverTone = driverInfo.tone === 'warn' ? 'warn' : (driverInfo.tone === 'neutral' ? 'muted' : 'ok');

  const chips = [
    { key: 'status', testId: 'agysub-gemini-diag-status', label: statusLabel, tone: statusTone },
    { key: 'driver', testId: 'agysub-gemini-diag-driver', label: driverLabel, tone: driverTone }
  ];

  const metrics = probe?.lastMetrics;
  const attachmentIssue = {
    'ambiguous-no-retry': '附件可能已受理，已停止重贴',
    'no-effect': '未检测到附件，请检查输入框',
    'client-rejected': '附件被拒绝',
    'upload-late': '附件上传未确认',
    'composer-busy': '附图时会话恢复运行，请检查附件',
    'window-changed': '附图时窗口已变化',
    'paste-inserted-text': '附图时出现文字，已保留草稿'
  }[metrics?.attachmentIssue];
  const summary = metrics && Number.isFinite(metrics.startupMs)
    ? [attachmentIssue || ('上次投递 ' + (metrics.startupMs / 1000).toFixed(1) + ' 秒'),
       ...(Number.isFinite(metrics.lockMs) ? ['等待界面 ' + (metrics.lockMs / 1000).toFixed(1) + ' 秒'] : []),
       ...(metrics.busyRetries > 0 && Number.isFinite(metrics.busyWaitMs)
         ? ['会话忙碌等待 ' + (metrics.busyWaitMs / 1000).toFixed(1) + ' 秒（' + metrics.busyRetries + ' 次）'] : []),
       ...(metrics.attachmentMs > 0 ? ['附图 ' + (metrics.attachmentMs / 1000).toFixed(1) + ' 秒'] : []),
       ...(Number.isFinite(metrics.approvals) ? ['审批 ' + metrics.approvals + ' 次'] : []),
       ...(metrics.inlineResult ? ['单次文件交付'] : []),
       ...(metrics.pickupMs == null ? [] : ['回收 ' + Math.round(metrics.pickupMs) + ' 毫秒'])].join(' · ')
    : '';
  const detail = probeError
    ? String(probeError)
    : (!probe?.available && probe?.error ? String(probe.error) : summary);

  const versionLine = [versionCheckText(probe?.versionCheck),
    probe?.pendingVersion && `${probe.pendingVersion} 已下载，重启 Gemini 后生效。`].filter(Boolean).join('');
  const versionProblem = probe?.versionCheck?.result === 'problem' ? versionLine : '';
  return { driver, autoImages, structuredDelivery, chips, detail, versionLine, versionProblem };
}

export function normalizeVisionFolderPath(raw) {
  if (typeof raw !== 'string') return '';
  let p = raw.trim();
  if (!p || p.length > 4096 || !p.startsWith('/') || /[\x00-\x1f\x7f`]/.test(p)) return '';
  p = p.replace(/\/+$/, '').replace(/\/{2,}/g, '/');
  if (!p || p.split('/').some(part => part === '..' || part === '.')) return '';
  return p;
}

function normalizeFolderList(raw, max) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const normalized = normalizeVisionFolderPath(item);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= max) break;
  }
  return out;
}

export function normalizeVisionFolders(raw) {
  return normalizeFolderList(raw, GEMINI_VISION_FOLDERS_MAX);
}

export function normalizeRelayFolders(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const normalized = normalizeVisionFolderPath(item);
    if (!normalized || out.some(existing => foldersOverlap(existing, normalized))) continue;
    out.push(normalized);
    if (out.length >= GEMINI_RELAY_FOLDERS_MAX) break;
  }
  return out;
}

function quotaPeriodTitle(label) {
  return label.replace(/^(\d+)([mhdw])$/, (_, n, unit) =>
    n + ' ' + ({ m: '分钟', h: '小时', d: '天', w: '周' })[unit]);
}

function resolvePlatformPolicy(draft, bk) {
  const base = DEFAULT_PLATFORM_POLICY[bk] || {};
  const raw = draft?.platforms?.[bk] || draft?.backends?.[bk] || null;
  const merged = raw && typeof raw === 'object' ? { ...base, ...raw } : { ...base };
  if (bk === 'gemini-desktop') {
    merged.folderAccess = ['workspace', 'home', 'off'].includes(merged.folderAccess) ? merged.folderAccess : 'off';
    merged.folderAccessReadOnly = merged.folderAccessReadOnly === true;
    merged.desktopDriver = normalizeGeminiDesktopDriver(merged.desktopDriver);
    merged.hostMode = normalizeGeminiHostMode(merged.hostMode);
    merged.hostPort = normalizeGeminiHostPort(merged.hostPort);
    merged.hostConnectorId = typeof merged.hostConnectorId === 'string'
      ? merged.hostConnectorId
      : DEFAULT_HOST_CONNECTOR_ID;
    merged.hostStrictSession = Boolean(merged.hostStrictSession);
    merged.autoImages = merged.autoImages !== false;
    merged.structuredDelivery = merged.structuredDelivery !== false;
    merged.launchGuards = normalizeLaunchGuards(merged.launchGuards, { trim: false });
  }
  return merged;
}

function ensurePlatformPolicy(draft, bk) {
  draft.platforms = draft.platforms || {};
  if (!draft.platforms[bk] || typeof draft.platforms[bk] !== 'object') {
    const legacy = draft.backends?.[bk];
    draft.platforms[bk] = {
      ...(DEFAULT_PLATFORM_POLICY[bk] || {}),
      ...(legacy && typeof legacy === 'object' ? legacy : {})
    };
    if (bk === 'gemini-desktop') {
      draft.platforms[bk].desktopDriver = normalizeGeminiDesktopDriver(draft.platforms[bk].desktopDriver);
      draft.platforms[bk].hostMode = normalizeGeminiHostMode(draft.platforms[bk].hostMode);
      draft.platforms[bk].hostPort = normalizeGeminiHostPort(draft.platforms[bk].hostPort);
      draft.platforms[bk].hostConnectorId = typeof draft.platforms[bk].hostConnectorId === 'string'
        ? draft.platforms[bk].hostConnectorId
        : DEFAULT_HOST_CONNECTOR_ID;
      draft.platforms[bk].hostStrictSession = Boolean(draft.platforms[bk].hostStrictSession);
      draft.platforms[bk].autoImages = draft.platforms[bk].autoImages !== false;
      draft.platforms[bk].structuredDelivery = draft.platforms[bk].structuredDelivery !== false;
      draft.platforms[bk].launchGuards = normalizeLaunchGuards(draft.platforms[bk].launchGuards, { trim: false });
    }
  } else if (bk === 'gemini-desktop' && Object.hasOwn(draft.platforms[bk], 'launchGuards')) {
    draft.platforms[bk].launchGuards = normalizeLaunchGuards(draft.platforms[bk].launchGuards, { trim: false });
  }
  return draft.platforms[bk];
}

function ensureGeminiLaunchGuards(draft) {
  const policy = ensurePlatformPolicy(draft, 'gemini-desktop');
  policy.launchGuards = normalizeLaunchGuards(policy.launchGuards, { trim: false });
  return policy.launchGuards;
}
const permissionRank = value => PERMISSION_OPTIONS.findIndex(option => option.value === value);

function clampDefaultPermission(policy, allowed) {
  if (!allowed.some(option => option.value === policy.defaultPermission)) {
    policy.defaultPermission = allowed.at(-1).value;
  }
}

function permissionsWithin(perms, ...ceilings) {
  return perms.filter(option => ceilings.every(ceiling =>
    permissionRank(option.value) <= permissionRank(ceiling || 'full-access')));
}

const backendPermissions = backend => backend === 'codex'
  ? PERMISSION_OPTIONS.filter(option => option.value !== 'workspace-write')
  : PERMISSION_OPTIONS;

export function clampIntDraft(raw, min, max, fallback) {
  const s = String(raw ?? '').trim();
  if (!s) return fallback;
  const num = Number(s);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

export function createSettingsView({ UI, store, adapter, pickDirectory } = {}) {
  const QuotaReminder = createQuotaReminder({ UI, store });
  const { R, h } = UI;
  const StorageCleanupPanel = createStorageCleanupPanel({ R, h, store });
  const IsolatedSlotsNotice = createIsolatedSlotsNotice({ UI, store });
  const GeminiSpace = createGeminiSpace({ UI, store });
  const FolderAuthorize = createFolderAuthorize({ UI, store, pickDirectory });
  const UsageInsightsPanel = createUsageInsightsPanel({ R, h, store });

  // macOS System Settings / Linear-style grouped inset primitives (pure `.asub-*` markup so the look
  // stays identical whether or not Antigravity exposes its own SettingRow / Section components).
  const ClaudeWake = createClaudeWake({ UI, store, Row });
  const CodexReminder = createCodexReminder({ UI, store, Row });
  function Row({ label, description, rightElement, nested = false }) {
    if (rightElement?.type === UI.Switch && !rightElement.props['aria-label'] && typeof label === 'string') {
      rightElement = h(UI.Switch, { ...rightElement.props, 'aria-label': label });
    }
    return h('div', { className: 'asub-setting-row' + (nested ? ' asub-setting-row-nested' : '') },
      h('div', { className: 'asub-setting-copy' },
        h('div', { className: 'asub-setting-label' }, label),
        description && h('div', { className: 'asub-setting-desc' }, description)
      ),
      rightElement && h('div', { className: 'asub-setting-ctrl' }, store.hostScoped
        ? h('fieldset', {disabled:true, style:{display:'contents'}}, rightElement) : rightElement)
    );
  }

  function HistoryActions({ sectionName }) {
    const [info, setInfo] = R.useState(null);
    const [pending, setPending] = R.useState('');
    const [feedback, setFeedback] = R.useState('');
    const [armed, setArmed] = R.useState(false);
    const busy = R.useRef(false);

    const mounted = R.useRef(false);
    async function inspect() {
      try {
        const result = await store.request('codex.history.inspect', {});
        return result?.ok && result.available && result.total > 0 ? result : null;
      } catch {
        return null;
      }
    }

    R.useEffect(() => {
      let active = true;
      mounted.current = true;
      void inspect().then(result => { if (active) setInfo(result); });
      return () => { active = mounted.current = false; };
    }, []);

    async function organize(action) {
      if (busy.current) return;
      busy.current = true;
      setPending(action);
      setFeedback('');
      try {
        const result = await store.request('codex.history.organize', { action });
        if (!mounted.current) return;
        if (result?.ok) {
          setFeedback(`已处理 ${result.processed} 条，跳过 ${result.skipped} 条，失败 ${result.failed} 条`
            + (result.uncertain ? `，${result.uncertain} 条结果未确认，整理已停止，请刷新核对。` : ''));
          const next = await inspect();
          if (mounted.current) setInfo(next);
        } else {
          setFeedback('整理失败，请稍后重试。');
        }
      } catch {
        if (mounted.current) setFeedback('整理失败，请稍后重试。');
      } finally {
        busy.current = false;
        if (mounted.current) setPending('');
      }
    }

    R.useEffect(() => {
      if (!armed) return undefined;
      const timer = setTimeout(() => setArmed(false), CONFIRM_WINDOW_MS);
      return () => clearTimeout(timer);
    }, [armed]);

    if (!info && !feedback) return null;
    const button = (action, label) => h(UI.Button, {
      type: 'button', variant: 'secondary', size: 'sm',
      'data-testid': 'agysub-codex-history-' + action,
      disabled: Boolean(pending), 'data-armed': armed && action === 'archive_completed' ? 'true' : undefined,
      onClick: () => {
        if (action === 'archive_completed' && !armed) return setArmed(true);
        setArmed(false);
        return organize(action);
      }
    }, pending === action ? '整理中…' : label);
    return h('div', { className: 'asub-setting-helper asub-history-actions', 'data-testid': 'agysub-codex-history-actions' },
      h('span', { role: 'status' }, feedback || `检测到 ${info.total} 条 Tensa 历史对话`),
      h('span', { className: 'asub-tool-buttons' },
        info?.ungroupedCount > 0 && button('move_to_section', `移入 ${info.sectionName || sectionName} 分组`),
        info?.archivableCount > 0 && button('archive_completed', armed ? `确认归档 ${info.archivableCount} 条` : '归档已完成')));
  }

  function CodexHistory({ policy, patchDraft, readOnly }) {
    const sectionName = String(policy.historySectionName || '').trim() || 'Tensa';
    const modes = [
      ['section', `归入 ${sectionName} 分组（推荐）`, `新对话会集中放在 Codex 的「${sectionName}」分组里，方便查找。`],
      ['archive', '完成后自动归档', '任务完成后，对话会从列表移到归档里，以后仍能查到。'],
      ['ephemeral', '不写入历史（无痕）', 'Codex 不保存这些新对话，以后无法从 Codex 历史记录里找回。'],
      ['normal', '按当前项目照常显示', '新对话会和你在当前项目里的其他 Codex 对话一起显示。']
    ];
    const [mode, , description] = modes.find(([value]) => value === policy.historyMode) || modes[0];
    const supported = !readOnly && store.supportsMethod?.('codex.history.inspect') === true
      && store.supportsMethod?.('codex.history.organize') === true && typeof store.request === 'function';
    return h(R.Fragment, null,
      h('div', { className: 'asub-history-mode' },
        h('label', { className: 'asub-setting-label' }, 'Codex 历史记录',
          h('select', {
            className: 'asub-field', value: mode, 'aria-label': 'Codex 历史记录',
            'data-testid': 'agysub-codex-history-mode', disabled: readOnly,
            onChange: e => {
              const value = e.target.value;
              patchDraft(d => { ensurePlatformPolicy(d, 'codex').historyMode = value; });
            }
          }, ...modes.map(([value, label]) => h('option', { key: value, value }, label)))),
        h('div', { className: 'asub-setting-desc', 'aria-live': 'polite' }, description)),
      supported && h(HistoryActions, { key: sectionName, sectionName }));
  }

  function Group({ anchor, title, desc, children }) {
    return h('section', { className: 'asub-settings-sec', id: anchor ? 'pref-' + anchor : undefined },
      title && h('div', { className: 'asub-settings-sec-head' },
        h('h2', { className: 'asub-settings-sec-title' }, title),
        desc && h('span', { className: 'asub-settings-sec-desc' }, desc)
      ),
      children
    );
  }

  function renderBackendMark(backend, size = 14) {
    const iconName = backendIconName(backend);
    if (iconName) {
      return h('span', {
        className: 'asub-backend-icon',
        'data-backend': backend,
        'aria-hidden': true
      }, h(UI.Icon, { name: iconName, size }));
    }
    return h('span', { className: 'asub-backend-dot', 'data-backend': backend, 'aria-hidden': true });
  }

  function InsetCard({ backend, title, sub, enabled, headerRight, testId, collapsible = false, collapsed = false, onToggleCollapse, badge = '', children }) {
    const headCopy = h('div', { className: 'asub-inset-head-copy' },
      h('span', { className: 'asub-inset-head-title' }, title),
      sub && h('span', { className: 'asub-inset-head-sub' }, sub)
    );
    return h('div', {
      className: 'asub-inset-card',
      'data-backend': backend || undefined,
      'data-enabled': enabled === false ? 'false' : undefined,
      'data-collapsed': collapsible && collapsed ? 'true' : undefined,
      'data-testid': testId
    },
      title && h('div', { className: 'asub-inset-head' },
        collapsible
          ? h('button', {
              type: 'button',
              className: 'asub-inset-toggle',
              'aria-expanded': !collapsed,
              'data-testid': backend ? `agysub-backend-toggle-${backend}` : undefined,
              onClick: onToggleCollapse
            },
              h(UI.Icon, { name: 'chevron_right', size: 14, className: 'asub-inset-chev' }),
              backend && renderBackendMark(backend, 14),
              headCopy,
              badge && h('span', { className: 'asub-inset-head-badge' }, badge)
            )
          : h(R.Fragment, null,
              backend && renderBackendMark(backend, 14),
              headCopy,
              badge && h('span', { className: 'asub-inset-head-badge' }, badge)
            ),
        headerRight
      ),
      (!collapsible || !collapsed) && h('div', { className: 'asub-inset-body' }, children)
    );
  }

  function Cooldown({ health }) {
    const [now, setNow] = R.useState(Date.now);
    R.useEffect(() => {
      if (!(health.resetAtMs > Date.now())) return;
      const timer = setInterval(() => {
        const next = Date.now();
        setNow(next);
        if (next >= health.resetAtMs) {
          clearInterval(timer);
          void store.loadStatus?.().catch(() => {});
        }
      }, 1000);
      timer.unref?.();
      return () => clearInterval(timer);
    }, [health.resetAtMs]);
    return h('span', { className: 'asub-health-err' }, cooldownLabel(health, now));
  }

  function SettingsView({ onBack, registerBackGuard, onCancelLeave, onNavigateSession, onOpenWorkbench } = {}) {
    useStoreSlices(R, store, ['settings', 'probes', 'status', 'storage']);
    const readOnly = Boolean(store.hostScoped);
    const hasDirectoryPicker = typeof pickDirectory === 'function'
      && (adapter?.web || store.supportsMethod?.('workspaces.pickDirectory') !== false);
    const liveSettings = store.state.settings;
    const clampAgyConcurrency = raw => clampIntDraft(raw, 1, AGY_MAX_CONCURRENCY,
      Number(resolvePlatformPolicy(liveSettings, 'agy').maxConcurrent) || AGY_DEFAULT_CONCURRENCY);
    const agyCatalog = store.state.modelCatalog?.agy || MODEL_OPTIONS.agy;
    const probes = store.state.probes;
    const probing = Boolean(store.state.probing);
    const probeError = store.state.probeError;
    const daemonStatus = store.state.status || null;
    const tamperedAlert = store.state.tamperedAlert;
    const tamperedNotice = tamperedAlert && h('div', { className: 'asub-alert', 'data-tone': 'warn', role: 'alert' },
      renderStatusMark(h, 'warn', { decorative: true }),
      h('div', { className: 'asub-alert-body' },
        '检测到配置文件异常，守护进程已保护当前配置。',
        tamperedAlert.message && h('small', { className: 'asub-error-detail' }, tamperedAlert.message)
      )
    );
    const [draft, setDraft] = R.useState(() => (liveSettings ? structuredClone(liveSettings) : null));
    const [dirty, setDirty] = R.useState(false);
    const [confirmBack, setConfirmBack] = R.useState(false);
    const [copyDepsText, setCopyDepsText] = R.useState(null);
    const [globalMaxText, setGlobalMaxText] = R.useState(null);
    const [agyMaxText, setAgyMaxText] = R.useState(null);
    const [geminiMaxText, setGeminiMaxText] = R.useState(null);
    const [patrolSecText, setPatrolSecText] = R.useState(null);
    const [visionFolderInput, setVisionFolderInput] = R.useState('');
    const [visionFolderError, setVisionFolderError] = R.useState('');
    const [relayFolderInput, setRelayFolderInput] = R.useState('');
    const [relayFolderError, setRelayFolderError] = R.useState('');
    const [pickingFolderKind, setPickingFolderKind] = R.useState('');
    const pickingFolderRef = R.useRef(false);
    const [showImageFolders, setShowImageFolders] = R.useState(false);
    const [editingConnector, setEditingConnector] = R.useState(false);
    const lastFolderScope = R.useRef('workspace');
    const [customTier, setCustomTier] = R.useState(false);
    const [compactWindowText, setCompactWindowText] = R.useState(null);
    const [collapsedOverrides, setCollapsedOverrides] = R.useState({});
    const [showDaemonDetails, setShowDaemonDetails] = R.useState(false);
    const [checksOpenOverride, setChecksOpenOverride] = R.useState(null);
    const [quotaNow, setQuotaNow] = R.useState(Date.now);
    const [refreshingQuota, setRefreshingQuota] = R.useState([]);
    const refreshingQuotaRef = R.useRef(new Set());
    const [verifyingHost, setVerifyingHost] = R.useState(false);
    const verifyingHostRef = R.useRef(false);
    const [manageTools, setManageTools] = R.useState(false);
    const [updateTools, setUpdateTools] = R.useState(false);
    const [copiedKey, setCopiedKey] = R.useState('');
    const copiedTimerRef = R.useRef(null);
    const [highlightTools, setHighlightTools] = R.useState(false);
    const highlightTimerRef = R.useRef(null);
    const [testNotifState, setTestNotifState] = R.useState({ status: 'idle', text: '' });
    const testNotifTimerRef = R.useRef(null);
    const [saving, setSaving] = R.useState(false);
    const [msg, setMsg] = R.useState(null);
    // Good news leaves by itself. Warnings and errors stay until the next action.
    R.useEffect(() => {
      if (msg?.tone !== 'ok') return undefined;
      const timer = setTimeout(() => setMsg(now => (now === msg ? null : now)), SETTINGS_TOAST_MS);
      timer?.unref?.();
      return () => clearTimeout(timer);
    }, [msg]);
    const [loadError, setLoadError] = R.useState('');
    const page = useSettingsPage(R);
    const supportsSpace = page === 'health' && Boolean(liveSettings) && resolvePlatformPolicy(liveSettings, 'gemini-desktop').enabled !== false
      && ['gemini.space.status', 'gemini.space.isolate', 'gemini.space.recall'].every(m => store.supportsMethod?.(m));
    const space = useGeminiSpace(R, store, supportsSpace, { compact: true });
    const [seenWarningSig, setSeenWarningSig] = R.useState(() => store.state.dismissedDiagnosticsSig || '');
    const pendingJumpRef = R.useRef(null);
    const draftRef = R.useRef(draft);
    draftRef.current = draft;

    const isolatedSlots = Array.isArray(daemonStatus?.slots?.isolated) ? daemonStatus.slots.isolated : [];
    const backendHealth = daemonStatus?.backendHealth || {};
    const quotaDisplayMode = draft?.global?.quotaDisplayMode || liveSettings?.global?.quotaDisplayMode || 'remaining';
    const readings = (readOnly && daemonStatus?.quotaOverview) || backendHealth;
    const quotaPills = formatQuotaHealthPills(readings, quotaNow, { displayMode: quotaDisplayMode });
    const maintenance = daemonStatus?.maintenance;
    const lastError = maintenance?.lastError;
    const maintenanceAlert = Number(maintenance?.consecutiveFailures || 0) > 0
      || (maintenance?.consecutiveFailures == null && Boolean(lastError));
    const maintenanceAt = lastError?.at || maintenance?.lastRunAt;
    const maintenanceDate = maintenanceAt != null ? new Date(maintenanceAt) : null;
    const maintenanceAtLabel = maintenanceDate && !Number.isNaN(maintenanceDate.getTime())
      ? maintenanceDate.toLocaleString()
      : '';
    const buildDrift = Boolean(daemonStatus?.buildDrift);
    const geminiProbe = probes?.['gemini-desktop'];
    const macHost = daemonStatus?.macAgentHost ?? geminiProbe?.checks?.macAgentHost;
    const [failedCheck, setFailedCheck] = R.useState(null);
    const toolsState = localToolsState(macHost && failedCheck === macHost ? { ...macHost, serviceOk: false } : macHost);
    const [setupState, setSetupState] = R.useState(null);
    const [manualOpenOverride, setManualOpenOverride] = R.useState(null);
    const setupRequest = R.useRef(0);
    const preparing = setupState?.phase === 'preparing';
    const waiting = setupState?.phase === 'awaiting-user';
    const canPrepare = adapter?.embedded !== true && !(adapter?.web && isEmbedConsole()) && macHost?.mode === 'builtin'
      && ['gemini.prepareConnector', 'gemini.connectorSetupStatus', 'gemini.cancelConnectorSetup']
        .every(method => store.supportsMethod?.(method) === true);
    const assisting = canPrepare && (preparing || waiting);
    const connection = assisting ? { state: 'needs-setup', tone: 'warn', label: waiting ? '等待确认' : '正在预填…' }
      : verifyingHost ? localToolsState(null) : toolsState;
    const checks = geminiChecks(geminiProbe, macHost && connection);
    const toolsVisible = page === 'backends' && !(collapsedOverrides['gemini-desktop'] ??
      (geminiProbe?.available === false && !probeError && draft?.global?.defaultBackend !== 'gemini-desktop'));
    const configuring = toolsVisible && toolsState.state === 'needs-setup';
    const refreshHost = async () => {
      try { return await store.loadStatus?.(); } catch { return null; }
    };
    const requestSetup = async method => {
      const id = ++setupRequest.current;
      if (method === 'gemini.prepareConnector') setSetupState({ phase: 'preparing' });
      let reply;
      try { reply = await store.request(method, {}); } catch (err) { reply = { code: err?.code }; }
      if (id !== setupRequest.current) return;
      setSetupState(reply?.state || { phase: 'done', code: reply?.code || 'unavailable' });
    };
    R.useEffect(() => {
      if (!canPrepare || (!toolsVisible && !assisting)) return;
      let closed = false, timer, misses = 0;
      const poll = async () => {
        const id = setupRequest.current;
        let state;
        try { state = (await store.request('gemini.connectorSetupStatus', {}))?.state; } catch { /* retry briefly */ }
        if (closed || id !== setupRequest.current) return;
        if (!state && (!assisting || ++misses < 3)) {
          if (assisting) timer = setTimeout(poll, 1200);
          return;
        }
        misses = 0;
        if (state?.phase === 'preparing' || state?.phase === 'awaiting-user') {
          setSetupState(state);
          timer = setTimeout(poll, 1000);
        } else if (assisting) {
          setSetupState(state?.phase === 'done' ? state : { phase: 'done', code: 'unavailable' });
          if (state?.result === 'connected') {
            setManageTools(false);
            setUpdateTools(false);
            setMsg({ tone: 'ok', text: '本机工具已连接' });
            setFailedCheck(null);
            void refreshHost();
          }
        }
      };
      if (assisting) timer = setTimeout(poll, 750);
      else void poll(); // Resume a pending handoff after reopening settings.
      return () => { closed = true; clearTimeout(timer); };
    }, [canPrepare, toolsVisible, assisting]);
    R.useEffect(() => {
      if (page !== 'health' && page !== 'backends') return;
      const refresh = () => {
        if (!globalThis.document?.hidden) void refreshHost();
      };
      refresh();
      globalThis.window?.addEventListener?.('focus', refresh);
      globalThis.document?.addEventListener?.('visibilitychange', refresh);
      return () => {
        globalThis.window?.removeEventListener?.('focus', refresh);
        globalThis.document?.removeEventListener?.('visibilitychange', refresh);
      };
    }, [page]);
    R.useEffect(() => {
      if (!configuring) return;
      const deadline = Date.now() + 20000;
      let attempts = 0;
      const timer = setInterval(() => {
        if (!globalThis.document?.hidden && Date.now() <= deadline) void refreshHost();
        if (++attempts >= 10 || Date.now() >= deadline) clearInterval(timer);
      }, 2000);
      timer.unref?.();
      return () => clearInterval(timer);
    }, [configuring]);
    R.useEffect(() => () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    }, []);
    R.useEffect(() => {
      setManualOpenOverride(null);
    }, [setupState?.code, manageTools, updateTools]);
    R.useEffect(() => {
      setManageTools(false);
      setUpdateTools(false);
      setSetupState(previous => previous?.phase === 'done' ? null : previous);
    }, [page, macHost?.armed, macHost?.armedSource, macHost?.mode, macHost?.connectorId, macHost?.useLegacyBridgeDir]);
    const prevChecksAutoOpenRef = R.useRef(Boolean(checks?.open));
    R.useEffect(() => {
      const autoOpen = Boolean(checks?.open);
      if (!prevChecksAutoOpenRef.current && autoOpen) {
        setChecksOpenOverride(true);
      }
      prevChecksAutoOpenRef.current = autoOpen;
    }, [checks?.open]);
    R.useEffect(() => {
      const timer = setInterval(() => setQuotaNow(Date.now()), 60_000);
      timer?.unref?.();
      return () => clearInterval(timer);
    }, []);
    const checksOpen = checksOpenOverride !== null ? checksOpenOverride : Boolean(checks?.open);
    const supportsRefreshQuota = typeof store.refreshQuota === 'function'
      && store.supportsMethod?.('backend.refreshQuota') === true;
    const handleRefreshQuota = async (e, backend) => {
      const name = BACKEND_FULL_LABEL[backend];
      e?.stopPropagation?.();
      // Each backend on its own: agy alone takes eight seconds.
      const busy = refreshingQuotaRef.current;
      if (busy.has(backend)) return;
      busy.add(backend);
      setRefreshingQuota([...busy]);
      try {
        setMsg(null);
        const res = await store.refreshQuota(backend);
        if (res?.ok === false) {
          const text = res.code === 'method-not-found'
            ? '后台守护进程尚在旧版本，升级或重启后台后即可手动刷新额度。'
            : (res.error || `刷新 ${name} 额度失败，请稍后重试。`);
          setMsg({ tone: 'err', text });
        } else {
          setMsg({ tone: 'ok', text: `${name} 额度已更新。` });
        }
      } catch (err) {
        setMsg({ tone: 'err', text: err?.message || `刷新 ${name} 额度失败，请稍后重试。` });
      } finally {
        busy.delete(backend);
        setRefreshingQuota([...busy]);
      }
    };
    R.useEffect(() => () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      if (testNotifTimerRef.current) clearTimeout(testNotifTimerRef.current);
    }, []);
    const copyToClipboard = async (text, okLabel, fallbackPrefix = '复制失败，请手动复制', { silentMsg = false } = {}) => {
      const value = typeof text === 'string' ? text.trim() : '';
      if (!value) {
        setMsg({ tone: 'warn', text: '暂无可复制的内容，请等待守护进程状态就绪。' });
        return false;
      }
      try {
        try {
          if (!globalThis.navigator?.clipboard?.writeText) throw new Error('unavailable');
          await globalThis.navigator.clipboard.writeText(value);
        } catch {
          await store.request('clipboard.copy', { text: value });
        }
        if (!silentMsg && okLabel) setMsg({ tone: 'ok', text: okLabel });
        return true;
      } catch {
        setMsg({ tone: 'err', text: `${fallbackPrefix} ${geminiDisplayText(value, '')}` });
        return false;
      }
    };
    const copyWithKey = async (key, text, okLabel, fallbackPrefix = '复制失败，请手动复制') => {
      const ok = await copyToClipboard(text, okLabel, fallbackPrefix, { silentMsg: true });
      if (!ok) return false;
      setCopiedKey(key);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopiedKey(curr => (curr === key ? '' : curr)), 1500);
      copiedTimerRef.current?.unref?.();
      return true;
    };
    const renderLocalTools = () => {
      const ready = toolsState.state === 'ready';
      const compatible = macHost?.mode === 'builtin' && macHost.armedSource === 'legacy-inherited';
      const setup = assisting || configuring || (ready && manageTools && updateTools);
      const foldManual = canPrepare && !dirty;
      const failed = Boolean(setupState?.code);
      const tone = preparing ? 'info' : waiting ? 'ok' : failed ? 'warn' : 'idle';
      const setupHint = failed && ({
        'activation-failed': '请手动将 Gemini 主窗口切到前台后重试，或按下方步骤手动填写。',
        'forbidden-method': '请在独立本机工作台或 Antigravity 控制台中使用自动预填，或按下方步骤手动填写。',
        'connector-already-exists': '已有同名配置。请先检查连接，需要替换时再自行决定是否删除旧项。',
        busy: 'Gemini 正在执行任务或等待其他操作，请等结束后再试。',
        'gemini-busy': '请等 Gemini 当前任务结束后再试。',
        'connector-form-not-empty': '表单已有内容，已停止填写。请核对后手动补全。',
        'connector-form-unsupported': '当前表单与预期不同，请按下方步骤手动配置。',
        'connector-tab-timeout': failureHint('connector-tab-timeout'),
        'connector-prefill-unverified': failureHint('connector-prefill-unverified'),
        'ax-not-trusted': '请在系统设置中检查辅助功能权限，也可以按下方步骤手动填写。',
        'connector-interrupted': '窗口已切换或关闭，已停止填写。请检查 Gemini 中的表单。',
        'connector-window-unavailable': '请保留一个 Gemini 主窗口并关闭其他弹窗，或按下方步骤手动填写。',
        'connector-timeout': '等待超时，请检查 Gemini 窗口中的配置。',
        cancelled: '已停止助手。要关闭表单，请在 Gemini 中点「Cancel」。'
      }[setupState.code] || '自动配置未完成，请检查 Gemini 窗口并按下方步骤手动填写。');
      const id = macHost?.connectorId?.trim() || normalizeGeminiHostConnectorId(
        liveSettings?.platforms?.['gemini-desktop']?.hostConnectorId, { trim: true });
      const path = macHost?.bridgePath?.trim();
      const command = macHost?.bridgeCommand?.trim() || (path ? 'node ' + shSingleQuote(path) : '');
      const copyField = (label, value, testId, { literal = false } = {}) => {
        const display = literal
          ? (value || '等待配置')
          : (geminiDisplayText(value, '点击复制后粘贴到 Gemini') || '等待配置');
        return h('div', { className: 'asub-mcp-field-row' },
          h('span', { className: 'asub-mcp-field-label' }, label),
          h('code', {
            className: 'asub-mcp-field-value',
            'data-testid': `${testId}-value`
          }, display),
          h('button', {
            type: 'button', className: 'asub-mcp-copy-btn', 'aria-label': '复制' + label,
            'data-testid': testId, disabled: !value, onClick: () => copyWithKey(testId, value, label + '已复制')
          }, copiedKey === testId ? '已复制' : '复制'));
      };
      const check = h(UI.Button, {
        type: 'button', variant: 'secondary', size: 'sm', 'data-testid': 'agysub-verify-host-bridge',
        onClick: handleVerifyHostBridge, disabled: verifyingHost
      }, connection.state === 'unavailable' ? '重试' : '检查连接');
      const renderAssistant = () => h('div', { className: 'asub-tools-assistant', 'data-tone': tone },
        h('div', { className: 'asub-tools-message', role: 'status' },
          h('strong', null, preparing ? '一键自动填表' : waiting ? '已为你填好名称、简介和启动命令'
            : failed ? '自动预填未完成' : '一键自动填表（推荐）'),
          waiting ? h('ol', { className: 'asub-tools-finish' },
            h('li', null, '在 Gemini 弹窗中勾选 ', h('strong', null, '「Allow full file access」'), '。'),
            h('li', null, '点击已点亮的 ', h('strong', null, '「Next」'), '，阅读说明后点 ', h('strong', null, '「Connect」'), '。'),
            h('li', null, '连上后建议在详情页将权限设为 ', h('strong', null, '「Always allow」'), '，切回本页会自动转绿。'))
            : h('span', { className: 'asub-tools-assistant-desc' }, preparing
              ? '正在打开 Gemini 并自动填写表单，请暂时不要切换窗口…'
              : setupHint || '自动打开 Gemini 连接器表单并填好名称、简介和启动命令；你只需勾选「Allow full file access」→ 点「Next」→「Connect」，连上后建议在详情页将权限设为「Always allow」以减少弹窗。')),
        assisting ? h('div', { className: 'asub-tool-buttons' }, check,
          h(UI.Button, { type: 'button', variant: 'secondary', size: 'sm', 'data-testid': 'agysub-cancel-connector',
            onClick: () => requestSetup('gemini.cancelConnectorSetup') }, '取消'))
          : h('div', { className: 'asub-tool-action' },
            h(UI.Button, { type: 'button', variant: 'primary', size: 'sm', 'data-testid': 'agysub-prepare-connector',
              onClick: () => requestSetup('gemini.prepareConnector') }, failed ? '重试自动预填' : '打开 Gemini 并预填'),
            h('span', { className: 'asub-tools-note' }, failed ? '也可以展开下方手动配置复制填写' : '权限与最终连接均由你本人确认')));
      const renderManual = () => h('div', { className: 'asub-tools-guide' },
        h('ol', { className: 'asub-tools-steps' },
          h('li', null,
            h('span', { className: 'asub-step-num', 'aria-hidden': 'true' }, '1'),
            h('div', { className: 'asub-step-body' },
              h('strong', null, '打开 Gemini 主窗口连接器入口'),
              h('p', null, '点击左侧「Customize（自定义）」→ 顶部「Connectors（连接器）」→ 右上角「+ Custom」，保持第一个「本地」标签。'))),
          h('li', null,
            h('span', { className: 'asub-step-num', 'aria-hidden': 'true' }, '2'),
            h('div', { className: 'asub-step-body' },
              h('strong', null, '复制以下两项填入表单（Description 可留空）'),
              h('p', null, 'Name 必须与下面完全一致，Gemini 会据此生成对应的 @ 调用名。'),
              h('div', { className: 'asub-mcp-fields', 'data-testid': 'agysub-gemini-mcp-fields' },
                copyField('Name（名称）', id, 'agysub-copy-field-name', { literal: true }),
                copyField('Command（命令）', command, 'agysub-copy-bridge-cmd')))),
          h('li', null,
            h('span', { className: 'asub-step-num', 'aria-hidden': 'true' }, '3'),
            h('div', { className: 'asub-step-body' },
              h('strong', null, '勾选权限并完成关联'),
              h('p', null, '勾选「Allow full file access」（用于让本地连接脚本读取 Tensa 端点，实际任务读写范围仍由 Tensa 严格限制在项目目录内），点「Next」，阅读确认后点「Connect」。连上后建议在详情页将权限设为「Always allow」以减少弹窗。')))),
        h('div', { className: 'asub-tools-extras' },
          h('details', { className: 'asub-tools-folders' },
            h('summary', null, '已有同名旧配置？'),
            h('p', null, '旧项仍可用时可以保留。若确需更换命令，当前版本不支持直接编辑，请在 Connectors 页底部「Custom apps」里点击旧项右侧的「... → Delete」删除后，再点右上角「+ Custom」重新添加。')),
          h('details', { className: 'asub-tools-folders' },
            h('summary', null, '看到自定义沙盒或 Server ID 表单？'),
            h('p', null, '若表单包含「Server ID」，请把上面的名称填进 Server ID；若显示「Customize Sandbox」，选自定义沙盒并按 ',
              h('kbd', { className: 'asub-kbd' }, '⌘⇧G'),
              ' 添加下方目录（只读权限即可），同时勾选「Allow outbound network access」允许出站网络访问。'),
            h('div', { className: 'asub-mcp-fields' },
              copyField('只读目录', macHost?.endpointDir, 'agysub-copy-sandbox-paths')))));
      return h('section', {
        className: 'asub-host-card asub-local-tools', 'data-testid': 'agysub-gemini-host-guide',
        'aria-label': '本机工具', 'data-state': connection.state,
        'data-highlight': highlightTools ? 'true' : undefined
      },
        h('div', { className: 'asub-host-card-head' },
          h('span', { className: 'asub-host-card-summary' }, '本机工具'),
          h('span', { className: 'asub-tool-badge', 'data-tone': connection.tone, role: 'status' },
            renderStatusMark(h, connection.tone || 'muted', { decorative: true }),
            h('span', null, connection.label)),
          ready && !assisting && h(UI.Button, {
            type: 'button', variant: 'secondary', size: 'sm', 'data-testid': 'agysub-manage-local-tools',
            'aria-expanded': manageTools, onClick: () => {
              if (manageTools) setSetupState(null);
              setManageTools(!manageTools);
              setUpdateTools(false);
            }
          }, manageTools ? '收起' : '管理'),
          !ready && !setup && check),
        ready && !assisting && manageTools && h('div', { className: 'asub-tool-action' },
          compatible && h('span', null, '正在兼容旧版配置，可以继续使用。'),
          h('div', { className: 'asub-tool-buttons' },
            macHost?.mode === 'builtin' && h(UI.Button, {
              type: 'button', variant: 'secondary', size: 'sm', 'data-testid': 'agysub-update-local-tools',
              'aria-expanded': updateTools, onClick: () => {
                if (updateTools) setSetupState(null);
                setUpdateTools(!updateTools);
              }
            }, updateTools ? '收起配置' : compatible ? '更新配置' : '查看配置'),
            !setup && check)),
        setup && h('div', { className: 'asub-tools-setup' },
          canPrepare && dirty && !assisting && h('p', { className: 'asub-tools-lead' },
            '有未保存的设置，请先保存后再自动预填。下方仍可复制当前生效的名称和命令。'),
          (foldManual || assisting) && renderAssistant(),
          foldManual
            ? h('details', {
                className: 'asub-tools-manual',
                open: manualOpenOverride ?? failed,
                onToggle: e => setManualOpenOverride(Boolean(e?.currentTarget?.open))
              },
              h('summary', null, '手动配置（展开查看 3 步指引与复制项）'), renderManual())
            : h(R.Fragment, null,
              h('p', { className: 'asub-tools-lead' }, '完成以下 3 步后，Gemini 就能在后台读写项目文件并提交结果：'),
              renderManual()),
          !assisting && h('div', { className: 'asub-tool-action asub-tools-foot' },
            h('span', null, '在 Gemini 中点完 Connect 后，切回本页可查看连接状态。'), check)));
    };
    const handleTestNotification = async () => {
      if (testNotifState.status === 'sending' || typeof store.request !== 'function') return;
      if (testNotifTimerRef.current) clearTimeout(testNotifTimerRef.current);
      setTestNotifState({ status: 'sending', text: '发送中…' });
      try {
        const res = await store.request('notifications.test', {});
        if (res?.ok === false) {
          setTestNotifState({ status: 'err', text: '发送失败：请检查系统通知权限' });
        } else {
          setTestNotifState({ status: 'ok', text: '已发送测试通知' });
          testNotifTimerRef.current = setTimeout(() => setTestNotifState({ status: 'idle', text: '' }), 3500);
          testNotifTimerRef.current?.unref?.();
        }
      } catch {
        setTestNotifState({ status: 'err', text: '发送失败：请检查系统通知权限' });
      }
    };
    const handleVerifyHostBridge = async () => {
      if (verifyingHostRef.current) return;
      verifyingHostRef.current = true;
      setVerifyingHost(true);
      try {
        const result = await store.request('macAgentHost.verify', {});
        const fresh = await refreshHost();
        const host = fresh?.macAgentHost ?? result;
        const state = localToolsState(host);
        setFailedCheck(result?.ok ? null : (fresh?.macAgentHost ?? macHost));
        if (!assisting && result?.ok && state.state === 'ready') {
          setMsg({ tone: 'ok', text: '本机工具' + state.label });
        }
      } catch (err) {
        await refreshHost();
        setMsg({ tone: 'err', text: err?.code === 'method-not-found'
          ? '请更新后台服务后再检查连接。' : '连接检查失败，请重试。' });
      } finally {
        verifyingHostRef.current = false;
        setVerifyingHost(false);
      }
    };
    const alerts = [maintenanceAlert && '维护异常', buildDrift && '后台有新版本，重启后生效', isolatedSlots.length && '有未响应任务占着并发名额',
      BACKEND_KEYS.some(bk => backendHealth?.[bk]?.state === 'cooldown') && '限额冷却'].filter(Boolean);
    const unavailableBackends = BACKEND_KEYS.filter(bk =>
      resolvePlatformPolicy(liveSettings, bk).enabled !== false && probes?.[bk]?.available === false
    );
    const warningSig = [
      ...alerts,
      maintenanceAlert && `maintenance:${lastError?.step || ''}:${maintenanceAt || ''}`,
      probeError ? `probe:${probeError}` : '',
      checks?.open ? `gemini:${checks.passed}:${checks.warnings.length}` : '',
      ...unavailableBackends.map(bk => `unavail:${bk}`)
    ].filter(Boolean).join('|');
    const scrollToBackendCard = ({ bk, tools }) => {
      const scrollCard = () => {
        const el = typeof document !== 'undefined'
          ? document.querySelector?.(tools ? '[data-testid="agysub-gemini-host-guide"]' : `[data-testid="agysub-backend-card-${bk}"]`)
          : null;
        el?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
        if (tools) {
          setHighlightTools(true);
          if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
          highlightTimerRef.current = setTimeout(() => setHighlightTools(false), 1800);
          highlightTimerRef.current?.unref?.();
          const primary = el?.querySelector?.('[data-testid="agysub-prepare-connector"]:not(:disabled)') ??
            el?.querySelector?.('.asub-tools-assistant button:not(:disabled)') ??
            el?.querySelector?.('[data-testid="agysub-copy-field-name"]:not(:disabled)') ??
            el?.querySelector?.('button:not(:disabled)');
          primary?.focus?.({ preventScroll: true });
        }
      };
      if (typeof globalThis.requestAnimationFrame === 'function') globalThis.requestAnimationFrame(scrollCard);
      else scrollCard();
    };

    const [updateInfo, setUpdateInfo] = R.useState(null);
    const [copiedUpgrade, setCopiedUpgrade] = R.useState(false);
    const checkingUpdateRef = R.useRef(false);
    const supportsUpdateStatus = typeof store.supportsMethod === 'function' ? store.supportsMethod('update.status') : false;
    const supportsUpdateCheck = typeof store.supportsMethod === 'function' ? store.supportsMethod('update.check') : false;

    const handleCheckUpdate = async () => {
      if (checkingUpdateRef.current || typeof store.request !== 'function') return;
      checkingUpdateRef.current = true;
      setUpdateInfo(prev => ({ ...(prev || {}), checking: true }));
      try {
        const res = await store.request('update.check', { manual: true });
        setUpdateInfo({ ...(res || {}), checking: false, manualChecked: true });
      } catch {
        setUpdateInfo(prev => ({ ...(prev || {}), ok: false, offline: true, checking: false, manualChecked: true }));
      } finally {
        checkingUpdateRef.current = false;
      }
    };

    const handleDismissUpdate = async version => {
      if (!version || typeof store.request !== 'function') return;
      setUpdateInfo(prev => (prev ? { ...prev, dismissedVersion: version } : prev));
      try {
        const res = await store.request('update.status', { dismissVersion: version });
        if (res && typeof res === 'object') setUpdateInfo(prev => ({ ...(prev || {}), ...res, checking: false }));
      } catch {}
    };

    const handleToggleAutoCheckDaily = async val => {
      const enabled = Boolean(val);
      const prevEnabled = updateInfo ? updateInfo.autoCheckDaily !== false : true;
      setUpdateInfo(prev => ({ ...(prev || {}), autoCheckDaily: enabled }));
      if (typeof store.request !== 'function') return;
      try {
        const res = await store.request('update.status', { autoCheckDaily: enabled });
        if (!res || typeof res !== 'object' || res.ok === false || res.error) {
          setUpdateInfo(prev => ({ ...(prev || {}), autoCheckDaily: prevEnabled, checking: false }));
          setMsg({ tone: 'err', text: res?.error || '更新「每日自动检查更新」设置失败，已恢复原状态。' });
          return;
        }
        setUpdateInfo(prev => ({ ...(prev || {}), ...res, checking: false }));
      } catch (err) {
        setUpdateInfo(prev => ({ ...(prev || {}), autoCheckDaily: prevEnabled, checking: false }));
        setMsg({ tone: 'err', text: err?.message || '更新「每日自动检查更新」设置失败，已恢复原状态。' });
      }
    };

    const handleCopyUpgrade = cmd => {
      const text = typeof cmd === 'string' && cmd.trim() ? cmd.trim() : 'tensa upgrade';
      void copyToClipboard(text, `已复制升级命令 ${text}`, `复制失败，请手动执行 ${text}`).then(ok => {
        if (!ok) return;
        setCopiedUpgrade(true);
        setTimeout(() => setCopiedUpgrade(false), 1800);
      });
    };

    R.useEffect(() => {
      void store.loadSettings().catch(err => setLoadError(err?.message || '读取配置失败'));
      if (!readOnly && !store.state.probes && !store.state.probeError) void store.loadProbes(false).catch(() => {});
      if (page !== 'health' && page !== 'backends') void refreshHost();
      if (typeof store.request === 'function' && (typeof store.supportsMethod !== 'function' || store.supportsMethod('update.status'))) {
        void store.request('update.status', { autoCheck: true }).then(res => {
          if (res && typeof res === 'object' && !res.error) setUpdateInfo(res);
        }).catch(() => {});
      }
    }, []);

    R.useEffect(() => {
      if (liveSettings && !dirty) {
        setDraft(structuredClone(liveSettings));
        setCopyDepsText(null);
        setGlobalMaxText(null);
        setAgyMaxText(null);
        setGeminiMaxText(null);
        setPatrolSecText(null);
        setCompactWindowText(null);
      }
    }, [liveSettings, dirty]);

    R.useEffect(() => {
      if (!dirty && confirmBack) setConfirmBack(false);
    }, [dirty, confirmBack]);

    R.useEffect(() => {
      if (page === 'backends' && pendingJumpRef.current) {
        const target = pendingJumpRef.current;
        pendingJumpRef.current = null;
        scrollToBackendCard(target);
      }
    }, [page]);

    R.useEffect(() => {
      if (!warningSig && (seenWarningSig || store.state.dismissedDiagnosticsSig)) {
        store.state.dismissedDiagnosticsSig = '';
        setSeenWarningSig('');
      } else if (page === 'health' && warningSig && seenWarningSig !== warningSig) {
        store.state.dismissedDiagnosticsSig = warningSig;
        setSeenWarningSig(warningSig);
      }
      settingsPage.flag(Boolean(warningSig) && warningSig !== seenWarningSig && page !== 'health');
    }, [page, warningSig, seenWarningSig]);

    const patchDraft = fn => {
      if (readOnly) return;
      setDraft(prev => {
        if (!prev) return prev;
        const next = structuredClone(prev);
        fn(next);
        return next;
      });
      setDirty(true);
      setMsg(null);
    };

    const resetDraft = () => {
      setDraft(structuredClone(liveSettings));
      setCopyDepsText(null);
      setGlobalMaxText(null);
      setAgyMaxText(null);
      setGeminiMaxText(null);
      setPatrolSecText(null);
      setVisionFolderInput('');
      setVisionFolderError('');
      setRelayFolderInput('');
      setRelayFolderError('');
      setEditingConnector(false);
      lastFolderScope.current = 'workspace';
      setCustomTier(false);
      setCompactWindowText(null);
      setDirty(false);
      setConfirmBack(false);
      setMsg(null);
    };

    const createGeminiFolderHandlers = ({
      kind,
      field,
      max,
      normalize,
      itemLabel,
      input,
      setInput,
      setError
    }) => {
      const add = rawPath => {
        const normalized = normalizeVisionFolderPath(rawPath);
        if (!normalized) {
          setError('请输入有效的绝对路径（以 / 开头，且不能为根目录 /）。');
          return false;
        }
        const geminiPolicy = resolvePlatformPolicy(draftRef.current, 'gemini-desktop');
        const current = normalize(geminiPolicy[field]);
        const visionList = normalizeVisionFolders(geminiPolicy.visionFolders);
        const relayList = normalizeRelayFolders(geminiPolicy.relayFolders);
        if (field === 'relayFolders') {
          if (relayList.some(item => folderCompareKey(item) === folderCompareKey(normalized))) {
            setError('该目录已在图片中转目录列表中。');
            return false;
          }
          if (relayList.some(item => foldersOverlap(item, normalized))) {
            setError('路径冲突：中转目录不能与已有中转目录同名或嵌套。');
            return false;
          }
          if (visionList.some(item => foldersOverlap(item, normalized))) {
            setError('路径冲突：中转目录不能与图片目录同名或嵌套。');
            return false;
          }
        } else {
          if (current.includes(normalized)) {
            setError(`该目录已在${itemLabel}列表中。`);
            return false;
          }
          if (relayList.some(item => foldersOverlap(item, normalized))) {
            setError('路径冲突：图片目录不能与中转目录同名或嵌套。');
            return false;
          }
        }
        if (current.length >= max) {
          setError(`最多可登记 ${max} 个${itemLabel}。`);
          return false;
        }
        patchDraft(d => {
          const policy = ensurePlatformPolicy(d, 'gemini-desktop');
          const list = normalize(policy[field]);
          const latestVision = normalizeVisionFolders(policy.visionFolders);
          const latestRelay = normalizeRelayFolders(policy.relayFolders);
          const conflict = field === 'relayFolders'
            ? latestRelay.some(item => foldersOverlap(item, normalized))
              || latestVision.some(item => foldersOverlap(item, normalized))
            : list.includes(normalized)
              || latestRelay.some(item => foldersOverlap(item, normalized));
          if (!conflict && list.length < max) {
            policy[field] = [...list, normalized];
          }
        });
        setError('');
        return true;
      };

      const remove = targetPath => {
        patchDraft(d => {
          const policy = ensurePlatformPolicy(d, 'gemini-desktop');
          policy[field] = normalize(policy[field]).filter(item => item !== targetPath);
        });
        setError('');
      };

      const handlePick = async () => {
        if (!hasDirectoryPicker || pickingFolderRef.current) return;
        const current = normalize(resolvePlatformPolicy(draftRef.current, 'gemini-desktop')[field]);
        if (current.length >= max) {
          setError(`最多可登记 ${max} 个${itemLabel}。`);
          return;
        }
        pickingFolderRef.current = true;
        setPickingFolderKind(kind);
        setError('');
        try {
          const result = await pickDirectory();
          if (!result || result.cancelled || result.canceled || !result.path) return;
          add(result.path);
        } catch (err) {
          setError(err?.message || '选择目录失败');
        } finally {
          pickingFolderRef.current = false;
          setPickingFolderKind('');
        }
      };

      const handleManualAdd = () => {
        if (add(input)) {
          setInput('');
        }
      };

      return { add, remove, handlePick, handleManualAdd };
    };

    const visionFolderHandlers = createGeminiFolderHandlers({
      kind: 'vision',
      field: 'visionFolders',
      max: GEMINI_VISION_FOLDERS_MAX,
      normalize: normalizeVisionFolders,
      itemLabel: '图片目录',
      input: visionFolderInput,
      setInput: setVisionFolderInput,
      setError: setVisionFolderError
    });

    const relayFolderHandlers = createGeminiFolderHandlers({
      kind: 'relay',
      field: 'relayFolders',
      max: GEMINI_RELAY_FOLDERS_MAX,
      normalize: normalizeRelayFolders,
      itemLabel: '图片中转目录',
      input: relayFolderInput,
      setInput: setRelayFolderInput,
      setError: setRelayFolderError
    });

    const renderFolderListSection = ({
      kind,
      folders,
      max,
      label,
      description,
      emptyText,
      manualAriaLabel,
      manualPlaceholder,
      removeAriaPrefix,
      testIdPrefix,
      input,
      setInput,
      error,
      setError,
      handlers
    }) => h(R.Fragment, null,
      h(Row, {
        label: `${label}（${folders.length}/${max}）`,
        description,
        rightElement: hasDirectoryPicker
          ? h(UI.Button, {
              type: 'button',
              variant: 'secondary',
              size: 'sm',
              'data-testid': `${testIdPrefix}-add-btn`,
              disabled: Boolean(pickingFolderKind) || folders.length >= max,
              onClick: () => { void handlers.handlePick(); }
            }, pickingFolderKind === kind ? '选择中…' : '添加目录')
          : null
      }),
      h('div', {
        'data-testid': `${testIdPrefix}-folders`,
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          padding: '0 16px 12px',
          minWidth: 0,
          boxSizing: 'border-box'
        }
      },
        !hasDirectoryPicker && h('div', {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            minWidth: 0,
            width: '100%',
            flexWrap: 'wrap'
          }
        },
          h('input', {
            type: 'text',
            className: 'asub-field',
            'aria-label': manualAriaLabel,
            'data-testid': `${testIdPrefix}-manual-input`,
            placeholder: manualPlaceholder,
            value: input,
            disabled: folders.length >= max,
            style: {
              flex: '1 1 180px',
              minWidth: 0,
              maxWidth: '100%',
              fontFamily: 'var(--asub-mono)',
              fontSize: 12
            },
            onChange: e => {
              setInput(e.target.value);
              if (error) setError('');
            },
            onKeyDown: e => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handlers.handleManualAdd();
              }
            }
          }),
          h(UI.Button, {
            type: 'button',
            variant: 'secondary',
            size: 'sm',
            'data-testid': `${testIdPrefix}-manual-add-btn`,
            disabled: folders.length >= max || !input.trim(),
            style: { flex: 'none' },
            onClick: handlers.handleManualAdd
          }, '添加')
        ),
        error && h('div', {
          role: 'alert',
          'data-testid': `${testIdPrefix}-error`,
          style: {
            fontSize: 12,
            lineHeight: 1.4,
            color: 'var(--asub-ctx-danger)',
            overflowWrap: 'anywhere'
          }
        }, error),
        folders.length === 0
          ? h('div', {
              'data-testid': `${testIdPrefix}-empty`,
              style: { fontSize: 12, color: 'var(--muted-foreground)' }
            }, emptyText)
          : h('div', {
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                minWidth: 0,
                width: '100%'
              }
            },
              ...folders.map(folderPath => h('div', {
                key: folderPath,
                'data-testid': `${testIdPrefix}-folder-item`,
                'data-path': folderPath,
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  minWidth: 0,
                  width: '100%',
                  padding: '5px 6px 5px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--asub-hairline-soft)',
                  background: 'var(--asub-surface-2)',
                  boxSizing: 'border-box'
                }
              },
                h('span', {
                  'data-testid': `${testIdPrefix}-folder-path`,
                  title: folderPath,
                  dir: 'rtl',
                  style: {
                    flex: '1 1 0',
                    textAlign: 'left',
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    fontFamily: 'var(--asub-mono)',
                    fontSize: 12,
                    lineHeight: 1.4,
                    color: 'var(--foreground)'
                  }
                }, h('bdi', { dir: 'ltr' }, folderPath)),
                h(UI.Button, {
                  type: 'button',
                  variant: 'ghost',
                  size: 'sm',
                  'aria-label': `${removeAriaPrefix} ${folderPath}`,
                  'data-testid': `${testIdPrefix}-remove-btn`,
                  style: { flex: 'none', height: 24, padding: '0 7px', fontSize: 12 },
                  onClick: () => handlers.remove(folderPath)
                }, '移除')
              ))
            )
      )
    );

    const resolveDraftForSave = () => {
      const next = structuredClone(draft);
      if (globalMaxText !== null) {
        next.global = next.global || {};
        next.global.maxConcurrent = clampIntDraft(globalMaxText, 1, 32, Number(liveSettings?.global?.maxConcurrent) || 6);
      }
      if (agyMaxText !== null) {
        const agyPolicy = ensurePlatformPolicy(next, 'agy');
        agyPolicy.maxConcurrent = clampAgyConcurrency(agyMaxText);
      }
      const agyPolicy = next.platforms?.agy ?? next.backends?.agy;
      if (agyPolicy?.defaultEffort && agyPolicy.defaultModel !== 'default' &&
          agyCatalog.find(model => model?.id === agyPolicy.defaultModel)?.efforts?.length === 0) {
        ensurePlatformPolicy(next, 'agy').defaultEffort = '';
      }
      if (patrolSecText !== null) {
        ensurePlatformPolicy(next, 'gemini-desktop').processPatrolSec = clampIntDraft(patrolSecText, 10, 600,
          Number(liveSettings?.platforms?.['gemini-desktop']?.processPatrolSec) || 30);
      }
      if (geminiMaxText !== null) {
        const geminiPolicy = ensurePlatformPolicy(next, 'gemini-desktop');
        geminiPolicy.maxConcurrent = clampIntDraft(
          geminiMaxText,
          1,
          8,
          Number(liveSettings?.platforms?.['gemini-desktop']?.maxConcurrent) || 2
        );
      }
      if (compactWindowText !== null) {
        next.platforms = next.platforms || {};
        next.platforms.claude = next.platforms.claude || {};
        const fallbackWindow = Number(liveSettings?.platforms?.claude?.autoCompactWindow) || 500_000;
        const trimmed = String(compactWindowText).trim();
        next.platforms.claude.autoCompactWindow = trimmed
          ? clampIntDraft(trimmed, 50_000, 2_000_000, fallbackWindow)
          : fallbackWindow;
      }
      const geminiDraft = next.platforms?.['gemini-desktop'];
      if (geminiDraft) {
        if (Object.hasOwn(geminiDraft, 'desktopDriver')) {
          geminiDraft.desktopDriver = normalizeGeminiDesktopDriver(geminiDraft.desktopDriver);
        }
        if (Object.hasOwn(geminiDraft, 'hostMode')) {
          geminiDraft.hostMode = normalizeGeminiHostMode(geminiDraft.hostMode);
        }
        if (Object.hasOwn(geminiDraft, 'hostPort')) {
          geminiDraft.hostPort = normalizeGeminiHostPort(geminiDraft.hostPort);
        }
        if (Object.hasOwn(geminiDraft, 'hostConnectorId')) {
          geminiDraft.hostConnectorId = normalizeGeminiHostConnectorId(geminiDraft.hostConnectorId, { trim: true });
        }
        if (Object.hasOwn(geminiDraft, 'hostStrictSession')) {
          geminiDraft.hostStrictSession = Boolean(geminiDraft.hostStrictSession);
        }
        if (Object.hasOwn(geminiDraft, 'autoImages')) {
          geminiDraft.autoImages = Boolean(geminiDraft.autoImages);
        }
        if (Object.hasOwn(geminiDraft, 'structuredDelivery')) {
          geminiDraft.structuredDelivery = Boolean(geminiDraft.structuredDelivery);
        }
        if (Object.hasOwn(geminiDraft, 'launchGuards')) {
          geminiDraft.launchGuards = normalizeLaunchGuards(geminiDraft.launchGuards, { trim: true });
        }
      }
      if (next.platforms?.codex && !Object.hasOwn(liveSettings?.platforms?.codex || {}, 'experimentalAppServer')) {
        delete next.platforms.codex.experimentalAppServer;
      }
      if (next.platforms?.codex && typeof next.platforms.codex.serviceTier === 'string') {
        next.platforms.codex.serviceTier = next.platforms.codex.serviceTier.trim();
      }
      return next;
    };

    const handleSave = async () => {
      if (readOnly) return;
      if (!draft || saving) return;
      const resolved = resolveDraftForSave();
      setDraft(resolved);
      setGlobalMaxText(null);
      setAgyMaxText(null);
      setGeminiMaxText(null);
      setPatrolSecText(null);
      setCompactWindowText(null);
      setSaving(true);
      setMsg(null);
      try {
        const saveResult = await store.saveSettings(
          { global: resolved.global, platforms: resolved.platforms, worktree: resolved.worktree },
          liveSettings?.version
        );
        setDirty(false);
        setCustomTier(false);
        setConfirmBack(false);
        pendingLeaveRef.current = null;
        onCancelLeave?.();
        setVisionFolderError('');
        setRelayFolderError('');
        setMsg(buildSaveFeedbackMessage({
          saveResult,
          probes: store.state.probes,
          daemonStatus: store.state.status
        }));
      } catch (err) {
        setMsg({ tone: 'err', text: err?.message || '保存设置失败' });
      } finally {
        setSaving(false);
      }
    };

    const handleSaveRef = R.useRef(handleSave);
    handleSaveRef.current = handleSave;
    const pendingLeaveRef = R.useRef(null);
    const clearPendingLeave = () => {
      pendingLeaveRef.current = null;
      onCancelLeave?.();
    };

    const requestBack = () => {
      if (saving) return false;
      if (dirty) {
        pendingLeaveRef.current = null;
        setConfirmBack(true);
        return false;
      }
      pendingLeaveRef.current = null;
      onBack?.();
      return true;
    };

    R.useEffect(() => {
      if (typeof registerBackGuard !== 'function') return;
      registerBackGuard(requestBack);
      return () => registerBackGuard(null);
    }, [registerBackGuard, dirty, saving, onBack]);

    R.useEffect(() => {
      const onKeyDown = e => {
        if (e.defaultPrevented) return;
        if ((e.metaKey || e.ctrlKey) && String(e.key || '').toLowerCase() === 's') {
          if (!dirty || saving) return;
          e.preventDefault();
          void handleSaveRef.current();
          return;
        }
        if (e.key === 'Escape' && hasOpenDialog(globalThis.document)) return;
        if (e.key === 'Escape' && !e.repeat && !saving && onBack) {
          e.preventDefault();
          if (confirmBack) {
            setConfirmBack(false);
            clearPendingLeave();
          } else if (dirty) {
            pendingLeaveRef.current = null;
            setConfirmBack(true);
          } else {
            onBack();
          }
        }
      };
      if (typeof document === 'undefined') return undefined;
      document.addEventListener('keydown', onKeyDown);
      return () => document.removeEventListener('keydown', onKeyDown);
    }, [dirty, saving, confirmBack, onBack, onCancelLeave]);

    const releaseOpts = {
      updateInfo: updateInfo ? { ...updateInfo, copiedUpgrade } : null,
      onCheckUpdate: !readOnly && (supportsUpdateCheck || typeof store.request === 'function') ? handleCheckUpdate : undefined,
      onCopyUpgrade: handleCopyUpgrade,
      onDismissUpdate: handleDismissUpdate
    };

    if (!draft) {
      return h('div', { className: 'asub-scroll-page' },
        h('div', { className: 'asub-container-narrow', style: { color: 'var(--muted-foreground)' } },
          renderReleaseInfo(h, daemonStatus, undefined, releaseOpts),
          tamperedNotice,
          loadError
            ? h('div', { className: 'asub-alert', 'data-tone': 'err', role: 'alert' }, renderStatusMark(h, 'err', { decorative: true }), h('span', null, loadError))
            : '正在加载 Tensa 配置…'
        )
      );
    }

    const g = draft.global || {};
    const platforms = draft.platforms || {};
    const copyDepsStr = readOnly ? `已配置 ${draft.copyDependencyCount || 0} 项` : copyDepsText ?? (draft.worktree?.copyDependencies || []).join(', ');
    const globalMaxStr = globalMaxText ?? String(g.maxConcurrent ?? 6);
    const agyMaxStr = agyMaxText ?? String(resolvePlatformPolicy(draft, 'agy').maxConcurrent ?? AGY_DEFAULT_CONCURRENCY);
    const geminiMaxStr = geminiMaxText ?? String(resolvePlatformPolicy(draft, 'gemini-desktop').maxConcurrent ?? 2);
    const patrolSecStr = patrolSecText ?? String(resolvePlatformPolicy(draft, 'gemini-desktop').processPatrolSec ?? 30);
    const claudeCfg = resolvePlatformPolicy(draft, 'claude');
    const codexCfg = resolvePlatformPolicy(draft, 'codex');
    const tier = codexCfg.serviceTier || '';
    const isCustomTier = customTier || !['', 'flex', 'priority'].includes(tier);
    const changeTier = value => patchDraft(d => { ensurePlatformPolicy(d, 'codex').serviceTier = value; });
    const compactWindowStr = compactWindowText ?? (claudeCfg.autoCompactWindow != null ? String(claudeCfg.autoCompactWindow) : '');
    const bindingSummary = typeof adapter?.getBindingSummary === 'function' ? adapter.getBindingSummary() : null;

    const supportsRestart = typeof store.supportsMethod === 'function' ? store.supportsMethod('daemon.restartIfIdle') : false;
    const supportsClearCooldown = typeof store.supportsMethod === 'function' ? store.supportsMethod('backend.clearCooldown') : false;
    const coreStatusItems = [];
    if (maintenanceAlert) coreStatusItems.push({
      key: 'maintenance', label: `维护异常 ${maintenance.consecutiveFailures || 1}`, tone: 'warn'
    });
    const detailStatusItems = [];
    if (daemonStatus?.slots?.max != null) {
      coreStatusItems.push({
        key: 'slots',
        label: `同时运行 ${daemonStatus.slots.held ?? 0}/${daemonStatus.slots.max}`,
        tone: isolatedSlots.length > 0 ? 'warn' : undefined
      });
    }
    if (daemonStatus?.wakeup) {
      const pushOk = Boolean(daemonStatus.wakeup.nativePushAvailable);
      coreStatusItems.push({
        key: 'push',
        label: pushOk ? '完成后能唤醒 Antigravity' : 'Antigravity 唤醒未就绪',
        tone: pushOk ? 'ok' : 'muted'
      });
      const failedWakeups = Number(daemonStatus.wakeup.failedWakeupsCount || 0);
      if (failedWakeups > 0) {
        coreStatusItems.push({
          key: 'failed-wakeups',
          label: `唤醒失败 ${failedWakeups} 次`,
          tone: 'warn'
        });
      }
    }
    if (daemonStatus?.storage?.dbBytes != null) {
      coreStatusItems.push({ key: 'db', label: `数据库 ${fmtBytes(daemonStatus.storage.dbBytes)}` });
    }
    if (isolatedSlots.length > 0) {
      coreStatusItems.push({
        key: 'isolated',
        label: `未响应任务占用 ${isolatedSlots.length} 个并发名额`,
        tone: 'warn'
      });
    }
    if (buildDrift) {
      coreStatusItems.push({
        key: 'build-drift',
        label: `待升级 ${String(daemonStatus.diskBuildId || '').slice(0, 8)}`,
        tone: 'warn'
      });
    }
    if (daemonStatus?.pid != null) detailStatusItems.push({ key: 'pid', label: `PID ${daemonStatus.pid}` });
    const epoch = daemonStatus?.ownerEpoch ?? daemonStatus?.owner_epoch;
    if (epoch != null) detailStatusItems.push({ key: 'epoch', label: `Epoch ${epoch}` });
    if (daemonStatus?.storage) {
      const st = daemonStatus.storage;
      if (st.walBytes != null) detailStatusItems.push({ key: 'wal', label: `WAL ${fmtBytes(st.walBytes)}` });
      if (st.backupBytes != null || st.backupCount != null) {
        const bCount = st.backupCount != null ? `${st.backupCount}份` : '';
        const bSize = st.backupBytes != null ? fmtBytes(st.backupBytes) : '';
        detailStatusItems.push({ key: 'backup', label: `备份 ${[bCount, bSize].filter(Boolean).join('/')}` });
      }
    }
    if (daemonStatus?.cdp) {
      const hash = daemonStatus.cdp.bundleHash ? String(daemonStatus.cdp.bundleHash).slice(0, 8) : '';
      const targets = daemonStatus.cdp.attachedTargets;
      if (hash) detailStatusItems.push({ key: 'bundle', label: `Bundle ${hash}` });
      if (targets != null) detailStatusItems.push({ key: 'cdp', label: `CDP ${targets}` });
    }
    const hasDetails = detailStatusItems.length > 0 || Boolean(bindingSummary);
    const jumpToBackendCard = (bk, tools = false) => {
      setCollapsedOverrides(prev => ({ ...prev, [bk]: false }));
      pendingJumpRef.current = { bk, tools };
      settingsPage.open('backends');
    };

    const { label: pageTitle, desc: pageDesc } = SETTINGS_PAGES.find(p => p.id === page);
    const navigateToSession = sessionId => {
      if (!sessionId || saving) return;
      const jump = () => {
        if (typeof onNavigateSession === 'function') {
          onNavigateSession(sessionId);
          return;
        }
        if (typeof adapter?.openSession === 'function') {
          adapter.openSession(sessionId);
          return;
        }
        store.state.fullPageSessionId = sessionId;
        store.emit();
        if (typeof onBack === 'function') onBack();
      };
      if (dirty) {
        pendingLeaveRef.current = jump;
        setConfirmBack(true);
        return;
      }
      jump();
    };

    return h('div', { className: 'asub-scroll-page', 'data-testid': 'agysub-settings' },
      h('div', { className: 'asub-toast-slot', role: 'status', 'aria-live': 'polite' },
        msg?.tone === 'ok' && h('span', { className: 'asub-toast', 'data-testid': 'agysub-settings-toast' }, lineIcon(h, 'check', 14), msg.text)),
      h('div', { className: 'asub-container-narrow' },
        // Narrow windows have no room for the sidebar.
        h('nav', { className: 'asub-settings-tabs', 'aria-label': '设置栏目' },
          onBack && h('button', { type: 'button', 'aria-label': '返回', title: '返回', onClick: requestBack }, lineIcon(h, 'back', 16)),
          ...SETTINGS_PAGES.map(({ id, label }) => h('button', {
            type: 'button', key: id, 'data-testid': 'agysub-settings-page-' + id, 'aria-current': page === id ? 'page' : undefined,
            onClick: () => settingsPage.open(id)
          }, label))),
        h('header', { className: 'asub-settings-head' },
          h('div', null, h('h1', null, pageTitle), h('p', null, pageDesc)),
          readOnly && h('button', { type:'button', className:'asub-pill-action',
            'data-testid':'agysub-panel-open-settings', onClick:()=>onOpenWorkbench?.(page)
          }, '在工作台打开这一页'),
          !readOnly && page === 'health' && h('button', {
            type: 'button', className: 'asub-pill-action', 'data-testid': 'agysub-page-reprobe', disabled: probing,
            title: '重新检查四个后端', onClick: () => { void store.loadProbes(true).catch(() => {}); }
          }, lineIcon(h, 'refresh', 15), probing ? '检查中…' : probeError ? '重试' : '重新检查')),
        readOnly && h('p', {className:'asub-usage-note'}, page === 'usage'
          ? '用量只统计本宿主的任务。单价在工作台更新。'
          : '设置只读。修改配置、安装钩子、授权文件夹、清理磁盘和重启后台请在工作台操作。'),
        page !== 'health' && alerts.length > 0 && h('button', {
          type: 'button', className: 'asub-diagnostics-hint', onClick: () => settingsPage.open('health')
        }, renderStatusMark(h, 'warn', { decorative: true }), alerts.join(' · ') + '，去运行状态看看'),
        tamperedNotice,
        loadError && h('div', { className: 'asub-alert', 'data-tone': 'err', role: 'alert' }, renderStatusMark(h, 'err', { decorative: true }), h('span', null, loadError)),
        msg && msg.tone !== 'ok' && h('div', { className: 'asub-alert', 'data-tone': msg.tone, role: msg.tone === 'err' ? 'alert' : undefined }, renderStatusMark(h, msg.tone || 'warn', { decorative: true }), h('span', null, msg.text)),

        // Backend Health Diagnostics (re-probe trigger lives in the page header)
        page === 'health' && h(Group, { anchor: 'health' },
          h('div', { className: 'asub-health-grid' },
            ...BACKEND_KEYS.map(bk => {
              const info = probes?.[bk];
              const health = backendHealth?.[bk];
              const showSpace = bk === 'gemini-desktop' && supportsSpace && space.status?.code !== 'not-supported';
              const cooling = isActiveCooldown(health, quotaNow);
              const reading = readings[bk];
              const pending = quotaPlaceholder(reading, quotaNow);
              const quota = !cooling && (pending || quotaPills.find(p => p.backend === bk));
              const ok = !probeError && Boolean(info?.available);
              const missing = !probeError && !info;
              const quotaOnly = readOnly && missing && (reading?.quota || pending);
              const status = probing ? '探测中' : cooling ? (health.model ? `${geminiModelLabel(health.model)} 限额冷却` : '限额冷却') : ok ? '就绪' : quotaOnly ? '仅额度' : missing ? (readOnly ? '暂无探测结果' : '待探测') : info && !probeError ? '不可用' : '探测失败';
              const sub = HEALTH_SUBTITLES[bk] || '';
              const [permission, ...transport] = healthLabels(bk, liveSettings, info, PERMISSION_OPTIONS);
              const canRefreshQuota = ['codex', 'claude', 'agy'].includes(bk) && supportsRefreshQuota && (!readOnly || daemonStatus?.refreshableBackends?.includes(bk));
              const limits = !pending && reading?.quota ? quotaWindows(reading.quota, quotaNow) : null;
              const bars = limits ? limits.windows.map(w => ({ ...w, used: quotaUsedPercent(w.usedPercent) })) : [];
              const noLabel = bars.every(w => !w.label);
              const agyUnavailableHint = bk === 'agy' && !ok && !probing && !missing && !probeError
                && (!info?.error || /not found/i.test(info.error)) ? '没有找到 Antigravity CLI，请先安装并登录。'
                : '';
              return h('div', {
                key: bk,
                ref: el => {
                  if (!el || settingsPage.backend !== bk) return;
                  settingsPage.backend = '';
                  el.scrollIntoView?.({ block: 'center' });
                },
                className: 'asub-health-card',
                role: 'button',
                tabIndex: 0,
                'data-backend': bk,
                'data-clickable': 'true',
                'data-testid': `agysub-health-${bk}`,
                title: '点击展开并定位到该后端配置',
                onClick: () => jumpToBackendCard(bk),
                onKeyDown: e => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    jumpToBackendCard(bk);
                  }
                }
              },
                h('div', { className: 'asub-health-top' },
                  h('span', { className: 'asub-health-name', title: BACKEND_FULL_LABEL[bk] },
                    renderBackendMark(bk, 14),
                    BACKEND_FULL_LABEL[bk]
                  ),
                  h('span', { className: 'asub-health-status', 'data-tone': probing || missing ? 'muted' : cooling ? 'warn' : ok ? 'ok' : 'err' }, renderStatusMark(h, probing ? 'run' : missing ? 'muted' : cooling ? 'warn' : ok ? 'ok' : 'err', { decorative: true }), status)
                ),
                h('div', { className: 'asub-health-sub', title: transport.join(' · ') }, sub),
                quota && (bars.length > 0
                  ? h('div', {
                      className: 'asub-health-bars asub-health-quotas', 'data-no-label': noLabel ? 'true' : undefined,
                      'data-stale': limits.stale || undefined,
                      'aria-label': quota.detail.replace(/\b\d+[mhdw]\b/g, quotaPeriodTitle)
                    },
                      limits.stale && h('small', null, `${fmtRelTime(reading?.quota?.updatedAt) || '较早'}的数据${canRefreshQuota ? '，点「刷新额度」更新' : ''}`),
                      ...bars.map(w => {
                        const used = quotaDisplayMode === 'used';
                        const pct = used ? w.used : 100 - w.used;
                        const title = quotaPeriodTitle(w.label);
                        const label = w.label === '5h' || w.label === '7d' ? title : w.label;
                        return h('div', { key: w.id || w.label, className: 'asub-health-quota-row', 'data-tone': w.used >= 80 ? 'warn' : undefined },
                          h('span', { title }, label),
                          h('i', { 'aria-hidden': true }, h('b', { style: { width: `${pct}%` } })),
                          h('span', null, `${used ? '已用' : '剩'} ${pct}%`),
                          h('small', { title: w.resetLabel || undefined }, w.resetLabel ? `${w.resetLabel} 重置` : ''));
                      }))
                  : h('div', { className: 'asub-health-quota', 'data-tone': quota.tone }, quota.detail)),
                showSpace && h('div', { className: 'asub-health-space', role: 'status' },
                  renderStatusMark(h, space.isolated ? 'ok' : 'muted', { decorative: true }),
                  (space.isolated ? '独立桌面空间' : space.status?.state === 'shared-space' ? '普通桌面' : space.summary)
                    + (space.status?.busy ? ' · 任务中' : '')),
                h('div', { className: 'asub-health-perm' }, permission),
                showSpace && space.error && h('div', {
                  className: 'asub-health-space-error', role: 'alert', title: space.error
                }, space.error),
                h('div', { className: 'asub-health-foot' },
                  cooling
                    ? h(R.Fragment, null,
                        h(Cooldown, { health }),
                        h(QuotaReminder, { backend: bk, health, card: true, onMessage: setMsg }),
                        supportsClearCooldown && typeof store.clearBackendCooldown === 'function' && h('button', {
                          type: 'button',
                          className: 'asub-daemon-chip asub-daemon-chip-btn',
                          'data-testid': `agysub-health-clear-cooldown-${bk}`,
                          title: '切换账号后点击立即解除冷却',
                          onClick: e => {
                            e.stopPropagation();
                            void store.clearBackendCooldown(bk).then(() => {
                              setMsg({ tone: 'ok', text: `${BACKEND_FULL_LABEL[bk]} 限额冷却已解除。` });
                            }).catch(err => {
                              const raw = String(err?.message || '');
                              const text = (err?.code === 'method-not-found' || raw.startsWith('Unsupported RPC method:'))
                                ? '后台守护进程尚在旧版本，空闲自动重启或重启后台后即可使用该功能。'
                                : (raw || '解除冷却失败');
                              setMsg({ tone: 'err', text });
                            });
                          }
                        }, '解除冷却')
                      )
                    : !probeError && info?.version
                    ? (() => {
                      const verText = /^\d/.test(String(info.version)) ? `v${info.version}` : String(info.version);
                      return h('span', { className: 'asub-health-ver', title: info.timedOut ? info.error : `版本 ${verText}` }, verText, info.timedOut && ' · 电脑忙，沿用上次结果');
                    })()
                    : h('span', { className: 'asub-health-err' }, agyUnavailableHint ||
                      (bk === 'gemini-desktop' ? geminiDisplayText(probeError || info?.error) : probeError || info?.error) ||
                      (probing || (missing && !readOnly) ? '等待探测结果' : '暂无版本信息')),
                  showSpace && (space.isolated || space.status?.state === 'shared-space') && h('button', {
                    type: 'button', className: 'asub-daemon-chip asub-daemon-chip-btn',
                    'data-testid': 'agysub-health-gemini-space',
                    title: space.status?.busy ? 'Gemini 正在执行任务，空闲后可切换桌面空间'
                      : space.isolated ? '召回桌面' : '移到独立空间',
                    disabled: space.locked || space.status.ok === false || !(space.isolated ? space.status.canRecall : space.status.canIsolate),
                    onClick: e => {
                      e.stopPropagation();
                      e.preventDefault();
                      return space.run(space.isolated ? 'recall' : 'isolate');
                    }
                  }, space.busyAction === 'recall' ? '召回中…' : space.busyAction === 'isolate' ? '移动中…'
                    : space.isolated ? '召回桌面' : '移到独立空间'),
                  canRefreshQuota && h('button', {
                    type: 'button',
                    className: 'asub-daemon-chip asub-daemon-chip-btn',
                    'data-testid': `agysub-health-refresh-quota-${bk}`,
                    disabled: refreshingQuota.includes(bk) || health?.quotaSync?.state === 'probing',
                    title: `重新查询 ${BACKEND_FULL_LABEL[bk]} 的剩余额度，不消耗额度`,
                    onClick: e => handleRefreshQuota(e, bk)
                  }, (refreshingQuota.includes(bk) || health?.quotaSync?.state === 'probing') ? '刷新中…' : '刷新额度')
                )
              );
            })
          ),
          !readOnly && checks && h('details', {
            className: 'asub-disclosure asub-gemini-checks',
            open: checksOpen,
            'data-testid': 'agysub-gemini-checks',
            onToggle: e => {
              setChecksOpenOverride(Boolean(e?.currentTarget?.open));
            }
          },
            h('summary', { className: 'asub-disclosure-summary' },
              h(UI.Icon, { name: 'chevron_right', size: 13, className: 'asub-disclosure-chev' }),
              h('span', { className: 'asub-disclosure-title' }, 'Gemini 深度自检 · ' + checks.passed + '/' + checks.items.length + ' 通过')
            ),
            h('div', { className: 'asub-check-grid', role: 'list' },
              ...checks.items.map(item => {
                const tone = item.tone || (item.ok ? 'ok' : 'danger');
                return h('div', {
                  key: item.key,
                  className: 'asub-check-row',
                  role: 'listitem',
                  'data-ok': item.ok,
                  'data-tone': tone
                },
                  renderStatusMark(h, tone === 'danger' ? 'err' : tone, { decorative: true }),
                  h('span', { className: 'asub-check-label', title: item.meta || undefined }, item.label),
                  h('span', { className: item.action ? 'asub-check-detail asub-tool-action' : 'asub-check-detail' },
                    h('span', { className: 'asub-check-conclusion' }, geminiDisplayText(item.detail)),
                    item.meta && h('span', { className: 'asub-check-meta', title: item.meta }, item.meta),
                    item.hint && h('span', { className: 'asub-check-hint' }, item.hint),
                    item.action && h(UI.Button, {
                      type: 'button', variant: 'secondary', size: 'sm', 'data-testid': 'agysub-local-tools-action',
                      onClick: connection.state === 'needs-setup'
                        ? () => jumpToBackendCard('gemini-desktop', true) : handleVerifyHostBridge
                    }, item.action)
                  )
                );
              }),
              ...checks.warnings.map((warning, i) => h('div', {
                key: `warn-${i}`,
                className: 'asub-check-row',
                role: 'listitem',
                'data-ok': false,
                'data-tone': 'warn'
              },
                renderStatusMark(h, 'warn', { decorative: true }),
                h('span', { className: 'asub-check-label' }, '运行提示'),
                h('span', { className: 'asub-check-detail' },
                  h('span', { className: 'asub-check-conclusion' }, geminiDisplayText(String(warning)))
                )
              ))
            )
          ),
          (coreStatusItems.length > 0 || hasDetails || isolatedSlots.length > 0 || daemonStatus?.logPath) && h('div', {
            className: 'asub-daemon-strip',
            'data-testid': 'agysub-daemon-status-strip'
          },
            maintenanceAlert && h('div', {
              className: 'asub-alert', role: 'alert', 'data-tone': 'warn', 'data-testid': 'agysub-maintenance-alert'
            }, renderStatusMark(h, 'warn', { decorative: true }), h('span', null, ['维护异常', maintenanceText(lastError?.step), maintenanceText(lastError?.message || lastError?.code),
              maintenanceAtLabel].filter(Boolean).join(' · '))),
            h('div', { className: 'asub-daemon-strip-row' },
              h('span', { className: 'asub-daemon-strip-title' }, '后台服务'),
              ...coreStatusItems.map(item => h('span', {
                key: item.key,
                className: 'asub-daemon-chip',
                'data-tone': item.tone || undefined
              }, item.label)),
              buildDrift && supportsRestart && typeof store.restartDaemonIfIdle === 'function' && h('button', {
                type: 'button',
                className: 'asub-daemon-chip asub-daemon-chip-btn',
                'data-testid': 'agysub-daemon-restart-btn',
                onClick: () => {
                  void store.restartDaemonIfIdle().then(res => {
                    if (res?.restarting) {
                      setMsg({
                        tone: 'ok',
                        text: res.webConsoleMayDisconnect
                          ? '后台空闲，正在安全重启升级（独立网页工作台将在新端口启动，请稍后重新打开工作台）。'
                          : '后台空闲，正在安全重启升级到最新构建…'
                      });
                    } else {
                      setMsg({ tone: 'warn', text: res?.reason === 'busy' ? '当前仍有活跃任务，空闲后将自动安全重启升级。' : '当前无需重启。' });
                    }
                  }).catch(err => {
                    const raw = String(err?.message || '');
                    const text = (err?.code === 'method-not-found' || raw.startsWith('Unsupported RPC method:'))
                      ? '后台守护进程尚在旧版本，当前不支持在线安全升级，请手动重启后台后生效。'
                      : (raw || '重启升级失败');
                    setMsg({ tone: 'err', text });
                  });
                }
              }, '立即安全升级'),
              hasDetails && h('button', {
                type: 'button',
                className: 'asub-daemon-chip asub-daemon-chip-btn asub-daemon-toggle',
                'data-testid': 'agysub-daemon-details-toggle',
                'aria-expanded': showDaemonDetails,
                onClick: () => setShowDaemonDetails(v => !v)
              },
                h('span', null, showDaemonDetails ? '收起技术诊断' : '技术诊断'),
                h(UI.Icon, {
                  name: 'chevron_right',
                  size: 12,
                  className: showDaemonDetails ? 'asub-disclosure-chev asub-disclosure-chev-open' : 'asub-disclosure-chev'
                })
              )
            ),
            h('div', { className: 'asub-daemon-strip-row' },
              '超过 7 天的日常备份自动滚动，独立工作区与历史迁移备份仅支持手动清理（不会删除你的项目代码）',
              !readOnly && daemonStatus?.logPath && h('button', {
                type: 'button', className: 'asub-daemon-chip asub-daemon-chip-btn', title: daemonStatus.logPath,
                onClick: async () => {
                  const text = daemonStatus.logPath;
                  try {
                    try {
                      if (!globalThis.navigator?.clipboard?.writeText) throw new Error('unavailable');
                      await globalThis.navigator.clipboard.writeText(text);
                    } catch {
                      await store.request('clipboard.copy', { text });
                    }
                    setMsg({ tone: 'ok', text: '日志路径已复制' });
                  } catch { setMsg({ tone: 'err', text: '复制失败，请手动复制 ' + daemonStatus.logPath }); }
                }
              }, '复制日志路径')),
            isolatedSlots.length > 0 && h(IsolatedSlotsNotice, {
              slots: isolatedSlots,
              maxItems: 4,
              testId: 'agysub-settings-isolated-slots',
              jumpTestId: 'agysub-settings-isolated-jump',
              backendLabels: BACKEND_FULL_LABEL,
              disabled: saving,
              onJump: slot => {
                if (!slot?.sessionId || saving) return;
                const jump = () => {
                  if (typeof onNavigateSession === 'function') {
                    onNavigateSession(slot.sessionId);
                    return;
                  }
                  if (typeof adapter?.openSession === 'function') {
                    adapter.openSession(slot.sessionId);
                    return;
                  }
                  store.state.fullPageSessionId = slot.sessionId;
                  store.emit();
                  if (typeof onBack === 'function') onBack();
                };
                if (dirty) {
                  pendingLeaveRef.current = jump;
                  setConfirmBack(true);
                  return;
                }
                jump();
              }
            }),
            showDaemonDetails && hasDetails && h('div', { className: 'asub-daemon-details', 'data-testid': 'agysub-daemon-details' },
              h('div', { className: 'asub-daemon-details-head' },
                h('span', { className: 'asub-daemon-details-title' }, '技术诊断详情'),
                h('button', {
                  type: 'button',
                  className: 'asub-daemon-chip asub-daemon-chip-btn',
                  'data-testid': 'agysub-copy-diagnostics-summary',
                  onClick: () => {
                    const summaryLines = [
                      ...coreStatusItems.map(it => it.label),
                      ...detailStatusItems.map(it => it.label),
                      ...(bindingSummary ? [`宿主桥接 ${bindingSummary.matched}/${bindingSummary.total}: ${bindingSummary.items.map(it => `${it.key}=${it.ok ? 'ok' : 'miss'}`).join(', ')}`] : [])
                    ];
                    void copyWithKey('diag-summary', summaryLines.join(' | '), '诊断摘要已复制');
                  }
                }, copiedKey === 'diag-summary' ? '已复制' : '复制诊断摘要')
              ),
              detailStatusItems.length > 0 && h('div', { className: 'asub-daemon-detail-chips' },
                ...detailStatusItems.map(item => h('span', {
                  key: item.key,
                  className: 'asub-daemon-chip',
                  'data-tone': item.tone || undefined
                }, item.label))
              ),
              bindingSummary && h('div', { className: 'asub-daemon-bindings', 'data-testid': 'agysub-host-bindings-list' },
                h('span', { className: 'asub-daemon-chip' }, `宿主桥接 ${bindingSummary.matched}/${bindingSummary.total}`),
                ...bindingSummary.items.map(it => h('span', {
                  key: it.key,
                  className: 'asub-daemon-binding-item',
                  'data-ok': it.ok ? 'true' : 'false'
                },
                  renderStatusMark(h, it.ok ? 'ok' : 'err', { decorative: true }),
                  h('span', null, it.key)
                ))
              )
            )
          )
        ),

        page === 'health' && (supportsUpdateStatus || updateInfo !== null) && h(InsetCard, null,
          h(Row, {
            label: '每日自动检查更新',
            description: '每天看一次 GitHub 上有没有新版本，不会自动安装。',
            rightElement: h(UI.Switch, {
              'aria-label': '每日自动检查更新',
              'data-testid': 'agysub-toggle-auto-check-daily',
              checked: updateInfo ? updateInfo.autoCheckDaily !== false : true,
              onCheckedChange: val => { void handleToggleAutoCheckDaily(val); }
            })
          })
        ),
        page === 'health' && renderReleaseInfo(h, daemonStatus, undefined, releaseOpts),

        page === 'storage' && h(Group, { anchor: 'storage' }, h(StorageCleanupPanel, { focused: true })),

        page === 'usage' && h(Group, { anchor: 'usage' }, h(UsageInsightsPanel, { onNavigateSession: navigateToSession })),

        // Global Defaults
        page === 'global' && h(Group, { anchor: 'global' }, h(InsetCard, null,
          (() => {
            const defaultBk = g.defaultBackend || 'codex';
            const defaultUnavailable = !probeError && probes?.[defaultBk]?.available === false;
            const readyAlt = defaultUnavailable
              ? (BACKEND_KEYS.find(bk => bk !== defaultBk && probes?.[bk]?.available === true && resolvePlatformPolicy(draft, bk).enabled !== false)
                || BACKEND_KEYS.find(bk => bk !== defaultBk && probes?.[bk]?.available === true)
                || '')
              : '';
            const optionLabel = bk => {
              const base = BACKEND_FULL_LABEL[bk] || bk;
              if (probeError || !probes || !probes[bk]) return base;
              if (probes[bk].available === true) return `${base} · 已就绪`;
              if (probes[bk].available === false) return `${base} · 未检测到`;
              return base;
            };
            return h(Row, {
              label: '默认执行后端',
              description: '派任务时没说用哪个后端，就用这个。',
              rightElement: h('div', { className: 'asub-row-stack' },
                h('select', {
                  className: 'asub-field',
                  'data-testid': 'agysub-default-backend-select',
                  value: defaultBk,
                  onChange: e => patchDraft(d => { d.global = d.global || {}; d.global.defaultBackend = e.target.value; })
                },
                  h('option', { value: 'claude' }, optionLabel('claude')),
                  h('option', { value: 'codex' }, optionLabel('codex')),
                  h('option', { value: 'agy' }, optionLabel('agy')),
                  h('option', { value: 'gemini-desktop' }, optionLabel('gemini-desktop'))
                ),
                readyAlt && h(UI.Button, {
                  type: 'button',
                  variant: 'secondary',
                  size: 'sm',
                  'data-testid': 'agysub-default-backend-quick-switch',
                  onClick: () => patchDraft(d => { d.global = d.global || {}; d.global.defaultBackend = readyAlt; })
                }, `设为 ${BACKEND_FULL_LABEL[readyAlt]}`)
              )
            });
          })(),
          h(Row, {
            label: '权限上限',
            description: '任何任务都不能超过这个权限，后端自己的上限再高也没用。',
            rightElement: h('select', {
              className: 'asub-field',
              'aria-label': '全局权限上限',
              value: g.permissionCeiling || 'full-access',
              onChange: e => {
                const ceiling = e.target.value;
                patchDraft(d => {
                  d.global = d.global || {};
                  d.global.permissionCeiling = ceiling;
                  clampDefaultPermission(d.global, permissionsWithin(PERMISSION_OPTIONS, ceiling));
                  for (const [backend, policy] of Object.entries(d.platforms || {})) {
                    if (!policy || typeof policy !== 'object') continue;
                    clampDefaultPermission(policy, permissionsWithin(backendPermissions(backend), ceiling, policy.permissionCeiling));
                  }
                });
              }
            }, ...PERMISSION_OPTIONS.map(p => h('option', { key: p.value, value: p.value }, p.title)))
          }),
          h(Row, {
            label: '默认权限',
            description: '派任务时没写权限，就按这个来。',
            rightElement: h('select', {
              className: 'asub-field',
              'aria-label': '全局默认权限',
              value: g.defaultPermission || 'workspace-exec',
              onChange: e => patchDraft(d => { d.global.defaultPermission = e.target.value; })
            }, ...permissionsWithin(PERMISSION_OPTIONS, g.permissionCeiling).map(p => h('option', { key: p.value, value: p.value }, p.title)))
          }),
          h(Row, {
            label: '允许主代理自己选模型',
            description: '主代理可以按任务难度指定模型和推理强度。关闭后一律用后端的默认值。',
            rightElement: h(UI.Switch, {
              checked: Boolean(g.allowCallerModelOverride),
              onCheckedChange: val => patchDraft(d => { d.global.allowCallerModelOverride = val; })
            })
          }),
          h(ClaudeWake, { key: 'claude-wake' }),
          h(CodexReminder, { key: 'codex-remind' }),
          h(Row, {
            label: 'macOS 桌面通知',
            description: '点通知会跳回派任务的应用。Gemini 等你审批时，直接跳到 Gemini。',
            rightElement: h(UI.Switch, {
              'aria-label': 'macOS 桌面通知开关',
              'data-testid': 'agysub-toggle-desktop-notifications',
              checked: (g.desktopNotifications || 'blockers') !== 'off',
              onCheckedChange: val => patchDraft(d => {
                d.global ||= {};
                d.global.desktopNotifications = val ? 'blockers' : 'off';
              })
            })
          }),
          (g.desktopNotifications || 'blockers') !== 'off' && h(Row, {
            label: '什么时候通知',
            rightElement: h('div', { className: 'asub-row-inline' },
              h('select', {
                className: 'asub-field',
                'aria-label': 'macOS 桌面通知',
                'data-testid': 'agysub-select-desktop-notifications',
                value: g.desktopNotifications || 'blockers',
                onChange: e => patchDraft(d => {
                  d.global ||= {};
                  d.global.desktopNotifications = e.target.value;
                })
              },
                h('option', { value: 'blockers' }, '仅人工卡点（审批·认证·提问·限额闹钟，推荐）'),
                h('option', { value: 'attention' }, '人工卡点 + 失败与整批完成'),
                h('option', { value: 'all' }, '全部任务完成')
              ),
              store.supportsMethod?.('notifications.test') && h(UI.Button, {
                variant: 'ghost',
                size: 'sm',
                'data-testid': 'agysub-test-notification',
                disabled: testNotifState.status === 'sending',
                onClick: () => { void handleTestNotification(); }
              }, testNotifState.status === 'sending' ? '发送中…' : '测试通知'),
              testNotifState.text && h('span', {
                className: 'asub-inline-feedback',
                role: 'status',
                'data-tone': testNotifState.status,
                'data-testid': 'agysub-test-notification-feedback'
              }, testNotifState.text)
            )
          }),
          h(Row, {
            label: '额度显示方式',
            description: '5 小时和 7 天额度显示剩余还是已用。',
            rightElement: h('select', {
              className: 'asub-field',
              'aria-label': '额度显示方式',
              'data-testid': 'agysub-select-quota-display-mode',
              value: g.quotaDisplayMode === 'used' ? 'used' : 'remaining',
              onChange: e => patchDraft(d => {
                d.global ||= {};
                d.global.quotaDisplayMode = e.target.value === 'used' ? 'used' : 'remaining';
              })
            },
              h('option', { value: 'remaining' }, '显示剩余（默认）'),
              h('option', { value: 'used' }, '显示已用')
            )
          }),
          h(Row, {
            label: '显示宿主内置子智能体',
            description: 'Antigravity、Claude Code 和 Codex 自己启动的子智能体也列出来，标「内置」，只能看。',
            rightElement: h(UI.Switch, {
              'aria-label': '显示宿主内置子智能体',
              'data-testid': 'agysub-toggle-host-native',
              checked: g.showHostNativeSubagents !== false,
              onCheckedChange: val => patchDraft(d => {
                d.global = d.global || {};
                d.global.showHostNativeSubagents = Boolean(val);
              })
            })
          }),
          h(Row, {
            label: '最多同时运行',
            description: '所有后端加起来，1 到 32 个。超出的任务会排队。',
            rightElement: h('input', {
              type: 'text',
              inputMode: 'numeric',
              'aria-label': '最大并发子智能体数量',
              'data-testid': 'agysub-global-max-concurrent',
              className: 'asub-field asub-field-sm',
              value: globalMaxStr,
              onChange: e => {
                const raw = e.target.value;
                setGlobalMaxText(raw);
                setDirty(true);
                setMsg(null);
              },
              onBlur: () => {
                const clamped = clampIntDraft(globalMaxStr, 1, 32, Number(liveSettings?.global?.maxConcurrent) || 6);
                setGlobalMaxText(null);
                patchDraft(d => { d.global.maxConcurrent = clamped; });
              }
            })
          }),
          h(Row, {
            label: '新建 Worktree 时一并复制的文件',
            description: '填仓库里的相对路径，用逗号隔开。适合 .env 这类没进 Git 的文件。',
            rightElement: h('input', {
              className: 'asub-field asub-field-lg',
              'aria-label': 'Worktree 自动复制依赖文件',
              value: copyDepsStr,
              placeholder: '.env.local, config/local.json',
              onChange: e => {
                const text = e.target.value;
                setCopyDepsText(text);
                patchDraft(d => {
                  d.worktree = d.worktree || {};
                  d.worktree.copyDependencies = text.split(',').map(x => x.trim()).filter(Boolean);
                });
              }
            })
          })
        )),

        // Per-Backend Profile Cards (grouped inset cards with brand dot/icon + enable switch + collapse when unavailable)
        page === 'backends' && (() => {
          const defaultBk = g.defaultBackend || 'codex';
          const isFoldedUndetected = bk =>
            bk !== defaultBk
            && !probeError
            && probes?.[bk]?.available === false
            && collapsedOverrides[bk] !== false;
          const renderBackendCard = bk => {
          const p = resolvePlatformPolicy(draft, bk);
          const rawModels = store.state.modelCatalog?.[bk] || MODEL_OPTIONS[bk] || [];
          const baseModels = bk === 'agy'
            ? [
                { ...AGY_DEFAULT_MODEL, label: '跟随 agy 全局默认' },
                ...agyCatalog.filter(m => m && m.id !== 'default')
              ]
            : rawModels;
          const selectedModelId = p.defaultModel || (bk === 'agy' ? 'default' : '');
          const hasSelectedModel = !selectedModelId || baseModels.some(m => m.id === selectedModelId);
          const fallbackModelEntry = !hasSelectedModel
            ? ((MODEL_OPTIONS[bk] || []).find(m => m.id === selectedModelId) || { id: selectedModelId, label: formatModelLabel(bk, selectedModelId), efforts: [] })
            : null;
          const models = fallbackModelEntry ? [...baseModels, fallbackModelEntry] : baseModels;
          const activeModel = models.find(m => m.id === selectedModelId) || models[0];
          const efforts = activeModel?.efforts || [];
          const effortDisabled = bk === 'agy' && efforts.length === 0;
          const staleEffort = !effortDisabled && p.defaultEffort && !efforts.includes(p.defaultEffort) ? p.defaultEffort : '';
          const perms = backendPermissions(bk);
          const defaultPerms = permissionsWithin(perms, g.permissionCeiling, p.permissionCeiling);
          const probeUnavailable = !probeError && probes?.[bk]?.available === false;
          const isDefaultBackend = (g.defaultBackend || 'codex') === bk;
          const defaultCollapsed = probeUnavailable && !isDefaultBackend;
          const collapsed = Object.hasOwn(collapsedOverrides, bk) ? Boolean(collapsedOverrides[bk]) : defaultCollapsed;
          const geminiDiag = bk === 'gemini-desktop'
            ? buildGeminiDiagnostics({ policy: p, probe: probes?.[bk], probing, probeError })
            : null;
          return h(InsetCard, {
            key: bk,
            backend: bk,
            testId: `agysub-backend-card-${bk}`,
            title: BACKEND_FULL_LABEL[bk],
            sub: [
              p.enabled ? '已启用' : '已停用',
              activeModel?.label || formatModelLabel(bk, selectedModelId),
              !effortDisabled && p.defaultEffort ? `推理 ${effortLabel(p.defaultEffort)}` : ''
            ].filter(Boolean).join(' · '),
            enabled: Boolean(p.enabled),
            collapsible: true,
            collapsed,
            badge: probeUnavailable
              ? (bk === 'gemini-desktop'
                && probes?.[bk]?.installed !== false
                && probes?.[bk]?.checks?.launcher?.installed !== false
                ? '不可用'
                : '未安装')
              : '',
            onToggleCollapse: () => setCollapsedOverrides(prev => ({ ...prev, [bk]: !collapsed })),
            headerRight: h(UI.Switch, {
              disabled: readOnly,
              'aria-label': `启用 ${BACKEND_FULL_LABEL[bk] || bk}`,
              checked: Boolean(p.enabled),
              onCheckedChange: val => patchDraft(d => { ensurePlatformPolicy(d, bk).enabled = val; })
            })
          },
            bk === 'gemini-desktop' && !readOnly && renderLocalTools(),
            bk === 'gemini-desktop' && readOnly && draft.folderCounts && h(Row, {
              label: '文件夹授权', description: '图片目录 ' + draft.folderCounts.vision + ' 个，中转目录 ' + draft.folderCounts.relay + ' 个。自动连接' + (p.visionAutoConnect ? '已启用' : '已关闭') + '。路径请在工作台查看。'
            }),
            h(Row, {
              label: '默认模型',
              rightElement: h('select', {
                className: 'asub-field',
                'aria-label': `${BACKEND_FULL_LABEL[bk]} 默认模型`,
                value: selectedModelId,
                onChange: e => {
                  const modelId = e.target.value;
                  const nextEfforts = models.find(model => model.id === modelId)?.efforts || [];
                  patchDraft(d => {
                    const policy = ensurePlatformPolicy(d, bk);
                    policy.defaultModel = modelId;
                    if (policy.defaultEffort && !nextEfforts.includes(policy.defaultEffort)) {
                      policy.defaultEffort = nextEfforts.includes('high') ? 'high' : (nextEfforts[0] || '');
                    }
                  });
                }
              }, ...models.map(m => h('option', { key: m.id, value: m.id }, m.label || formatModelLabel(bk, m.id))))
            }),
            (effortDisabled || efforts.length > 0 || staleEffort) && h(Row, {
              label: '默认推理强度',
              rightElement: h('select', {
                className: 'asub-field',
                'aria-label': `${BACKEND_FULL_LABEL[bk]} 默认推理强度`,
                value: effortDisabled ? '' : (p.defaultEffort || ''),
                disabled: effortDisabled,
                onChange: e => patchDraft(d => { ensurePlatformPolicy(d, bk).defaultEffort = e.target.value; })
              },
                h('option', { value: '' }, effortDisabled ? '当前模型不支持推理档位' : '默认'),
                ...efforts.map(ef => h('option', { key: ef, value: ef }, effortOptionLabel(ef))),
                staleEffort && h('option', { key: `stale-${staleEffort}`, value: staleEffort }, `${staleEffort}（当前模型不支持）`)
              )
            }),
            h(Row, {
              label: '默认权限和上限',
              description: '实际不会超过顶部「默认策略」里的全局上限。',
              rightElement: h('div', { className: 'asub-row-inline' },
                h('select', {
                  className: 'asub-field',
                  'aria-label': `${BACKEND_FULL_LABEL[bk]} 默认权限`,
                  value: defaultPerms.some(option => option.value === p.defaultPermission) ? p.defaultPermission : defaultPerms.at(-1).value,
                  onChange: e => patchDraft(d => { ensurePlatformPolicy(d, bk).defaultPermission = e.target.value; })
                }, ...defaultPerms.map(o => h('option', { key: o.value, value: o.value }, `默认 · ${o.title}`))),
                h('select', {
                  className: 'asub-field',
                  'aria-label': `${BACKEND_FULL_LABEL[bk]} 权限上限`,
                  value: bk === 'codex' && p.permissionCeiling === 'workspace-write' ? 'read-only' : p.permissionCeiling || 'full-access',
                  onChange: e => {
                    const ceiling = e.target.value;
                    patchDraft(d => {
                      const policy = ensurePlatformPolicy(d, bk);
                      policy.permissionCeiling = ceiling;
                      clampDefaultPermission(policy, permissionsWithin(perms, d.global?.permissionCeiling, ceiling));
                    });
                  }
                }, ...perms.map(o => h('option', { key: o.value, value: o.value }, `上限 · ${o.title}`)))
              )
            }),
            Object.hasOwn(liveSettings?.platforms?.[bk] || {}, 'quotaTier') && h(Row, {
              label: '额度多不多',
              description: '告诉主代理这个后端该多用还是省着用。',
              rightElement: h('select', {
                className: 'asub-field',
                'aria-label': `${BACKEND_FULL_LABEL[bk]} 额度充裕度`,
                value: p.quotaTier || '',
                onChange: e => patchDraft(d => { ensurePlatformPolicy(d, bk).quotaTier = e.target.value; })
              },
                h('option', { value: '' }, '未标注'),
                h('option', { value: 'abundant' }, '充裕（可高频/并行）'),
                h('option', { value: 'medium' }, '适中'),
                h('option', { value: 'scarce' }, '紧张（留给高价值任务）')
              )
            }),
            bk === 'claude' && h(Row, {
              label: '子智能体能用的工具',
              description: '极简模式不加载其他工具，提示词更短，缓存命中率更高。',
              rightElement: h('select', {
                className: 'asub-field',
                value: p.mcpProfile || 'minimal',
                onChange: e => patchDraft(d => { ensurePlatformPolicy(d, 'claude').mcpProfile = e.target.value; })
              },
                h('option', { value: 'minimal' }, '极简模式（高缓存推荐）'),
                h('option', { value: 'custom' }, '继承本机工具'),
                p.mcpProfile && p.mcpProfile !== 'minimal' && p.mcpProfile !== 'custom'
                  && h('option', { value: p.mcpProfile }, p.mcpProfile)
              )
            }),
            bk === 'codex' && Object.hasOwn(liveSettings?.platforms?.codex || {}, 'experimentalAppServer') && h(Row, {
              label: '用 App Server 连接 Codex',
              description: '能逐字看到输出，也能中途插话。关闭后改用 codex exec，只在结束时返回结果。',
              rightElement: h(UI.Switch, {
                checked: p.experimentalAppServer === true,
                onCheckedChange: val => patchDraft(d => {
                  if (Object.hasOwn(d.platforms?.codex || {}, 'experimentalAppServer')) d.platforms.codex.experimentalAppServer = val;
                })
              })
            }),
            bk === 'codex' && h(Row, {
              label: '不加载 Codex 插件',
              description: '启动更快。任务需要用到 Codex 插件时再关掉。',
              rightElement: h(UI.Switch, {
                checked: Boolean(p.disablePlugins),
                onCheckedChange: val => patchDraft(d => { ensurePlatformPolicy(d, 'codex').disablePlugins = val; })
              })
            }),
            bk === 'codex' && h(CodexHistory, { policy: p, patchDraft, readOnly }),
            bk === 'agy' && h(Row, {
              label: `最大并发数（1–${AGY_MAX_CONCURRENCY}）`,
              description: '同时运行的 Antigravity CLI 任务数。',
              rightElement: h('input', {
                type: 'text',
                inputMode: 'numeric',
                className: 'asub-field asub-field-sm',
                'aria-label': 'Antigravity CLI 最大并发数',
                'data-testid': 'agysub-agy-max-concurrent',
                value: agyMaxStr,
                onChange: e => {
                  const raw = e.target.value;
                  setAgyMaxText(raw);
                  setDirty(true);
                  setMsg(null);
                },
                onBlur: () => {
                  const clamped = clampAgyConcurrency(agyMaxStr);
                  setAgyMaxText(null);
                  patchDraft(d => { ensurePlatformPolicy(d, 'agy').maxConcurrent = clamped; });
                }
              })
            }),
            bk === 'agy' && h('div', { className: 'asub-setting-helper', 'data-testid': 'agysub-agy-helper-note' },
              '纯后台命令行运行，无需弹窗确认，可完整统计用量；权限在任务开始时锁定。'
            ),
            bk === 'gemini-desktop' && geminiDiag?.versionProblem && h('div', { className: 'asub-setting-helper' },
              h('div', { className: 'asub-alert', 'data-tone': 'warn', role: 'status', 'data-testid': 'agysub-gemini-version-problem' },
                renderStatusMark(h, 'warn', { decorative: true }),
                h('div', { className: 'asub-alert-body' },
                  geminiDiag.versionProblem,
                  h('small', { className: 'asub-error-detail' }, '先确认 Gemini 停在聊天页面，再点“重新探测”。仍然这样，请把 Gemini 版本反馈给 Tensa。')))),
            bk === 'gemini-desktop' && h('div', {
              className: 'asub-setting-helper asub-gemini-modes', role: 'radiogroup',
              'aria-label': 'Gemini 工作模式', 'data-testid': 'agysub-gemini-mode-group'
            },
              ...[
                ['off', '后台中转模式（默认）', [
                  ['日常使用', '无需给 Gemini 授权文件夹。Tensa 在后台代为读写文本、中转图片，打扰最少，只读隔离更严。'],
                  ['使用限制', '单次最多看 8 张图，更多需分批。Gemini 无法直接查看本地 PDF、文档或临时浏览未预传的图片。大项目文件往返更多。'],
                  ['前台打扰', '首次启动、登录、点击「允许」、恢复窗口或极少数退回剪贴板贴图时，Gemini 仍可能短暂出现在前台。']
                ]],
                ['connected', '直连文件夹模式（可选）', [
                  ['原生访问', '一次授权即可使用 Gemini 原生文件与多模态能力。大项目读写、搜索更快，看图不限数量，新截图、本地 PDF 和文档都能直接查看。'],
                  ['授权与只读', '首次授权或切换项目文件夹时，Gemini 会短暂切到前台弹出目录菜单。只读任务若也直连，Tensa 无法从底层禁止 Gemini 原生工具写入。'],
                  ['减少打扰', '推荐搭配下方「Gemini 桌面空间」，减少对主桌面的打扰。']
                ]]
              ].map(([mode, title, lines]) => h('label', { key: mode, className: 'asub-gemini-mode' },
                h('input', {
                  type: 'radio', name: 'gemini-mode', value: mode, disabled: readOnly,
                  'data-testid': 'agysub-gemini-mode-' + mode,
                  checked: mode === 'off' ? p.folderAccess === 'off' : p.folderAccess !== 'off',
                  onChange: () => {
                    if (p.folderAccess !== 'off') lastFolderScope.current = p.folderAccess;
                    const scope = mode === 'off' ? 'off' : lastFolderScope.current;
                    patchDraft(d => { ensurePlatformPolicy(d, bk).folderAccess = scope; });
                  }
                }),
                h('span', null, h('strong', null, title),
                  ...lines.map(([label, detail]) => h('span', { key: label, className: 'asub-setting-desc' },
                    h('b', null, label), detail)))
              ))
            ),
            bk === 'gemini-desktop' && p.folderAccess !== 'off' && h(Row, {
              label: '可以访问的文件夹',
              description: p.folderAccess === 'home'
                ? '每个任务都能读写主目录里的大部分文件，包括其他项目。'
                : '只连接包含当前项目的已授权文件夹。未授权时，Gemini 会在后台直接查看图片，不占用剪贴板。',
              rightElement: h('div', { className: 'asub-folder-access' },
                h('select', {
                  className: 'asub-field',
                  'aria-label': 'Gemini Desktop 可以访问的文件夹',
                  'data-testid': 'agysub-gemini-folder-access',
                  value: p.folderAccess,
                  onChange: e => patchDraft(d => {
                    ensurePlatformPolicy(d, 'gemini-desktop').folderAccess = e.target.value;
                  })
                }, h('option', { value: 'workspace' }, '当前项目'), h('option', { value: 'home' }, '整个主目录')),
                store.supportsMethod?.('gemini.authorizeFolder') === true && h(FolderAuthorize,
                  p.folderAccess === 'home' ? { key: 'home', folders: ['home'], suggest: true } : { key: 'workspace', suggest: true })
              )
            }),
            bk === 'gemini-desktop' && p.folderAccess !== 'off' && h(Row, {
              label: '只读任务也连接',
              nested: true,
              description: '方便 Gemini 直接看图。它自带的工具能写文件，Tensa 只能在结束后检查当前项目的 Git 仓库有没有被改动，查不到被忽略的文件和项目以外的文件。',
              rightElement: h(UI.Switch, {
                checked: p.folderAccessReadOnly === true,
                'aria-label': '只读任务也连接文件夹',
                'data-testid': 'agysub-gemini-folder-access-readonly',
                onCheckedChange: val => patchDraft(d => {
                  ensurePlatformPolicy(d, 'gemini-desktop').folderAccessReadOnly = Boolean(val);
                })
              })
            }),
            bk === 'gemini-desktop' && h('div', {
              className: 'asub-setting-helper', 'data-testid': 'agysub-gemini-minimize-tip'
            }, '请勿把 Gemini 最小化到程序坞（Dock）。留在其他窗口后面或移到独立桌面空间，就能在后台工作。'),
            bk === 'gemini-desktop' && h(GeminiSpace, { key: 'gemini-space' }),
            bk === 'gemini-desktop' && h(Row, {
              label: '同时运行的任务数（1–8）',
              rightElement: h('input', {
                type: 'text',
                inputMode: 'numeric',
                className: 'asub-field asub-field-sm',
                'aria-label': 'Gemini Desktop 最大并发数',
                'data-testid': 'agysub-gemini-max-concurrent',
                value: geminiMaxStr,
                onChange: e => {
                  const raw = e.target.value;
                  setGeminiMaxText(raw);
                  setDirty(true);
                  setMsg(null);
                },
                onBlur: () => {
                  const clamped = clampIntDraft(geminiMaxStr, 1, 8, Number(liveSettings?.platforms?.['gemini-desktop']?.maxConcurrent) || 2);
                  setGeminiMaxText(null);
                  patchDraft(d => { ensurePlatformPolicy(d, 'gemini-desktop').maxConcurrent = clamped; });
                }
              })
            }),
            bk === 'gemini-desktop' && h(Row, {
              label: '轮流查看并行任务的过程',
              description: 'Gemini 只显示当前打开的对话。打开后，有两个以上任务同时运行时，Tensa 会在后台依次切到每个对话，把过程同步过来。派任务、等你授权或你正在用 Gemini 时不会切换。',
              rightElement: h(UI.Switch, {
                checked: p.processPatrol === true,
                'aria-label': '轮流查看并行任务的过程',
                'data-testid': 'agysub-gemini-process-patrol',
                onCheckedChange: val => patchDraft(d => { ensurePlatformPolicy(d, 'gemini-desktop').processPatrol = Boolean(val); })
              })
            }),
            bk === 'gemini-desktop' && p.processPatrol === true && h(Row, {
              label: '每隔多少秒看一圈（10–600）',
              rightElement: h('input', {
                type: 'text',
                inputMode: 'numeric',
                className: 'asub-field asub-field-sm',
                'aria-label': '轮流查看的间隔秒数',
                'data-testid': 'agysub-gemini-process-patrol-sec',
                value: patrolSecStr,
                onChange: e => {
                  setPatrolSecText(e.target.value);
                  setDirty(true);
                  setMsg(null);
                },
                onBlur: () => {
                  const clamped = clampIntDraft(patrolSecStr, 10, 600, Number(liveSettings?.platforms?.['gemini-desktop']?.processPatrolSec) || 30);
                  setPatrolSecText(null);
                  patchDraft(d => { ensurePlatformPolicy(d, 'gemini-desktop').processPatrolSec = clamped; });
                }
              })
            }),
            bk === 'gemini-desktop' && h(Row, {
              label: `没打开时自动启动 ${appBaseName(p.launchGuards?.launcherAppPath, 'Gemini.app')}`,
              rightElement: h(UI.Switch, {
                checked: Boolean(p.autoLaunch),
                onCheckedChange: val => patchDraft(d => { ensurePlatformPolicy(d, 'gemini-desktop').autoLaunch = val; })
              })
            }),
            bk === 'gemini-desktop' && (() => {
              const hostDetails = formatMacAgentHostDetails(macHost);
              const knownId = [DEFAULT_HOST_CONNECTOR_ID, LEGACY_HOST_CONNECTOR_ID].includes(p.hostConnectorId);
              const guards = normalizeLaunchGuards(p.launchGuards, { trim: false });
              const launcherTrim = guards.launcherAppPath.trim();
              const tunTrim = guards.requireTunPrefix.trim();
              const tzTrim = guards.timezoneFile.trim();
              const guardSummary = [
                launcherTrim ? '自定义启动器' : '',
                tunTrim ? `TUN ${tunTrim}` : '',
                tzTrim ? '时区校验' : ''
              ].filter(Boolean).join(' · ') || '标准直启 Gemini.app';

              return h('details', {
                className: 'asub-disclosure asub-advanced-details asub-compat-disclosure',
                'data-testid': 'agysub-gemini-compat-disclosure'
              },
                h('summary', { className: 'asub-disclosure-summary asub-advanced-summary' },
                  h(UI.Icon, { name: 'chevron_right', size: 13, className: 'asub-disclosure-chev asub-advanced-chev' }),
                  h('span', null, '高级')
                ),
                h('div', { className: 'asub-advanced-body' },
                  h(Row, {
                    label: '允许 Gemini 索要更多图片',
                    description: '允许 Gemini 在任务中请求补充图片，也支持分批查看图集。关闭后，只发送任务中明确指定的图片，最多 8 张。',
                    rightElement: h(UI.Switch, {
                      checked: p.autoImages !== false,
                      'aria-label': '允许 Gemini 索要更多图片',
                      'data-testid': 'agysub-gemini-auto-images',
                      onCheckedChange: val => patchDraft(d => {
                        ensurePlatformPolicy(d, 'gemini-desktop').autoImages = Boolean(val);
                      })
                    })
                  }),
                  h(Row, {
                    label: '用专用工具提交结果',
                    description: '一般不用改，连接器太旧时才需要关闭。',
                    rightElement: h(UI.Switch, {
                      checked: p.structuredDelivery !== false,
                      'aria-label': '用专用工具提交结果',
                      'data-testid': 'agysub-gemini-structured-delivery',
                      onCheckedChange: val => patchDraft(d => {
                        ensurePlatformPolicy(d, 'gemini-desktop').structuredDelivery = Boolean(val);
                      })
                    })
                  }),
                  geminiDiag && h('div', {
                    className: 'asub-daemon-strip asub-gemini-diag-strip',
                    'data-testid': 'agysub-gemini-diagnostics'
                  },
                    h('div', { className: 'asub-daemon-strip-row' },
                      h('span', { className: 'asub-daemon-strip-title' }, '运行状态'),
                      ...geminiDiag.chips.map(chip => h('span', {
                        key: chip.key,
                        className: 'asub-daemon-chip asub-daemon-chip-clip',
                        'data-tone': chip.tone || undefined,
                        'data-testid': chip.testId
                      }, chip.label))
                    ),
                    geminiDiag.detail && h('div', {
                      className: 'asub-gemini-diag-detail',
                      'data-testid': 'agysub-gemini-diag-detail'
                    }, geminiDisplayText(geminiDiag.detail)),
                    geminiDiag.versionLine && h('div', {
                      className: 'asub-gemini-diag-detail', 'data-testid': 'agysub-gemini-version-line'
                    }, geminiDiag.versionLine)
                  ),
                  h(Row, {
                    label: '本机工具连接方式',
                    description: 'Gemini 桌面端靠它在本机执行命令。一般用内置的就行。',
                    rightElement: h('select', {
                      className: 'asub-field',
                      'aria-label': '本机工具连接方式',
                      'data-testid': 'agysub-gemini-host-mode',
                      value: p.hostMode,
                      onChange: e => patchDraft(d => {
                        ensurePlatformPolicy(d, 'gemini-desktop').hostMode = normalizeGeminiHostMode(e.target.value);
                      })
                    }, ...GEMINI_HOST_MODE_OPTIONS.map(option => h('option', { key: option.value, value: option.value }, option.label)))
                  }),
                  h(Row, {
                    label: '连接器名称',
                    description: '要和 Gemini 设置里填的连接器名字一致。留空使用默认名称。',
                    rightElement: h('div', { className: 'asub-space-line' },
                      h('select', {
                        className: 'asub-field',
                        'aria-label': '连接器名称',
                        'data-testid': 'agysub-gemini-host-connector',
                        value: !editingConnector && knownId ? p.hostConnectorId : '',
                        onChange: e => {
                          const name = e.target.value;
                          setEditingConnector(name === '');
                          patchDraft(d => { ensurePlatformPolicy(d, bk).hostConnectorId = name; });
                        }
                      }, h('option', { value: DEFAULT_HOST_CONNECTOR_ID }, '默认名称'),
                      p.hostConnectorId === LEGACY_HOST_CONNECTOR_ID && h('option', { value: LEGACY_HOST_CONNECTOR_ID }, '旧版名称'),
                      h('option', { value: '' }, '自定义名称')),
                      (editingConnector || !knownId) && h('input', {
                        type: 'text',
                        className: 'asub-field asub-field-lg asub-field-mono',
                        'aria-label': '自定义连接器名称',
                        value: p.hostConnectorId,
                        onFocus: () => setEditingConnector(true),
                        onBlur: () => setEditingConnector(false),
                        onChange: e => {
                          const name = e.target.value;
                          patchDraft(d => { ensurePlatformPolicy(d, bk).hostConnectorId = name; });
                        }
                      })
                    )
                  }),
                  h('details', { className: 'asub-disclosure asub-host-tech', 'data-testid': 'agysub-host-technical' },
                    h('summary', { className: 'asub-disclosure-summary asub-host-tech-summary' },
                      h(UI.Icon, { name: 'chevron_right', size: 12, className: 'asub-disclosure-chev' }), '本机工具技术详情'),
                    h('div', { className: 'asub-host-tech-body' },
                      h('div', { className: 'asub-host-kpis' },
                        ...hostDetails.kpis.map(kpi => h('span', { key: kpi.key, className: 'asub-host-kpi' },
                          h('span', { className: 'asub-host-kpi-label' }, kpi.label),
                          h('span', { className: 'asub-host-kpi-val' }, String(kpi.value))))),
                      h('div', { className: 'asub-host-tech-list' },
                        ...hostDetails.techItems.map(item => h('div', { key: item.key, className: 'asub-host-tech-row' },
                          h('span', { className: 'asub-host-tech-key' }, item.label),
                          h('span', { className: 'asub-host-tech-val' }, geminiDisplayText(item.value, '请使用配置中的复制按钮'))))),
                      hostDetails.error && h('span', null, geminiDisplayText(hostDetails.error)),
                      !readOnly && p.useLegacyBridgeDir && h(UI.Button, {
                        type: 'button', variant: 'secondary', size: 'sm', 'data-testid': 'agysub-switch-default-bridge',
                        onClick: () => patchDraft(d => { ensurePlatformPolicy(d, bk).useLegacyBridgeDir = false; })
                      }, '切换至默认路径（需保存）')
                    )
                  ),
                  !readOnly && p.folderAccess !== 'off' && h('div', null,
                    h('div', { className: 'asub-setting-helper', 'data-testid': 'agysub-gemini-approval-note' },
                      '原生连接允许 Gemini 修改目录内容。移除登记只停止自动连接，如需撤销授权，请在 Gemini 中管理。'
                    ),
                    h(Row, {
                      label: '旧版图片目录',
                      rightElement: h(UI.Button, {
                        type: 'button', variant: 'secondary', size: 'sm',
                        'data-testid': 'agysub-gemini-image-folders-toggle',
                        'aria-expanded': showImageFolders,
                        onClick: () => setShowImageFolders(open => !open)
                      }, showImageFolders ? '收起旧版图片目录设置' : '管理旧版图片目录')
                    }),
                    showImageFolders && h('div', null,
                      h(Row, {
                        label: '自动连接图片目录',
                        description: '同时控制图片目录与中转目录，仅在看图时连接已登记目录。',
                        rightElement: h(UI.Switch, {
                          checked: p.visionAutoConnect !== false,
                          'aria-label': '自动连接图片目录',
                          'data-testid': 'agysub-gemini-vision-autoconnect',
                          onCheckedChange: val => patchDraft(d => {
                            ensurePlatformPolicy(d, 'gemini-desktop').visionAutoConnect = Boolean(val);
                          })
                        })
                      }),
                      renderFolderListSection({
                        kind: 'vision',
                        folders: normalizeVisionFolders(p.visionFolders),
                        max: GEMINI_VISION_FOLDERS_MAX,
                        label: '可选图片目录',
                        description: '请先在 Gemini Task → Folders 中允许访问，再添加同一图片专用目录。',
                        emptyText: '日常看图直接随任务附图，无需添加目录。',
                        manualAriaLabel: '手动输入图片目录绝对路径',
                        manualPlaceholder: '/Users/.../Pictures/screenshots',
                        removeAriaPrefix: '移除图片目录',
                        testIdPrefix: 'agysub-gemini-vision',
                        input: visionFolderInput,
                        setInput: setVisionFolderInput,
                        error: visionFolderError,
                        setError: setVisionFolderError,
                        handlers: visionFolderHandlers
                      }),
                      renderFolderListSection({
                        kind: 'relay',
                        folders: normalizeRelayFolders(p.relayFolders),
                        max: GEMINI_RELAY_FOLDERS_MAX,
                        label: '图片中转目录',
                        description: '选择项目外已在 Gemini 中授权的专用空目录。每个目录一次只供一个任务使用，完成后清理副本。',
                        emptyText: '日常看图无需设置中转目录。',
                        manualAriaLabel: '手动输入图片中转目录绝对路径',
                        manualPlaceholder: '/Users/.../gemini-relay-1',
                        removeAriaPrefix: '移除图片中转目录',
                        testIdPrefix: 'agysub-gemini-relay',
                        input: relayFolderInput,
                        setInput: setRelayFolderInput,
                        error: relayFolderError,
                        setError: setRelayFolderError,
                        handlers: relayFolderHandlers
                      })
                    )
                  ),
                  h('details', {
                    className: 'asub-disclosure asub-advanced-details',
                    'data-testid': 'agysub-gemini-launch-guards'
                  },
                    h('summary', { className: 'asub-disclosure-summary asub-advanced-summary' },
                      h(UI.Icon, { name: 'chevron_right', size: 13, className: 'asub-disclosure-chev asub-advanced-chev' }),
                      h('span', null, '启动与网络护栏（可选）'),
                      h('span', { className: 'asub-advanced-hint', 'data-testid': 'agysub-gemini-launch-guards-summary' }, guardSummary)
                    ),
                    h('div', { className: 'asub-advanced-body' },
                      h(Row, {
                        label: '自定义启动器 (.app)',
                        rightElement: h('input', {
                          type: 'text',
                          className: 'asub-field asub-field-lg asub-field-mono',
                          'aria-label': '自定义启动器 (.app)',
                          'data-testid': 'agysub-gemini-guard-launcher',
                          placeholder: '/Applications/Gemini.app（留空直启）',
                          value: guards.launcherAppPath,
                          onChange: e => patchDraft(d => {
                            ensureGeminiLaunchGuards(d).launcherAppPath = e.target.value;
                          }),
                          onBlur: e => {
                            const trimmed = e.target.value.trim();
                            if (trimmed !== e.target.value) {
                              patchDraft(d => {
                                ensureGeminiLaunchGuards(d).launcherAppPath = trimmed;
                              });
                            }
                          }
                        })
                      }),
                      h(Row, {
                        label: '代理虚拟网段（一般无需修改）',
                        rightElement: h('input', {
                          type: 'text',
                          className: 'asub-field asub-field-lg asub-field-mono',
                          'aria-label': '代理虚拟网段（一般无需修改）',
                          'data-testid': 'agysub-gemini-guard-tun',
                          placeholder: '留空关闭，如 198.18.',
                          value: guards.requireTunPrefix,
                          onChange: e => patchDraft(d => {
                            ensureGeminiLaunchGuards(d).requireTunPrefix = e.target.value;
                          }),
                          onBlur: e => {
                            const trimmed = e.target.value.trim();
                            if (trimmed !== e.target.value) {
                              patchDraft(d => {
                                ensureGeminiLaunchGuards(d).requireTunPrefix = trimmed;
                              });
                            }
                          }
                        })
                      }),
                      h(Row, {
                        label: '时区文件路径',
                        rightElement: h('input', {
                          type: 'text',
                          className: 'asub-field asub-field-lg asub-field-mono',
                          'aria-label': '时区文件路径',
                          'data-testid': 'agysub-gemini-guard-tz',
                          placeholder: `留空关闭，如 ${liveSettings?.platforms?.[bk]?.launchGuards?.timezoneFile || '~/.config/my-tz'}`,
                          value: guards.timezoneFile,
                          onChange: e => patchDraft(d => {
                            ensureGeminiLaunchGuards(d).timezoneFile = e.target.value;
                          }),
                          onBlur: e => {
                            const trimmed = e.target.value.trim();
                            if (trimmed !== e.target.value) {
                              patchDraft(d => {
                                ensureGeminiLaunchGuards(d).timezoneFile = trimmed;
                              });
                            }
                          }
                        })
                      }),
                      h('div', {
                        className: 'asub-setting-helper',
                        'data-testid': 'agysub-gemini-launch-guards-note'
                      }, '全部留空时直接启动 /Applications/Gemini.app；配置自定义启动器后将严格拒绝裸启原版应用。')
                    )
                  ),
                  h('details', { className: 'asub-disclosure asub-advanced-details', 'data-testid': `agysub-backend-runtime-${bk}` },
                    h('summary', { className: 'asub-disclosure-summary asub-advanced-summary' },
                      h(UI.Icon, { name: 'chevron_right', size: 13, className: 'asub-disclosure-chev asub-advanced-chev' }),
                      h('span', null, '超时与环境隔离'),
                      h('span', { className: 'asub-advanced-hint' }, [
                        p.hardTimeoutMs ? `最长等待 ${formatTimeoutPresetLabel(p.hardTimeoutMs)}` : BACKEND_TIMEOUT_DEFAULT_LABEL[bk].hard,
                        p.idleTimeoutMs ? `空闲 ${formatTimeoutPresetLabel(p.idleTimeoutMs)}` : BACKEND_TIMEOUT_DEFAULT_LABEL[bk].idle,
                        p.inheritProxy === false ? '不继承代理' : '',
                        p.isolateEnv === false ? '未隔离密钥' : ''
                      ].filter(Boolean).join(' · '))
                    ),
                    h('div', { className: 'asub-advanced-body' },
                      h(Row, {
                        label: '单次回复最长等待时间和最长静默时间',
                        description: '超过任何一个就停止任务，免得卡死了没人知道。',
                        rightElement: h('div', { className: 'asub-row-inline' },
                          h('select', {
                            className: 'asub-field',
                            'aria-label': `${BACKEND_FULL_LABEL[bk]} 单次回复最长等待时间`,
                            'data-testid': `agysub-hard-timeout-${bk}`,
                            value: p.hardTimeoutMs ? String(p.hardTimeoutMs) : '',
                            onChange: e => patchDraft(d => {
                              ensurePlatformPolicy(d, bk).hardTimeoutMs = e.target.value ? Number(e.target.value) : null;
                            })
                          },
                            h('option', { value: '' }, BACKEND_TIMEOUT_DEFAULT_LABEL[bk].hard),
                            ...HARD_TIMEOUT_PRESETS_MS.map(ms => h('option', { key: ms, value: String(ms) }, `最长等待 · ${formatTimeoutPresetLabel(ms)}`)),
                            p.hardTimeoutMs && !HARD_TIMEOUT_PRESETS_MS.includes(p.hardTimeoutMs)
                              && h('option', { value: String(p.hardTimeoutMs) }, `最长等待 · ${formatTimeoutPresetLabel(p.hardTimeoutMs)}（自定义）`)
                          ),
                          h('select', {
                            className: 'asub-field',
                            'aria-label': `${BACKEND_FULL_LABEL[bk]} 空闲超时`,
                            'data-testid': `agysub-idle-timeout-${bk}`,
                            value: p.idleTimeoutMs ? String(p.idleTimeoutMs) : '',
                            onChange: e => patchDraft(d => {
                              ensurePlatformPolicy(d, bk).idleTimeoutMs = e.target.value ? Number(e.target.value) : null;
                            })
                          },
                            h('option', { value: '' }, BACKEND_TIMEOUT_DEFAULT_LABEL[bk].idle),
                            ...IDLE_TIMEOUT_PRESETS_MS.map(ms => h('option', { key: ms, value: String(ms) }, `空闲 · ${formatTimeoutPresetLabel(ms)}`)),
                            p.idleTimeoutMs && !IDLE_TIMEOUT_PRESETS_MS.includes(p.idleTimeoutMs)
                              && h('option', { value: String(p.idleTimeoutMs) }, `空闲 · ${formatTimeoutPresetLabel(p.idleTimeoutMs)}（自定义）`)
                          )
                        )
                      }),
                      h(Row, {
                        label: '沿用代理环境变量',
                        description: '关闭后不把 HTTP_PROXY 这类变量传给后端，适合直连或用 TUN 分流的人。',
                        rightElement: h(UI.Switch, {
                          checked: p.inheritProxy !== false,
                          'aria-label': `${BACKEND_FULL_LABEL[bk]} 继承系统代理`,
                          'data-testid': `agysub-inherit-proxy-${bk}`,
                          onCheckedChange: val => patchDraft(d => { ensurePlatformPolicy(d, bk).inheritProxy = Boolean(val); })
                        })
                      }),
                      h(Row, {
                        label: '不传其他厂商的 API 密钥',
                        description: '避免后端读到别家的密钥，用错账号。',
                        rightElement: h(UI.Switch, {
                          checked: p.isolateEnv !== false,
                          'aria-label': `${BACKEND_FULL_LABEL[bk]} 隔离跨厂商 API 密钥`,
                          'data-testid': `agysub-isolate-env-${bk}`,
                          onCheckedChange: val => patchDraft(d => { ensurePlatformPolicy(d, bk).isolateEnv = Boolean(val); })
                        })
                      })
                    )
                  )
                )
              );
            })(),
            bk !== 'gemini-desktop' && h('details', { className: 'asub-disclosure asub-advanced-details', 'data-testid': `agysub-backend-runtime-${bk}` },
              h('summary', { className: 'asub-disclosure-summary asub-advanced-summary' },
                h(UI.Icon, { name: 'chevron_right', size: 13, className: 'asub-disclosure-chev asub-advanced-chev' }),
                h('span', null, '超时与环境隔离'),
                h('span', { className: 'asub-advanced-hint' }, [
                  p.hardTimeoutMs ? `最长等待 ${formatTimeoutPresetLabel(p.hardTimeoutMs)}` : BACKEND_TIMEOUT_DEFAULT_LABEL[bk].hard,
                  p.idleTimeoutMs ? `空闲 ${formatTimeoutPresetLabel(p.idleTimeoutMs)}` : BACKEND_TIMEOUT_DEFAULT_LABEL[bk].idle,
                  p.inheritProxy === false ? '不继承代理' : '',
                  p.isolateEnv === false ? '未隔离密钥' : ''
                ].filter(Boolean).join(' · '))
              ),
              h('div', { className: 'asub-advanced-body' },
                h(Row, {
                  label: '单次回复最长等待时间和最长静默时间',
                  description: '超过任何一个就停止任务，免得卡死了没人知道。',
                  rightElement: h('div', { className: 'asub-row-inline' },
                    h('select', {
                      className: 'asub-field',
                      'aria-label': `${BACKEND_FULL_LABEL[bk]} 单次回复最长等待时间`,
                      'data-testid': `agysub-hard-timeout-${bk}`,
                      value: p.hardTimeoutMs ? String(p.hardTimeoutMs) : '',
                      onChange: e => patchDraft(d => {
                        ensurePlatformPolicy(d, bk).hardTimeoutMs = e.target.value ? Number(e.target.value) : null;
                      })
                    },
                      h('option', { value: '' }, BACKEND_TIMEOUT_DEFAULT_LABEL[bk].hard),
                      ...HARD_TIMEOUT_PRESETS_MS.map(ms => h('option', { key: ms, value: String(ms) }, `最长等待 · ${formatTimeoutPresetLabel(ms)}`)),
                      p.hardTimeoutMs && !HARD_TIMEOUT_PRESETS_MS.includes(p.hardTimeoutMs)
                        && h('option', { value: String(p.hardTimeoutMs) }, `最长等待 · ${formatTimeoutPresetLabel(p.hardTimeoutMs)}（自定义）`)
                    ),
                    h('select', {
                      className: 'asub-field',
                      'aria-label': `${BACKEND_FULL_LABEL[bk]} 空闲超时`,
                      'data-testid': `agysub-idle-timeout-${bk}`,
                      value: p.idleTimeoutMs ? String(p.idleTimeoutMs) : '',
                      onChange: e => patchDraft(d => {
                        ensurePlatformPolicy(d, bk).idleTimeoutMs = e.target.value ? Number(e.target.value) : null;
                      })
                    },
                      h('option', { value: '' }, BACKEND_TIMEOUT_DEFAULT_LABEL[bk].idle),
                      ...IDLE_TIMEOUT_PRESETS_MS.map(ms => h('option', { key: ms, value: String(ms) }, `空闲 · ${formatTimeoutPresetLabel(ms)}`)),
                      p.idleTimeoutMs && !IDLE_TIMEOUT_PRESETS_MS.includes(p.idleTimeoutMs)
                        && h('option', { value: String(p.idleTimeoutMs) }, `空闲 · ${formatTimeoutPresetLabel(p.idleTimeoutMs)}（自定义）`)
                    )
                  )
                }),
                h(Row, {
                  label: '沿用代理环境变量',
                  description: '关闭后不把 HTTP_PROXY 这类变量传给后端，适合直连或用 TUN 分流的人。',
                  rightElement: h(UI.Switch, {
                    checked: p.inheritProxy !== false,
                    'aria-label': `${BACKEND_FULL_LABEL[bk]} 继承系统代理`,
                    'data-testid': `agysub-inherit-proxy-${bk}`,
                    onCheckedChange: val => patchDraft(d => { ensurePlatformPolicy(d, bk).inheritProxy = Boolean(val); })
                  })
                }),
                h(Row, {
                  label: '不传其他厂商的 API 密钥',
                  description: '避免后端读到别家的密钥，用错账号。',
                  rightElement: h(UI.Switch, {
                    checked: p.isolateEnv !== false,
                    'aria-label': `${BACKEND_FULL_LABEL[bk]} 隔离跨厂商 API 密钥`,
                    'data-testid': `agysub-isolate-env-${bk}`,
                    onCheckedChange: val => patchDraft(d => { ensurePlatformPolicy(d, bk).isolateEnv = Boolean(val); })
                  })
                })
              )
            )
          );
          };
          const primaryBackends = BACKEND_KEYS.filter(bk => !isFoldedUndetected(bk));
          const foldedBackends = BACKEND_KEYS.filter(bk => isFoldedUndetected(bk));
          return h(Group, { anchor: 'backends' },
            ...primaryBackends.map(renderBackendCard),
            foldedBackends.length > 0 && h('details', {
              className: 'asub-disclosure asub-advanced-details asub-undetected-group',
              'data-testid': 'agysub-undetected-backends-group'
            },
              h('summary', { className: 'asub-disclosure-summary asub-advanced-summary' },
                h(UI.Icon, { name: 'chevron_right', size: 13, className: 'asub-disclosure-chev asub-advanced-chev' }),
                h('span', null, `未检测到的平台（${foldedBackends.length}）· 安装后点重新探测`)
              ),
              h('div', { className: 'asub-undetected-list' },
                ...foldedBackends.map(renderBackendCard)
              )
            )
          );
        })(),

        // Default-collapsed Advanced Options
        page === 'advanced' && h('div', { id: 'pref-advanced', 'data-testid': 'agysub-settings-advanced' },
            h(InsetCard, null,
              h(Row, {
                label: 'Claude 提示词缓存时长',
                description: '续聊间隔长就选 1 小时。写入更贵，但不容易过期。',
                rightElement: h('select', {
                  className: 'asub-field',
                  'aria-label': 'Claude 提示词缓存时长',
                  'data-testid': 'agysub-claude-cache-ttl',
                  value: claudeCfg.cacheTtl || 'native-1h',
                  onChange: e => patchDraft(d => { d.platforms.claude.cacheTtl = e.target.value; })
                },
                  h('option', { value: 'native-1h' }, '1 小时'),
                  h('option', { value: '5m' }, '5 分钟'),
                  claudeCfg.cacheTtl && claudeCfg.cacheTtl !== 'native-1h' && claudeCfg.cacheTtl !== '5m'
                    && h('option', { value: claudeCfg.cacheTtl }, claudeCfg.cacheTtl)
                )
              }),
              h(Row, {
                label: 'Claude 自动整理上限',
                description: '上下文到这么多 Token 时自动整理，50000 到 2000000。',
                rightElement: h('input', {
                  type: 'text',
                  inputMode: 'numeric',
                  className: 'asub-field asub-field-md',
                  'aria-label': 'Claude 自动整理窗口阈值',
                  'data-testid': 'agysub-claude-compact-window',
                  placeholder: '500000',
                  value: compactWindowStr,
                  onChange: e => {
                    setCompactWindowText(e.target.value);
                    setDirty(true);
                    setMsg(null);
                  },
                  onBlur: () => {
                    const fallbackWindow = Number(liveSettings?.platforms?.claude?.autoCompactWindow) || 500_000;
                    const trimmed = String(compactWindowStr).trim();
                    setCompactWindowText(null);
                    patchDraft(d => {
                      d.platforms.claude.autoCompactWindow = trimmed
                        ? clampIntDraft(trimmed, 50_000, 2_000_000, fallbackWindow)
                        : fallbackWindow;
                    });
                  }
                })
              }),
              h(Row, {
                label: 'Claude 严格沙箱',
                description: '用系统沙箱限制 Claude 读写工作目录之外的文件。',
                rightElement: h(UI.Switch, {
                  checked: Boolean(claudeCfg.strictSeatbelt),
                  onCheckedChange: val => patchDraft(d => { d.platforms.claude.strictSeatbelt = val; })
                })
              }),
              h(Row, {
                label: 'Codex 服务档位',
                description: '默认跟随账号设置。选择自定义后可填写其他档位名称。',
                rightElement: h('div', { className: 'asub-row-stack' },
                  h('select', {
                    className: 'asub-field asub-field-md',
                    'aria-label': 'Codex 服务档位',
                    'data-testid': 'agysub-codex-service-tier',
                    value: isCustomTier ? 'custom' : tier,
                    onChange: e => {
                      const value = e.target.value;
                      setCustomTier(value === 'custom');
                      if (value !== 'custom') changeTier(value);
                    }
                  },
                    h('option', { value: '' }, '默认'),
                    h('option', { value: 'flex' }, '灵活（flex）'),
                    h('option', { value: 'priority' }, '优先（priority）'),
                    h('option', { value: 'custom' }, '自定义')),
                  isCustomTier && h('input', {
                    type: 'text', className: 'asub-field asub-field-md',
                    'aria-label': '自定义 Codex 服务档位', value: tier,
                    onChange: e => { setCustomTier(true); changeTier(e.target.value); }
                  })
                )
              })
            )
        ),

        // Floating glass save bar (visible across ALL Settings tabs whenever dirty === true)
        !readOnly && dirty && h('div', {
          className: 'asub-sticky-save',
          role: 'region',
          'aria-label': '未保存的更改',
          'data-testid': confirmBack ? 'agysub-settings-unsaved-guard' : 'agysub-settings-sticky-save'
        },
          confirmBack
            ? h(R.Fragment, null,
                h('span', { className: 'asub-save-msg' },
                  renderStatusMark(h, 'warn', { decorative: true }),
                  '有未保存修改'
                ),
                h('div', { className: 'asub-save-actions' },
                  h(UI.Button, {
                    variant: 'ghost',
                    size: 'sm',
                    'data-testid': 'agysub-settings-continue-edit',
                    onClick: () => {
                      setConfirmBack(false);
                      clearPendingLeave();
                    }
                  }, '继续编辑'),
                  h(UI.Button, {
                    variant: 'secondary',
                    size: 'sm',
                    className: 'asub-btn-danger',
                    'data-testid': 'agysub-settings-discard-back',
                    onClick: () => {
                      const nextAction = pendingLeaveRef.current;
                      pendingLeaveRef.current = null;
                      resetDraft();
                      if (typeof nextAction === 'function') {
                        onCancelLeave?.();
                        nextAction();
                      } else {
                        onBack?.();
                      }
                    }
                  }, '放弃并返回')
                )
              )
            : h(R.Fragment, null,
                msg?.tone === 'err'
                  ? h('span', { className: 'asub-save-msg', role: 'alert', 'data-tone': 'err', title: msg.text },
                      renderStatusMark(h, 'err', { decorative: true }),
                      msg.text
                    )
                  : h('span', { className: 'asub-save-msg' },
                      renderStatusMark(h, 'warn', { decorative: true }),
                      '你有未保存的配置更改'
                    ),
                h('div', { className: 'asub-save-actions' },
                  h(UI.Button, {
                    variant: 'ghost',
                    size: 'sm',
                    disabled: saving,
                    onClick: resetDraft
                  }, '还原'),
                  h(UI.Button, {
                    variant: 'primary',
                    size: 'sm',
                    'data-testid': 'agysub-settings-save',
                    disabled: saving,
                    onClick: () => { void handleSave(); }
                  }, saving ? '保存中…' : '保存更改')
                )
              )
        )
      )
    );
  }

  return { SettingsView };
}
