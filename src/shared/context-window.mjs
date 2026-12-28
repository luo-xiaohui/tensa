import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { getDataPaths } from './constants.mjs';

const CLAUDE_ALIASES = new Map([['opus', 'claude-opus-5'], ['sonnet', 'claude-sonnet-5'], ['haiku', 'claude-haiku-5']]);
const MODEL_FAMILY_WINDOWS = [
  { match: /^claude-opus-5/i, contextWindow: 1_000_000 },
  { match: /^claude-sonnet-5/i, contextWindow: 1_000_000 },
  { match: /^claude-opus-4-6/i, contextWindow: 1_000_000 },
  { match: /^claude-sonnet-4-6/i, contextWindow: 1_000_000 },
  { match: /^claude-haiku-5/i, contextWindow: 1_000_000 },
  { match: /^claude-haiku-/i, contextWindow: 200_000 },
  { match: /^claude-/i, contextWindow: 200_000 },
  { match: /^gpt-6(?:[.-]\d+)?-(?:sol|terra)\b/i, contextWindow: 500_000 },
  { match: /^gpt-6(?:[.-]\d+)?-(?:astra|luna)\b/i, contextWindow: 272_000 },
  { match: /^gpt-5\.6-luna\b/i, contextWindow: 272_000 },
  { match: /^gpt-6/i, contextWindow: 400_000 },
  { match: /^gpt-5/i, contextWindow: 400_000 },
  { match: /^o[134]/i, contextWindow: 200_000 }
];
const AGY_MODEL_FAMILY_WINDOWS = [
  { match: /^gemini(?:[.-]4)?[.-](?:neon|helium|carbon|hydrogen|argon)(?:[.-]|$)|^gemini[.-]4(?:[.-]|$)|^gemini-pro-orchestrator(?:[.-]|$)/i, contextWindow: 1_000_000 },
  { match: /^claude-haiku-5[.-]5(?:[.-]|$)/i, contextWindow: 1_000_000 },
  { match: /^claude-haiku-/i, contextWindow: 200_000 },
  { match: /^claude-(?:opus-|sonnet-)?(?:4[.-]6|5(?:[.-]\d+)?)(?:[.-]|$)/i, contextWindow: 1_000_000 },
  { match: /^claude-(?:opus-|sonnet-|haiku-)?5[.-]5(?:[.-]|$)/i, contextWindow: 1_000_000 }
];

// Placeholder model ids such as `<synthetic>` (emitted by Claude for locally generated messages) are not real models
export function isSyntheticModelName(name) {
  return typeof name === 'string' && /^<.*>$/s.test(name.trim());
}

export const CLAUDE_WINDOW_SUFFIX = /\[(1m|200k)\]$/i;

// Claude can expand an alias and strip its window suffix in the assistant stream.
export function claudeWindowModel(requested, observed) {
  const actual = String(observed || requested || '').trim();
  const suffix = String(requested || '').trim().match(CLAUDE_WINDOW_SUFFIX)?.[0];
  // A 200k cap on either side survives alias expansion.
  if (suffix?.toLowerCase() === '[200k]') return actual.replace(CLAUDE_WINDOW_SUFFIX, '') + suffix;
  return suffix && !CLAUDE_WINDOW_SUFFIX.test(actual) ? actual + suffix : actual;
}

function compatibleClaudeWindow(model, win, limited) {
  return !(win > 200_000 && (limited || /\[200k\]$/i.test(model)));
}

export function claudePrimaryUsage(modelUsage, model, limited = false) {
  const usage = selectClaudeUsage(modelUsage, model);
  return compatibleClaudeWindow(model, usage?.contextWindow, limited) ? usage : null;
}

function selectClaudeUsage(modelUsage, model) {
  const keys = Object.keys(modelUsage);
  if (!model) return keys.length === 1 ? modelUsage[keys[0]] : null;
  const primary = claudeModelKey(model, false);
  const exact = keys.find(key => claudeModelKey(key, false) === primary);
  if (exact) return modelUsage[exact];
  const base = primary.replace(CLAUDE_WINDOW_SUFFIX, '');
  if (primary !== base) return Object.hasOwn(modelUsage, base) ? modelUsage[base] : null;
  const matches = keys.filter(key => key.replace(CLAUDE_WINDOW_SUFFIX, '') === base);
  return matches.length === 1 ? modelUsage[matches[0]] : null;
}

export function parseEnvBool(value) {
  if (typeof value !== 'string') return value === true || value === 1;
  return /^(1|true|yes|on)$/i.test(value.trim());
}

