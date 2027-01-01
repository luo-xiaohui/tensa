export const uiPreference = value => ['zh-CN', 'en'].includes(value) ? value : 'auto';

export function normalizeLocale(value) {
  if (typeof value !== 'string') return;
  const tag = value.trim().split(/[.@]/)[0].replaceAll('_', '-');
  if (/^(C|POSIX)$/i.test(tag)) return 'en';
  if (/^zh(-|$)/i.test(tag)) return 'zh-CN';
  if (/^en(-|$)/i.test(tag)) {
    try { return Intl.getCanonicalLocales(tag)[0]; } catch { return; }
  }
}

export function resolveLocale({ preference = 'auto', hostLocale, languages = [], systemLocale, fallback = 'en' } = {}) {
  const candidates = [preference, hostLocale, ...languages, systemLocale, fallback];
  const locale = candidates.map(normalizeLocale).find(Boolean) || 'en';
  return { language: locale.split('-')[0], locale };
}

const system = () => Intl.DateTimeFormat().resolvedOptions().locale;
const toResult = locale => ({ language: locale.split('-')[0], locale });

export function resolveCliLocale(env = {}, systemOrOptions = {}) {
  const opts = typeof systemOrOptions === 'string'
    ? { systemLocale: systemOrOptions }
    : (systemOrOptions || {});

  const explicit = normalizeLocale(env?.TENSA_LANG);
  if (explicit) return toResult(explicit);

  const { preference } = opts;
  if (preference === 'zh-CN' || preference === 'en') return toResult(preference);

  for (const raw of [env?.LC_ALL, env?.LC_MESSAGES, env?.LANG]) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const tag = raw.trim().split(/[.@]/)[0].replaceAll('_', '-');
    if (/^POSIX$/i.test(tag)) return toResult('en');
    // On macOS, C/C.UTF-8 often comes from a minimal subprocess environment; fall through to OS preferred languages.
    if (/^C$/i.test(tag)) break;
    const loc = normalizeLocale(raw);
    if (loc) return toResult(loc);
  }

  const { systemLanguages = [], systemLocale = system() } = opts;
  return resolveLocale({ languages: systemLanguages, systemLocale, fallback: 'en' });
}

export function resolveNotificationLocale(settings, systemLanguages) {
  const global = settings?.global;
  const preference = global && typeof global === 'object'
    ? (Object.hasOwn(global, 'uiLanguage') ? global.uiLanguage : 'zh-CN')
    : 'auto';
  if (preference === 'zh-CN' || preference === 'en') return toResult(preference);
  const languages = typeof systemLanguages === 'function' ? systemLanguages() : systemLanguages;
  return resolveLocale({ languages, systemLocale: system() });
}
