import { coolsModel } from '../../shared/gemini-models.mjs';
import { HANDOFF_ERROR_CODES, supportsWorktreeDerivation, validateHandoffOperation } from '../../shared/handoff-contract.mjs';
import { failureHint } from '../../shared/failure-guide.mjs';
import { effortOptionLabel } from '../../shared/model-catalog.mjs';
import { describeBackendTrafficLight, isActiveCooldown } from './attention-inbox.mjs';
import { describeRecoverableError } from './diagnostics-model.mjs';
import { parseVerifyCommands } from './verify-commands.mjs';
import {
  BACKEND_LABELS,
  HOST_CHOICES,
  HOST_NOTES,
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

/** Map runs.start and template RPC error codes to user-friendly Chinese messages. */
export function formatRunStartError(err) {
  if (err?.code === 'submission-in-progress') return err.message;
  if (HANDOFF_ERROR_CODES.includes(err?.code)) return failureHint(err.code);
  const card = describeRecoverableError({
    kind: 'run-start',
    status: err?.status,
    code: err?.code,
    message: err?.message
  });
  return card.cause && card.nextStep ? `${card.title}：${card.cause} ${card.nextStep}` : (err?.message || '\u6d3e\u53d1\u5931\u8d25\u3002');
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
      const current = list.find(t => t.id === activeTemplate.id);
      if (!current) return '所选模板已删除，已保留任务正文。';
      if (activeTemplate.name && current.name !== activeTemplate.name)
        return '所选模板已改名，请重新选择。已保留任务正文。';
      return '';
    }
    const templateProblem = templateChange(templates);
    const templateBusy = resolving || Boolean(activeTemplate && (revalidating || !templatesEnabled || !templates || templateProblem));
    const [allowWebSearch, setAllowWebSearch] = React.useState(() => Boolean(draft?.allowWebSearch && draft.backend === backend));
    const [prompt, setPrompt] = React.useState(() => draft?.prompt || '');
    const [pending, setPending] = React.useState(false);
    const [picking, setPicking] = React.useState(false);
    const [clearingCooldown, setClearingCooldown] = React.useState(false);
    const [error, setError] = React.useState('');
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
        if (alive) { setTemplates(false); setError(formatRunStartError(err)); }
      });
      return () => { alive = false; resolveRevisionRef.current++; };
    }, [store, templatesEnabled, revalidating, listRevision]);

    React.useEffect(() => {
      if (!activeTemplate) return;
      if (!templatesEnabled && (store?.state?.daemonReady || capabilities || !store?.loadStatus) && !revalidating)
        clearTemplate('当前服务不支持模板，已保留任务正文。');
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
        setError(err?.message || '\u89e3\u9664\u51b7\u5374\u5931\u8d25\u3002');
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
    const modelOptions = modelOptionsForBackend(catalog, backend);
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

    const verifyParsed = React.useMemo(() => parseVerifyCommands(verifyText), [verifyText]);
    const verifyCommands = verifyParsed.commands;
    const verifyError = verifyParsed.error || (verifyCommands.length && !['workspace-exec', 'full-access'].includes(effectivePermission)
      ? '验证命令需要“编辑与命令”或“完全访问”权限，请清空命令或调整权限。' : '');
    const repoDirty = isWorktreeActive && (forceDirtyChoice || Boolean(dirtyCwd && dirtyCwd === trimmedCwd));
    const needsWorktreeBaseChoice = Boolean(repoDirty && !worktreeBase);

    React.useEffect(() => {
      if (!draft?.lockPermission || touchedRef.current.cwd || cwd.trim() || !firstRecentPath) return;
      setCwd(firstRecentPath);
    }, [draft?.lockPermission, cwd, firstRecentPath]);

    const defaultModelOption = modelOptions.find(m => m.id === profile.model);
    const defaultModelText = defaultModelOption?.label || profile.model || '\u540e\u7aef\u9ed8\u8ba4';
    const permissionNote = effectiveLoadingConfig
      ? '\u6b63\u5728\u8bfb\u53d6\u8bbe\u7f6e\u2026'
      : !profile.known
        ? '\u6682\u65f6\u65e0\u6cd5\u8bfb\u53d6\u9ed8\u8ba4\u6743\u9650\u3002'
        : `\u9ed8\u8ba4 ${PERMISSION_LABELS[profile.savedPermission] || '\u53ea\u8bfb'} \u00b7 \u4e0a\u9650 ${PERMISSION_LABELS[profile.ceiling]}`;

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
        void submission.hasPendingReceipt(values)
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
        setError(err?.message || '\u9009\u62e9\u6587\u4ef6\u5939\u5931\u8d25\u3002');
      } finally {
        setPicking(false);
      }
    }

    async function handleSubmit() {
      if (templateBusy || inflightRef.current || !canSubmit || pending || picking || effectiveLoadingConfig || !profile.enabled) return;
      if (verifyError) { setVerifyOpen(true); return; }
      if (needsWorktreeBaseChoice) {
        setError('当前仓库有未提交的改动，请先选择是否带上这些改动再派发。');
        return;
      }
      const payload = buildPayload();
      if (!payload.cwd) {
        setError('\u8bf7\u586b\u5199\u5de5\u4f5c\u76ee\u5f55\u3002');
        cwdInputRef.current?.focus?.();
        return;
      }
      if (!prompt.trim()) {
        setError('\u8bf7\u586b\u5199\u4efb\u52a1\u5185\u5bb9\u3002');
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
            new Error('\u6d3e\u53d1\u7ed3\u679c\u4e0d\u5b8c\u6574\uff0c\u8bf7\u5148\u68c0\u67e5\u4f1a\u8bdd\u5217\u8868\u786e\u8ba4\u662f\u5426\u5df2\u521b\u5efa\u3002'),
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
            onRefreshError?.('\u4efb\u52a1\u5df2\u53d7\u7406\uff0c\u4f1a\u8bdd\u5217\u8868\u6682\u65f6\u65e0\u6cd5\u5237\u65b0\u3002\u8bf7\u52ff\u91cd\u590d\u6d3e\u53d1\u3002');
          });
        }
      } catch (err) {
        if (revision !== revisionRef.current) return;
        if (err?.code === 'dirty-source-requires-choice') {
          setForceDirtyChoice(true);
          setWorktreeBase('');
          setError('仓库刚出现未提交的改动，请先选择是否带上这些改动后再派发。');
          return;
        }
        const msg = formatRunStartError(err);
        const needsReceipt = typeof submission?.needsReceipt === 'function' && submission.needsReceipt(payload);
        setError(needsReceipt ? `${msg} \u8bf7\u5148\u68c0\u67e5\u4f1a\u8bdd\uff0c\u539f\u6837\u91cd\u8bd5\u4f1a\u590d\u7528\u540c\u4e00\u8bf7\u6c42\u3002` : msg);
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
        if (err.code === 'template-not-found') setTemplates(list => list?.filter(t => t.id !== tpl.id));
        setError(formatRunStartError(err));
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
    'aria-label': '未提交改动处理方式', 'data-testid': 'agysub-dirty-worktree-choice' },
    h('p', { className: 'asub-dirty-choice-title' }, '当前仓库有未提交的改动，独立工作区要带上吗？'),
    h('div', { className: 'asub-dirty-choice-actions' }, choice('snapshot', '带上未提交改动'), choice('head', '不带未提交改动')),
    h('small', { className: 'asub-form-hint' }, '仅带上已跟踪文件的改动，新文件不会带过去。'));
}

