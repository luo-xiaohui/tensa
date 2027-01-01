import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getDefaultPluginDataDir } from '../shared/constants.mjs';

let cachedMacLanguages = null, retryAfter = 0;

export function parseAppleLanguages(raw) {
  if (typeof raw !== 'string') return [];
  const langs = [];
  for (const match of raw.matchAll(/"([^"]+)"|([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*)/g)) {
    const token = (match[1] || match[2] || '').trim();
    if (token) langs.push(token);
  }
  return langs;
}

export function readMacPreferredLanguages({ platform = process.platform, forceRefresh = false } = {}) {
  if (platform !== 'darwin') return [];
  if (!forceRefresh && cachedMacLanguages && (cachedMacLanguages.length || Date.now() < retryAfter)) return cachedMacLanguages;
  try {
    const out = execFileSync('/usr/bin/defaults', ['read', '-g', 'AppleLanguages'], {
      encoding: 'utf8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    cachedMacLanguages = parseAppleLanguages(out);
  } catch {
    cachedMacLanguages = [];
  }
  if (!cachedMacLanguages.length) retryAfter = Date.now() + 60000;
  return cachedMacLanguages;
}

export function resolveSettingsPath({ env = process.env, home, platform = process.platform } = {}) {
  const override = env?.TENSA_DATA_DIR || env?.AGY_SUBAGENTS_DATA_DIR;
  if (override) return join(override, 'state', 'settings.json');
  const resolvedHome = home || env?.HOME || homedir();
  return join(getDefaultPluginDataDir(resolvedHome, platform, env), 'state', 'settings.json');
}

// Mirrors src/shared/profiles.mjs: an existing <=1.4.0 settings.json without global.uiLanguage stays zh-CN.
export function readSettingsUiLanguage(options = {}) {
  const settingsPath = typeof options === 'string' ? options : (options.settingsPath || resolveSettingsPath(options));
  try {
    if (!settingsPath || !existsSync(settingsPath)) return undefined;
    const raw = JSON.parse(readFileSync(settingsPath, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.global || typeof raw.global !== 'object') return undefined;
    if (!Object.hasOwn(raw.global, 'uiLanguage')) return 'zh-CN';
    return ['zh-CN', 'en'].includes(raw.global.uiLanguage) ? raw.global.uiLanguage : undefined;
  } catch {
    return undefined;
  }
}
