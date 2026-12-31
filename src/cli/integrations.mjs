import { lstatSync, readlinkSync, realpathSync, symlinkSync, mkdirSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CliError } from './errors.mjs';

export function inspectPluginOwnership(link, tensaHome, pluginRoot, evidence) {
  const stat = lstatSync(link, { throwIfNoEntry: false });
  if (!stat) return { ownership: 'missing' };
  if (!stat.isSymbolicLink()) return { ownership: 'conflict' };
  const target = resolve(dirname(link), readlinkSync(link));
  const owned = evidence?.enabled === true && evidence.ownership === 'created' && evidence.target === target &&
    index(evidence.dev) && index(evidence.ino) && evidence.dev === stat.dev && evidence.ino === stat.ino;
  const valid = { ownership: owned ? 'created' : 'borrowed', target, dev: stat.dev, ino: stat.ino };
  const versions = resolve(tensaHome, 'versions');
  try {
    const real = realpathSync(target);
    if ((target === resolve(tensaHome, 'current') || dirname(target) === versions) &&
        lstatSync(versions).isDirectory() && dirname(real) === realpathSync(versions) &&
        /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(basename(real)) && lstatSync(real).isDirectory() &&
        (target === resolve(tensaHome, 'current') || lstatSync(target).isDirectory())) {
      return valid;
    }
    if (pluginRoot && real === realpathSync(pluginRoot)) return valid;
  } catch {
    // Dangling links and unverified targets belong to the user.
  }
  return { ownership: 'conflict', target };
}

// Create exclusively. Never use the transaction's replaceLink on a user-selected path.
export function changePluginLink(path, before, next, identity) {
  if (before === null) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    symlinkSync(next, path);
  } else {
    const stat = lstatSync(path);
    if (!stat.isSymbolicLink() || stat.dev !== identity?.dev || stat.ino !== identity?.ino || readlinkSync(path) !== before) throw new CliError('plugin-conflict', 'Plugin changed');
    unlinkSync(path);
  }
}

const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
export function hookCommand(node, root, host = 'claude') {
  return `TENSA_MANAGED_HOOK=1 ${quote(node)} ${quote(join(root, 'dist', host + '-hook.mjs'))}`;
}

const codexEvents = ['PostToolUse'];
const events = ['UserPromptSubmit', 'Stop'];
function entry(command, event) {
  if (event === 'PostToolUse') return { type: 'command', command, timeout: 1 };
  return { type: 'command', command: (event === 'Stop' ? 'TENSA_CLAUDE_STOP_BLOCK=1 ' : '') + command, timeout: 2 };
}

// Stays alive from the end of a turn until a subagent finishes. The limit is only there because Claude Code has none for "never".
const rewakeEntry = command => ({ type: 'command', command: 'TENSA_CLAUDE_REWAKE=1 ' + command, asyncRewake: true, timeout: 7 * 86400 });

const emptyDigest = createHash('sha256').update('').digest('hex');
// Only the two quoted absolute paths emitted by hookCommand can be resumed.
const managedCommand = /^TENSA_MANAGED_HOOK=1 '\/(?:[^']|'\\'')*' '\/(?:[^']|'\\'')*\/dist\/claude-hook\.mjs'$/;
const codexCommand = /^TENSA_MANAGED_HOOK=1 '\/(?:[^']|'\\'')*' '\/(?:[^']|'\\'')*\/dist\/codex-hook\.mjs'$/;
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const index = n => Number.isSafeInteger(n) && n >= 0;

// A 1.3.4 manager removes the main manifest if it contains no Claude hook or plugin.
export const suspendedCodexFile = 'codex-hook-suspended-v1.json';

export function suspendedCodexHook(text) {
  if (text === null) return;
  const { codexHook } = validateIntegrations(JSON.parse(text));
  if (!codexHook?.suspendedForRollback) throw new CliError('invalid-manifest', 'Invalid suspended Codex hook');
  return codexHook;
}

