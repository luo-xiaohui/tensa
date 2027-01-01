import { getUiLocale, t, useUiLocale } from '../../i18n/ui.mjs';

export const CHATGPT_DOWNLOAD_URL = 'https://chatgpt.com/download';
export const GEMINI_DOWNLOAD_URL = 'https://gemini.google/desktop/';
export const CLAUDE_INSTALL_CMD = 'curl -fsSL https://claude.ai/install.sh | bash';
export const FOCUS_RECHECK_MIN_MS = 5000;

export const ONBOARDING_STYLES = `
/* === Home Onboarding Checklist === */
.asub-onboard{display:flex;flex-direction:column;width:100%;min-width:0;margin:0 0 18px;box-sizing:border-box;color:var(--foreground)}
.asub-onboard-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:0 0 10px;border-bottom:1px solid var(--asub-hairline)}
.asub-onboard-title-main{margin:0;font-size:14px;line-height:20px;font-weight:600;letter-spacing:-.01em;color:var(--foreground)}
.asub-onboard-dismiss{appearance:none;border:0;background:transparent;padding:2px 4px;margin:0;border-radius:6px;font:inherit;font-size:12px;line-height:18px;color:var(--muted-foreground);cursor:pointer;transition:color var(--asub-fast) var(--asub-ease),background-color var(--asub-fast) var(--asub-ease)}
.asub-onboard-dismiss:hover{color:var(--foreground);background:var(--asub-hover)}
.asub-onboard-dismiss:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-onboard-list{display:flex;flex-direction:column;list-style:none;margin:0;padding:0}
.asub-onboard-row{display:flex;align-items:center;gap:10px;padding:11px 0;border-bottom:1px solid var(--asub-hairline-soft);min-width:0;box-sizing:border-box}
.asub-onboard-row:last-child{border-bottom:1px solid var(--asub-hairline)}
.asub-onboard-mark{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;flex:none;align-self:flex-start;margin-top:3px;color:var(--muted-foreground)}
.asub-onboard-mark[data-kind="warn"]{color:var(--asub-ctx-warn,#d97706)}
.asub-onboard-mark[data-kind="spin"]{color:var(--muted-foreground)}
.asub-onboard-copy{display:flex;flex-direction:column;gap:2px;flex:1 1 0;min-width:0}
.asub-onboard-row-title{font-size:14px;line-height:20px;font-weight:500;color:var(--foreground);overflow-wrap:anywhere}
.asub-onboard-row-sub{font-size:12px;line-height:18px;color:var(--muted-foreground);overflow-wrap:anywhere}
.asub-onboard-inline-link{appearance:none;border:0;background:transparent;padding:0;margin:0 0 0 6px;font:inherit;font-size:12px;line-height:18px;color:var(--muted-foreground);text-decoration:underline;text-underline-offset:2px;text-decoration-color:color-mix(in srgb,var(--muted-foreground) 45%,transparent);cursor:pointer;transition:color var(--asub-fast) var(--asub-ease)}
.asub-onboard-inline-link:hover{color:var(--foreground)}
.asub-onboard-inline-link:focus-visible{outline:none;box-shadow:var(--asub-ring);border-radius:3px}
.asub-onboard-act{display:inline-flex;align-items:center;flex:none;margin-left:auto}
.asub-onboard-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;height:28px;padding:0 11px;border-radius:7px;border:1px solid var(--asub-hairline);background:var(--card,var(--background));color:var(--foreground);font:inherit;font-size:12px;font-weight:500;line-height:1;text-decoration:none;white-space:nowrap;cursor:pointer;box-sizing:border-box;transition:background-color var(--asub-fast) var(--asub-ease),border-color var(--asub-fast) var(--asub-ease),opacity var(--asub-fast) var(--asub-ease)}
.asub-onboard-btn:hover:not(:disabled){background:var(--asub-hover);border-color:var(--asub-border-strong)}
.asub-onboard-btn:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-onboard-btn:disabled{opacity:.5;cursor:not-allowed}
.asub-onboard-btn-primary{background:var(--foreground);color:var(--background);border-color:transparent}
.asub-onboard-btn-primary:hover:not(:disabled){background:var(--foreground);border-color:transparent;opacity:.86}
.asub-onboard-note{margin:6px 0 0;font-size:12px;line-height:18px;color:var(--muted-foreground);overflow-wrap:anywhere}
.asub-onboard-note[data-tone="err"]{color:var(--asub-ctx-danger,#dc2626)}
@container asub-home (max-width: 380px){
  .asub-onboard-row{flex-wrap:wrap;row-gap:8px;align-items:flex-start}
  .asub-onboard-act{margin-left:24px}
}
@media (max-width: 380px){
  .asub-onboard-row{flex-wrap:wrap;row-gap:8px;align-items:flex-start}
  .asub-onboard-act{margin-left:24px}
}
`;

