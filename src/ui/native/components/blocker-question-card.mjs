import { t, useUiLocale } from '../../../i18n/ui.mjs';
import { extractBlockerFromRun, formatBlockerReply } from '../../../shared/blocker.mjs';

const excluded = new Set(['waiting_approval', 'approval_required', 'auth_required', 'paused_quota',
  'completed', 'delivery-unknown', 'submission-unknown', 'pre-send-ax-error', 'click-send-ax-error',
  'quota-exceeded', 'backend-quota-cooldown']);

export function getBlockerQuestion(run, events, row) {
  if (run?.status !== 'input_required') return null;
  const list = Array.isArray(events) ? events : [];
  const phase = list.findLast(e => e?.itemId === 'status_line')?.payload?.phase;
  if ([phase, run.statusPhase, run.errorCode, row?.latestStatusPhase, row?.latestRunStatus, row?.status,
    row?.latestErrorCode].some(value => excluded.has(value))) return null;
  return extractBlockerFromRun(run, list);
}

const drafts = new Map();
const DRAFT_TTL = 30 * 60_000;
const listeners = new Set();
let nextRevision = 0;

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify() {
  for (const listener of listeners) listener();
}

export function clearBlockerDrafts(sessionId) {
  for (const key of drafts.keys()) {
    if (JSON.parse(key)[0] === sessionId) drafts.delete(key);
  }
  notify();
}

export function resetBlockerDrafts() {
  drafts.clear();
  // Revisions must remain unique even across a reset with a pending receipt.
  notify();
}

function remember(key, entry) {
  drafts.delete(key);
  drafts.set(key, entry);
  if (drafts.size > 32) drafts.delete(drafts.keys().next().value);
}

