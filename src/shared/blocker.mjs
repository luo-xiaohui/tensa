// Shared by the daemon and the browser. Only business questions cross this boundary.
export const MAX_BLOCKER_QUESTIONS = 5;
export const MAX_BLOCKER_OPTIONS = 6;
export const MAX_TEXT_LEN = 600;
export const MAX_SUMMARY_LEN = 400;

const identity = s => s;
const string = value => typeof value === 'string' ? value.trim() : '';
const array = value => Array.isArray(value) ? value : [];

function securityRequest(value) {
  if (!value || typeof value !== 'object') return false;
  return [value.kind, value.type, value.status, value.method, value.errorCode].some(tag =>
    /approval|permission|authoriz|authenticat|(?:^|[_.\/-])auth(?:$|[_.\/-])|审批|授权/i.test(string(tag))) ||
    ['approval', 'permissions', 'permission', 'auth', 'requiresApproval', 'requires_approval',
      'autoApprove', 'auto_approve', 'autoAuthorize', 'auto_authorize', 'isSecret', 'is_secret'].some(key => Boolean(value[key]));
}

function asksForAccess(text) {
  return /(?:请|是否|需要)(?:用户)?(?:批准|授权|授予权限|允许访问|允许执行)|(?:权限|安全)审批/.test(text) ||
    /\b(?:approve|authorize|grant) (?:this |the )?(?:command|action|access|permissions?|execution|request)\b|(?:permission|approval) required/i.test(text) ||
    /["'](?:kind|type)["']\s*:\s*["'](?:approval|permission|auth)["']/i.test(text);
}

// IDs are protocol tokens. Never echo arbitrary free text as an identifier.
function identifier(value, fallback, used = new Set()) {
  let id = /^[a-z0-9][a-z0-9_.:-]{0,127}$/i.test(value) ? value : fallback;
  if (used.has(id)) {
    id = fallback;
    while (used.has(id)) id += '_';
  }
  used.add(id);
  return id;
}

function imageNames(paths, redact) {
  const names = new Set();
  for (const path of array(paths)) {
    if (typeof path !== 'string' || path !== path.trim() || path.length > 1024 ||
        /[\\\x00-\x1f\x7f`:*?<>|]/.test(path) || path.split('/').some(part => !part || part.startsWith('.')) ||
        !/\.(?:png|jpe?g|webp)$/i.test(path) || redact(path) !== path) continue;
    names.add(path);
    if (names.size === 8) break;
  }
  return [...names];
}

export function normalizeBlocker(raw, { fallbackQuestion = '', runId = '', redact = identity } = {}) {
  if (securityRequest(raw) || securityRequest(raw?.blocker)) return null;
  const data = raw?.blocker ?? raw ?? {};
  const source = array(data.questions);
  const requestedImages = imageNames(data.requestedImages ?? data.requested_images, redact);
  let truncated = data.truncated === true || source.length > MAX_BLOCKER_QUESTIONS;
  const clean = (value, limit = MAX_TEXT_LEN) => {
    const text = redact(string(value)).trim();
    if (text.length <= limit) return text;
    truncated = true;
    return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
  };
  const token = value => redact(string(value));
  const questions = [], ids = new Set();
  function addQuestion(item, text) {
    const options = [], optionIds = new Set();
    const choices = array(item.options);
    if (choices.length > MAX_BLOCKER_OPTIONS) truncated = true;
    for (const choice of choices) {
      if (securityRequest(choice)) return false;
      const label = clean(typeof choice === 'string' ? choice : choice?.label);
      if (!label) continue;
      const description = clean(choice.description);
      if (asksForAccess(label) || asksForAccess(description)) return false;
      options.push({
        id: identifier(token(choice.id), 'opt' + (options.length + 1), optionIds),
        label, description
      });
      if (options.length === MAX_BLOCKER_OPTIONS) break;
    }
    questions.push({
      id: identifier(token(item.id), 'q' + (questions.length + 1), ids),
      question: text,
      multiSelect: (item.multiSelect ?? item.multi_select) === true,
      allowCustom: (item.allowCustom ?? item.allow_custom ?? item.isOther) !== false,
      options
    });
    return true;
  }
  for (const item of source) {
    if (securityRequest(item)) return null;
    const text = clean(typeof item === 'string' ? item : item?.question);
    if (!text) continue;
    if (asksForAccess(text) || !addQuestion(item, text)) return null;
    if (questions.length === MAX_BLOCKER_QUESTIONS) break;
  }
  if (!questions.length) {
    const text = clean(string(data.question) || string(data) || string(fallbackQuestion) ||
      (requestedImages.length ? '请补充所需图片。' : ''));
    if (!text || asksForAccess(text) || !addQuestion(data, text)) return null;
  }
  const summary = clean(string(data.summary) || questions[0].question, MAX_SUMMARY_LEN);
  if (asksForAccess(summary)) return null;
  return {
    kind: 'question',
    questionId: identifier(token(data.questionId ?? data.question_id), identifier(token(runId), 'q1')),
    summary, questions, requestedImages, truncated
  };
}

export function extractBlockerFromRun(run, events = [], { redact = identity } = {}) {
  if (run?.status !== 'input_required' || run.errorCode === 'invalid-blocker' ||
      run.errorCode === 'delivery-unknown' || run.errorCode === 'submission-unknown' ||
      run.errorCode === 'pre-send-ax-error' || run.errorCode === 'click-send-ax-error' ||
      run.errorCode === 'cua-daemon-unavailable' ||
      securityRequest({ kind: run.kind, errorCode: run.errorCode })) return null;
  const opts = { runId: run.runId, redact };
  const latest = array(events).findLast(event => event?.type === 'blocker_question');
  if (latest) return normalizeBlocker(latest.payload, opts);
  for (const text of [string(run.finalText), string(run.errorMessage)]) {
    for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
      let parsed;
      try { parsed = JSON.parse(match[1]); } catch { continue; }
      if (securityRequest(parsed)) return null;
      const hasExplicit = Boolean(
        (parsed?.blocker && typeof parsed.blocker === 'object') ||
        (Array.isArray(parsed?.questions) && parsed.questions.length > 0) ||
        (Array.isArray(parsed?.requested_images) && parsed.requested_images.length > 0) ||
        (Array.isArray(parsed?.requestedImages) && parsed.requestedImages.length > 0)
      );
      if (hasExplicit) {
        const intro = text.slice(0, match.index).replace(/待补图片（未发送）\s*$/, '').trim();
        return normalizeBlocker(parsed, { ...opts, fallbackQuestion: intro });
      }
    }
  }
  return normalizeBlocker({ question: string(run.finalText) || string(run.errorMessage) }, opts);
}

// answers[q.id] = { selected: ['opt1', ...], custom: '...' }. Only offered IDs become selections.
export function formatBlockerReply(blocker, answers = {}, t = source => source) {
  const lines = [];
  for (const q of normalizeBlocker(blocker)?.questions ?? []) {
    const answer = Array.isArray(answers) ? answers.find(a => a?.id === q.id || a?.questionId === q.id) : answers?.[q.id];
    const selected = answer?.selected ?? answer?.selectedIds ?? answer?.selectedOptionIds ?? answer?.optionIds ?? answer;
    const ids = Array.isArray(selected) ? selected : [selected];
    const labels = q.options.filter(o => ids.includes(o.id)).map(o => o.label);
    if (!q.multiSelect) labels.splice(1);
    const custom = q.allowCustom ? string(answer?.custom ?? answer?.customText ?? answer?.text ??
      (labels.length ? '' : answer)) : '';
    if (!labels.length && !custom) continue;
    lines.push(`${lines.length + 1}. ${q.question}\n` +
      [labels.length ? t('选择了') + labels.join(t('、')) : '', custom ? t('补充说明：') + custom : ''].filter(Boolean).join('\n'));
  }
  return lines.length ? t('以下是我对上轮问题的答复。') + '\n' + lines.join('\n\n') : '';
}