const BACKEND_NAMES = {
  codex: 'Codex',
  claude: 'Claude Code',
  'gemini-desktop': 'Gemini',
  agy: 'Antigravity'
};

function backendLabel(backend) {
  return BACKEND_NAMES[backend] || String(backend || '');
}

function joinNames(names) {
  const sep = getUiLocale().language === 'en' ? ', ' : '、';
  return names.join(sep);
}

export function accessHelp() {
  return t('请打开系统设置 → 隐私与安全性 → 辅助功能，添加并打开 node，再回到这里重新检查。');
}

function failureHint(failure) {
  if (!failure) return '';
  const name = backendLabel(failure.backend);
  switch (failure.status) {
    case 'auth_required': return t`${name} 要求登录。登录后重新检查。`;
    case 'input_required': return t`${name} 在等你回答。打开上次的试跑会话继续。`;
    case 'cancelled': return t`上次已取消 ${name} 的试跑。可以重新开始。`;
    case 'cancel_unconfirmed': return t`${name} 还没确认停止。请先查看上次的试跑会话。`;
    case 'paused_quota': return t`${name} 额度不足。请等额度恢复或换一个代理。`;
    case 'interrupted': return t`${name} 的试跑中断了。请重新检查代理状态。`;
    default:
      if (/auth|login/.test(failure.errorCode)) return t`${name} 要求登录。登录后重新检查。`;
      if (/quota/.test(failure.errorCode)) return t`${name} 额度不足。请等额度恢复或换一个代理。`;
      if (/timeout|network/.test(failure.errorCode)) return t`${name} 连接超时。请检查网络后重试。`;
      return t`${name} 执行失败。请打开上次的试跑会话查看原因，或重新检查代理状态。`;
  }
}