export function verifyToggle(h, form, icon) {
  const count = form.verifyCommands.length;
  return h('button', { type: 'button', className: icon ? 'asub-pick-btn' : 'asub-verify-toggle',
    'aria-expanded': form.verifyOpen, 'aria-pressed': count > 0, 'aria-label': '验证命令',
    'data-testid': 'agysub-verify-toggle', onClick: () => form.toggleVerifyOpen()
  }, icon, h('span', { className: 'asub-pick-label' }, count ? '验证命令（' + count + '）' : '验证命令'));
}

export function verifyPanel(h, form) {
  if (!form.verifyOpen && !form.verifyError) return null;
  return h('div', { className: 'asub-verify-panel asub-home-panel' },
    form.verifyOpen && h('textarea', {
      name: 'verifyCommands', rows: 3, className: 'asub-verify-input', 'aria-label': '验证命令列表',
      'data-testid': 'agysub-verify-input', value: form.verifyText, onChange: e => form.editVerifyText(e.target.value),
      placeholder: '每行一条命令（1–8 条），例如：\nnpm test\nnode --test tests/app.test.mjs'
    }),
    form.verifyOpen && h('small', { className: 'asub-form-hint' }, '每行一条直接命令，最多 8 条。请去掉管道、重定向、&&、分号、反引号和变量展开。'),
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
    const hostNote = HOST_NOTES[hostKind] || HOST_NOTES.workbench;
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
          h('h2', { id: 'new-run-title' }, draft?.handoffSourceRunId || draft?.retryMode === 'handoff' ? '换后端继续' : '新建会话'),
          h('button', {
            type: 'button',
            className: 'asub-dialog-close',
            'aria-label': '\u5173\u95ed',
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
              '\u6267\u884c\u540e\u7aef'
            ),
            h('select', {
              name: 'backend', disabled: form.lockBackend,
              value: backend,
              onChange: e => chooseBackend(e.target.value)
            }, ...choices.map(c =>
              h('option', { key: c.key, value: c.key, disabled: !c.enabled }, c.enabled ? c.label : `${c.label}\uff08\u5df2\u505c\u7528\uff09`)
            )),
            backendInfo.fallback && backend === backendInfo.backend && !touchedRef.current.backend && backendInfo.note && h('small', {
              className: 'asub-form-hint asub-fallback-note',
              role: 'status',
              'data-testid': 'agysub-backend-fallback-note'
            }, displayNotice(backendInfo.note))
          ),
          !embedded && h('label', { className: 'asub-form-field' },
            h('span', { className: 'asub-form-label' }, '\u5f52\u5c5e\u5e73\u53f0'),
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
            title: '\u5207\u6362\u8d26\u53f7\u540e\u70b9\u51fb\u7acb\u5373\u89e3\u9664\u8be5\u540e\u7aef\u51b7\u5374',
            onClick: () => { void handleClearBackendCooldown(); }
          }, clearingCooldown ? '\u89e3\u9664\u4e2d\u2026' : '\u5df2\u5207\u53f7 \u00b7 \u89e3\u9664\u51b7\u5374')
        ),

        !embedded && h('div', { className: 'asub-form-host-bar' },
          h('small', { id: 'new-run-note', className: 'asub-form-subnote' }, hostNote),
          showLinkConv && h('label', { className: 'asub-form-check asub-form-link-conv' },
            h('input', {
              type: 'checkbox',
              name: 'linkConversation',
              checked: linkConversation,
              onChange: e => toggleLinkConversation(e.target.checked)
            }),
            h('span', null, sourceConvId && association !== 'current'
              ? `关联原对话（#${sourceConvId.slice(0, 8)}）` : '关联到当前对话')
          ),
          showWake && h('label', { className: 'asub-form-check' },
            h('input', { type: 'checkbox', name: 'notifyOnComplete', checked: notifyOnComplete,
              onChange: e => toggleWake(e.target.checked) }),
            h('span', null, '完成后唤醒原对话主代理')
          )
        ),
        linkedToOriginal && props.returnConvId && props.returnConvId !== sourceConvId && h('div', { className: 'asub-form-hint', role: 'status' },
          '原样重试仍归属原对话。改为关联当前对话会派发新任务。',
          h('button', { type: 'button', disabled: pending, onClick: () => changeAssociation('current') }, '改为关联当前对话')
        ),

        // Row 2: 本次模型 + 推理强度
        h('div', { className: 'asub-form-grid' },
          h('label', { className: 'asub-form-field' },
            h('span', { className: 'asub-form-label' }, '\u672c\u6b21\u6a21\u578b'),
            h('select', {
              name: isCustomModel ? 'modelPreset' : 'model',
              value: profile.modelOverride ? modelSelect : '',
              disabled: !profile.modelOverride,
              onChange: e => chooseModel(e.target.value)
            },
              h('option', { value: '' }, `\u6cbf\u7528\u9ed8\u8ba4\uff08${defaultModelText}\uff09`),
              ...modelOptions.map(m =>
                h('option', { key: m.id, value: m.id }, m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id)
              ),
              h('option', { value: CUSTOM_MODEL_SENTINEL }, '\u81ea\u5b9a\u4e49\u6a21\u578b ID\u2026')
            ),
            !profile.modelOverride && h('small', { className: 'asub-form-hint' }, '\u5df2\u6309\u5168\u5c40\u8bbe\u7f6e\u9501\u5b9a\u9ed8\u8ba4\u6a21\u578b'),
            profile.modelOverride && isCustomModel && h('input', {
              name: 'model',
              className: 'asub-form-custom-model',
              value: customModel,
              placeholder: '\u8f93\u5165\u81ea\u5b9a\u4e49\u6a21\u578b ID',
              onChange: e => editCustomModel(e.target.value)
            })
          ),
          h('label', { className: 'asub-form-field' },
            h('span', { className: 'asub-form-label' }, '\u63a8\u7406\u5f3a\u5ea6'),
            h('select', {
              name: 'effort',
              value: effectiveEffort,
              disabled: effortOptions.length === 0,
              onChange: e => chooseEffort(e.target.value)
            },
              h('option', { value: '' }, '\u6cbf\u7528\u9ed8\u8ba4'),
              ...effortOptions.map(opt =>
                h('option', { key: opt, value: opt }, effortOptionLabel(opt))
              )
            ),
            effortOptions.length === 0 && h('small', {
              className: 'asub-form-hint',
              'data-testid': 'agysub-effort-unsupported-hint'
            }, isCustomModel
              ? '\u81ea\u5b9a\u4e49\u6a21\u578b\u6682\u4e0d\u63d0\u4f9b\u9884\u8bbe\u63a8\u7406\u5f3a\u5ea6\uff0c\u5c06\u6cbf\u7528\u540e\u7aef\u9ed8\u8ba4\u3002'
              : '\u5f53\u524d\u540e\u7aef\u6216\u6a21\u578b\u4e0d\u652f\u6301\u8c03\u8282\u63a8\u7406\u5f3a\u5ea6\uff0c\u5c06\u6cbf\u7528\u9ed8\u8ba4\u3002')
          )
        ),

        // Row 3: 工作目录 + 最近项目
        h('div', { className: 'asub-form-field' },
          h('label', { htmlFor: 'asub-new-run-cwd', className: 'asub-form-label' }, '\u5de5\u4f5c\u76ee\u5f55'),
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
            }, picking ? '\u9009\u62e9\u4e2d\u2026' : '\u9009\u62e9\u6587\u4ef6\u5939')
          ),
          !(embedded && draft?.handoffSourceRunId) && recentWorkspaces.length > 0 && h('div', { className: 'asub-cwd-chips', 'aria-label': '\u6700\u8fd1\u9879\u76ee' },
            h('span', { className: 'asub-cwd-chips-label' }, '\u6700\u8fd1\u9879\u76ee'),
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
            h('span', { className: 'asub-form-label' }, '\u6743\u9650'),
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
            }, `\u5f53\u524d\u540e\u7aef\u4e0d\u652f\u6301\u9501\u5b9a\u7684\u300c${PERMISSION_LABELS[draft?.permission] || draft?.permission}\u300d\u6743\u9650\uff0c\u5df2\u89e3\u9664\u9501\u5b9a\u5e76\u56de\u843d\u4e3a\u300c${PERMISSION_LABELS[effectivePermission] || effectivePermission}\u300d\uff0c\u53ef\u81ea\u884c\u8c03\u6574\u3002`),
            h('small', { className: 'asub-form-hint' }, [PERMISSION_DESCRIPTIONS[effectivePermission], permissionNote].filter(Boolean).join(' · '))
          ),
          h('div', { className: 'asub-form-field asub-form-options' },
            h('div', { className: 'asub-form-flags' },
              inheritance ? h('span', { role: 'status' }, '已选择继承改动 · 独立工作区')
                : form.canWorktree && h('label', { className: 'asub-form-check' },
                h('input', {
                  type: 'checkbox',
                  name: 'worktree',
                  checked: worktree,
                  onChange: e => toggleWorktree(e.target.checked)
                }),
                h('span', null, '使用独立工作区')
              ),
              showWebSearch && h('label', { className: 'asub-form-check' },
                h('input', {
                  type: 'checkbox',
                  name: 'allowWebSearch',
                  checked: allowWebSearch,
                  onChange: e => toggleWebSearch(e.target.checked)
                }),
                h('span', null, '\u5141\u8bb8\u8054\u7f51\u68c0\u7d22')
              )
            ),
            !inheritance && form.canWorktree && h('small', { className: 'asub-form-hint asub-worktree-hint' }, WORKTREE_DESCRIPTION),
            !inheritance && draft?.worktreeFromSessionId && h('small', { role: 'status' }, '已改为仅带摘要，新会话看不到未合并的改动。')
          )
        ),

        dirtyChoice(h, form),

        // Row 5: 任务内容
        h('label', { className: 'asub-form-field' },
          h('span', { className: 'asub-form-label' }, '\u4efb\u52a1\u5185\u5bb9'),
          h('textarea', {
            ref: promptInputRef,
            name: 'prompt',
            rows: 4,
            required: true,
            value: prompt,
            placeholder: '\u63cf\u8ff0\u9700\u8981\u5b50\u667a\u80fd\u4f53\u5b8c\u6210\u7684\u4efb\u52a1\u2026 (\u2318+Enter \u6d3e\u53d1)',
            onChange: e => editPrompt(e.target.value)
          })
        ),

        h('div', { className: 'asub-verify-box' }, verifyToggle(h, form), verifyPanel(h, form)),

        form.templates === false && h('button', { type: 'button', onClick: form.retryTemplates }, '重新加载模板'),
        form.activeTemplate && h('p', { role: 'status' },
          '模板：', form.activeTemplate.name || (form.templates || []).find(t => t.id === form.activeTemplate.id)?.name, form.lockHost && '（只读，隔离记忆）',
          form.lockHost && !form.lockBackend && '。没有主代理，按默认后端选，可切换后端。',
          h('button', { type: 'button', onClick: () => form.clearTemplate() }, '不用模板')),
        changedDraft && h('p', { className: 'note', role: 'status' }, '\u8bbe\u7f6e\u5df2\u53d8\u66f4\uff0c\u5df2\u6309\u5f53\u524d\u4e0a\u9650\u8c03\u6574\u8349\u7a3f\uff0c\u4e0d\u4f1a\u590d\u7528\u65e7\u8bf7\u6c42\u3002'),
        !effectiveLoadingConfig && !profile.enabled && h('p', { className: 'err', role: 'status' }, '\u5f53\u524d\u540e\u7aef\u5df2\u505c\u7528\uff0c\u8bf7\u6539\u9009\u5176\u4ed6\u540e\u7aef\u6216\u5728\u8bbe\u7f6e\u4e2d\u542f\u7528\u3002'),
        matchedReceipt && h('p', { className: 'note', role: 'status' }, '\u4e0e\u4e0a\u6b21\u672a\u786e\u8ba4\u7684\u8bf7\u6c42\u76f8\u540c\uff0c\u70b9\u51fb\u6d3e\u53d1\u4f1a\u590d\u7528\u540c\u4e00\u8bf7\u6c42\uff0c\u4e0d\u4f1a\u91cd\u590d\u521b\u5efa\u4f1a\u8bdd\u3002'),
        error && h('p', { className: 'err', role: 'alert' }, displayNotice(error)),

        h('footer', { className: 'asub-dialog-foot' },
          h('button', {
            type: 'button',
            disabled: pending || picking,
            onClick: () => onClose?.()
          }, '\u53d6\u6d88'),
          h('button', {
            type: 'submit',
            className: 'primary',
            disabled: submitBlocked
          }, pending ? '\u6d3e\u53d1\u4e2d\u2026' : '\u6d3e\u53d1')
        )
      )
    );
  };
}