export function createBlockerQuestionCard({ R, h }) {
  return function BlockerQuestionCard({ sessionId, runId, blocker, sending, sendPrompt, openComposer, onChange }) {
    useUiLocale(R);
    const prefix = R.useId?.() ?? 'asub-question-' + blocker.questionId;
    const headingId = prefix + '-heading';
    const key = sessionId && blocker.questionId ? JSON.stringify([sessionId, blocker.questionId]) : null;
    const questionSignature = JSON.stringify(blocker.questions);
    const [local, setLocal] = R.useState(null);
    // A receipt can arrive after switching away and mounting another copy of this card.
    const saved = R.useSyncExternalStore(subscribe, () => key ? drafts.get(key) : local, () => null);
    const entry = saved && saved.runId === runId && saved.questionSignature === questionSignature
      && Date.now() - saved.updatedAt < DRAFT_TTL ? saved : null;
    const answers = entry?.answers ?? {};
    const mounted = R.useRef(null);
    mounted.current = { key, runId, questionSignature, entry };
    R.useLayoutEffect(() => () => { mounted.current = null; }, []);
    R.useLayoutEffect(() => {
      if (!key || !saved || drafts.get(key) !== saved) return;
      if (entry) remember(key, entry);
      else {
        drafts.delete(key);
        notify();
      }
    }, [key, saved, entry]);
    const [empty, setEmpty] = R.useState(false);
    const busy = R.useRef(false);
    const customInputRefs = R.useRef([]);
    const fieldsetRefs = R.useRef([]);

    function currentDraft() {
      const active = mounted.current;
      if (!active || active.key !== key || active.runId !== runId || active.questionSignature !== questionSignature) return false;
      const current = key ? drafts.get(key) : active.entry;
      if (current?.revision !== entry?.revision) return false;
      if (!current) return true;
      if (current.runId !== runId || current.questionSignature !== questionSignature) return false;
      if (Date.now() - current.updatedAt < DRAFT_TTL) return true;
      if (key) {
        drafts.delete(key);
        notify();
      } else {
        setLocal(null);
      }
      setEmpty(true);
      return false;
    }
    function change(id, patch) {
      if (!currentDraft()) return;
      setEmpty(false);
      onChange?.();
      const next = {
        runId, questionSignature, revision: ++nextRevision, updatedAt: Date.now(),
        answers: { ...answers, [id]: { ...answers[id], ...patch } }
      };
      if (!key) return setLocal(next);
      for (const [id, draft] of drafts) {
        if (next.updatedAt - draft.updatedAt >= DRAFT_TTL) drafts.delete(id);
      }
      remember(key, next);
      notify();
    }
    function reply() {
      if (!currentDraft()) return '';
      const text = formatBlockerReply(blocker, answers, t);
      setEmpty(!text);
      return text;
    }
    async function submit(e) {
      e.preventDefault();
      if (sending || busy.current) return;
      const text = reply();
      if (!text) return;
      const revision = entry.revision;
      busy.current = true;
      try {
        if (await sendPrompt(text) !== true) return;
        if (!key) {
          setLocal(prev => prev?.revision === revision ? null : prev);
          return;
        }
        const current = drafts.get(key);
        if (current?.runId === runId && current?.revision === revision) {
          drafts.delete(key);
          notify();
        }
      } finally {
        busy.current = false;
      }
    }
    const questions = Array.isArray(blocker?.questions) ? blocker.questions : [];
    const firstQuestion = questions[0]?.question || '';
    return h('form', {
      className: 'asub-blocker-card', 'data-testid': 'agysub-blocker-card',
      'aria-labelledby': headingId, onSubmit: submit
    },
      h('strong', { id: headingId }, t('等待你答复')),
      blocker?.summary && blocker.summary !== firstQuestion && h('div', null, blocker.summary),
      ...questions.map((q, i) => {
        const name = prefix + '-q' + i;
        const { selected = [], custom = '' } = answers[q.id] || {};
        return h('fieldset', { key: q.id, ref: el => { fieldsetRefs.current[i] = el; }, disabled: sending },
          h('legend', null, q.multiSelect ? t`${i + 1}. ${q.question}（可多选）` : `${i + 1}. ${q.question}`),
          ...(Array.isArray(q.options) ? q.options : []).map((opt, j) => {
            const id = name + '-opt' + j;
            return h('div', { key: opt.id, className: 'asub-blocker-option' },
              h('input', {
                type: q.multiSelect ? 'checkbox' : 'radio', id, name, value: opt.id,
                checked: selected.includes(opt.id),
                onChange: e => change(q.id, { selected: !q.multiSelect ? [opt.id]
                  : e.target.checked ? [...selected, opt.id] : selected.filter(v => v !== opt.id) })
              }),
              h('label', { htmlFor: id }, opt.label, opt.description && h('small', null, opt.description))
            );
          }),
          q.allowCustom !== false && h('div', { className: 'asub-blocker-custom' },
            h('label', { htmlFor: name + '-custom' }, q.options?.length ? t('补充说明') : t('你的答复')),
            h('input', {
              ref: el => { customInputRefs.current[i] = el; },
              type: 'text', id: name + '-custom', value: custom, autoComplete: 'off',
              onChange: e => change(q.id, { custom: e.target.value }),
              onKeyDown: e => {
                if (e.key !== 'Enter') return;
                if (e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229) {
                  e.preventDefault();
                  return;
                }
                if (e.metaKey || e.ctrlKey) {
                  e.preventDefault();
                  void submit(e);
                  return;
                }
                if (questions.length > 1) {
                  const isAnsweredAt = idx => {
                    const qItem = questions[idx];
                    const a = answers[qItem.id] || {};
                    const c = idx === i ? String(e.target?.value ?? a.custom ?? '') : String(a.custom ?? '');
                    return (Array.isArray(a.selected) && a.selected.length > 0) || Boolean(c.trim());
                  };
                  const nextUnanswered = questions.findIndex((_, idx) => idx > i && !isAnsweredAt(idx));
                  const anyUnanswered = nextUnanswered >= 0
                    ? nextUnanswered
                    : questions.findIndex((_, idx) => idx !== i && !isAnsweredAt(idx));
                  if (anyUnanswered >= 0) {
                    e.preventDefault();
                    const targetInput = customInputRefs.current[anyUnanswered]
                      || fieldsetRefs.current[anyUnanswered]?.querySelector?.('input:not([disabled])');
                    targetInput?.focus?.();
                  }
                }
              }
            })
          )
        );
      }),
      blocker.requestedImages?.length > 0 && h('div', { className: 'asub-blocker-images' },
        ...blocker.requestedImages.map(path => h('code', { key: path }, path)),
        h('div', null, t('如需附带图片，请确认路径后在原宿主或新任务中附上'))
      ),
      blocker.truncated && h('div', { className: 'asub-composer-notice' }, t('问题或选项较多，已仅展示前 5 问 / 6 项')),
      empty && h('div', { role: 'alert' }, t('请至少选择一个选项或输入补充说明')),
      h('div', { className: 'asub-composer-actions' },
        h('button', {
          type: 'submit', className: 'asub-btn asub-btn-primary asub-btn-sm',
          'data-testid': 'agysub-blocker-submit', disabled: sending
        }, t('发送答复')),
        h('button', {
          type: 'button', className: 'asub-btn asub-btn-secondary asub-btn-sm',
          'data-testid': 'agysub-blocker-fill', disabled: sending,
          onClick: () => { if (currentDraft()) openComposer(formatBlockerReply(blocker, answers, t)); }
        }, t('改用输入框'))
      )
    );
  };
}