function renderStatusMark(h, kind) {
  if (kind === 'check') {
    return h('span', { className: 'asub-onboard-mark', 'data-kind': 'check', 'aria-hidden': true },
      h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M3.5 8.5l3 3 6-6.5' })));
  }
  if (kind === 'warn') {
    return h('span', { className: 'asub-onboard-mark', 'data-kind': 'warn', 'aria-hidden': true },
      h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M8 3.6v5.2' }),
        h('circle', { cx: 8, cy: 12, r: 0.7, fill: 'currentColor', stroke: 'none' })));
  }
  if (kind === 'spin') {
    return h('span', { className: 'asub-onboard-mark', 'data-kind': 'spin', 'aria-hidden': true },
      h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', className: 'asub-spin' },
        h('path', { d: 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9' })));
  }
  return h('span', { className: 'asub-onboard-mark', 'data-kind': 'blank', 'aria-hidden': true });
}

export function createOnboardingChecklist({ UI }) {
  const { R, h } = UI;

  return function OnboardingChecklist({ store, forceShow = false, onDismiss, onTrialStarted, onVisibilityChange }) {
    useUiLocale(R);
    const [status, setStatus] = R.useState(null);
    const [dismissed, setDismissed] = R.useState(false);
    const [checking, setChecking] = R.useState(false);
    const [trialPending, setTrialPending] = R.useState(false);
    const [copiedKey, setCopiedKey] = R.useState('');
    const [localGeminiAsked, setLocalGeminiAsked] = R.useState(false);
    const [feedback, setFeedback] = R.useState(null);
    // null until the answer is in. It changes ~/.claude/settings.json, so it is only ever switched on here by a click.
    const [wake, setWake] = R.useState(null);
    const [wakePending, setWakePending] = R.useState(false);

    const lastCheckAtRef = R.useRef(0);
    const inFlightRef = R.useRef(false);
    const recheckAccess = R.useRef(false);
    const pendingCheck = R.useRef(false);
    const mountedRef = R.useRef(true);
    const copyTimerRef = R.useRef(null);

    R.useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      };
    }, []);

    R.useEffect(() => {
      if (forceShow) setDismissed(false);
    }, [forceShow]);

    const supported = Boolean(store && typeof store.request === 'function' && store.supportsMethod?.('onboarding.status') !== false);

    const fetchStatus = R.useCallback(async (force = false) => {
      if (!supported) return;
      if (inFlightRef.current) {
        if (force) pendingCheck.current = true;
        return;
      }
      inFlightRef.current = true;
      lastCheckAtRef.current = Date.now();
      if (force) setChecking(true);
      try {
        const res = await store.request('onboarding.status', { force: Boolean(force) });
        if (mountedRef.current && res && typeof res === 'object') {
          setStatus(res);
          if (store.state) store.state.onboardingFresh = res.fresh ?? res.visible;
          if (res.gemini?.asked) setLocalGeminiAsked(true);
        }
      } catch {
        if (mountedRef.current) setStatus(previous => previous ?? { visible: false, fresh: Boolean(store.state?.onboardingFresh) });
      } finally {
        inFlightRef.current = false;
        if (mountedRef.current) setChecking(false);
        if (mountedRef.current && pendingCheck.current) {
          pendingCheck.current = false;
          void fetchStatus(true);
        }
      }
    }, [store, supported]);

    R.useEffect(() => {
      void fetchStatus(forceShow);
    }, [fetchStatus, forceShow]);

    const shouldShow = Boolean(status && !dismissed && (status.visible || forceShow));

    R.useEffect(() => {
      // Reserve the old first-run hint for legacy installations, including after dismissal.
      onVisibilityChange?.(shouldShow || Boolean(status?.fresh ?? status?.visible) || (!status && supported));
    }, [shouldShow, status, supported, onVisibilityChange]);

    R.useEffect(() => {
      if (!shouldShow || !supported || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
      const onFocus = () => {
        const now = Date.now();
        if (!recheckAccess.current && now - lastCheckAtRef.current < FOCUS_RECHECK_MIN_MS) return;
        recheckAccess.current = false;
        void fetchStatus(true);
      };
      window.addEventListener('focus', onFocus);
      return () => window.removeEventListener('focus', onFocus);
    }, [shouldShow, supported, fetchStatus]);

    const asksWake = shouldShow && store?.supportsMethod?.('claude.wake.set') === true &&
      Array.isArray(status.hosts) && status.hosts.some(item => item.id === 'claude' || item.id === 'claude-desktop');

    R.useEffect(() => {
      if (!asksWake) return;
      store.request('claude.wake.status', {}, { timeoutMs: 25_000 })
        .then(res => { if (mountedRef.current && res?.ok) setWake({ enabled: res.enabled === true, here: false }); }, () => {});
    }, [asksWake, store]);

    async function handleEnableWake() {
      if (wakePending) return;
      setWakePending(true);
      setFeedback(null);
      let res = null;
      try { res = await store.request('claude.wake.set', { enabled: true }, { timeoutMs: 25_000 }); } catch {}
      if (!mountedRef.current) return;
      setWakePending(false);
      if (res?.ok && res.enabled) setWake({ enabled: true, here: true });
      else setFeedback({ tone: 'err', text: t`没改成功。在终端运行 tensa hook status --${'claude'} 看原因。` });
    }

    async function copyText(key, text) {
      if (!text) return;
      let ok = false;
      try {
        if (navigator?.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          ok = true;
        }
      } catch {
        ok = false;
      }
      if (!ok && typeof store?.request === 'function') {
        try {
          await store.request('clipboard.copy', { text });
          ok = true;
        } catch {
          ok = false;
        }
      }
      if (ok && mountedRef.current) {
        setCopiedKey(key);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          if (mountedRef.current) setCopiedKey('');
        }, 2000);
      }
    }

    async function handleDismiss() {
      setDismissed(true);
      onDismiss?.();
      if (status?.visible && typeof store?.request === 'function') {
        try {
          await store.request('onboarding.dismiss', {});
        } catch {
          // Non-fatal
        }
      }
    }

    async function handleRequestGeminiAccess() {
      setFeedback(null);
      setLocalGeminiAsked(true);
      recheckAccess.current = true;
      try {
        const res = await store.request('gemini.access.request', {});
        if (!mountedRef.current) return;
        if (res?.ok === false || res?.code === 'not-supported') setFeedback({ tone: 'err', text: accessHelp() });
      } catch (err) {
        if (mountedRef.current) setFeedback({ tone: 'err', text: err?.message || t('无法打开授权窗口。') });
      }
    }

    async function handleRevealGeminiTarget() {
      setFeedback(null);
      try {
        const res = await store.request('gemini.access.reveal', {});
        if (!mountedRef.current) return;
        if (res?.ok === false || res?.code === 'not-supported') setFeedback({ tone: 'err', text: accessHelp() });
      } catch (err) {
        if (mountedRef.current) setFeedback({ tone: 'err', text: err?.message || t('无法在访达中显示。') });
      }
    }

    async function handleStartTrial(retryBackend) {
      if (trialPending) return;
      setTrialPending(true);
      setFeedback(null);
      try {
        const res = await store.request('onboarding.trial', {
          uiLanguage: getUiLocale().language, ...(retryBackend && { retryBackend })
        });
        if (!mountedRef.current) return;
        if (res?.sessionId) {
          onTrialStarted?.(res);
        }
      } catch (err) {
        if (mountedRef.current) {
          setFeedback({ tone: 'err', text: err?.message || t('试跑启动失败，请稍后重试。') });
          void fetchStatus(true);
        }
      } finally {
        if (mountedRef.current) setTrialPending(false);
      }
    }

    if (!shouldShow) return null;

    const agents = Array.isArray(status.agents) ? status.agents : [];
    const hosts = Array.isArray(status.hosts) ? status.hosts : [];
    const gemini = status.gemini && typeof status.gemini === 'object' ? status.gemini : null;
    const readyAgents = agents.filter(a => a.state === 'ready');
    const signedOutAgents = agents.filter(a => a.state === 'signed-out');
    const restartHosts = hosts.filter(item => item.needsRestart);
    const geminiAsked = Boolean(gemini?.asked || localGeminiAsked);
    const isStateA = readyAgents.length >= 1 || Boolean(status.trial?.backend || status.trial?.retryBackend);

    const rows = [];

    if (isStateA) {
      // Row 1: Ready agents (+ optional signed-out note)
      const readyText = joinNames(readyAgents.map(a => backendLabel(a.backend)));
      const primarySignedOut = signedOutAgents[0] || null;
      let row1Sub = t`${readyText} 已就绪`;
      let row1Action = null;
      if (primarySignedOut) {
        const name = backendLabel(primarySignedOut.backend);
        if (primarySignedOut.source === 'chatgpt-app') {
          row1Sub = t`${readyText} 已就绪；${name} 未登录，请在 ChatGPT 里登录`;
        } else if (primarySignedOut.fix) {
          row1Sub = t`${readyText} 已就绪；${name} 未登录，在终端运行登录命令`;
          row1Action = h('button', {
            type: 'button',
            className: 'asub-onboard-btn',
            'data-testid': 'agysub-onboard-copy-login',
            onClick: () => { void copyText('login', primarySignedOut.fix); }
          }, copiedKey === 'login' ? t('已复制') : t('复制命令'));
        } else if (primarySignedOut.fixApp) {
          row1Sub = t`${readyText} 已就绪；${name} 未登录，请在 ${primarySignedOut.fixApp} 里登录`;
        } else {
          row1Sub = t`${readyText} 已就绪；${name} 未登录`;
        }
      }
      rows.push({
        key: 'agents-ready',
        mark: readyAgents.length ? 'check' : 'warn',
        title: readyAgents.length ? t('可以派活的代理') : 'Antigravity CLI',
        sub: readyAgents.length ? row1Sub : t('试跑时会检查登录状态'),
        action: row1Action
      });

      // Row 2: Hosts needing restart (only if >= 1)
      if (restartHosts.length > 0) {
        const hostText = joinNames(restartHosts.map(item => item.name));
        rows.push({
          key: 'hosts-restart',
          mark: 'warn',
          title: t`重开 ${hostText}`,
          sub: t('重开后，就能在对话里让它派活'),
          action: null
        });
      }

      // Row 3: Gemini authorization (only if Gemini is installed)
      if (gemini) {
        const trusted = gemini.trusted === true;
        rows.push({
          key: 'gemini-access',
          mark: trusted ? 'check' : 'warn',
          title: t('允许操作 Gemini'),
          sub: trusted
            ? (readyAgents.some(a => a.backend === 'gemini-desktop') ? t('已授权，可以派活给 Gemini') : t('已授权'))
            : h(R.Fragment, null,
                t('点“前往授权”，在列表里打开 node，它是 Tensa 的后台程序'),
                geminiAsked && h('button', {
                  type: 'button',
                  className: 'asub-onboard-inline-link',
                  'data-testid': 'agysub-onboard-gemini-reveal',
                  onClick: () => { void handleRevealGeminiTarget(); }
                }, t('列表里没有？在访达中显示'))
              ),
          action: trusted ? null : h('button', {
            type: 'button',
            className: 'asub-onboard-btn',
            'data-testid': 'agysub-onboard-gemini-request',
            onClick: () => { void handleRequestGeminiAccess(); }
          }, t('前往授权'))
        });
      }

      // Row 4: Waking Claude. Somebody who already had it on has nothing to decide.
      if (asksWake && wake && (!wake.enabled || wake.here)) {
        rows.push({
          key: 'claude-wake',
          mark: wakePending ? 'spin' : wake.enabled ? 'check' : 'blank',
          title: t('做完后自动叫醒 Claude'),
          sub: wake.enabled ? t('已打开，新开的对话生效。在设置里可以关掉。')
            : t('可选。Claude 派完任务可以先停下，做完后自动接着干。会在 ~/.claude/settings.json 里加两条钩子，关掉就去掉。'),
          action: wake.enabled ? null : h('button', {
            type: 'button',
            className: 'asub-onboard-btn',
            'data-testid': 'agysub-onboard-wake',
            disabled: wakePending,
            'aria-label': t('打开：做完后自动叫醒 Claude'),
            onClick: () => { void handleEnableWake(); }
          }, t('打开'))
        });
      }

      // Row 5: Trial run (only CTA with solid dark background)
      const trialBackend = status.trial?.backend;
      const hint = failureHint(status.trial?.failure);
      const retry = status.trial?.retryBackend;
      if (trialBackend || hint) {
        rows.push({
          key: 'trial',
          mark: trialPending ? 'spin' : hint ? 'warn' : 'blank',
          title: t('试跑一次'),
          sub: [hint, trialBackend && t`让 ${backendLabel(trialBackend)} 检查一个小示例，不碰你的文件`].filter(Boolean).join(' '),
          action: h('button', {
            type: 'button',
            className: 'asub-onboard-btn asub-onboard-btn-primary',
            'data-testid': 'agysub-onboard-trial',
            disabled: trialPending,
            onClick: () => { void (trialBackend || retry ? handleStartTrial(retry) : fetchStatus(true)); }
          }, trialPending ? t('启动中…') : trialBackend ? t('开始试跑') : retry ? t`重试 ${backendLabel(retry)}` : t('重新检查'))
        });
      }
    } else {
      // State B: 0 ready agents
      const connectedNames = hosts.map(item => item.name).filter(Boolean);
      const headSub = connectedNames.length > 0
        ? t`已接入 ${joinNames(connectedNames)}。再装下面任意一个，就能派活`
        : t('装下面任意一个，就能派活');

      rows.push({
        key: 'missing-agents',
        mark: checking ? 'spin' : 'warn',
        title: t('还缺一个能干活的代理'),
        sub: failureHint(status.trial?.failure) || headSub,
        action: h('button', {
          type: 'button',
          className: 'asub-onboard-btn',
          'data-testid': 'agysub-onboard-recheck',
          disabled: checking,
          onClick: () => { void fetchStatus(true); }
        }, checking ? t('检查中…') : t('重新检查'))
      });

      const codexAgent = agents.find(a => a.backend === 'codex');
      if (codexAgent?.errorCode === 'codex-signature-invalid') {
        rows.push({ key: 'install-codex', mark: 'warn', title: 'Codex', sub: t('签名检查失败，请更新或重装 ChatGPT。') });
      } else if (codexAgent?.state === 'signed-out' && codexAgent.source === 'chatgpt-app') {
        rows.push({
          key: 'install-codex',
          mark: 'warn',
          title: 'Codex',
          sub: t('已安装，请在 ChatGPT 里登录'),
          action: null
        });
      } else if (codexAgent?.state === 'signed-out' && codexAgent.fix) {
        rows.push({
          key: 'install-codex',
          mark: 'warn',
          title: 'Codex',
          sub: t('已安装但未登录，在终端运行登录命令'),
          action: h('button', {
            type: 'button',
            className: 'asub-onboard-btn',
            'data-testid': 'agysub-onboard-copy-codex',
            onClick: () => { void copyText('codex', codexAgent.fix); }
          }, copiedKey === 'codex' ? t('已复制') : t('复制命令'))
        });
      } else {
        rows.push({
          key: 'install-codex',
          mark: 'blank',
          title: 'Codex',
          sub: t('装 ChatGPT 桌面应用就行，不用命令行'),
          action: h('a', {
            className: 'asub-onboard-btn',
            href: CHATGPT_DOWNLOAD_URL,
            target: '_blank',
            rel: 'noopener noreferrer',
            'data-testid': 'agysub-onboard-download-codex'
          }, t('去下载'))
        });
      }

      const claudeAgent = agents.find(a => a.backend === 'claude');
      if (claudeAgent?.state === 'signed-out' && claudeAgent.fix) {
        rows.push({
          key: 'install-claude',
          mark: 'warn',
          title: 'Claude Code',
          sub: t('已安装但未登录，在终端运行登录命令'),
          action: h('button', {
            type: 'button',
            className: 'asub-onboard-btn',
            'data-testid': 'agysub-onboard-copy-claude',
            onClick: () => { void copyText('claude', claudeAgent.fix); }
          }, copiedKey === 'claude' ? t('已复制') : t('复制命令'))
        });
      } else {
        rows.push({
          key: 'install-claude',
          mark: 'blank',
          title: 'Claude Code',
          sub: t('在终端运行官方安装命令'),
          action: h('button', {
            type: 'button',
            className: 'asub-onboard-btn',
            'data-testid': 'agysub-onboard-copy-claude',
            onClick: () => { void copyText('claude', CLAUDE_INSTALL_CMD); }
          }, copiedKey === 'claude' ? t('已复制') : t('复制命令'))
        });
      }

      if (gemini?.trusted === true) {
        rows.push({ key: 'install-gemini', mark: 'warn', title: 'Gemini', sub: t('请在 Gemini 里登录，再重新检查。') });
      } else if (gemini) {
        rows.push({
          key: 'install-gemini',
          mark: 'warn',
          title: 'Gemini',
          sub: h(R.Fragment, null,
            t('点“前往授权”，在列表里打开 node，它是 Tensa 的后台程序'),
            geminiAsked && h('button', {
              type: 'button',
              className: 'asub-onboard-inline-link',
              'data-testid': 'agysub-onboard-gemini-reveal',
              onClick: () => { void handleRevealGeminiTarget(); }
            }, t('列表里没有？在访达中显示'))
          ),
          action: h('button', {
            type: 'button',
            className: 'asub-onboard-btn',
            'data-testid': 'agysub-onboard-gemini-request',
            onClick: () => { void handleRequestGeminiAccess(); }
          }, t('前往授权'))
        });
      } else {
        rows.push({
          key: 'install-gemini',
          mark: 'blank',
          title: 'Gemini',
          sub: t('装 Gemini 桌面应用，再允许 Tensa 操作它'),
          action: h('a', {
            className: 'asub-onboard-btn',
            href: GEMINI_DOWNLOAD_URL,
            target: '_blank',
            rel: 'noopener noreferrer',
            'data-testid': 'agysub-onboard-download-gemini'
          }, t('去下载'))
        });
      }
    }

    return h('section', {
      className: 'asub-onboard',
      'data-testid': 'agysub-onboarding',
      'data-state': isStateA ? 'ready' : 'empty',
      'aria-label': t('开始使用')
    },
      h('header', { className: 'asub-onboard-head' },
        h('h2', { className: 'asub-onboard-title-main' }, t('开始使用')),
        h('button', {
          type: 'button',
          className: 'asub-onboard-dismiss',
          'data-testid': 'agysub-onboard-dismiss',
          onClick: () => { void handleDismiss(); }
        }, t('收起'))
      ),
      h('ul', { className: 'asub-onboard-list' },
        ...rows.map(row => h('li', { key: row.key, className: 'asub-onboard-row', 'data-row': row.key },
          renderStatusMark(h, row.mark),
          h('div', { className: 'asub-onboard-copy' },
            h('span', { className: 'asub-onboard-row-title' }, row.title),
            row.sub && h('span', { className: 'asub-onboard-row-sub' }, row.sub)
          ),
          row.action && h('div', { className: 'asub-onboard-act' }, row.action)
        ))
      ),
      feedback && h('p', {
        className: 'asub-onboard-note',
        'data-tone': feedback.tone || undefined,
        role: feedback.tone === 'err' ? 'alert' : 'status'
      }, feedback.text)
    );
  };
}