export function validateIntegrations(state) {
  const invalid = () => { throw new CliError('invalid-manifest', 'Invalid integrations manifest'); };
  if (!record(state) || state.version !== 1) invalid();
  const { antigravity: a, claudeHook: h, claudeRewake: w } = state;
  // A field of its own: versions up to 1.3.4 would reject or misread it inside claudeHook.
  if (w !== undefined && (!record(w) || !record(h) || !index(w.since) ||
      typeof w.command !== 'string' || !managedCommand.test(w.command))) invalid();
  if (a !== undefined && (!record(a) || a.enabled !== true || !['created','borrowed'].includes(a.ownership) ||
      typeof a.target !== 'string' || !isAbsolute(a.target) || resolve(a.target) !== a.target || a.target.includes('\0'))) invalid();
  if (h !== undefined) {
    if (typeof h?.stopHook !== 'boolean') invalid();
    validateHook(h, events, managedCommand, invalid);
  }
  const c = state.codexHook;
  if (c !== undefined) {
    validateHook(c, codexEvents, codexCommand, invalid);
    if (!index(c.since) || typeof c.codexHome !== 'string' || !isAbsolute(c.codexHome) ||
        resolve(c.codexHome) !== c.codexHome || c.codexHome.includes('\0')) invalid();
  }
  return state;
}

function validateHook(h, events, pattern, invalid) {
  if (!record(h) || h.enabled !== true || typeof h.hadHooks !== 'boolean' ||
      typeof h.command !== 'string' || !pattern.test(h.command) || !Array.isArray(h.present) ||
      !h.present.every(e => events.includes(e)) || new Set(h.present).size !== h.present.length ||
      (!h.hadHooks && h.present.length) ||
      (h.suspendedForRollback !== undefined && typeof h.suspendedForRollback !== 'boolean')) invalid();
  if (['original','originalHash','digest'].some(k => Object.hasOwn(h,k))) {
    if (!isHash(h.digest) || !isHash(h.originalHash) ||
        (h.original === null ? h.originalHash !== emptyDigest || h.hadHooks :
          typeof h.original !== 'string' || !/^install-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(h.original))) invalid();
  }
  if (h.instances !== undefined) {
    if (!record(h.instances) || Object.keys(h.instances).some(e => !events.includes(e))) invalid();
    for (const event of events) {
      const item = h.instances[event];
      if (event === 'Stop' && !h.stopHook) {
        if (item !== undefined) invalid();
      } else if (!record(item) || !index(item.group) || !index(item.baseline)) invalid();
    }
  }
}

// A matcher or other group metadata makes the whole group user-owned.
function hookMatches(groups, expected) {
  const matches = [];
  groups.forEach((group, i) => {
    if (!Array.isArray(group?.hooks) || Object.keys(group).length !== 1) return;
    group.hooks.forEach((hook, j) => {
      if (isDeepStrictEqual(hook, expected)) matches.push({ group: i, hook: j });
    });
  });
  return matches;
}

function ownedHook(groups, prior, event) {
  if (!prior?.enabled || prior.suspendedForRollback || (event === 'Stop' && !prior.stopHook)) return null;
  const matches = hookMatches(groups, entry(prior.command, event));
  const instance = prior.instances?.[event];
  const baseline = instance?.baseline ?? 0;
  if (matches.length <= baseline) return null;
  if (matches.length === 1) return matches[0];
  // Pre-existing copies are safe only when the recorded group still identifies one entry.
  const recorded = matches.filter(m => m.group === instance?.group);
  if (matches.length === baseline + 1 && recorded.length === 1) return recorded[0];
  throw new CliError('file-conflict', 'Ambiguous ' + (event === 'PostToolUse' ? 'Codex' : 'Claude') + ' hook ownership: ' + event);
}

export function codexHookStatus(doc, prior) {
  const groups = doc?.hooks?.PostToolUse;
  return { registered: Array.isArray(groups) && ownedHook(groups, prior, 'PostToolUse') !== null };
}

export function hookStatus(doc, prior, rewake) {
  const wake = ownedRewake(doc?.hooks?.Stop, rewake);
  const wakes = wake !== null && doc.disableAllHooks !== true && doc.hooks.Stop[wake.group].hooks[wake.hook].asyncRewake === true;
  const [registered, stopHook] = events.map(event => Array.isArray(doc?.hooks?.[event]) &&
    ownedHook(doc.hooks[event], prior, event) !== null);
  return { registered, stopHook, wakes };
}

