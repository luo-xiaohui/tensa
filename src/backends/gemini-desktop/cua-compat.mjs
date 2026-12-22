import { realpath, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { redactText } from '../../shared/redact.mjs';

const run = promisify(execFile);
const session = 'agy-cua-check';
const target = { pid: 123, window_id: 456 };
const state = { ...target, include_screenshot: false, timeout_ms: 12000 };
const paste = { ...target, keys: ['cmd', 'v'], element_token: 's00000001:2' };
export const HEALTH_INCLUDE = Object.freeze([
  'binary_version', 'session_active', 'bundle_identity', 'tcc_accessibility', 'ax_capability', 'windowserver_connection'
]);
export const SMOKE_SCRIPT = "return { ok: true, hasGetApp: typeof cua?.getApp === 'function', hasCall: typeof cua?.call === 'function', hasSleep: typeof cua?.sleep === 'function' }";

// app.getState and app.hotkey supply the window target implicitly.
export const TOOL_SAMPLES = {
  run_script: [
    { session, script: 'return true', timeout_ms: 95000, max_calls: 400 },
    { script: SMOKE_SCRIPT, timeout_ms: 1500, max_calls: 1 }
  ],
  list_windows: [{ app: 'Gemini' }],
  get_window_state: [
    state,
    { ...state, session, max_depth: 2, timeout_ms: 15000 },
    { ...state, max_depth: 2, tree_format: 'both' },
    { ...state, max_elements: 1500, tree_format: 'both', timeout_ms: 8000 },
    { ...state, session, max_elements: 1500, tree_format: 'both', timeout_ms: 1500 },
    ...[1500, 220].map(max_elements => ({ ...state, max_elements })),
    ...[160, 120, 60, 40, 24, 15, 10].map(max_elements => ({ ...state, query: 'AXButton', max_elements }))
  ],
  hotkey: [{ ...target, keys: ['cmd', 'shift', 'o'] }, paste, { ...paste, delivery_mode: 'foreground' }],
  launch_app: [{ name: 'Gemini.app', session }],
  set_agent_cursor_enabled: [{ session, enabled: false }],
  check_permissions: [{ prompt: false, probe_direct_capture: false }, { prompt: false }],
  health_report: [{ include: HEALTH_INCLUDE }, {}]
};
export const CONTRACT_TOOLS = Object.keys(TOOL_SAMPLES).filter(t => !['health_report', 'check_permissions'].includes(t));
const defaults = { scriptMaxLength: 65536, maxCallsCap: 500, timeoutMsMax: 120000 };

export function validateSample(schema, value, path = '$') {
  const errors = [];
  const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  const types = [schema.type].flat();
  if (schema.type && !types.includes(type) && !(types.includes('integer') && Number.isInteger(value))) {
    return [path + ' type'];
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(path + ' enum');
  if (type === 'number') {
    if (value < schema.minimum) errors.push(path + ' minimum');
    if (value > schema.maximum) errors.push(path + ' maximum');
  }
  if (type === 'array') {
    if (value.length < schema.minItems) errors.push(path + ' minItems');
    if (schema.items) value.forEach(v => errors.push(...validateSample(schema.items, v, path + '[]')));
  }
  if (type === 'object') {
    const props = schema.properties || {};
    for (const key of schema.required || []) {
      if (!Object.hasOwn(value, key)) errors.push(path + ' required');
    }
    for (const [key, v] of Object.entries(value)) {
      if (Object.hasOwn(props, key)) errors.push(...validateSample(props[key], v, path + '.' + key));
      else if (schema.additionalProperties === false) errors.push(path + '.' + key + ' additionalProperties');
    }
  }
  return errors;
}

export function parseDescription(text) {
  const marker = /^input_schema:\s*/m.exec(text);
  if (!marker) throw Error('Missing input_schema');
  const body = text.slice(marker.index + marker[0].length);
  // A later release may append other sections. Braces in descriptions are data.
  let depth = 0;
  for (const m of body.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/g)) {
    if (m[0] === '{') depth++;
    if (m[0] === '}' && --depth === 0) {
      const schema = JSON.parse(body.slice(0, m.index + 1));
      if (!schema.properties) throw Error('Missing properties');
      return { schema, deprecated: /\bDEPRECATED\b/.test(text.slice(0, marker.index)) };
    }
  }
  throw Error('Incomplete input_schema');
}

export async function identifyCuaBinary(cuaBin) {
  const path = await realpath(cuaBin);
  const { dev, ino, size, mtimeMs } = await stat(path);
  return { realpath: path, dev, ino, size, mtimeMs, binaryKey: JSON.stringify([path, dev, ino, size, mtimeMs]) };
}

async function command(exec, bin, args) {
  const result = await exec(bin, args, { timeout: 1500 });
  const rc = result?.rc ?? result?.code ?? result?.exitCode ?? (typeof result?.status === 'number' ? result.status : 0);
  if (rc !== 0) throw Object.assign(Error('CUA command failed'), { code: rc });
  return String(result?.stdout ?? result ?? '').trim();
}

const versionOf = v => typeof v === 'string' && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(v) ? v : null;
const contracts = new Map();
const smokeCache = new WeakMap();

export function invalidateCuaContract(contract) {
  if (!contract) return;
  smokeCache.delete(contract);
  if (contracts.get(contract.binaryKey) === contract) contracts.delete(contract.binaryKey);
}

export async function probeCuaContract(cuaBin, { exec = run, identify = identifyCuaBinary } = {}) {
  const { binaryKey } = await identify(cuaBin);
  if (contracts.has(binaryKey)) return contracts.get(binaryKey);
  const version = versionOf((await command(exec, cuaBin, ['--version'])).replace(/^cua-driver\s+/, ''));
  const schemas = {}, errors = [], warnings = [], deprecatedTools = [];
  if (!version) warnings.push('CLI version unknown');
  for (const tool of CONTRACT_TOOLS) {
    try {
      const { schema, deprecated } = parseDescription(await command(exec, cuaBin, ['describe', tool]));
      schemas[tool] = schema;
      if (deprecated) {
        deprecatedTools.push(tool);
        warnings.push(tool + ' DEPRECATED');
      }
      for (const args of TOOL_SAMPLES[tool]) errors.push(...validateSample(schema, args, tool));
    } catch (err) {
      if (err.killed || err.signal || err.code === 'ETIMEDOUT' || err.code === 'ENOENT') throw err;
      errors.push(tool + ' describe failed');
    }
  }
  const p = schemas.run_script?.properties;
  const limits = {
    scriptMaxLength: p?.script?.maxLength ?? defaults.scriptMaxLength,
    maxCallsCap: p?.max_calls?.maximum ?? defaults.maxCallsCap,
    timeoutMsMax: p?.timeout_ms?.maximum ?? defaults.timeoutMsMax
  };
  const contract = { binaryKey, version, schemas, limits, deprecatedTools, errors: [...new Set(errors)], warnings };
  if (!errors.length) {
    if (contracts.size >= 8) contracts.delete(contracts.keys().next().value);
    contracts.set(binaryKey, contract);
  }
  return contract;
}

export function buildRunScriptArgs({ session, script, timeoutMs = 30000, maxCalls = 100 }, caps) {
  const { scriptMaxLength, timeoutMsMax, maxCallsCap } = { ...defaults, ...caps?.limits };
  if (Buffer.byteLength(script, 'utf8') > scriptMaxLength) {
    throw Object.assign(Error('CUA script exceeds byte limit'), { code: 'cua-script-too-large', beforeScript: true });
  }
  const clamp = (v, min, max) => Math.min(max, Math.max(min, Math.trunc(v) || min));
  return { ...(session ? { session } : {}), script,
    timeout_ms: clamp(timeoutMs, 100, timeoutMsMax), max_calls: clamp(maxCalls, 1, maxCallsCap) };
}

export function normalizeWindows(raw) {
  const windows = Array.isArray(raw) ? raw : raw?.windows;
  return Array.isArray(windows) ? windows.filter(w => w && w.kind !== 'window_sharing_indicator') : [];
}

const daemonOffline = /^(?:error:\s*)?(?:daemon is not running\b|(?:daemon )?socket connect(?:ion)? failed\b|failed to connect to (?:the )?(?:daemon )?socket\b|connect (?:ENOENT|ECONNREFUSED)\s+\S*\.sock\b)/i;
const possibleSend = /\b(?:click_send|click-send-ax-error|submission[-_ ]?(?:unconfirmed|unknown)|response lost)\b/i;

function stderrSummary(stderr) {
  // Never include an echoed script, prompt, AX tree or local socket path.
  const lines = String(stderr || '').trim().split(/[\r\n]/);
  const line = lines.find(s => daemonOffline.test(s)) || lines[0];
  return redactText(line)
    .replace(/\b(?:prompt|script|tree_markdown|args|text|token|password|secret|authorization|api[_-]?key|[\w-]+_token)\b["']?\s*[:=].*/i, '<redacted>')
    .replace(/\bBearer\s+\S+|~?\/\S+/gi, '<redacted>')
    .replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 260);
}

export function classifyCliFailure({ tool, err, stdout, stderr = '', parsed }) {
  const raw = String(stdout || '').trim();
  let result = parsed;
  if (result === undefined && raw) {
    try { result = JSON.parse(raw); } catch {}
  }
  const detail = result?.error;
  const fail = (reason, code, extra) => Object.assign(Error(`cua ${tool} failed: ${reason}`), { code, ...extra });
  const before = { beforeScript: true };
  const startup = !err?.killed && !err?.signal && !err?.possibleSend && !possibleSend.test(stderr);
  if (startup && !raw && !result && /^spawn(?: |$)/.test(err?.syscall || '')) {
    return fail('spawn failed', 'cua-daemon-unavailable', before);
  }
  if (startup && !detail?.op && !result?.op && !result?.driver_calls && !result?.value) {
    if (result?.status === 'refused' && (tool !== 'run_script' || result.driver_calls === 0)) {
      const refusal = result.refusal?.code;
      const code = ['invalid_arguments', 'security_prompt_protected', 'authorization_required',
        'session_owned_by_other_transport'].includes(refusal) ? refusal : 'cua-refused';
      return fail(code, code === 'invalid_arguments' ? 'cua-incompatible' : code, { ...before, refusalCode: code });
    }
    if (tool !== 'run_script' && err?.code === 64 && /Unknown tool:/.test(stderr)) {
      return fail('Unknown tool: ' + tool, 'cua-incompatible', { ...before, unknownTool: true });
    }
    if (!raw && !result && daemonOffline.test(stderr.trim())) {
      return fail(stderrSummary(stderr), 'cua-daemon-unavailable', before);
    }
  }
  if (tool === 'run_script' && (detail?.op || detail?.message || result?.op)) {
    const name = detail?.op || result.op;
    const op = ['click', 'set_value', 'get_window_state', 'get_app', 'hotkey', 'press_key', 'list_windows', 'verify_state']
      .includes(name) ? name : 'script';
    const ax = /returned (-\d{4,6})\b/.exec(detail?.message || '')?.[1];
    const stale = /\b(stale_element_token|stale_bare_row)\b/.exec(JSON.stringify(result))?.[1];
    return fail([op, ax && 'AX ' + ax, stale].filter(Boolean).join(' '), 'cua-script-failed', { op, stale });
  }
  if (!err && result?.status !== 'refused') return null;
  return fail(stderrSummary(stderr) || (err?.killed ? 'timeout' : 'no diagnostic output'),
    tool === 'run_script' ? 'cua-script-failed' : 'cua-call-failed');
}

// Only these fields cross the diagnostics boundary. Never forward tool output,
// local identities, health check messages or untrusted error strings.
export function compatReport(contract, runtime = {}) {
  const { daemon = 'offline', daemonVersion = null, accessibility = 'unknown', axCapability = 'unknown',
    windowServer = 'unknown', smoke = 'skipped' } = runtime;
  const version = contract?.version ?? null;
  const versionMismatch = Boolean(version && daemonVersion && version !== daemonVersion);
  const warnings = [...(contract?.warnings || []), ...(runtime.warnings || [])];
  if (versionMismatch) warnings.push('CLI and daemon versions differ. Restart cua-driver daemon.');
  const errors = [...(contract?.errors || []), ...(runtime.errors || [])];
  const incompatible = !!contract?.errors?.length || runtime.incompatible === true || smoke === 'fail';
  const ok = !incompatible && !errors.length && daemon === 'running' && smoke === 'pass';
  const state = ok ? 'ok' : incompatible ? 'incompatible' : 'unavailable';
  const usable = tool => !contract?.errors?.some(e => e.startsWith(tool));
  const ready = daemon === 'running' && smoke === 'pass' && !runtime.errors?.length;
  const read = ready && usable('run_script') && usable('get_window_state') && usable('list_windows');
  const textNew = read && usable('hotkey');
  return {
    schemaVersion: 1, ok, state, version, daemonVersion, versionMismatch, daemon,
    accessibility, axCapability, windowServer, smoke,
    deprecatedTools: [...(contract?.deprecatedTools || []), ...(runtime.deprecatedTools || [])],
    capabilities: { read, textNew, textReply: read, images: textNew,
      launch: ready && usable('launch_app'), cursor: ready && usable('set_agent_cursor_enabled') },
    errors, warnings, checkedAt: Date.now()
  };
}

async function readHealth(cuaBin, callCua, exec, runtime) {
  const health = async args => {
    const result = await callCua('health_report', args, { timeoutMs: 1500 });
    if (result?.status === 'refused') {
      throw classifyCliFailure({ tool: 'health_report', parsed: result });
    }
    return result;
  };
  let report;
  try {
    try {
      report = await health({ include: HEALTH_INCLUDE });
    } catch (err) {
      if ((err.refusalCode ?? err.refusal?.code ?? err.code) !== 'invalid_arguments') throw err;
      runtime.warnings.push('health_report include unsupported');
      report = await health({});
    }
  } catch (err) {
    if (!err.unknownTool && !/Unknown tool:\s*['"]?health_report\b/.test(err.stderr || err.message)) throw err;
    const { schema, deprecated } = parseDescription(await command(exec, cuaBin, ['describe', 'check_permissions']));
    const args = schema.properties.probe_direct_capture ? TOOL_SAMPLES.check_permissions[0] : TOOL_SAMPLES.check_permissions[1];
    if (schema.properties.prompt?.type !== 'boolean' || validateSample(schema, args).length) {
      throw Object.assign(Error('Unsafe permission probe'), { code: 'cua-incompatible' });
    }
    if (deprecated) {
      runtime.deprecatedTools = ['check_permissions'];
      runtime.warnings.push('check_permissions DEPRECATED');
    }
    runtime.warnings.push('health_report unavailable. Using read-only check_permissions.');
    const permissions = await callCua('check_permissions', args, { timeoutMs: 1500 });
    if (typeof permissions?.accessibility !== 'boolean') throw Error('Invalid check_permissions');
    runtime.accessibility = permissions.accessibility ? 'pass' : 'fail';
    return null;
  }
  if (!report || report.error || !Array.isArray(report.checks) || !report.checks.length) throw Error('Invalid health_report');
  if (report.schema_version !== '1') runtime.warnings.push('Unknown health_report schema version');
  runtime.daemonVersion = versionOf(report.driver_version);
  const status = name => {
    const value = report.checks.find(c => c?.name === name)?.status;
    return ['pass', 'fail'].includes(value) ? value : 'unknown';
  };
  runtime.accessibility = status('tcc_accessibility');
  runtime.axCapability = status('ax_capability');
  runtime.windowServer = status('windowserver_connection');
  for (const name of HEALTH_INCLUDE) {
    if (status(name) === 'fail') runtime.errors.push(name + ' failed');
    if (status(name) === 'unknown') runtime.warnings.push(name + ' unknown');
  }
  return report;
}

export async function probeCuaRuntime(cuaBin, callCua, contract, { exec = run, onIdentity } = {}) {
  const runtime = { daemon: 'running', errors: [], warnings: [] };
  const finish = () => compatReport(contract, runtime);
  let status;
  try {
    status = await command(exec, cuaBin, ['status']);
  } catch {
    smokeCache.delete(contract);
    onIdentity?.(null);
    runtime.daemon = 'offline';
    runtime.errors.push('cua-daemon-unavailable');
    return finish();
  }

  let report;
  try {
    report = await readHealth(cuaBin, callCua, exec, runtime);
  } catch (err) {
    smokeCache.delete(contract);
    runtime.daemon = 'unhealthy';
    runtime.incompatible = err.code === 'cua-incompatible';
    runtime.errors.push('CUA health check failed');
    return finish();
  }
  const pid = /^\s*pid:\s*(\d+)/mi.exec(status)?.[1];
  const hash = report?.build?.exe_sha256;
  const daemonKey = JSON.stringify([pid, hash, runtime.daemonVersion]);
  onIdentity?.(daemonKey);
  if (!report && runtime.accessibility === 'fail') runtime.errors.push('tcc_accessibility failed');
  if (runtime.errors.length) {
    runtime.daemon = 'unhealthy';
    smokeCache.delete(contract);
    return finish();
  }
  if (contract.errors?.length) return finish();
  // Never reuse a smoke result when any part of the identity is missing.
  if (pid && hash && runtime.daemonVersion && smokeCache.get(contract) === daemonKey) {
    runtime.smoke = 'pass';
    return finish();
  }
  smokeCache.delete(contract);
  try {
    const result = await callCua('run_script', buildRunScriptArgs({
      script: SMOKE_SCRIPT, timeoutMs: 1500, maxCalls: 1
    }, contract), { timeoutMs: 1500 });
    const v = result?.value;
    if (result?.status === 'refused') throw classifyCliFailure({ tool: 'run_script', parsed: result });
    if (result?.error || result?.driver_calls !== 0 || v?.ok !== true ||
        v.hasGetApp !== true || v.hasCall !== true || v.hasSleep !== true) {
      throw Object.assign(Error('Smoke failed'), { code: 'cua-incompatible' });
    }
    runtime.smoke = 'pass';
    smokeCache.set(contract, daemonKey);
  } catch (err) {
    runtime.daemon = 'unhealthy';
    const unavailable = ['cua-daemon-unavailable', 'authorization_required', 'security_prompt_protected',
      'session_owned_by_other_transport', 'ETIMEDOUT', 'cua-refused'].includes(err.code) || err.killed;
    runtime.smoke = unavailable ? 'skipped' : 'fail';
    runtime.errors.push('run_script smoke failed');
  }
  return finish();
}
