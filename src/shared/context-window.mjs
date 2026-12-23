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

export function readClaudeConfiguredCompactWindow() {
  try {
    const p = join(homedir(), '.claude', 'settings.json');
    if (!existsSync(p)) return 500_000;
    const data = JSON.parse(readFileSync(p, 'utf8'));
    const val = Number(data?.autoCompactWindow ?? data?.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
    if (Number.isFinite(val) && val >= 50_000) return val;
  } catch {}
  return 500_000;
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

  recordObserved(model, contextWindow, backend = '') {
    const clean = String(model || '').trim();
    const win = Number(contextWindow);
    if (!clean || isSyntheticModelName(clean) || !Number.isFinite(win) || win <= 0) return;
    const key = backend ? `${backend}:${clean}` : clean;
    if (this.observed[key]?.contextWindow === win) return;
    Object.defineProperty(this.observed, key, { configurable: true, enumerable: true, writable: true, value: {
      contextWindow: win,
      observedAt: new Date().toISOString()
    } });
    this._save();
  }

  resolve(backend, model, { runtimeWindow = null, configuredCompactWindow = null, compactObserved = false } = {}) {
    if (backend === 'gemini-desktop') {
      return {
        available: false,
        contextWindow: null,
        windowSource: 'none',
        compactWindow: null,
        compactSource: 'none',
        label: 'N/A'
      };
    }

    const cleanModel = String(model || '').trim();
    const scoped = this.observed[`${backend}:${cleanModel}`]?.contextWindow;
    // Legacy records predate agy and can only be reused by the original CLI backends.
    const legacy = (backend === 'claude' || backend === 'codex') && this.observed[cleanModel]?.contextWindow;
    let contextWindow = null;
    let windowSource = 'fallback';

    if (Number.isFinite(Number(runtimeWindow)) && Number(runtimeWindow) > 0) {
      contextWindow = Number(runtimeWindow);
      windowSource = 'observed';
      this.recordObserved(cleanModel, contextWindow, backend);
    } else if (cleanModel && !isSyntheticModelName(cleanModel) && (scoped || legacy)) {
      contextWindow = scoped || legacy;
      windowSource = 'persisted';
    } else {
      const families = backend === 'agy' ? AGY_MODEL_FAMILY_WINDOWS : MODEL_FAMILY_WINDOWS;
      const familyName = backend === 'claude' ? CLAUDE_ALIASES.get(cleanModel.toLowerCase()) ?? cleanModel : cleanModel;
      const family = families.find(entry => entry.match.test(familyName));
      if (family) {
        contextWindow = family.contextWindow;
        windowSource = 'family-table';
      }
    }

    let compactWindow = null;
    let compactSource = 'none';
    if (backend === 'claude') {
      const cfg = Number(configuredCompactWindow) || readClaudeConfiguredCompactWindow();
      if (Number.isFinite(cfg) && cfg > 0) {
        compactWindow = contextWindow ? Math.min(cfg, contextWindow) : cfg;
        compactSource = compactObserved ? 'observed' : 'configured';
      }
    }

    return {
      available: contextWindow !== null,
      contextWindow,
      windowSource,
      compactWindow,
      compactSource,
      compactLabel: compactSource === 'observed' ? '实测压缩线' : compactSource === 'configured' ? '配置阈值' : ''
    };
  }
}