function positiveInteger(value) {
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function readClaudeWindowEnv(env = process.env) {
  let settings;
  try { settings = JSON.parse(readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8')); } catch {}
  const read = key => env[key] ?? settings?.env?.[key];
  return {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: read('CLAUDE_CODE_AUTO_COMPACT_WINDOW') ?? settings?.autoCompactWindow,
    CLAUDE_CODE_DISABLE_1M_CONTEXT: read('CLAUDE_CODE_DISABLE_1M_CONTEXT'),
    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: read('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE'),
    DISABLE_AUTO_COMPACT: read('DISABLE_AUTO_COMPACT')
  };
}

export function readClaudeConfiguredCompactWindow(env = readClaudeWindowEnv()) {
  const value = positiveInteger(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  return value >= 50_000 && value <= 2_000_000 ? value : 500_000;
}

function claudeModelKey(model, limited) {
  const normalized = model.replace(CLAUDE_WINDOW_SUFFIX, suffix => suffix.toLowerCase());
  return limited && normalized ? normalized + ':disable-1m' : normalized;
}

export function codexCompactWindow(limit, contextWindow) {
  return Number.isSafeInteger(limit) && limit > 0 && contextWindow > 0
    ? Math.min(limit, contextWindow) : null;
}

export class ModelWindowRegistry {
  constructor(filePath = getDataPaths().modelWindowsJson) {
    this.filePath = filePath;
    this.observed = {};
    this._load();
  }

  _load() {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        let dirty = false;
        for (const key of Object.keys(parsed)) {
          if (!isSyntheticModelName(key) && !isSyntheticModelName(key.slice(key.indexOf(':') + 1))) continue;
          delete parsed[key];
          dirty = true;
        }
        this.observed = parsed;
        // Strip legacy synthetic keys from disk; _save() swallows failures on read-only disks
        if (dirty) this._save();
      }
    } catch {
      this.observed = {};
    }
  }

  _save() {
    const tmp = `${this.filePath}.tmp.${process.pid}`;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify(this.observed, null, 2) + '\n', { mode: 0o600 });
      renameSync(tmp, this.filePath);
    } catch {
      try { rmSync(tmp, { force: true }); } catch {}
    }
  }

  recordObserved(model, contextWindow, backend = '', { limited = false } = {}) {
    const raw = String(model || '').trim();
    if (isSyntheticModelName(raw)) return;
    const clean = backend === 'claude' ? claudeModelKey(raw, limited) : raw;
    const win = Number(contextWindow);
    if (!clean || !Number.isFinite(win) || win <= 0) return;
    if (backend === 'claude' && !compatibleClaudeWindow(raw, win, limited)) return;
    const key = backend ? `${backend}:${clean}` : clean;
    if (this.observed[key]?.contextWindow === win) return;
    Object.defineProperty(this.observed, key, { configurable: true, enumerable: true, writable: true, value: {
      contextWindow: win,
      observedAt: new Date().toISOString()
    } });
    this._save();
  }

  resolve(backend, model, { runtimeWindow = null, configuredCompactWindow = null, compactObserved = false, env = null } = {}) {
    if (backend === 'gemini-desktop') {
      return {
        available: false,
        contextWindow: null,
        windowSource: 'none',
        compactWindow: null,
        compactSource: 'none',
        compactEnabled: null,
        label: 'N/A'
      };
    }

    const cleanModel = String(model || '').trim();
    const claude = backend === 'claude';
    if (claude) env ??= readClaudeWindowEnv();
    const limited = claude && parseEnvBool(env.CLAUDE_CODE_DISABLE_1M_CONTEXT);
    const suffix = claude && cleanModel.match(CLAUDE_WINDOW_SUFFIX)?.[1].toLowerCase();
    const key = claude ? claudeModelKey(cleanModel, limited) : cleanModel;
    const scoped = this.observed[`${backend}:${key}`]?.contextWindow;
    // Legacy records predate agy and can only be reused by the original CLI backends.
    const legacy = (backend === 'claude' || backend === 'codex') && this.observed[key]?.contextWindow;
    const compatible = win => !claude || compatibleClaudeWindow(cleanModel, win, limited);
    const cached = [scoped, legacy].find(win => win > 0 && compatible(win));
    let contextWindow = null;
    let windowSource = 'fallback';

    if (Number.isFinite(Number(runtimeWindow)) && Number(runtimeWindow) > 0 && compatible(runtimeWindow)) {
      contextWindow = Number(runtimeWindow);
      windowSource = 'observed';
      this.recordObserved(cleanModel, contextWindow, backend, { limited });
    } else if (cleanModel && !isSyntheticModelName(cleanModel) && cached) {
      contextWindow = cached;
      windowSource = 'persisted';
    } else if (suffix) {
      contextWindow = suffix === '1m' ? 1_000_000 : 200_000;
      windowSource = 'family-table';
    } else {
      const families = backend === 'agy' ? AGY_MODEL_FAMILY_WINDOWS : MODEL_FAMILY_WINDOWS;
      const familyName = backend === 'claude' ? CLAUDE_ALIASES.get(cleanModel.toLowerCase()) ?? cleanModel : cleanModel;
      const family = families.find(entry => entry.match.test(familyName));
      if (family) {
        contextWindow = family.contextWindow;
        windowSource = 'family-table';
      }
    }

    if (limited && contextWindow) contextWindow = Math.min(contextWindow, 200_000);
    let compactWindow = null;
    let compactSource = 'none';
    let compactEnabled = null;
    if (claude) {
      compactEnabled = !parseEnvBool(env.DISABLE_AUTO_COMPACT);
      const cfg = positiveInteger(configuredCompactWindow)
        ?? positiveInteger(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) ?? 500_000;
      if (!compactEnabled) {
        compactSource = 'disabled';
      } else if (cfg >= 100_000 && contextWindow) {
        const base = Math.min(cfg, contextWindow);
        const raw = String(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE ?? '').trim();
        const pct = /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : NaN;
        compactWindow = pct >= 1 && pct <= 100 ? Math.min(contextWindow, Math.floor(base * pct / 100)) : base;
        compactSource = compactObserved ? 'observed' : 'configured';
      }
    } else if (backend === 'codex') {
      compactWindow = codexCompactWindow(configuredCompactWindow, contextWindow);
      if (compactWindow) {
        compactSource = 'configured';
        compactEnabled = true;
      }
    }

    return {
      available: contextWindow !== null,
      contextWindow,
      windowSource,
      compactWindow,
      compactSource,
      compactEnabled,
      compactLabel: compactSource === 'observed' ? '实测压缩线' : compactSource === 'configured' ? '配置阈值' : ''
    };
  }
}
