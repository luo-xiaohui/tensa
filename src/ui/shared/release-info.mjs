// Inline release summary bar + modal history dialog for settings views.
// React-agnostic: caller passes createElement as `h` (no hooks required).
import { PLUGIN_VERSION, BUILD_ID, RELEASES } from '../../shared/release.mjs';
import { renderStatusMark } from './status-mark.mjs';
import { msg } from '../../i18n/core.mjs';
import { getUiLocale, t } from '../../i18n/ui.mjs';

// Only the link and shell-quoted absolute entry paths produced by cliCommand().
export function trustedCliCommand(value) {
  if (typeof value !== 'string' || /[\0\r\n]/.test(value)) return '';
  if (value === '~/.local/bin/tensa' || /^\/[a-zA-Z0-9_./-]+\/bin\/tensa\.mjs$/.test(value)) return value;
  if (value.startsWith("'/") && value.endsWith("/bin/tensa.mjs'") &&
      !value.slice(1, -1).replaceAll("'\\''", '').includes("'")) return value;
  return '';
}

const CHANGELOG_URL = 'https://github.com/luo-xiaohui/tensa/blob/main/CHANGELOG.md';

const KIND_LABELS = Object.freeze({
  feat: msg`新增`,
  improve: msg`优化`,
  fix: msg`修复`,
  refactor: msg`重构`
});
const outsidePress = new WeakMap();

const val = (v) => (v == null || v === '' ? null : String(v));
const short = (v) => (val(v) ? val(v).slice(0, 8) : null);
const fmtVer = (v) => {
  const s = val(v);
  if (!s) return t('未知');
  return /^v/i.test(s) ? s : `v${s}`;
};
const fmt = (version, build) => `${fmtVer(version)}${build ? ` (${short(build)})` : ''}`;

function safeHttpsUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' || u.username || u.password) return '';
    return u.href;
  } catch {
    return '';
  }
}

function compare(status) {
  const uiVer = val(PLUGIN_VERSION), uiBuild = val(BUILD_ID);
  const bgVer = val(status?.version), bgBuild = val(status?.buildId);
  const diff = (!!uiVer && !!bgVer && uiVer !== bgVer) || (!!uiBuild && !!bgBuild && uiBuild !== bgBuild);
  // Missing data is reported as unknown — never implied as "in sync".
  const unknown = diff || status === null ? null : !bgVer ? t('后台版本未知') : uiBuild && !bgBuild ? t('后台构建未知') : null;
  return { uiVer, uiBuild, bgVer, bgBuild, diff, unknown };
}

function chevron(h, className = 'asub-release-chev') {
  return h('svg', { className, viewBox: '0 0 12 12', width: 10, height: 10, 'aria-hidden': 'true', focusable: 'false' },
    h('path', { d: 'M4.5 2.5 8 6l-3.5 3.5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' }));
}

