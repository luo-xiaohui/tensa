const original = source => source;

export function joinTask(instructions, prompt) {
  return instructions.trim() ? instructions + '\n\n---\n\n' + prompt : prompt;
}

export function assertTemplateOperation(params, operation = params.operation ?? 'run', t = original) {
  if (params.template !== undefined && (operation !== 'run' || params.sessionId !== undefined)) {
    throw Object.assign(new Error(t('模板只能用于新建任务，请去掉 sessionId 并使用 run。')), { code: 'template-on-resume' });
  }
}

export function assertTemplateCapability(capabilities, method, params, t = original) {
  if (method === 'subagent_run' && params.template !== undefined && capabilities?.templatesV1 !== true) {
    throw Object.assign(new Error(t('当前服务版本不支持模板，请更新并重启服务。')), { code: 'template-backend-incompatible' });
  }
}
