import { createTranslator, msg } from '../i18n/core.mjs';

export const CONTROL_NAMES = Object.freeze({ composer: msg('输入框'), model: msg('模型按钮'), newChat: msg('新对话按钮') });
export const TASK_NAMES = Object.freeze({ new: msg('新任务'), reply: msg('续聊任务'), image: msg('贴图') });
const chinese = createTranslator({ locale: 'zh-CN' });

/** Inside the state directory. */
export const GEMINI_VERSION_FILE = 'gemini-version-check.json';
export const GEMINI_VERSION_RE = /^\d+(?:\.\d+){1,5}$/;

export function parseVersionCheck(text) {
  let raw;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== 'object' || !GEMINI_VERSION_RE.test(raw.version || '')) return null;
  const tasks = {};
  for (const kind of Object.keys(TASK_NAMES)) if (Number.isFinite(raw.tasks?.[kind])) tasks[kind] = raw.tasks[kind];
  const controls = list => (Array.isArray(list) ? list.filter(name => Object.hasOwn(CONTROL_NAMES, name)) : []);
  const missing = raw.result === 'problem' ? controls(raw.missing) : [];
  return {
    version: raw.version,
    result: raw.result === 'passed' ? 'passed' : missing.length ? 'problem' : '',
    missing,
    told: controls(raw.told),
    checkedAt: Number.isFinite(raw.checkedAt) ? raw.checkedAt : 0,
    tasks
  };
}

/** One line for the settings page and for `tensa doctor`. */
export function versionCheckText(state, t = chinese) {
  if (!state?.version) return '';
  const names = (table, keys) => keys.map(key => t.render(table[key])).join(t('、'));
  const missing = names(CONTROL_NAMES, state.missing || []);
  const worked = names(TASK_NAMES, Object.keys(TASK_NAMES).filter(kind => state.tasks?.[kind]));
  if (state.result === 'problem') {
    return t`Gemini ${state.version}：界面里认不出${missing}，派任务可能失败。` + (worked ? t`不过这个版本上真实成功过${worked}。` : '');
  }
  const look = state.result === 'passed' ? t('界面检查通过') : t('界面还没检查');
  return worked ? t`Gemini ${state.version}：${look}；真实成功过${worked}。` : t`Gemini ${state.version}：${look}；还没有真实任务成功过。`;
}