function closeIcon(h) {
  return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': 'true', focusable: 'false' },
    h('path', { d: 'M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }));
}

function supportsClosedBy() {
  return typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype;
}

function isOutsideDialog(e, dialog) {
  if (!dialog || typeof dialog.getBoundingClientRect !== 'function') return false;
  const r = dialog.getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
}

function openReleaseDialog(trigger) {
  const dialog = trigger?.closest?.('.asub-release')?.querySelector?.('dialog.asub-release-dialog');
  if (!dialog || dialog.open) return;
  dialog.returnValue = '';
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute?.('open', '');
  const body = dialog.querySelector?.('.asub-release-body');
  if (body) body.scrollTop = 0;
}

function closeReleaseDialog(el) {
  const dialog = el?.closest?.('dialog.asub-release-dialog');
  if (!dialog) return;
  if (typeof dialog.close === 'function') dialog.close();
  else dialog.removeAttribute?.('open');
}

function handleDialogPointerDown(e) {
  if (supportsClosedBy() || e.button !== 0) return;
  const dialog = e.currentTarget;
  outsidePress.set(dialog, isOutsideDialog(e, dialog));
}

function handleDialogPointerUp(e) {
  if (supportsClosedBy()) return;
  const dialog = e.currentTarget;
  const startedOutside = outsidePress.get(dialog) === true;
  outsidePress.delete(dialog);
  if (startedOutside && isOutsideDialog(e, dialog)) closeReleaseDialog(dialog);
}

function handleDialogClose(e) {
  const dialog = e.currentTarget;
  outsidePress.delete(dialog);
  if (dialog && 'returnValue' in dialog) dialog.returnValue = '';
}

function renderReleaseEntry(h, entry, idx) {
  if (typeof entry === 'string') {
    const text = entry.trim();
    if (!text) return null;
    return h('li', { key: idx, className: 'asub-release-entry' },
      h('span', { className: 'asub-release-tag', 'data-kind': 'other' }, t('更新')),
      h('span', { className: 'asub-release-entry-text' }, text));
  }
  const text = val(entry?.text);
  if (!text) return null;
  const rawKind = val(entry?.type);
  const kind = rawKind && Object.hasOwn(KIND_LABELS, rawKind) ? rawKind : 'other';
  return h('li', { key: idx, className: 'asub-release-entry' },
    h('span', { className: 'asub-release-tag', 'data-kind': kind }, KIND_LABELS[kind] ? t.render(KIND_LABELS[kind]) : t('更新')),
    h('span', { className: 'asub-release-entry-text' }, text));
}

function renderReleaseItem(h, row, currentVer, useEn = false) {
  const localized = useEn && row?.en && typeof row.en === 'object' ? row.en : null;
  const rawItems = localized && Array.isArray(localized.items) ? localized.items : row?.items;
  const summaryText = localized && typeof localized.summary === 'string' ? localized.summary : row?.summary;
  const items = Array.isArray(rawItems) ? rawItems.map((entry, idx) => renderReleaseEntry(h, entry, idx)).filter(Boolean) : [];
  const isCurrent = !!currentVer && row.version === currentVer && row.channel !== 'beta';
  const isBeta = row?.channel === 'beta';
  return h('li', { key: `${row.channel || 'stable'}:${row.version}`, className: 'asub-release-item', 'data-current': isCurrent ? 'true' : undefined, 'data-channel': isBeta ? 'beta' : 'stable' },
    h('div', { className: 'asub-release-item-head' },
      h('div', { className: 'asub-release-item-ver' },
        h('span', { className: 'asub-release-ver asub-release-mono' }, fmtVer(row.version)),
        !isBeta && h('span', { className: 'asub-release-stable' }, t('正式版')),
        isBeta && h('span', { className: 'asub-release-beta' }, 'Beta'),
        isCurrent && h('span', { className: 'asub-release-current' }, t('当前'))),
      row.date && h('time', { className: 'asub-release-date asub-release-mono', dateTime: row.date }, row.date)),
    items.length > 0
      ? h('ul', { className: 'asub-release-entries' }, items)
      : summaryText && h('p', { className: 'asub-release-text' }, summaryText));
}

export function renderReleaseInfo(h, status, releases = RELEASES, options = {}) {
  const c = compare(status);
  const list = Array.isArray(releases) ? releases : [];
  const opts = options && typeof options === 'object' ? options : {};
  const updateInfo = opts.updateInfo && typeof opts.updateInfo === 'object' ? opts.updateInfo : null;
  const onCheckUpdate = typeof opts.onCheckUpdate === 'function' ? opts.onCheckUpdate : null;
  const onCopyUpgrade = typeof opts.onCopyUpgrade === 'function' ? opts.onCopyUpgrade : null;
  const onDismissUpdate = typeof opts.onDismissUpdate === 'function' ? opts.onDismissUpdate : null;
  const mismatchNote = c.diff
    ? t`版本不一致 · 界面 ${fmt(c.uiVer, c.uiBuild)} · 后台 ${fmt(c.bgVer, c.bgBuild)}`
    : null;

  const latestVer = val(updateInfo?.latest?.version);
  const dismissedVer = val(updateInfo?.dismissedVersion);
  const showUpdateBar = Boolean(updateInfo?.hasUpdate && latestVer && latestVer !== dismissedVer);
  const isBusy = Boolean(updateInfo && (Number(updateInfo.activeRuns || 0) > 0 || updateInfo.upgradeReady === false));
  const releaseLink = safeHttpsUrl(updateInfo?.latest?.releaseUrl);
  const currentVer = val(updateInfo?.currentVersion) || c.uiVer || t('未知');
  const network = updateInfo?.offline ? updateInfo.network : null;
  const summaryText = typeof network?.summary === 'string' ? network.summary.trim() : '';
  const hint = typeof network?.hint === 'string' ? network.hint.trim() : '';
  const checkNote = !showUpdateBar && updateInfo?.manualChecked
    ? (updateInfo.offline
      ? summaryText || t('暂无法连接更新源')
      : (updateInfo.throttled ? t('刚刚已检查') : t('已是最新版本')))
    : null;

  const summary = h('div', { className: 'asub-release-summary' },
    h('span', { className: 'asub-release-name' }, 'Tensa'),
    h('span', { className: 'asub-release-mono' }, fmtVer(c.uiVer)),
    c.uiBuild && h('span', { className: 'asub-release-muted asub-release-build', title: c.uiBuild },
      ...t.nodes`构建 ${h('span', { key: 'build', className: 'asub-release-mono' }, short(c.uiBuild))}`),
    c.unknown && h('span', { className: 'asub-release-muted' }, c.unknown),
    checkNote && h('span', { className: 'asub-release-muted', role: 'status', title: hint || undefined, 'data-testid': 'agysub-release-check-note' }, checkNote),
    h('div', { className: 'asub-release-actions' },
      onCheckUpdate && h('button', {
        type: 'button',
        className: 'asub-release-check',
        'data-testid': 'agysub-release-check-update',
        disabled: Boolean(updateInfo?.checking),
        onClick: () => onCheckUpdate()
      }, updateInfo?.checking ? t('检查中…') : t('检查更新')),
      h('button', {
        type: 'button',
        className: 'asub-release-toggle',
        'aria-haspopup': 'dialog',
        'data-testid': 'agysub-release-open',
        onClick: (e) => openReleaseDialog(e.currentTarget)
      }, t('更新记录'), chevron(h))),
    mismatchNote && h('span', { className: 'asub-release-note asub-release-warn', role: 'status' }, mismatchNote));

  const cli = trustedCliCommand(status?.cliCommand);
  const upgradeCmd = latestVer && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(latestVer)
    ? `${cli} upgrade --version ${latestVer}`
    : `${cli} upgrade`;

  const updateBanner = showUpdateBar
    ? h('div', {
        className: 'asub-release-update',
        role: 'status',
        'data-testid': 'agysub-release-update-bar'
      },
        h('div', { className: 'asub-release-update-row' },
          h('span', { className: 'asub-release-update-ver asub-release-mono' }, t`当前 ${fmtVer(currentVer)} → 最新 ${fmtVer(latestVer)}`),
          h('div', { className: 'asub-release-update-actions' },
            releaseLink && h('a', {
              href: releaseLink,
              target: '_blank',
              rel: 'noopener noreferrer',
              className: 'asub-release-update-link',
              'data-testid': 'agysub-update-release-link'
            }, t('发布说明')),
            !cli && h('span', null, t('按 ⌘ 空格，搜索 Tensa 打开')),
            cli && onCopyUpgrade && h('button', {
              type: 'button',
              className: 'asub-release-update-btn',
              'data-testid': 'agysub-update-copy-cmd',
              onClick: () => onCopyUpgrade(upgradeCmd)
            }, updateInfo?.copiedUpgrade ? t('已复制') : t('复制升级命令')),
            onDismissUpdate && h('button', {
              type: 'button',
              className: 'asub-release-update-dismiss',
              'data-testid': 'agysub-update-dismiss',
              onClick: () => onDismissUpdate(latestVer)
            }, t('隐藏此版本')))),
        cli && isBusy && h('div', {
          className: 'asub-release-update-busy asub-release-warn',
          'data-testid': 'agysub-update-busy-note'
        },
          renderStatusMark(h, 'warn', { decorative: true }),
          h('span', null, ...t.nodes`当前有任务运行中，请待结束后再执行 ${h('code', { key: 'cmd', className: 'asub-release-mono' }, upgradeCmd)}`)))
    : null;

  const isEn = getUiLocale().language === 'en';
  const hasLocalized = isEn && list.some((r) => Boolean(r?.en));
  const visibleList = hasLocalized ? list.filter((r) => Boolean(r?.en)) : list;
  const omittedOlder = hasLocalized && visibleList.length < list.length;
  const stableList = visibleList.filter((r) => r?.channel !== 'beta');
  const betaList = visibleList.filter((r) => r?.channel === 'beta');
  const betaRange = betaList.length > 1
    ? `${betaList[0].version} → ${betaList[betaList.length - 1].version}`
    : (betaList[0]?.version || '');

  const archiveNote = omittedOlder
    ? h('p', { className: 'asub-release-archive asub-release-muted', 'data-testid': 'agysub-release-archive-note' },
        ...t.nodes`更早版本的更新记录请见 GitHub 上的 ${h('a', {
          key: 'changelog',
          href: CHANGELOG_URL,
          target: '_blank',
          rel: 'noopener noreferrer',
          className: 'asub-release-archive-link'
        }, 'CHANGELOG.md')}。`)
    : null;

  let body;
  if (!visibleList.length) {
    body = h('p', { className: 'asub-release-empty asub-release-muted' }, t('暂无更新记录'));
  } else if (stableList.length > 0 && betaList.length > 0) {
    body = h('div', { className: 'asub-release-groups' },
      h('ol', { className: 'asub-release-list asub-release-stable-list', 'data-testid': 'agysub-release-stable-list' },
        stableList.map((r) => renderReleaseItem(h, r, c.uiVer, hasLocalized))),
      h('details', { className: 'asub-disclosure asub-release-beta-group', 'data-testid': 'agysub-release-beta-group' },
        h('summary', { className: 'asub-disclosure-summary asub-release-group-head' },
          chevron(h, 'asub-disclosure-chev'),
          h('span', { className: 'asub-release-group-title' }, t`历史 Beta 版本（${betaRange} · 共 ${betaList.length} 版）`)),
        h('ol', { className: 'asub-release-list asub-release-beta-list' },
          betaList.map((r) => renderReleaseItem(h, r, c.uiVer, hasLocalized)))),
      archiveNote);
  } else if (archiveNote) {
    body = h('div', { className: 'asub-release-groups' },
      h('ol', { className: 'asub-release-list' }, visibleList.map((r) => renderReleaseItem(h, r, c.uiVer, hasLocalized))),
      archiveNote);
  } else {
    body = h('ol', { className: 'asub-release-list' }, visibleList.map((r) => renderReleaseItem(h, r, c.uiVer, hasLocalized)));
  }

  const dialog = h('dialog', {
    className: 'asub-release-dialog',
    closedby: 'any',
    'aria-label': t('更新记录'),
    'data-testid': 'agysub-release-dialog',
    onPointerDown: handleDialogPointerDown,
    onPointerUp: handleDialogPointerUp,
    onClose: handleDialogClose
  },
    h('header', { className: 'asub-release-head' },
      h('div', { className: 'asub-release-head-row' },
        h('div', { className: 'asub-release-head-title' },
          h('h2', { className: 'asub-release-title' }, t('更新记录')),
          h('span', { className: 'asub-release-meta asub-release-mono', title: c.uiBuild || undefined },
            `${fmtVer(c.uiVer)}${c.uiBuild ? ` · ${short(c.uiBuild)}` : ''}`)),
        h('button', {
          type: 'button',
          className: 'asub-release-close',
          'aria-label': t('关闭更新记录'),
          'data-testid': 'agysub-release-close',
          autoFocus: true,
          onClick: (e) => closeReleaseDialog(e.currentTarget)
        }, closeIcon(h))),
      mismatchNote && h('p', { className: 'asub-release-dialog-warn asub-release-warn', role: 'status' }, renderStatusMark(h, 'warn', { decorative: true }), h('span', null, mismatchNote))),
    h('div', { className: 'asub-release-body' }, body),
    h('footer', { className: 'asub-release-foot' },
      h('span', { className: 'asub-release-count asub-release-muted' }, visibleList.length ? t`共 ${visibleList.length} 个版本` : t('暂无记录')),
      h('form', { method: 'dialog', className: 'asub-release-foot-form' },
        h('button', {
          type: 'submit',
          className: 'asub-release-done',
          'data-testid': 'agysub-release-done',
          onClick: (e) => {
            // Fallback when native <form method="dialog"> submit does not close in non-browser/old engines.
            const dlg = e.currentTarget?.closest?.('dialog.asub-release-dialog');
            if (dlg && typeof dlg.close !== 'function') {
              e.preventDefault();
              closeReleaseDialog(e.currentTarget);
            }
          }
        }, t('关闭')))));

  return updateBanner
    ? h('div', { className: 'asub-release' }, summary, dialog, updateBanner)
    : h('div', { className: 'asub-release' }, summary, dialog);
}

export const RELEASE_STYLES = `
.asub-release{font-size:12px;line-height:1.55;min-width:0;color:var(--foreground)}
.asub-release-summary{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;min-height:26px;padding-block:2px;min-width:0}
.asub-release-name{font-size:13px;font-weight:600}
.asub-release-build{white-space:nowrap}
.asub-release-muted{color:var(--muted-foreground)}
.asub-release-mono{font-family:var(--asub-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-variant-numeric:tabular-nums}
.asub-release-actions{margin-left:auto;display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap}
.asub-release-check{appearance:none;display:inline-flex;align-items:center;gap:3px;height:24px;padding:0 7px;border:0;border-radius:6px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:12px;font-weight:500;line-height:1;white-space:nowrap;cursor:pointer;box-sizing:border-box;transition:background-color var(--asub-fast,120ms) var(--asub-ease,ease),color var(--asub-fast,120ms) var(--asub-ease,ease)}
.asub-release-check:hover:not(:disabled){background:var(--asub-hover,color-mix(in srgb,var(--foreground) 5%,transparent));color:var(--foreground)}
.asub-release-check:disabled{opacity:.55;cursor:default}
.asub-release-check:focus-visible{outline:none;box-shadow:var(--asub-ring,0 0 0 2px color-mix(in srgb,var(--foreground) 18%,transparent))}
.asub-release-toggle{appearance:none;display:inline-flex;align-items:center;gap:3px;height:24px;padding:0 7px;border:0;border-radius:6px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:12px;font-weight:500;line-height:1;white-space:nowrap;cursor:pointer;box-sizing:border-box;transition:background-color var(--asub-fast,120ms) var(--asub-ease,ease),color var(--asub-fast,120ms) var(--asub-ease,ease)}
.asub-release-update{margin-top:6px;padding:8px 10px;border-radius:10px;border:1px solid var(--asub-hairline,var(--border));background:transparent;display:flex;flex-direction:column;gap:5px;min-width:0}
.asub-release-update-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-start;gap:8px 12px;min-width:0}
.asub-release-update-ver{font-size:12px;font-weight:600;color:var(--foreground)}
.asub-release-update-actions{display:inline-flex;flex-wrap:wrap;align-items:center;gap:6px}
.asub-release-update-link,.asub-release-update-btn,.asub-release-update-dismiss{appearance:none;display:inline-flex;align-items:center;height:26px;padding:0 8px;border-radius:6px;font:inherit;font-size:12px;font-weight:500;line-height:1;white-space:nowrap;text-decoration:none;cursor:pointer;box-sizing:border-box;transition:background-color var(--asub-fast,120ms) var(--asub-ease,ease),color var(--asub-fast,120ms) var(--asub-ease,ease),border-color var(--asub-fast,120ms) var(--asub-ease,ease)}
.asub-release-update-link:focus-visible,.asub-release-update-btn:focus-visible,.asub-release-update-dismiss:focus-visible{outline:none;box-shadow:var(--asub-ring,0 0 0 2px color-mix(in srgb,var(--foreground) 18%,transparent))}
.asub-release-update-link{color:var(--primary,var(--foreground));background:transparent;border:0}
.asub-release-update-link:hover{background:var(--asub-hover,color-mix(in srgb,var(--foreground) 5%,transparent))}
.asub-release-update-btn{border:1px solid var(--asub-hairline,var(--border));background:transparent;color:var(--foreground)}
.asub-release-update-btn:hover{background:var(--asub-hover,color-mix(in srgb,var(--foreground) 5%,transparent));border-color:var(--asub-border-strong,color-mix(in srgb,var(--foreground) 22%,var(--border)))}
.asub-release-update-dismiss{border:0;background:transparent;color:var(--muted-foreground)}
.asub-release-update-dismiss:hover{background:var(--asub-hover,color-mix(in srgb,var(--foreground) 5%,transparent));color:var(--foreground)}
.asub-release-update-busy{display:flex;align-items:center;gap:6px;font-size:12px;line-height:1.45;color:var(--muted-foreground);overflow-wrap:anywhere}
.asub-release-toggle:hover{background:var(--asub-hover,color-mix(in srgb,var(--foreground) 5%,transparent));color:var(--foreground)}
.asub-release-toggle:active{background:var(--asub-press,color-mix(in srgb,var(--foreground) 8%,transparent))}
.asub-release-toggle:focus-visible{outline:none;box-shadow:var(--asub-ring,0 0 0 2px color-mix(in srgb,var(--foreground) 18%,transparent))}
.asub-release-chev{flex:none;opacity:.8;transition:transform var(--asub-fast,120ms) var(--asub-ease,ease)}
.asub-release-toggle:hover .asub-release-chev{transform:translateX(1px);opacity:1}
.asub-release-note{flex-basis:100%;min-width:0;overflow-wrap:anywhere}
.asub-release-warn{color:var(--muted-foreground);font-weight:500}
.asub-release-dialog{margin:auto;padding:0;width:min(92vw,560px);max-width:calc(100vw - 24px);max-height:min(82vh,680px);border:1px solid var(--asub-hairline,var(--border));border-radius:14px;background:var(--card,var(--background));color:var(--foreground);box-shadow:var(--asub-float-outline,0 0 0 .5px transparent),var(--asub-shadow-lg,0 2px 6px rgb(0 0 0/.06),0 20px 44px -14px rgb(0 0 0/.28));overflow:hidden;box-sizing:border-box;font-size:13px;line-height:1.55}
.asub-release-dialog[open]{display:flex;flex-direction:column;animation:asub-release-in var(--asub-med,160ms) var(--asub-ease,cubic-bezier(.2,.8,.2,1))}
.asub-release-dialog:modal{overscroll-behavior:contain}
.asub-release-dialog::backdrop{background:var(--asub-scrim,rgb(0 0 0/.32));overflow:hidden;overscroll-behavior:contain}
@keyframes asub-release-in{from{opacity:0;transform:translateY(6px) scale(.985)}to{opacity:1;transform:none}}
.asub-release-head{flex:none;padding:15px 16px 13px 20px;border-bottom:1px solid var(--asub-hairline-soft,var(--border));background:var(--card,var(--background))}
.asub-release-head-row{display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0}
.asub-release-head-title{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px;min-width:0}
.asub-release-title{margin:0;font-size:15px;font-weight:600;line-height:1.3;letter-spacing:-.01em;color:var(--foreground)}
.asub-release-meta{display:inline-flex;align-items:center;height:20px;padding:0;border-radius:0;font-size:11px;line-height:1;color:var(--muted-foreground);background:transparent;border:0}
.asub-release-close{appearance:none;flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--muted-foreground);cursor:pointer;box-sizing:border-box;transition:background-color var(--asub-fast,120ms) var(--asub-ease,ease),color var(--asub-fast,120ms) var(--asub-ease,ease)}
.asub-release-close:hover{background:var(--asub-hover,color-mix(in srgb,var(--foreground) 5%,transparent));color:var(--foreground)}
.asub-release-close:focus-visible{outline:none;box-shadow:var(--asub-ring,0 0 0 2px color-mix(in srgb,var(--foreground) 18%,transparent))}
.asub-release-dialog-warn{display:flex;align-items:flex-start;gap:6px;margin:10px 0 0;padding:8px 10px;border-radius:10px;font-size:12px;line-height:1.45;background:transparent;border:1px solid var(--asub-hairline,var(--border));color:var(--foreground);overflow-wrap:anywhere}
.asub-release-body{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:16px 20px 20px}
:root:not(.overlay-scrollbars) .asub-release-body{scrollbar-width:thin}
.asub-release-groups{display:grid;gap:16px}
.asub-release-group-head{display:flex;align-items:center;gap:6px;list-style:none;cursor:pointer;padding:8px 10px;border-radius:8px;border:1px solid var(--asub-hairline-soft,var(--border));background:color-mix(in srgb,var(--foreground) 3%,transparent);color:var(--muted-foreground);font-size:12px;font-weight:500;user-select:none;transition:background-color var(--asub-fast,120ms) var(--asub-ease,ease),color var(--asub-fast,120ms) var(--asub-ease,ease)}
.asub-release-group-head::-webkit-details-marker{display:none}
.asub-release-group-head:hover{background:var(--asub-hover,color-mix(in srgb,var(--foreground) 5%,transparent));color:var(--foreground)}
.asub-release-group-head:focus-visible{outline:none;box-shadow:var(--asub-ring,0 0 0 2px color-mix(in srgb,var(--foreground) 18%,transparent))}
.asub-release-beta-group[open]>.asub-release-group-head .asub-disclosure-chev{transform:rotate(90deg)}
.asub-release-beta-list{margin-top:14px;padding-top:4px}
.asub-release-list{list-style:none;margin:0;padding:0;display:grid;gap:18px}
.asub-release-beta-list{margin-top:16px}
.asub-release-item{min-width:0;overflow-wrap:anywhere}
.asub-release-item+.asub-release-item{padding-top:18px;border-top:1px solid var(--asub-hairline-soft,var(--border))}
.asub-release-item-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:2px 10px;min-width:0}
.asub-release-item-ver{display:inline-flex;align-items:center;gap:7px;min-width:0;white-space:nowrap}
.asub-release-ver{font-size:14px;font-weight:600;line-height:1.3;color:var(--foreground)}
.asub-release-stable{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:9999px;font-size:11px;font-weight:500;line-height:1;color:color-mix(in srgb,var(--success,#16a34a) 84%,var(--foreground));background:color-mix(in srgb,var(--success,#16a34a) 10%,transparent);border:1px solid color-mix(in srgb,var(--success,#16a34a) 22%,transparent)}
.asub-release-current{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:9999px;font-size:11px;font-weight:500;line-height:1;color:var(--primary,var(--foreground));background:color-mix(in srgb,var(--primary,var(--foreground)) 10%,transparent);border:1px solid color-mix(in srgb,var(--primary,var(--foreground)) 22%,transparent)}
.asub-release-beta{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:9999px;font-size:11px;font-weight:500;line-height:1;color:var(--muted-foreground);background:color-mix(in srgb,var(--foreground) 6%,transparent);border:1px solid var(--asub-hairline-soft,var(--border))}
.asub-release-date{font-size:12px;color:var(--muted-foreground);white-space:nowrap;flex:none}
.asub-release-text{margin:8px 0 0;font-size:13px;line-height:1.58;color:var(--foreground);opacity:.9}
.asub-release-entries{list-style:none;margin:10px 0 0;padding:0;display:grid;gap:7px}
.asub-release-entry{display:grid;grid-template-columns:auto minmax(0,1fr);gap:8px;align-items:baseline;min-width:0}
.asub-release-tag{display:inline-flex;align-items:center;justify-content:center;height:18px;padding:0 6px;border-radius:5px;font-size:11px;font-weight:500;line-height:1;white-space:nowrap;color:var(--muted-foreground);background:color-mix(in srgb,var(--foreground) 6%,transparent);border:1px solid var(--asub-hairline-soft,var(--border));box-sizing:border-box}
.asub-release-tag[data-kind="feat"]{color:color-mix(in srgb,var(--primary,var(--foreground)) 88%,var(--foreground));background:color-mix(in srgb,var(--primary,var(--foreground)) 10%,transparent);border-color:color-mix(in srgb,var(--primary,var(--foreground)) 22%,transparent)}
.asub-release-tag[data-kind="improve"]{color:color-mix(in srgb,var(--success,#16a34a) 84%,var(--foreground));background:color-mix(in srgb,var(--success,#16a34a) 10%,transparent);border-color:color-mix(in srgb,var(--success,#16a34a) 22%,transparent)}
.asub-release-tag[data-kind="fix"]{color:var(--asub-ctx-warn,#9a5b00);background:color-mix(in srgb,var(--asub-ctx-warn,#9a5b00) 11%,transparent);border-color:color-mix(in srgb,var(--asub-ctx-warn,#9a5b00) 24%,transparent)}
.asub-release-entry-text{font-size:13px;line-height:1.58;color:var(--foreground);min-width:0;overflow-wrap:anywhere}
.asub-release-archive{margin:0;padding-top:14px;border-top:1px solid var(--asub-hairline-soft,var(--border));font-size:12px;line-height:1.55}
.asub-release-archive-link{color:var(--foreground);text-decoration:underline;text-underline-offset:2px}
.asub-release-archive-link:hover{color:var(--primary,var(--foreground))}
.asub-release-empty{margin:0;padding:24px 0;text-align:center}
.asub-release-foot{flex:none;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 20px;border-top:1px solid var(--asub-hairline-soft,var(--border));background:var(--asub-surface-2,color-mix(in srgb,var(--foreground) 2.5%,var(--card,var(--background))))}
.asub-release-count{font-size:12px;font-variant-numeric:tabular-nums}
.asub-release-foot-form{margin:0}
.asub-release-done{appearance:none;display:inline-flex;align-items:center;justify-content:center;height:30px;padding:0 12px;border-radius:8px;border:1px solid var(--asub-hairline,var(--border));background:transparent;color:var(--foreground);font:inherit;font-size:13px;font-weight:500;line-height:1;cursor:pointer;box-sizing:border-box;box-shadow:none;transition:background-color var(--asub-fast,120ms) var(--asub-ease,ease),border-color var(--asub-fast,120ms) var(--asub-ease,ease)}
.asub-release-done:hover{background:var(--asub-hover,color-mix(in srgb,var(--foreground) 5%,transparent))}
.asub-release-done:focus-visible{outline:none;box-shadow:var(--asub-ring,0 0 0 2px color-mix(in srgb,var(--foreground) 18%,transparent))}
@media (max-width:560px){.asub-release-dialog{width:calc(100vw - 16px);max-height:88vh}.asub-release-head{padding:13px 14px 12px 16px}.asub-release-body{padding:14px 16px 18px}.asub-release-foot{padding:10px 16px}.asub-release-entry{display:block}.asub-release-tag{margin-right:7px;vertical-align:1px}}
@media (prefers-reduced-motion:reduce){.asub-release-toggle,.asub-release-chev,.asub-release-close,.asub-release-done,.asub-release-group-head{transition:none}.asub-release-dialog[open]{animation:none}}
`;
