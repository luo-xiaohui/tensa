import * as dialog from './en/dialog.mjs';
import * as diagnostics from './en/diagnostics.mjs';
import * as turns from './en/turns.mjs';
import * as tools from './en/tools.mjs';
import * as verification from './en/verification.mjs';
import * as failures from './en/failures.mjs';
import * as runtime from './en/runtime.mjs';
import * as service from './en/service.mjs';
import * as common from './en/common.mjs';
import * as navigation from './en/navigation.mjs';
import * as settings from './en/settings.mjs';
import * as sessions from './en/sessions.mjs';
import * as quota from './en/quota.mjs';
import * as composer from './en/composer.mjs';
import { createTranslator, mergeCatalogs } from './core.mjs';
import { resolveLocale, uiPreference } from './locale.mjs';
import { createFormats } from './formats.mjs';
import * as usage from './en/usage.mjs';
import * as network from './en/network.mjs';
import * as geminiVersion from './en/gemini-version.mjs';
import * as handoff from './en/handoff.mjs';
import * as slots from './en/slots.mjs';
import * as storage from './en/storage.mjs';
import * as worktree from './en/worktree.mjs';
import * as release from './en/release.mjs';
import * as home from './en/home.mjs';
import * as workspace from './en/workspace.mjs';
import * as web from './en/web.mjs';
import * as feedback from './en/feedback.mjs';
import * as onboarding from './en/onboarding.mjs';

export const catalog = mergeCatalogs(runtime, service, usage, common, navigation, settings, sessions, quota, composer, turns, tools, verification, failures, dialog, diagnostics, home, web, workspace, release, handoff, slots, storage, worktree, network, geminiVersion, feedback, onboarding);
const listeners = new Set();
const options = { languages: [], fallback: 'zh-CN' };
// The panel carries the chosen language, so it does not start in the language of the host and then change.
const chosen = uiPreference(globalThis.document?.documentElement?.dataset?.language);
if (chosen !== 'auto') options.preference = chosen;
let current;
export let formats;
let snapshot;

function update() {
  const next = resolveLocale(options);
  if (snapshot?.locale === next.locale) return;
  snapshot = next;
  current = createTranslator({ locale: next, catalog });
  formats = createFormats(next);
  for (const listener of listeners) listener();
}
update();

export const t = (...args) => current(...args);
t.in = (context, source) => source === undefined
  ? (...args) => current.in(context)(...args) : current.in(context, source);
t.nodes = (...args) => current.nodes(...args);
t.group = (...args) => current.group(...args);
t.render = message => current.render(message);

export const getUiLocale = () => snapshot;
export function subscribeUiLocale(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function useUiLocale(R) {
  return R.useSyncExternalStore(subscribeUiLocale, getUiLocale, getUiLocale);
}

export function setUiPreference(value) {
  options.preference = uiPreference(value);
  update();
}
export function setHostLocale(value) {
  if (value === undefined) return;
  options.hostLocale = value;
  update();
}
export function setSystemLanguages(languages) {
  options.languages = languages;
  options.fallback = 'en';
  update();
}
export function watchSystemLanguages(win) {
  const refresh = () => setSystemLanguages([...(win.navigator?.languages || []), win.navigator?.language, Intl.DateTimeFormat().resolvedOptions().locale]);
  refresh();
  win.addEventListener('languagechange', refresh);
  return () => win.removeEventListener('languagechange', refresh);
}
