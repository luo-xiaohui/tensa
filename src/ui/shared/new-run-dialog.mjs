import { msg } from '../../i18n/core.mjs';
import { getUiLocale, t } from '../../i18n/ui.mjs';
import { coolsModel } from '../../shared/gemini-models.mjs';
import { HANDOFF_ERROR_CODES, supportsWorktreeDerivation, validateHandoffOperation } from '../../shared/handoff-contract.mjs';
import { effortOptionLabel } from '../../shared/model-catalog.mjs';
import { describeBackendTrafficLight, isActiveCooldown } from './attention-inbox.mjs';
import { translatedFailureHint, describeRecoverableError } from './diagnostics-model.mjs';
import { parseVerifyCommands } from './verify-commands.mjs';
import {
  BACKEND_LABELS,
  HOST_CHOICES,
  hostNote,
  PERMISSION_DESCRIPTIONS,
  PERMISSION_LABELS,
  WORKTREE_DESCRIPTION,
  backendChoices,
  backendProfile,
  canAllowWebSearch,
  effortOptionsForModel,
  initialBackend,
  initialBackendInfo,
  initialPermission,
  isPlainEscape,
  modelOptionLabel,
  modelOptionsForBackend,
  normalizeHostKind,
  readRememberedHostKind,
  recentCwdsFromSessions,
  trapTab,
  writeRememberedHostKind
} from '../web/dispatch-form.mjs';

// Format system notices only. Preserve prompts, model IDs and submission data.
function displayNotice(text) {
  return text?.replace(/(?<![\w./-])(gemini-desktop|claude|codex|agy)(?![\w./-])/g, key => BACKEND_LABELS[key]);
}

const CUSTOM_MODEL_SENTINEL = '__custom__';
function basenameOf(p) {
  const parts = String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || String(p || '');
}

/** Map runs.start and template RPC error codes to user-facing messages. */
export function formatRunStartError(err) {
  if (err?.code === 'submission-in-progress') return err.message;
  if (HANDOFF_ERROR_CODES.includes(err?.code)) return translatedFailureHint(err.code);
  const card = describeRecoverableError({
    kind: 'run-start',
    status: err?.status,
    code: err?.code,
    message: err?.message
  });
  return card.cause && card.nextStep ? t`${card.title}：${card.cause}` + ' ' + card.nextStep : (err?.message || t('派发失败。'));
}

function requestErrorText(error, needsReceipt) {
  const text = formatRunStartError(error);
  return needsReceipt ? t`${text} 请先检查会话，原样重试会复用同一请求。` : text;
}

/** Normalize workspace candidates from authoritative RPC (no temp/worktree re-filter) or session fallback (filtered). */
export function normalizeRecentWorkspaces(rpcItems, sessions, limit = 4) {
  const out = [];
  const seen = new Set();
  if (Array.isArray(rpcItems)) {
    for (const item of rpcItems) {
      const path = typeof item === 'string' ? item.trim() : typeof item?.path === 'string' ? item.path.trim() : '';
      if (!path || seen.has(path)) continue;
      seen.add(path);
      const label = (typeof item?.label === 'string' && item.label.trim()) ? item.label.trim() : basenameOf(path);
      out.push({ path, label, isGit: Boolean(item?.isGit) });
      if (out.length >= limit) return out;
    }
  }
  if (out.length > 0) return out;
  for (const path of recentCwdsFromSessions(sessions, limit)) {
    if (seen.has(path)) continue;
    seen.add(path);
    out.push({ path, label: basenameOf(path), isGit: false });
    if (out.length >= limit) break;
  }
  return out;
}

