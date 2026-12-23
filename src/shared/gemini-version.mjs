export const CONTROL_NAMES = Object.freeze({ composer: '输入框', model: '模型按钮', newChat: '新对话按钮' });
export const TASK_NAMES = Object.freeze({ new: '新任务', reply: '续聊', image: '贴图' });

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
export function versionCheckText(state) {
  if (!state?.version) return '';
  const missing = (state.missing || []).map(name => CONTROL_NAMES[name]).join('、');
  const worked = Object.keys(TASK_NAMES).filter(kind => state.tasks?.[kind]).map(kind => TASK_NAMES[kind]).join('、');
  if (state.result === 'problem') {
    return `Gemini ${state.version}：界面里认不出${missing}，派任务可能失败。${worked ? `不过这个版本上真实成功过${worked}。` : ''}`;
  }
  const look = state.result === 'passed' ? '界面检查通过' : '界面还没检查';
  return `Gemini ${state.version}：${look}；${worked ? `真实成功过${worked}` : '还没有真实任务成功过'}。`;
}