// The command names this installation, so the entry is still ours after somebody changed its timeout.
function ownedRewake(groups, rewake) {
  if (!rewake || !Array.isArray(groups)) return null;
  const { command } = rewakeEntry(rewake.command);
  const group = groups.findIndex(g => Array.isArray(g?.hooks) && g.hooks.some(hook => hook?.command === command));
  return group < 0 ? null : { group, hook: groups[group].hooks.findIndex(hook => hook?.command === command) };
}

/** Takes the hook that wakes out of the settings and leaves everything else alone. */
export function removeRewake(settings, rewake, { present = [], hadHooks = true } = {}) {
  const groups = settings.hooks?.Stop;
  const owned = ownedRewake(groups, rewake);
  if (owned) {
    groups[owned.group].hooks.splice(owned.hook, 1);
    if (!groups[owned.group].hooks.length) groups.splice(owned.group, 1);
    if (!groups.length && !present.includes('Stop')) delete settings.hooks.Stop;
    if (!hadHooks && !Object.keys(settings.hooks).length) delete settings.hooks;
  }
  return settings;
}

function mergeCommandHooks(doc, events, host, { prior, command, stopHook = false, remove = false }) {
  const settings = structuredClone(doc);
  const invalid = () => { throw new CliError('file-conflict', 'Invalid ' + host + ' hooks'); };
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) invalid();
  const hadHooks = prior?.hadHooks ?? Object.hasOwn(settings, 'hooks');
  const present = prior?.present ?? events.filter(e => Object.hasOwn(settings.hooks ?? {}, e));
  if (!Object.hasOwn(settings, 'hooks')) settings.hooks = {};
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) invalid();
  const instances = {};
  for (const event of events) {
    const enable = !remove && (event !== 'Stop' || stopHook);
    if (!enable && !(prior?.enabled && (event !== 'Stop' || prior.stopHook))) continue;
    if (Object.hasOwn(hooks, event) && !Array.isArray(hooks[event])) invalid();
    const groups = hooks[event] ?? [];
    const owned = ownedHook(groups, prior, event);
    // Codex includes the group and command indices in its trust key. Preserve both on reinstall.
    if (owned && enable && event === 'PostToolUse') {
      groups[owned.group].hooks[owned.hook] = entry(command, event);
      instances[event] = { group: owned.group, baseline: hookMatches(groups, entry(command, event)).length - 1 };
      continue;
    }
    if (owned) {
      const items = groups[owned.group].hooks;
      items.splice(owned.hook, 1);
      if (!items.length) groups.splice(owned.group, 1);
    }
    if (enable) {
      const item = entry(command, event);
      const baseline = hookMatches(groups, item).length;
      instances[event] = { group: groups.length, baseline };
      groups.push({ hooks: [item] });
    }
    if (groups.length || present.includes(event)) hooks[event] = groups;
    else delete hooks[event];
  }
  return { settings, hooks, hadHooks, present, instances };
}

export function mergeCodexHook(doc, options) {
  const { prior, command, remove, codexHome } = options;
  const { settings, hooks, hadHooks, present, instances } = mergeCommandHooks(doc, codexEvents, 'Codex', options);
  if (!hadHooks && !Object.keys(hooks).length) delete settings.hooks;
  return { settings, state: remove ? null : {
    enabled: true, command, codexHome, since: prior?.since ?? Date.now(), hadHooks, present, instances
  } };
}

export function mergeClaudeHooks(doc, options) {
  const { priorRewake, command, stopHook = false, wakes = false, remove = false, now = Date.now } = options;
  const { settings, hooks, hadHooks, present, instances } = mergeCommandHooks(doc, events, 'Claude', options);
  let rewake = null;
  if (wakes && !remove) {
    if (Object.hasOwn(hooks, 'Stop') && !Array.isArray(hooks.Stop)) throw new CliError('file-conflict', 'Invalid Claude hooks');
    const groups = hooks.Stop ??= [];
    const owned = ownedRewake(groups, priorRewake) ?? ownedRewake(groups, { command });
    if (owned) groups[owned.group].hooks[owned.hook] = rewakeEntry(command); // Keeps its place.
    else groups.push({ hooks: [rewakeEntry(command)] });
    rewake = { command, since: priorRewake?.since ?? now() };
  } else if (priorRewake) removeRewake(settings, priorRewake, { present });
  if (!hadHooks && !Object.keys(hooks).length) delete settings.hooks;
  return { rewake, settings, state: remove ? null : { enabled: true, stopHook, command, hadHooks, present, instances } };
}
