import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getDataPaths } from './constants.mjs';

export const HOST_DISPLAY_NAMES = Object.freeze({
  claude: 'Claude Code',
  'claude-desktop': 'Claude',
  codex: 'Codex',
  chatgpt: 'ChatGPT',
  antigravity: 'Antigravity'
});

export const CLAUDE_HOST_IDS = new Set(['claude', 'claude-desktop']);

function installRecordPath(dataDir) {
  return join(getDataPaths(dataDir).stateDir, 'universal-install.json');
}

export function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const asNum = Number(value);
    if (Number.isFinite(asNum) && asNum > 0) return asNum;
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

export function normalizeHostId(raw) {
  const key = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!key) return '';
  if (key === 'agy' || key === 'antigravity') return 'antigravity';
  if (key === 'claude-code' || key === 'claude') return 'claude';
  if (key === 'claude-desktop' || key === 'claude_desktop') return 'claude-desktop';
  if (key === 'codex') return 'codex';
  if (key === 'chatgpt' || key === 'chatgpt-app') return 'chatgpt';
  return key;
}

export function readInstallRecord(dataDir) {
  try {
    const file = installRecordPath(dataDir);
    if (!existsSync(file)) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// The Codex desktop app is ChatGPT.app now, and that is the name people look for.
export const chatGptInstalled = () => ['/Applications', join(homedir(), 'Applications')].some(dir => existsSync(join(dir, 'ChatGPT.app')));

export function computeHostsStatus(installRecord, onboardingState, { chatGpt = chatGptInstalled() } = {}) {
  if (!installRecord || typeof installRecord !== 'object') return [];
  const clientsList = Array.isArray(installRecord.clients) ? installRecord.clients : [];
  const changedMap = installRecord.clientsChangedAt && typeof installRecord.clientsChangedAt === 'object'
    ? installRecord.clientsChangedAt
    : {};
  const hostsSeen = onboardingState?.hostsSeen || {};
  const seenIds = new Set();
  const ids = [];
  for (const raw of [...clientsList, ...Object.keys(changedMap)]) {
    const id = normalizeHostId(raw);
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    ids.push(id);
  }
  return ids.map(id => {
    const changedAt = parseTimestamp(changedMap[id]);
    const seenAt = CLAUDE_HOST_IDS.has(id)
      ? Math.max(parseTimestamp(hostsSeen.claude), parseTimestamp(hostsSeen['claude-desktop']))
      : parseTimestamp(hostsSeen[id]);
    const needsRestart = changedAt > 0 && seenAt < changedAt;
    return {
      id,
      name: id === 'codex' && chatGpt ? HOST_DISPLAY_NAMES.chatgpt : HOST_DISPLAY_NAMES[id] || id,
      needsRestart
    };
  });
}

export function needsHostConnection(dataDir, directHost = '') {
  const record = readInstallRecord(dataDir);
  if (!parseTimestamp(record?.firstInstalledAt)) return false;
  let state;
  try {
    state = JSON.parse(readFileSync(join(getDataPaths(dataDir).stateDir, 'onboarding.json'), 'utf8'));
  } catch {}
  const id = normalizeHostId(directHost === 'claude-helper' ? 'claude' : directHost);
  return computeHostsStatus(record, state, { chatGpt: false }).some(host => host.needsRestart &&
    (!id || host.id === id || (CLAUDE_HOST_IDS.has(id) && CLAUDE_HOST_IDS.has(host.id))));
}