/** Parse conversation ID from a native returnPath like `/c/<id>`. */
export function parseConversationIdFromPath(returnPath) {
  if (typeof returnPath !== 'string') return '';
  const m = returnPath.match(/^\/c\/([^/?#]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}

/**
 * All state and rules for composing a new run. The dialog and the home page only render it,
 * so both offer the same choices and send the same request.
 */
export function createNewRunForm({ React }) {
  return function useNewRunForm({
    store,
    surface = 'web',
    embedded = false,
    returnConvId = '',
    draft = null,
    submission = null,
    pickDirectory = null,
    loadingConfig = false,
    canSubmit = true,
    onClose,
    captureDraftCleanup,
    onSubmitted,
    onRefreshError,
    storage,
    templateMenu = false,
    autoFocus = true
  }) {
    const [, setStoreTick] = React.useState(0);
    const config = store?.state?.settings || null;
    const probes = store?.state?.probes || null;
    const catalog = store?.state?.modelCatalog || null;
    const sessions = store?.state?.sessions || [];
    const capabilities = store?.state?.capabilities ?? store?.state?.status?.capabilities;
    const templatesEnabled = embedded ? Boolean(store.supportsMethod?.('templates.list') && store.supportsMethod?.('templates.resolve'))
      : capabilities?.templatesV1 === true;
    const canReadRecent = typeof store?.request === 'function' && (!embedded || store.supportsMethod?.('workspaces.recent'));

    const [backend, setBackend] = React.useState(() => initialBackend(config, draft?.backend, probes));
    const [hostKind, setHostKind] = React.useState(() =>
      embedded ? config?.hostKind || store.state.status?.hostKind || ''
      : draft?.hostKind ? normalizeHostKind(draft.hostKind)
        : draft?.conversationId ? 'antigravity' : readRememberedHostKind(storage)
    );
    const [{ sourceConvId, sourceSessionId, sourceIntent, sourceHost }] = React.useState(() => ({
      sourceConvId: draft?.conversationId || '',
      sourceSessionId: draft?.retryOfSessionId || '',
      sourceIntent: draft?.sourceIntent,
      sourceHost: draft?.hostKind || (draft?.conversationId ? 'antigravity' : hostKind)
    }));
    const hasOriginalSource = sourceIntent === 'inherit' && Boolean(sourceSessionId);
    const [association, setAssociation] = React.useState(
      draft?.linkConversation === false ? 'none' : sourceConvId ? 'original' : 'current'
    );
    const [notifyOnComplete, setNotifyOnComplete] = React.useState(draft?.notifyOnComplete !== false);
    const [modelSelect, setModelSelect] = React.useState(() => {
      const initial = typeof draft?.model === 'string' ? draft.model.trim() : '';
      if (!initial) return '';
      const opts = modelOptionsForBackend(catalog, initialBackend(config, draft?.backend, probes));
      return opts.some(m => m.id === initial) ? initial : CUSTOM_MODEL_SENTINEL;
    });
    const [customModel, setCustomModel] = React.useState(() => {
      const initial = typeof draft?.model === 'string' ? draft.model.trim() : '';
      if (!initial) return '';
      const opts = modelOptionsForBackend(catalog, initialBackend(config, draft?.backend, probes));
      return opts.some(m => m.id === initial) ? '' : initial;
    });
    const [effort, setEffort] = React.useState(() => draft?.effort || '');
    const [cwd, setCwd] = React.useState(() => draft?.cwd || '');
    const [permission, setPermission] = React.useState(() =>
      initialPermission(backendProfile(config, initialBackend(config, draft?.backend, probes)), draft?.permission)
    );
    const [worktree, setWorktree] = React.useState(() => Boolean(draft?.worktree && supportsWorktreeDerivation(backend)));
    const [inheritance, setInheritance] = React.useState(() => {
      if (!worktree || !draft?.worktreeFromSessionId || !draft.worktreeFromRunId || !draft.expectedSnapshotHash) return null;
      const { worktreeFromSessionId, worktreeFromRunId, expectedSnapshotHash } = draft;
      return { worktreeFromSessionId, worktreeFromRunId, expectedSnapshotHash };
    });
    const [worktreeBase, setWorktreeBase] = React.useState(() =>
      draft?.worktreeBase === 'snapshot' || draft?.worktreeBase === 'head' ? draft.worktreeBase : ''
    );
    const [forceDirtyChoice, setForceDirtyChoice] = React.useState(false);
    const [dirtyCwd, setDirtyCwd] = React.useState('');
    const [verifyText, setVerifyText] = React.useState(() => typeof draft?.verifyText === 'string' ? draft.verifyText : '');
    const [verifyOpen, setVerifyOpen] = React.useState(() => Boolean(typeof draft?.verifyText === 'string' && draft.verifyText.trim()));
    const [activeTemplate, setActiveTemplate] = React.useState(draft?.activeTemplate || null);
    const [templates, setTemplates] = React.useState(null);
    const [listRevision, refreshTemplates] = React.useState(0);
    const [resolving, setResolving] = React.useState(false);
    const lockHost = activeTemplate?.id === 'cross-review';
    const lockBackend = lockHost && hostKind !== 'workbench';
    const revalidating = store?.state?.capabilitiesRevalidating;
    function templateChange(list) {
      if (!activeTemplate || !list) return '';
      const current = list.find(item => item.id === activeTemplate.id);
      if (!current) return msg('所选模板已删除，已保留任务正文。');
      if (activeTemplate.name && current.name !== activeTemplate.name)
        return msg('所选模板已改名，请重新选择。已保留任务正文。');
      return '';
    }
    const templateProblem = React.useMemo(() => templateChange(templates), [templates, activeTemplate]);
    const templateBusy = resolving || Boolean(activeTemplate && (revalidating || !templatesEnabled || !templates || templateProblem));
    const [allowWebSearch, setAllowWebSearch] = React.useState(() => Boolean(draft?.allowWebSearch && draft.backend === backend));
    const [prompt, setPrompt] = React.useState(() => draft?.prompt || '');
    const [pending, setPending] = React.useState(false);
    const [picking, setPicking] = React.useState(false);
    const [clearingCooldown, setClearingCooldown] = React.useState(false);
    const [feedback, setError] = React.useState('');
    const error = feedback?.requestError
      ? requestErrorText(feedback.requestError, feedback.needsReceipt)
      : t.render(feedback);
    const [matchedReceipt, setMatchedReceipt] = React.useState(false);
    const [settingsLoading, setSettingsLoading] = React.useState(() => !config && typeof store?.loadSettings === 'function');
    const [workspacesState, setWorkspacesState] = React.useState(() =>
      (!canReadRecent)
        ? { status: 'fallback', items: [] }
        : { status: 'loading', items: [] }
    );

    const dialogRef = React.useRef(null);
    const formRef = React.useRef(null);
    const cwdInputRef = React.useRef(null);
    const promptInputRef = React.useRef(null);
    const mountedRef = React.useRef(true);
    const revisionRef = React.useRef(0);
    const resolveRevisionRef = React.useRef(0);
    const receiptTimerRef = React.useRef(null);
    const inflightRef = React.useRef(false);
    // A reply belongs only to the mounted form and the revision that sent it.
    const useCommitEffect = React.useLayoutEffect || React.useEffect;
    useCommitEffect(() => () => {
      mountedRef.current = false;
      revisionRef.current++;
      resolveRevisionRef.current++;
    }, []);
    const touchedRef = React.useRef({
      backend: Boolean(draft?.backend),
      permission: Boolean(draft?.permission),
      model: Boolean(draft?.model),
      effort: Boolean(draft?.effort),
      cwd: Boolean(draft?.cwd)
    });

    React.useEffect(() => {
      const refresh = () => setStoreTick(n => n + 1);
      const keys = ['settings', 'status', 'probes'];
      const stop = store?.subscribeSlices?.(keys, refresh) ?? store?.subscribe?.(refresh, keys);
      void store?.loadStatus?.()?.catch(() => {});
      if (!embedded) void store?.loadProbes?.(false)?.catch(() => {});
      return stop;
    }, [store]);

    // Ensure settings are loaded when opened
    React.useEffect(() => {
      if (store?.state?.settings) {
        setSettingsLoading(false);
        return undefined;
      }
      if (typeof store?.loadSettings !== 'function') {
        setSettingsLoading(false);
        return undefined;
      }
      let alive = true;
      setSettingsLoading(true);
      void Promise.resolve()
        .then(() => store.loadSettings())
        .catch(() => {})
        .finally(() => {
          if (alive) setSettingsLoading(false);
        });
      return () => { alive = false; };
    }, [store]);

    // Sync untouched default backend / permission / model once settings or probes arrive
    React.useEffect(() => {
      if (!config) return;
      const backendPinned = touchedRef.current.backend || touchedRef.current.model || touchedRef.current.effort;
      const targetBackend = backendPinned
        ? backend
        : initialBackend(config, draft?.activeTemplate ? '' : draft?.backend, probes);
      if (!backendPinned && targetBackend !== backend) {
        setBackend(targetBackend);
      }
      if (!touchedRef.current.permission || draft?.lockPermission || lockHost) {
        const permTarget = lockHost ? 'read-only' : draft?.activeTemplate ? undefined : draft?.permission;
        const nextPerm = initialPermission(backendProfile(config, targetBackend), permTarget);
        setPermission(nextPerm);
      }
      if (!touchedRef.current.model) {
        const nextProfile = backendProfile(config, targetBackend);
        if (!nextProfile.modelOverride) {
          setModelSelect('');
          setCustomModel('');
        }
      }
    }, [config, probes, draft?.backend, draft?.permission, draft?.lockPermission, lockHost]);

    // Fetch recent workspaces on dialog open (3-state loading/loaded/fallback)
    React.useEffect(() => {
      if (!canReadRecent) {
        setWorkspacesState({ status: 'fallback', items: [] });
        return undefined;
      }
      let alive = true;
      setWorkspacesState({ status: 'loading', items: [] });
      void Promise.resolve()
        .then(() => store.request('workspaces.recent', { limit: 6 }))
        .then(res => {
          if (!alive) return;
          if (Array.isArray(res?.workspaces) && res.workspaces.length > 0) {
            setWorkspacesState({ status: 'loaded', items: res.workspaces });
          } else {
            setWorkspacesState({ status: 'fallback', items: [] });
          }
        })
        .catch(() => {
          if (alive) setWorkspacesState({ status: 'fallback', items: [] });
        });
      return () => { alive = false; };
    }, [store, canReadRecent]);

    const isWorktreeActive = worktree && !inheritance && supportsWorktreeDerivation(backend);
    const trimmedCwd = cwd.trim();
    React.useEffect(() => {
      setDirtyCwd('');
      if (!isWorktreeActive || !trimmedCwd || !store?.request) return;
      let alive = true;
      store.request('workspaces.gitStatus', { cwd: trimmedCwd }).then(res => {
        if (alive && res?.isRepo && (res.dirtyTracked > 0 || res.untracked > 0)) setDirtyCwd(trimmedCwd);
      }).catch(() => {});
      return () => { alive = false; };
    }, [store, isWorktreeActive, trimmedCwd]);

    React.useEffect(() => {
      setTemplates(null);
      setResolving(false);
      if (!templatesEnabled || revalidating || !(templateMenu || draft?.activeTemplate)) return;
      let alive = true;
      store.request('templates.list', {}).then(res => {
        if (alive) setTemplates(res.templates);
      }).catch(err => {
        if (alive) { setTemplates(false); setError({ requestError: err }); }
      });
      return () => { alive = false; resolveRevisionRef.current++; };
    }, [store, templatesEnabled, revalidating, listRevision]);

    React.useEffect(() => {
      if (!activeTemplate) return;
      if (!templatesEnabled && (store?.state?.daemonReady || capabilities || !store?.loadStatus) && !revalidating)
        clearTemplate(msg('当前服务不支持模板，已保留任务正文。'));
      else if (templatesEnabled && templateProblem)
        clearTemplate(templateProblem);
    }, [activeTemplate, templateProblem, templatesEnabled, capabilities, store?.state?.daemonReady, revalidating]);

    // Clear pending receipt timer on unmount
    React.useEffect(() => () => {
      if (receiptTimerRef.current) {
        clearTimeout(receiptTimerRef.current);
        receiptTimerRef.current = null;
      }
    }, []);

    // Focus first interactive element on mount
    React.useEffect(() => {
      const box = dialogRef.current;
      if (!autoFocus || !box) return;
      const focusable = box.querySelector?.('select,input,textarea,button');
      focusable?.focus?.();
    }, []);

    const effectiveLoadingConfig = Boolean(loadingConfig || (!config && settingsLoading));
    const backendInfo = initialBackendInfo(config, draft?.backend, probes);
    const choices = backendChoices(config);
    const profile = backendProfile(config, backend);
    async function handleClearBackendCooldown() {
      if (!canClearBackendCooldown || clearingCooldown) return;
      setClearingCooldown(true);
      setError('');
      try {
        await store.clearBackendCooldown(backend);
      } catch (err) {
        setError(err?.message || msg('解除冷却失败。'));
      } finally {
        setClearingCooldown(false);
      }
    }
    const templateLockPerm = lockHost ? 'read-only' : null;
    const requestedLockPerm = templateLockPerm || (draft?.lockPermission ? draft.permission : null);
    const lockedPermSupported = Boolean(requestedLockPerm && profile.options.includes(requestedLockPerm));
    const lockPermissionDowngraded = Boolean(!templateLockPerm && draft?.lockPermission && !lockedPermSupported);
    const lockedPermission = lockedPermSupported ? requestedLockPerm : null;
    const effectivePermission = lockedPermission
      || (profile.options.includes(permission) ? permission : initialPermission(profile));
    const modelOptions = modelOptionsForBackend(catalog, backend).map(option => ({
      ...option, label: modelOptionLabel(backend, option.id, option.label)
    }));
    const isCustomModel = modelSelect === CUSTOM_MODEL_SENTINEL;
    const effectiveModel = profile.modelOverride
      ? (isCustomModel ? customModel.trim() : modelSelect)
      : '';
    const traffic = describeBackendTrafficLight({
      backend, model: effectiveModel || profile.model, profile: { ...config?.platforms?.[backend], enabled: profile.enabled },
      status: store?.state?.status, probes,
      quotaDisplayMode: config?.global?.quotaDisplayMode
    });
    const backendHealth = store?.state?.status?.backendHealth?.[backend] || null;
    const isBackendCooling = isActiveCooldown(backendHealth, Date.now()) && coolsModel(backendHealth, backend, effectiveModel || profile.model);
    const canClearBackendCooldown = Boolean(
      !embedded
      && isBackendCooling
      && typeof store?.clearBackendCooldown === 'function'
      && (typeof store?.supportsMethod !== 'function' || store.supportsMethod('backend.clearCooldown'))
    );
    const effortOptions = effortOptionsForModel(catalog, backend, effectiveModel, profile.model);
    const effectiveEffort = effortOptions.includes(effort) ? effort : '';
    const showWebSearch = canAllowWebSearch(backend, effectivePermission);
    const canLink = host => !embedded && host === 'antigravity'
      && (hasOriginalSource ? sourceHost === host && Boolean(sourceConvId)
        : surface === 'native' && Boolean(sourceConvId || returnConvId));
    const showLinkConv = canLink(hostKind);
    const linkConversation = association !== 'none';
    const linkedToOriginal = showLinkConv && association === 'original';
    const canWake = store?.state?.status?.wakeupCapability?.nativePushAvailable !== false;
    const showWake = canWake && linkedToOriginal && hasOriginalSource;
    const recentWorkspaces = workspacesState.status === 'loading'
      ? []
      : workspacesState.status === 'loaded'
        ? normalizeRecentWorkspaces(workspacesState.items, [], 4)
        : normalizeRecentWorkspaces(null, sessions, 4);
    const firstRecentPath = recentWorkspaces[0]?.path || '';

    const verifyParsed = React.useMemo(() => parseVerifyCommands(verifyText), [verifyText, getUiLocale()]);
    const verifyCommands = verifyParsed.commands;
    const verifyError = verifyParsed.error || (verifyCommands.length && !['workspace-exec', 'full-access'].includes(effectivePermission)
      ? t('验证命令需要“编辑与命令”或“完全访问”权限，请清空命令或调整权限。') : '');
    const repoDirty = isWorktreeActive && (forceDirtyChoice || Boolean(dirtyCwd && dirtyCwd === trimmedCwd));
    const needsWorktreeBaseChoice = Boolean(repoDirty && !worktreeBase);

    React.useEffect(() => {
      if (!draft?.lockPermission || touchedRef.current.cwd || cwd.trim() || !firstRecentPath) return;
      setCwd(firstRecentPath);
    }, [draft?.lockPermission, cwd, firstRecentPath]);

    const defaultModelOption = modelOptions.find(m => m.id === profile.model);
    const defaultModelText = defaultModelOption?.label || profile.model || t('后端默认');
    const permissionNote = effectiveLoadingConfig
      ? t('正在读取设置…')
      : !profile.known
        ? t('暂时无法读取默认权限。')
        : t`默认 ${PERMISSION_LABELS[profile.savedPermission] || t('只读')} · 上限 ${PERMISSION_LABELS[profile.ceiling]}`;

    const changedDraft = Boolean(draft) && draft.backend === backend && !effectiveLoadingConfig &&
      ((draft.permission && !profile.options.includes(draft.permission)) || (draft.model && !profile.modelOverride));

    function buildPayload(overrides = null) {
      const nextBackend = overrides && 'backend' in overrides ? overrides.backend : backend;
      const nextProfile = nextBackend === backend ? profile : backendProfile(config, nextBackend);
      const nextActiveTemplate = overrides && 'activeTemplate' in overrides ? overrides.activeTemplate : activeTemplate;
      const nextReqLock = nextActiveTemplate?.id === 'cross-review' ? 'read-only' : (draft?.lockPermission ? draft.permission : null);
      const nextLockedSupported = Boolean(nextReqLock && nextProfile.options.includes(nextReqLock));
      const rawPerm = nextLockedSupported
        ? nextReqLock
        : (overrides && 'permission' in overrides ? overrides.permission : permission);
      const nextPerm = nextProfile.options.includes(rawPerm)
        ? rawPerm
        : (rawPerm ? 'read-only' : initialPermission(nextProfile));
      const rawModel = overrides && 'model' in overrides ? String(overrides.model || '').trim() : effectiveModel;
      const nextModel = nextProfile.modelOverride ? rawModel : '';
      const nextEffortOpts = nextBackend === backend && nextModel === effectiveModel
        ? effortOptions
        : effortOptionsForModel(catalog, nextBackend, nextModel, nextProfile.model);
      const rawEffort = overrides && 'effort' in overrides ? overrides.effort : effort;
      const nextEffort = nextEffortOpts.includes(rawEffort) ? rawEffort : '';
      const nextHostKind = normalizeHostKind(overrides && 'hostKind' in overrides ? overrides.hostKind : hostKind);
      const nextCwd = String(overrides && 'cwd' in overrides ? overrides.cwd : cwd).trim();
      const rawPrompt = String(overrides && 'prompt' in overrides ? overrides.prompt : prompt);
      const nextWorktree = Boolean(overrides && 'worktree' in overrides ? overrides.worktree : worktree);
      const nextWorktreeBase = overrides && 'worktreeBase' in overrides ? overrides.worktreeBase : worktreeBase;
      const nextVerifyText = overrides && 'verifyText' in overrides ? overrides.verifyText : verifyText;
      const nextVerifyParsed = nextVerifyText === verifyText ? verifyParsed : parseVerifyCommands(nextVerifyText);
      const nextWebSearch = Boolean(overrides && 'allowWebSearch' in overrides ? overrides.allowWebSearch : allowWebSearch);
      const nextAssociation = overrides?.association ?? association;
      const nextShowWebSearch = canAllowWebSearch(nextBackend, nextPerm);
      const quotaHandoff = draft?.retryMode === 'handoff';
      const detached = quotaHandoff && !embedded && (nextHostKind !== sourceHost || nextAssociation === 'none'
        || (nextAssociation === 'current' && Boolean(sourceConvId || canLink(nextHostKind))));
      const targetId = !detached && canLink(nextHostKind) && nextAssociation !== 'none'
        ? nextAssociation === 'original' ? sourceConvId : returnConvId : '';
      const inherit = !detached && hasOriginalSource && !embedded && nextHostKind === sourceHost
        && (!sourceConvId || nextAssociation === 'original');

      const data = {
        backend: nextBackend,
        cwd: nextCwd,
        permission: nextPerm,
        prompt: rawPrompt,
        ...(nextActiveTemplate && { templateId: nextActiveTemplate.id, instructions: nextActiveTemplate.instructions })
      };
      if (draft?.ephemeral && nextBackend === 'codex') data.ephemeral = true;
      if (draft?.handoffSourceRunId) {
        data.handoffSourceRunId = draft.handoffSourceRunId;
        if (embedded) data.retryOfSessionId = draft.retryOfSessionId || draft.worktreeFromSessionId;
        if (quotaHandoff && !detached) {
          if (draft.quotaSnapshot?.backend === nextBackend) Object.assign(data, draft.quotaSnapshot.fields);
          Object.assign(data, { retryMode: 'handoff', retryOfSessionId: draft.retryOfSessionId,
            retryOfRunId: draft.retryOfRunId, quotaOriginRunId: draft.quotaOriginRunId });
        }
      }
      if (!embedded) data.hostKind = nextHostKind;
      if (draft?.title) data.title = draft.title;
      if (draft?.role) data.role = draft.role;
      if ((draft?.isolateMemory && (!draft.activeTemplate || hasOriginalSource)) || nextActiveTemplate?.id === 'cross-review' || nextActiveTemplate?.isolateMemory) data.isolateMemory = true;
      if (draft?.systemPrompt && nextBackend === draft.backend) data.systemPrompt = draft.systemPrompt;
      if (nextBackend === 'claude' && draft?.backend === 'claude') {
        if (draft.mcpProfile) data.mcpProfile = draft.mcpProfile;
        if (draft.cacheTtl) data.cacheTtl = draft.cacheTtl;
      }
      if (nextModel) data.model = nextModel;
      if (nextEffort) data.effort = nextEffort;
      if (nextWorktree && supportsWorktreeDerivation(nextBackend)) {
        data.worktree = true;
        if (inheritance) Object.assign(data, inheritance);
        else if (nextWorktreeBase === 'snapshot' || nextWorktreeBase === 'head') data.worktreeBase = nextWorktreeBase;
      }
      if (nextVerifyParsed.ok && nextVerifyParsed.commands.length > 0) {
        data.verifyCommands = nextVerifyParsed.commands;
      }
      if (nextShowWebSearch && nextWebSearch) data.allowWebSearch = true;
      else if (embedded && draft?.handoffSourceRunId) data.allowWebSearch = false;
      if (targetId) data.conversationId = targetId;
      else if (inherit && sourceConvId) data.conversationId = sourceConvId;
      if (inherit) Object.assign(data, { retryOfSessionId: sourceSessionId, sourceIntent });
      if (hasOriginalSource) {
        data.notifyOnComplete = Boolean(canWake && inherit && nextHostKind === 'antigravity' && sourceConvId
          && (overrides?.notifyOnComplete ?? notifyOnComplete));
      } else if (quotaHandoff) {
        data.notifyOnComplete = canWake && !detached && draft.notifyOnComplete === true;
      }
      return data;
    }

    async function pendingPayload(values) {
      if (await submission.hasPendingReceipt(values)) return values;
      if (!draft?.alternateTrial) return;
      const other = { ...values, title: draft.alternateTrial.title };
      if (values.prompt === draft.prompt) other.prompt = draft.alternateTrial.prompt;
      if (await submission.hasPendingReceipt(other)) return other;
    }

    function scheduleReceiptCheck(nextOverrides) {
      setResolving(false);
      setError('');
      const token = ++revisionRef.current;
      resolveRevisionRef.current++;
      if (typeof submission?.hasPendingReceipt !== 'function') return;
      if (receiptTimerRef.current) {
        clearTimeout(receiptTimerRef.current);
        receiptTimerRef.current = null;
      }
      setMatchedReceipt(false);
      const values = buildPayload(nextOverrides);
      if (!values.cwd || !values.prompt) return;
      receiptTimerRef.current = setTimeout(() => {
        receiptTimerRef.current = null;
        if (token !== revisionRef.current) return;
        void pendingPayload(values)
          .then(yes => { if (token === revisionRef.current) setMatchedReceipt(Boolean(yes)); })
          .catch(() => {});
      }, 180);
    }

    async function handlePickDirectory() {
      if (!pickDirectory || picking || pending) return;
      setPicking(true);
      setError('');
      try {
        const res = await pickDirectory();
        const picked = typeof res === 'string' ? res : res?.path;
        if (picked) {
          touchedRef.current.cwd = true;
          setCwd(picked);
          setWorktreeBase('');
          setForceDirtyChoice(false);
          scheduleReceiptCheck({ cwd: picked, worktreeBase: '' });
        }
      } catch (err) {
        setError(err?.message || msg('选择文件夹失败。'));
      } finally {
        setPicking(false);
      }
    }

    async function handleSubmit() {
      if (templateBusy || inflightRef.current || !canSubmit || pending || picking || effectiveLoadingConfig || !profile.enabled) return;
      if (verifyError) { setVerifyOpen(true); return; }
      if (needsWorktreeBaseChoice) {
        setError(msg('当前仓库有未提交的改动，请先选择是否带上这些改动再派发。'));
        return;
      }
      const payload = buildPayload();
      if (!payload.cwd) {
        setError(msg('请填写工作目录。'));
        cwdInputRef.current?.focus?.();
        return;
      }
      if (!prompt.trim()) {
        setError(msg('请填写任务内容。'));
        promptInputRef.current?.focus?.();
        return;
      }
      const revision = revisionRef.current;
      const clearAcceptedDraft = captureDraftCleanup?.();
      inflightRef.current = true;
      setPending(true);
      setError('');
      try {
        // A different window can remove the template while this editor stays mounted.
        if (activeTemplate && !lockHost) {
          const current = await store.request('templates.list', {});
          if (revision !== revisionRef.current) return;
          setTemplates(current.templates);
          const change = templateChange(current.templates);
          if (change) {
            clearTemplate(change);
            return;
          }
        }
        if (draft?.alternateTrial && submission?.hasPendingReceipt) {
          const previous = await pendingPayload(payload);
          if (revision !== revisionRef.current) return;
          if (previous) {
            Object.assign(payload, previous);
            setPrompt(previous.prompt);
          }
        }
        const result = typeof submission === 'function'
          ? await submission(payload, {
            ...(verifyText && { verifyText }),
            ...(activeTemplate && { activeTemplate }),
            ...(draft?.lockPermission && { lockPermission: draft.lockPermission }),
            ...(draft?.notice && { notice: draft.notice })
          })
          : await store.request('runs.start', payload);
        const validSessionId = typeof result?.sessionId === 'string' && result.sessionId.trim().length > 0;
        const validRunId = typeof result?.runId === 'string' && result.runId.trim().length > 0;
        if (!validSessionId || !validRunId) {
          throw Object.assign(
            new Error(t('派发结果不完整，请先检查会话列表确认是否已创建。')),
            { code: 'outcome-unknown' }
          );
        }
        clearAcceptedDraft?.();
        if (revision === revisionRef.current) {
          onSubmitted?.(result, payload);
          onClose?.();
        }
        if (typeof store?.refreshSessions === 'function') {
          void store.refreshSessions().catch(() => {
            onRefreshError?.(t('任务已受理，会话列表暂时无法刷新。请勿重复派发。'));
          });
        }
      } catch (err) {
        if (revision !== revisionRef.current) return;
        if (err?.code === 'dirty-source-requires-choice') {
          setForceDirtyChoice(true);
          setWorktreeBase('');
          setError(msg('仓库刚出现未提交的改动，请先选择是否带上这些改动后再派发。'));
          return;
        }
        const needsReceipt = typeof submission?.needsReceipt === 'function' && submission.needsReceipt(payload);
        setError({ requestError: err, needsReceipt });
      } finally {
        inflightRef.current = false;
        if (mountedRef.current) setPending(false);
      }
    }

    function chooseBackend(next, model = '') {
      if (lockBackend) return;
      touchedRef.current.backend = true;
      if (model) touchedRef.current.model = true;
      const nextProfile = backendProfile(config, next);
      const nextModel = nextProfile.modelOverride ? model : '';
      if (!supportsWorktreeDerivation(next)) {
        setInheritance(null);
        setWorktree(false);
        setWorktreeBase('');
        setForceDirtyChoice(false);
      }
      setBackend(next);
      setModelSelect(nextModel);
      setCustomModel('');
      setEffort('');
      const explicitPerm = next === 'gemini-desktop' && inheritance ? 'read-only'
        : lockHost ? 'read-only'
          : draft?.lockPermission ? (draft?.permission || 'read-only')
            : (touchedRef.current.permission || (!draft?.activeTemplate && draft?.permission) ? permission : undefined);
      const nextPerm = initialPermission(nextProfile, explicitPerm);
      setPermission(nextPerm);
      setAllowWebSearch(false);
      scheduleReceiptCheck({ backend: next, permission: nextPerm, model: nextModel, effort: '', allowWebSearch: false });
    }

    function chooseHost(value) {
      if (lockHost) return;
      const next = draft ? normalizeHostKind(value) : writeRememberedHostKind(value, storage);
      setHostKind(next);
      scheduleReceiptCheck({ hostKind: next });
    }

    function chooseModel(next) {
      touchedRef.current.model = true;
      setModelSelect(next);
      if (next !== CUSTOM_MODEL_SENTINEL) setCustomModel('');
      const nextModel = next === CUSTOM_MODEL_SENTINEL ? customModel.trim() : next;
      const nextEfforts = effortOptionsForModel(catalog, backend, nextModel, profile.model);
      if (!nextEfforts.includes(effort)) setEffort('');
      scheduleReceiptCheck({ model: nextModel });
    }

    function editCustomModel(next) {
      touchedRef.current.model = true;
      setCustomModel(next);
      scheduleReceiptCheck({ model: next.trim() });
    }

    function chooseEffort(next) {
      touchedRef.current.effort = true;
      setEffort(next);
      scheduleReceiptCheck({ effort: next });
    }

    function chooseCwd(next) {
      touchedRef.current.cwd = true;
      setCwd(next);
      setWorktreeBase('');
      setForceDirtyChoice(false);
      scheduleReceiptCheck({ cwd: next, worktreeBase: '' });
    }

    function choosePermission(next) {
      if (lockedPermSupported) return;
      touchedRef.current.permission = true;
      setPermission(next);
      if (!canAllowWebSearch(backend, next)) setAllowWebSearch(false);
      scheduleReceiptCheck({ permission: next });
    }

    function toggleWorktree(next) {
      if (next && !supportsWorktreeDerivation(backend)) return;
      setWorktree(next);
      if (!next) {
        setWorktreeBase('');
        setForceDirtyChoice(false);
      }
      scheduleReceiptCheck({ worktree: next, ...(next ? {} : { worktreeBase: '' }) });
    }

    function chooseWorktreeBase(next) {
      const normalized = next === 'snapshot' || next === 'head' ? next : '';
      setWorktreeBase(normalized);
      if (normalized) setError('');
      scheduleReceiptCheck({ worktreeBase: normalized });
    }

    function editVerifyText(next) {
      setVerifyText(next);
      scheduleReceiptCheck({ verifyText: next });
    }

    function toggleVerifyOpen(next) {
      setError('');
      setVerifyOpen(prev => (typeof next === 'boolean' ? next : !prev));
    }

    function applySettings(next, template) {
      setBackend(next.backend);
      setModelSelect(next.modelSelect);
      setCustomModel(next.customModel);
      setEffort(next.effort);
      setPermission(next.permission);
      setWorktree(next.worktree);
      setWorktreeBase(next.worktreeBase);
      setForceDirtyChoice(next.forceDirtyChoice);
      setAllowWebSearch(next.allowWebSearch);
      Object.assign(touchedRef.current, next.touched);
      setActiveTemplate(template);
      scheduleReceiptCheck({ ...next, activeTemplate: template,
        model: next.modelSelect === CUSTOM_MODEL_SENTINEL ? next.customModel : next.modelSelect });
    }

    async function selectTemplate(tpl, close) {
      if (resolving || pending) return;
      const version = ++resolveRevisionRef.current;
      setResolving(true);
      setError('');
      try {
        const res = await store.request('templates.resolve', { id: tpl.id, hostKind });
        if (version !== resolveRevisionRef.current) return;
        const before = activeTemplate?.before || { backend, modelSelect, customModel, effort, permission,
          worktree, worktreeBase, forceDirtyChoice, cwd, allowWebSearch, touched: { ...touchedRef.current } };
        const target = res.backend || initialBackend(config, '', probes);
        const profile = backendProfile(config, target);
        const model = profile.modelOverride ? res.model || '' : '';
        const custom = model && !modelOptionsForBackend(catalog, target).some(m => m.id === model);
        const lockReadOnly = tpl.id === 'cross-review';
        const perm = lockReadOnly ? 'read-only' : initialPermission(profile, res.permission);
        const isolated = Boolean(res.worktree && supportsWorktreeDerivation(target));
        const applied = {
          backend: target, permission: perm, modelSelect: custom ? CUSTOM_MODEL_SENTINEL : model,
          customModel: custom ? model : '', effort: res.effort || '', worktree: isolated,
          worktreeBase: isolated ? worktreeBase : '', forceDirtyChoice: isolated && forceDirtyChoice,
          allowWebSearch: before.allowWebSearch && canAllowWebSearch(target, perm),
          touched: { backend: true, model: true, effort: true, permission: true }
        };
        applySettings(applied, { id: tpl.id, name: tpl.name, instructions: res.instructions || '', before, applied,
          isolateMemory: res.isolateMemory });
        close();
      } catch (err) {
        if (version !== resolveRevisionRef.current) return;
        setResolving(false);
        if (err.code === 'template-not-found') setTemplates(list => list?.filter(item => item.id !== tpl.id));
        setError({ requestError: err });
      }
    }

    function clearTemplate(message = '') {
      const { before, applied } = activeTemplate || {};
      const now = { backend, modelSelect, customModel, effort, permission, worktree, worktreeBase, forceDirtyChoice, allowWebSearch };
      // What the user changed after choosing the template stays. Backend, model and effort belong together.
      const kept = {};
      for (const group of [['backend', 'modelSelect', 'customModel', 'effort'], ['permission'], ['worktree', 'worktreeBase', 'forceDirtyChoice'], ['allowWebSearch']]) {
        if (applied && group.some(key => now[key] !== applied[key])) for (const key of group) kept[key] = now[key];
      }
      const target = kept.backend ?? before?.backend;
      if (before) applySettings({ ...before, ...kept, ...(!supportsWorktreeDerivation(target) && { worktree: false, worktreeBase: '', forceDirtyChoice: false }),
        ...(!canAllowWebSearch(target, kept.permission ?? before.permission) && { allowWebSearch: false }), touched: { ...before.touched, cwd: touchedRef.current.cwd,
          ...('backend' in kept && { backend: true, model: true, effort: true }), ...('permission' in kept && { permission: true }) },
        ...(cwd !== before.cwd && { cwd, worktreeBase: '', forceDirtyChoice: false }) }, null);
      else { setActiveTemplate(null); scheduleReceiptCheck({ activeTemplate: null }); }
      setError(message);
    }

    function toggleWebSearch(next) {
      setAllowWebSearch(next);
      scheduleReceiptCheck({ allowWebSearch: next });
    }

    function changeAssociation(next) {
      setAssociation(next);
      scheduleReceiptCheck({ association: next });
    }

    function toggleLinkConversation(next) {
      changeAssociation(next ? (sourceConvId ? 'original' : 'current') : 'none');
    }

    function toggleWake(next) {
      setNotifyOnComplete(next);
      scheduleReceiptCheck({ notifyOnComplete: next });
    }

    function editPrompt(next) {
      setPrompt(next);
      scheduleReceiptCheck({ prompt: next });
    }

    return {
      backend, backendInfo, choices, profile, traffic, touchedRef, templatesEnabled,
      hostKind, linkConversation, showLinkConv, linkedToOriginal, sourceConvId, association,
      changeAssociation, showWake, notifyOnComplete, toggleWake,
      modelSelect, isCustomModel, customModel, modelOptions, effectiveModel, defaultModelText,
      effortOptions, effectiveEffort,
      cwd, recentWorkspaces, firstRecentPath,
      effectivePermission, permissionNote, lockedPermSupported, lockPermissionDowngraded,
      worktree, inheritance, worktreeBase, repoDirty, needsWorktreeBaseChoice, canWorktree: supportsWorktreeDerivation(backend),
      verifyText, verifyOpen, verifyCommands, verifyError,
      activeTemplate, selectTemplate, clearTemplate, templates, setTemplates, resolving, templateBusy, lockHost, lockBackend,
      retryTemplates: () => { setError(''); refreshTemplates(n => n + 1); },
      allowWebSearch, showWebSearch, prompt,
      pending, picking, error, setError, matchedReceipt, changedDraft, effectiveLoadingConfig,
      canClearBackendCooldown, clearingCooldown, handleClearBackendCooldown,
      dialogRef, formRef, cwdInputRef, promptInputRef,
      chooseBackend, chooseHost, chooseModel, editCustomModel, chooseEffort, chooseCwd, choosePermission,
      toggleWorktree, chooseWorktreeBase, editVerifyText, toggleVerifyOpen,
      toggleWebSearch, toggleLinkConversation, editPrompt, handlePickDirectory, handleSubmit
    };
  };
}

export function dirtyChoice(h, form) {
  if (!form.repoDirty) return null;
  const choice = (value, label) => h('button', {
    type: 'button', className: 'asub-choice-btn', 'aria-pressed': form.worktreeBase === value,
    'aria-label': label, 'data-testid': 'agysub-worktree-base-' + value, onClick: () => form.chooseWorktreeBase(value)
  }, label);
  return h('div', { className: 'asub-dirty-choice asub-home-panel', role: 'group',
    'aria-label': t('未提交改动处理方式'), 'data-testid': 'agysub-dirty-worktree-choice' },
    h('p', { className: 'asub-dirty-choice-title' }, t('当前仓库有未提交的改动，独立工作区要带上吗？')),
    h('div', { className: 'asub-dirty-choice-actions' }, choice('snapshot', t('带上未提交改动')), choice('head', t('不带未提交改动'))),
    h('small', { className: 'asub-form-hint' }, t('仅带上已跟踪文件的改动，新文件不会带过去。')));
}

export function verifyToggle(h, form, icon) {
  const count = form.verifyCommands.length;
  return h('button', { type: 'button', className: icon ? 'asub-pick-btn' : 'asub-verify-toggle',
    'aria-expanded': form.verifyOpen, 'aria-pressed': count > 0, 'aria-label': t('验证命令'),
    'data-testid': 'agysub-verify-toggle', onClick: () => form.toggleVerifyOpen()
  }, icon, h('span', { className: 'asub-pick-label' }, count ? t`验证命令（${count}）` : t('验证命令')));
}

export function verifyPanel(h, form) {
  if (!form.verifyOpen && !form.verifyError) return null;
  return h('div', { className: 'asub-verify-panel asub-home-panel' },
    form.verifyOpen && h('textarea', {
      name: 'verifyCommands', rows: 3, className: 'asub-verify-input', 'aria-label': t('验证命令列表'),
      'data-testid': 'agysub-verify-input', value: form.verifyText, onChange: e => form.editVerifyText(e.target.value),
      placeholder: t('每行一条命令（1–8 条），例如：\nnpm test\nnode --test tests/app.test.mjs')
    }),
    form.verifyOpen && h('small', { className: 'asub-form-hint' }, t('每行一条直接命令，最多 8 条。请去掉管道、重定向、&&、分号、反引号和变量展开。')),
    form.verifyError && h('p', { className: 'err', role: 'alert', 'data-testid': 'agysub-verify-error' }, form.verifyError));
}

/**
 * "New session" dialog for prepared drafts (recovery, trial run) in the Web Console
 * and Native `/subagents`. Accepts `{ React }` so Native builds reuse the host's React instance.
 */
export function createNewRunDialog({ React }) {
  const h = React.createElement;
  const useNewRunForm = createNewRunForm({ React });

  return function NewRunDialog(props) {
    const { embedded = false, draft = null, pickDirectory = null, canSubmit = true, onClose } = props;
    const form = useNewRunForm(props);
    const {
      backend, backendInfo, choices, profile, traffic, touchedRef,
      hostKind, linkConversation, showLinkConv, linkedToOriginal, sourceConvId, association,
      changeAssociation, showWake, notifyOnComplete, toggleWake,
      modelSelect, isCustomModel, customModel, modelOptions, effectiveModel, defaultModelText,
      effortOptions, effectiveEffort,
      cwd, recentWorkspaces, firstRecentPath,
      effectivePermission, permissionNote, lockedPermSupported, lockPermissionDowngraded,
      worktree, inheritance, needsWorktreeBaseChoice, verifyError,
      allowWebSearch, showWebSearch, prompt,
      pending, picking, error, matchedReceipt, changedDraft, effectiveLoadingConfig,
      canClearBackendCooldown, clearingCooldown, handleClearBackendCooldown,
      dialogRef, formRef, cwdInputRef, promptInputRef,
      chooseBackend, chooseHost, chooseModel, editCustomModel, chooseEffort, chooseCwd, choosePermission,
      toggleWorktree, toggleWebSearch, toggleLinkConversation, editPrompt, handlePickDirectory, handleSubmit
    } = form;
    const templateName = form.activeTemplate?.name || form.templates?.find?.(item => item.id === form.activeTemplate?.id)?.name;
    const submitBlocked = form.templateBusy || pending || picking || effectiveLoadingConfig || !profile.enabled || !canSubmit || Boolean(verifyError) || needsWorktreeBaseChoice;

    return h('div', {
      className: 'shade asub-dialog-shade',
      'data-testid': 'agysub-new-run-shade',
      onClick: e => { if (e.target === e.currentTarget && !pending && !picking) onClose?.(); }
    },
      h('form', {
        ref: el => { dialogRef.current = el; formRef.current = el; },
        className: 'asub-dialog-card',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'new-run-title',
        'aria-describedby': 'new-run-note',
        'data-testid': 'agysub-new-run-dialog',
        noValidate: true,
        onKeyDown: e => {
          if (trapTab(e, dialogRef.current)) return;
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.isComposing && !e.nativeEvent?.isComposing && e.keyCode !== 229 && !e.repeat) {
            e.preventDefault();
            void handleSubmit();
            return;
          }
          if (isPlainEscape(e) && !pending && !picking) {
            e.preventDefault();
            onClose?.();
          }
        },
        onSubmit: e => {
          e.preventDefault();
          void handleSubmit();
        }
      },
        h('header', { className: 'asub-dialog-head' },
          h('h2', { id: 'new-run-title' }, draft?.handoffSourceRunId || draft?.retryMode === 'handoff' ? t('换后端继续') : t('新建会话')),
          h('button', {
            type: 'button',
            className: 'asub-dialog-close',
            'aria-label': t('关闭'),
            disabled: pending || picking,
            onClick: () => onClose?.()
          }, '\u00d7')
        ),

        typeof draft?.notice === 'string' && draft.notice.trim() && h('div', {
          className: 'asub-tel-hint', role: 'status', 'data-testid': 'agysub-new-run-notice'
        }, displayNotice(draft.notice.trim())),

        // Row 1: 执行后端 + 归属平台
        h('div', { className: 'asub-form-grid' },
          h('label', { className: 'asub-form-field' },
            h('span', { className: 'asub-form-label' },
              h('span', { className: 'asub-backend-dot', 'data-backend': backend, 'aria-hidden': 'true' }),
              t('执行后端')
            ),
            h('select', {
              name: 'backend', disabled: form.lockBackend,
              value: backend,
              onChange: e => chooseBackend(e.target.value)
            }, ...choices.map(c =>
              h('option', { key: c.key, value: c.key, disabled: !c.enabled }, c.enabled ? c.label : t`${c.label}（已停用）`)
            )),
            backendInfo.fallback && backend === backendInfo.backend && !touchedRef.current.backend && backendInfo.note && h('small', {
              className: 'asub-form-hint asub-fallback-note',
              role: 'status',
              'data-testid': 'agysub-backend-fallback-note'
            }, displayNotice(backendInfo.note))
          ),
          !embedded && h('label', { className: 'asub-form-field' },
            h('span', { className: 'asub-form-label' }, t('会话显示在')),
            h('select', {
              name: 'hostKind', disabled: form.lockHost,
              value: hostKind,
              onChange: e => chooseHost(e.target.value)
            }, ...HOST_CHOICES.map(c =>
              h('option', { key: c.key, value: c.key }, c.label)
            ))
          )
        ),

        h('div', { className: 'asub-traffic-light', role: 'status', 'data-tone': traffic.tone },
          h('span', { className: 'asub-traffic-dot', 'aria-hidden': true }),
          h('span', null, displayNotice(traffic.label), traffic.detail && ` · ${displayNotice(traffic.detail)}`),
          canClearBackendCooldown && h('button', {
            type: 'button',
            className: 'asub-daemon-chip asub-daemon-chip-btn asub-traffic-action',
            'data-testid': `agysub-dialog-clear-cooldown-${backend}`,
            disabled: clearingCooldown || pending,
            title: t('切换账号后点击立即解除该后端冷却'),
            onClick: () => { void handleClearBackendCooldown(); }
          }, clearingCooldown ? t('解除中…') : t('已切号 · 解除冷却'))
        ),

        !embedded && h('div', { className: 'asub-form-host-bar' },
          h('small', { id: 'new-run-note', className: 'asub-form-subnote' }, hostNote(hostKind)),
          showLinkConv && h('label', { className: 'asub-form-check asub-form-link-conv' },
            h('input', {
              type: 'checkbox',
              name: 'linkConversation',
              checked: linkConversation,
              onChange: e => toggleLinkConversation(e.target.checked)
            }),
            h('span', null, sourceConvId && association !== 'current'
              ? t`关联原对话（#${sourceConvId.slice(0, 8)}）` : t('关联到当前对话'))
          ),
          showWake && h('label', { className: 'asub-form-check' },
            h('input', { type: 'checkbox', name: 'notifyOnComplete', checked: notifyOnComplete,
              onChange: e => toggleWake(e.target.checked) }),
            h('span', null, t('完成后唤醒原对话主代理'))
          )
        ),
        linkedToOriginal && props.returnConvId && props.returnConvId !== sourceConvId && h('div', { className: 'asub-form-hint', role: 'status' },
          t('原样重试仍归属原对话。改为关联当前对话会派发新任务。'),
          h('button', { type: 'button', disabled: pending, onClick: () => changeAssociation('current') }, t('改为关联当前对话'))
        ),

        // Row 2: 本次模型 + 推理强度
        h('div', { className: 'asub-form-grid' },
          h('label', { className: 'asub-form-field' },
            h('span', { className: 'asub-form-label' }, t('本次模型')),
            h('select', {
              name: isCustomModel ? 'modelPreset' : 'model',
              value: profile.modelOverride ? modelSelect : '',
              disabled: !profile.modelOverride,
              onChange: e => chooseModel(e.target.value)
            },
              h('option', { value: '' }, t`沿用默认（${defaultModelText}）`),
              ...modelOptions.map(m =>
                h('option', { key: m.id, value: m.id }, m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id)
              ),
              h('option', { value: CUSTOM_MODEL_SENTINEL }, t('自定义模型 ID…'))
            ),
            !profile.modelOverride && h('small', { className: 'asub-form-hint' }, t('已按全局设置锁定默认模型')),
            profile.modelOverride && isCustomModel && h('input', {
              name: 'model',
              className: 'asub-form-custom-model',
              value: customModel,
              placeholder: t('输入自定义模型 ID'),
              onChange: e => editCustomModel(e.target.value)
            })
          ),
          h('label', { className: 'asub-form-field' },
            h('span', { className: 'asub-form-label' }, t('推理强度')),
            h('select', {
              name: 'effort',
              value: effectiveEffort,
              disabled: effortOptions.length === 0,
              onChange: e => chooseEffort(e.target.value)
            },
              h('option', { value: '' }, t('沿用默认')),
              ...effortOptions.map(opt =>
                h('option', { key: opt, value: opt }, getUiLocale().language === 'en' ? opt : effortOptionLabel(opt))
              )
            ),
            effortOptions.length === 0 && h('small', {
              className: 'asub-form-hint',
              'data-testid': 'agysub-effort-unsupported-hint'
            }, isCustomModel
              ? t('自定义模型暂不提供预设推理强度，将沿用后端默认。')
              : t('当前后端或模型不支持调节推理强度，将沿用默认。'))
          )
        ),

        // Row 3: 工作目录 + 最近项目
        h('div', { className: 'asub-form-field' },
          h('label', { htmlFor: 'asub-new-run-cwd', className: 'asub-form-label' }, t('工作目录')),
          h('div', { className: 'cwd-row' },
            h('input', {
              ref: cwdInputRef,
              id: 'asub-new-run-cwd',
              name: 'cwd',
              readOnly: Boolean(embedded && draft?.handoffSourceRunId),
              required: true,
              value: cwd,
              placeholder: '/Users/...',
              onChange: e => chooseCwd(e.target.value)
            }),
            pickDirectory && h('button', {
              type: 'button',
              className: 'asub-cwd-pick',
              disabled: picking || pending,
              onClick: () => { void handlePickDirectory(); }
            }, picking ? t('选择中…') : t('选择文件夹'))
          ),
          !(embedded && draft?.handoffSourceRunId) && recentWorkspaces.length > 0 && h('div', { className: 'asub-cwd-chips', 'aria-label': t('最近项目') },
            h('span', { className: 'asub-cwd-chips-label' }, t('最近项目')),
            ...recentWorkspaces.map(w =>
              h('button', {
                type: 'button',
                key: w.path,
                className: 'asub-cwd-chip',
                'data-active': cwd.trim() === w.path ? 'true' : undefined,
                title: w.path,
                onClick: () => chooseCwd(w.path)
              }, w.label)
            )
          )
        ),

        // Row 4: 权限 + 开关
        h('div', { className: 'asub-form-perm-row' },
          h('label', { className: 'asub-form-field asub-form-perm-field' },
            h('span', { className: 'asub-form-label' }, t('权限')),
            h('select', {
              name: 'permission',
              value: effectivePermission,
              disabled: lockedPermSupported,
              onChange: e => choosePermission(e.target.value)
            }, ...profile.options.map(k =>
              h('option', { key: k, value: k }, PERMISSION_LABELS[k] || k)
            )),
            lockPermissionDowngraded && h('small', {
              className: 'asub-form-hint asub-fallback-note',
              role: 'status',
              'data-testid': 'agysub-lock-perm-downgrade'
            }, t`当前后端不支持锁定的「${PERMISSION_LABELS[draft?.permission] || draft?.permission}」权限，已解除锁定并回落为「${PERMISSION_LABELS[effectivePermission] || effectivePermission}」，可自行调整。`),
            h('small', { className: 'asub-form-hint' }, [PERMISSION_DESCRIPTIONS[effectivePermission], permissionNote].filter(Boolean).join(' · '))
          ),
          h('div', { className: 'asub-form-field asub-form-options' },
            h('div', { className: 'asub-form-flags' },
              inheritance ? h('span', { role: 'status' }, t('已选择继承改动 · 独立工作区'))
                : form.canWorktree && h('label', { className: 'asub-form-check' },
                h('input', {
                  type: 'checkbox',
                  name: 'worktree',
                  checked: worktree,
                  onChange: e => toggleWorktree(e.target.checked)
                }),
                h('span', null, t('使用独立工作区'))
              ),
              showWebSearch && h('label', { className: 'asub-form-check' },
                h('input', {
                  type: 'checkbox',
                  name: 'allowWebSearch',
                  checked: allowWebSearch,
                  onChange: e => toggleWebSearch(e.target.checked)
                }),
                h('span', null, t('允许联网检索'))
              )
            ),
            !inheritance && form.canWorktree && h('small', { className: 'asub-form-hint asub-worktree-hint' }, t.group('worktree', WORKTREE_DESCRIPTION)),
            !inheritance && draft?.worktreeFromSessionId && h('small', { role: 'status' }, t('已改为仅带摘要，新会话看不到未合并的改动。'))
          )
        ),

        dirtyChoice(h, form),

        // Row 5: 任务内容
        h('label', { className: 'asub-form-field' },
          h('span', { className: 'asub-form-label' }, t('任务内容')),
          h('textarea', {
            ref: promptInputRef,
            name: 'prompt',
            rows: 4,
            required: true,
            value: prompt,
            placeholder: t('描述需要子代理完成的任务… (⌘+Enter 派发)'),
            onChange: e => editPrompt(e.target.value)
          })
        ),

        h('div', { className: 'asub-verify-box' }, verifyToggle(h, form), verifyPanel(h, form)),

        form.templates === false && h('button', { type: 'button', onClick: form.retryTemplates }, t('重新加载模板')),
        form.activeTemplate && h('p', { role: 'status' },
          t('模板：'), form.lockHost && templateName ? t('跨家审查') : templateName,
          form.lockHost && t('（只读，隔离记忆）'),
          form.lockHost && !form.lockBackend && t('。没有主代理，按默认后端选，可切换后端。'),
          h('button', { type: 'button', onClick: () => form.clearTemplate() }, t('不用模板'))),
        changedDraft && h('p', { className: 'note', role: 'status' }, t('设置已变更，已按当前上限调整草稿，不会复用旧请求。')),
        !effectiveLoadingConfig && !profile.enabled && h('p', { className: 'err', role: 'status' }, t('当前后端已停用，请改选其他后端或在设置中启用。')),
        matchedReceipt && h('p', { className: 'note', role: 'status' }, t('与上次未确认的请求相同，点击派发会复用同一请求，不会重复创建会话。')),
        error && h('p', { className: 'err', role: 'alert' }, getUiLocale().language === 'zh' ? displayNotice(error) : error),

        h('footer', { className: 'asub-dialog-foot' },
          h('button', {
            type: 'button',
            disabled: pending || picking,
            onClick: () => onClose?.()
          }, t('取消')),
          h('button', {
            type: 'submit',
            className: 'primary',
            disabled: submitBlocked
          }, pending ? t('派发中…') : t('派发'))
        )
      )
    );
  };
}
