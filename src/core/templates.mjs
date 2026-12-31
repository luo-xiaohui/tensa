import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod/v3';
import { ACTIVE_BACKENDS, PERMISSION_LEVELS } from '../shared/constants.mjs';
import { ORIGINAL_TASK } from './request-identity.mjs';
import { FALLBACK_BACKEND_ORDER, freshProbes } from '../shared/backend-fallback.mjs';
import { quotaModel } from '../shared/gemini-models.mjs';
import { inferModelFamily } from '../shared/handoff-contract.mjs';
import { resolveModelAndEffort } from '../shared/profiles.mjs';
import { joinTask } from '../shared/template-contract.mjs';

export const REVIEW_FAMILY = Symbol('reviewFamily');

const REVIEW = Object.freeze({
  id: 'cross-review', builtin: true, name: '跨家审查',
  whenToUse: '需要另一模型家族独立检查改动、找出可复现的问题时使用。',
  backend: '', model: '', effort: '', permission: 'read-only', worktree: false, isolateMemory: true,
  instructions: '请独立做只读审查。每条问题写明严重程度（P0–P3）、文件:行号、触发步骤和最小修法。没查实的写“没验证”。没有问题就明说，不凑数。'
});

const MAX = 50;
const draft = z.object({
  name: z.string().trim().min(1).max(60),
  whenToUse: z.string().max(200).default(''),
  backend: z.enum(['', ...ACTIVE_BACKENDS]).default(''),
  model: z.string().regex(/^(?:[\w.][\w.\[\]-]{0,127})?$/).default(''),
  effort: z.string().regex(/^[\w-]{0,32}$/).default(''),
  permission: z.enum(PERMISSION_LEVELS),
  instructions: z.string().max(4000).default(''),
  worktree: z.boolean().default(false)
}).strict();
const stored = draft.extend({
  id: z.string().regex(/^tpl_[\w-]+$/), createdAt: z.number(), updatedAt: z.number()
});
const fileSchema = z.object({ version: z.literal(1), templates: z.array(stored).max(MAX) }).strict();

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

export class TemplateStore {
  constructor(stateDir) {
    this.stateDir = stateDir;
  }

  read() {
    const file = join(this.stateDir, 'templates.json');
    try {
      const { templates } = fileSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
      if (new Set([REVIEW.name, ...templates.map(t => t.name)]).size === templates.length + 1 &&
          new Set(templates.map(t => t.id)).size === templates.length) return templates;
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      if (err.code) throw err;
    }
    try { renameSync(file, file + '.bad-' + randomUUID()); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    return [];
  }

  write(templates) {
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const file = join(this.stateDir, 'templates.json');
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(tmp, JSON.stringify({ version: 1, templates }), { flag: 'wx', mode: 0o600 });
      renameSync(tmp, file);
    } catch (err) {
      if (err.code !== 'EEXIST') rmSync(tmp, { force: true });
      throw err;
    }
  }

  list() {
    return [REVIEW, ...this.read().sort((a, b) => b.updatedAt - a.updatedAt)];
  }

  save(input) {
    if (input?.id === REVIEW.id) fail('template-builtin', '内置模板无法修改。');
    const result = draft.safeParse(input);
    if (!result.success) fail('template-invalid', '请检查模板名称、字段和长度。');
    const templates = this.read();
    const { name } = result.data;
    if (name === REVIEW.name || templates.some(t => t.name === name)) fail('template-name-taken', '模板名称已被使用。');
    if (templates.length >= MAX) fail('template-limit', '最多保存 50 个模板。');
    const now = Date.now();
    const template = { id: 'tpl_' + randomUUID(), ...result.data, createdAt: now, updatedAt: now };
    this.write([template, ...templates]);
    return template;
  }

  remove(id) {
    if (id === REVIEW.id) fail('template-builtin', '内置模板无法删除。');
    const templates = this.read();
    const rest = templates.filter(t => t.id !== id);
    if (rest.length === templates.length) return false;
    this.write(rest);
    return true;
  }

  resolve(orch, { id, hostKind, hostModel }, overrides = {}) {
    const item = id === REVIEW.id ? REVIEW : this.read().find(t => t.id === id);
    if (!item) fail('template-not-found', '找不到这个模板。');
    const { backend, model, effort, permission, worktree, isolateMemory = false, instructions } = item;
    const route = item.builtin ? reviewer(orch, hostKind, hostModel, overrides) : { backend, model, effort };
    return { ...route, permission, worktree, isolateMemory, instructions };
  }
}

function assertReviewLocks(params) {
  if ((params.permission !== undefined && params.permission !== 'read-only') ||
      (params.isolateMemory !== undefined && params.isolateMemory !== true)) {
    fail('template-locked', '跨家审查固定使用只读权限和隔离记忆。');
  }
}

function reviewer(orch, hostKind, hostModel, params) {
  assertReviewLocks(params);
  const family = inferModelFamily(hostKind === 'antigravity' ? 'agy' : hostKind, hostModel);
  if (!family && hostKind !== 'workbench' && !params.backend) fail('template-family-unknown', '无法判断主代理的模型家族，请显式指定 backend。');
  const settings = orch.settingsStore.get();
  const probes = freshProbes(orch.probeCache);
  const order = params.backend ? [params.backend] : new Set([settings.global.defaultBackend, ...FALLBACK_BACKEND_ORDER]);
  for (const backend of order) {
    if (!orch.backends[backend] || !settings.platforms[backend]?.enabled ||
        (params.worktree && backend === 'gemini-desktop') || probes?.[backend]?.available === false) continue;
    const { model, effort } = resolveModelAndEffort({ backend, requestedModel: params.backend ? params.model : undefined, settings });
    const candidate = inferModelFamily(backend, model);
    if (hostKind !== 'workbench' && (!candidate || candidate === family)) continue;
    orch.checkBackendAccount?.(backend, { force: true, reason: 'admission' });
    if (!orch.quotaGuard.getActive(backend, Date.now(), quotaModel(backend, model))) return { backend, model, effort };
  }
  fail('template-no-reviewer', '当前没有可用的其他模型家族后端。');
}

export function expandTemplate(orch, params) {
  const { template, ...request } = params;
  const resolved = orch.templates.resolve(orch, {
    id: template, hostKind: params.ownerKey || params.hostKind, hostModel: params.hostModel
  }, params);
  const { instructions, ...defaults } = resolved;
  if (template === REVIEW.id && !params.backend) delete request.model;
  for (const [key, value] of Object.entries(defaults)) {
    if (request[key] === undefined && value !== '' && value !== false) request[key] = value;
  }
  // agy can change families if policy starts enforcing a different default before admission.
  if (template === REVIEW.id && resolved.backend === 'agy') {
    request[REVIEW_FAMILY] = inferModelFamily(resolved.backend, resolved.model);
  }
  return composeTask({ ...request, instructions, templateId: template });
}

// Both entry points retain the unmodified task through attribution and receipt lookup.
export function composeTask(params) {
  const { instructions, prompt } = params;
  if (instructions === undefined || typeof prompt !== 'string' || !prompt.trim()) return params;
  const request = { ...params, [ORIGINAL_TASK]: prompt, prompt: joinTask(instructions, prompt) };
  if (params.templateId === REVIEW.id) {
    assertReviewLocks(params);
    request.permission = 'read-only';
    request.isolateMemory = true;
  }
  return request;
}
