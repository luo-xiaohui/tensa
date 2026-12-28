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
export function hookCommand(node, root) {
  return `TENSA_MANAGED_HOOK=1 ${quote(node)} ${quote(join(root, 'dist/claude-hook.mjs'))}`;
}

const events = ['UserPromptSubmit', 'Stop'];
function entry(command, event) {
  return { type: 'command', command: (event === 'Stop' ? 'TENSA_CLAUDE_STOP_BLOCK=1 ' : '') + command, timeout: 2 };
}

const emptyDigest = createHash('sha256').update('').digest('hex');
// Only the two quoted absolute paths emitted by hookCommand can be resumed.
const managedCommand = /^TENSA_MANAGED_HOOK=1 '\/(?:[^']|'\\'')*' '\/(?:[^']|'\\'')*\/dist\/claude-hook\.mjs'$/;
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const index = n => Number.isSafeInteger(n) && n >= 0;

export function validateIntegrations(state) {
  const invalid = () => { throw new CliError('invalid-manifest', 'Invalid integrations manifest'); };
  if (!record(state) || state.version !== 1) invalid();
  const { antigravity: a, claudeHook: h } = state;
  if (a !== undefined && (!record(a) || a.enabled !== true || !['created','borrowed'].includes(a.ownership) ||
      typeof a.target !== 'string' || !isAbsolute(a.target) || resolve(a.target) !== a.target || a.target.includes('\0'))) invalid();
  if (h === undefined) return state;
  if (!record(h) || h.enabled !== true || typeof h.stopHook !== 'boolean' || typeof h.hadHooks !== 'boolean' ||
      typeof h.command !== 'string' || !managedCommand.test(h.command) || !Array.isArray(h.present) ||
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
  return state;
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
  throw new CliError('file-conflict', 'Ambiguous Claude hook ownership: ' + event);
}

export function hookStatus(doc, prior) {
  const [registered, stopHook] = events.map(event => Array.isArray(doc?.hooks?.[event]) &&
    ownedHook(doc.hooks[event], prior, event) !== null);
  return { registered, stopHook };
}

export function mergeClaudeHooks(doc, { prior, command, stopHook = false, remove = false }) {
  const settings = structuredClone(doc);
  const invalid = () => { throw new CliError('file-conflict', 'Invalid Claude hooks'); };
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
  if (!hadHooks && !Object.keys(hooks).length) delete settings.hooks;
  return { settings, state: remove ? null : { enabled: true, stopHook, command, hadHooks, present, instances } };
}
