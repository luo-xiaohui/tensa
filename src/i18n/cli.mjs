import { createTranslator, mergeCatalogs } from './core.mjs';
import { resolveCliLocale } from './locale.mjs';
import { readMacPreferredLanguages, readSettingsUiLanguage } from './system-locale.mjs';
import * as cli from './en/cli.mjs';
import * as network from './en/network.mjs';
import * as failures from './en/failures.mjs';
import * as geminiVersion from './en/gemini-version.mjs';

export const cliCatalog = mergeCatalogs(cli, network, failures, geminiVersion);

export function getCliLocale({ env = process.env, home, platform = process.platform, settingsPath, systemLanguages } = {}) {
  return resolveCliLocale(env, {
    get preference() { return readSettingsUiLanguage({ env, home, platform, settingsPath }); },
    get systemLanguages() { return systemLanguages ?? readMacPreferredLanguages({ platform }); }
  });
}

export function createCliTranslator(optionsOrLocale = {}) {
  let locale;
  if (typeof optionsOrLocale === 'string') {
    locale = optionsOrLocale;
  } else if (optionsOrLocale && typeof optionsOrLocale === 'object') {
    if (optionsOrLocale.locale) locale = optionsOrLocale.locale;
    else if (typeof optionsOrLocale.language === 'string') locale = optionsOrLocale;
    else locale = getCliLocale(optionsOrLocale);
  } else {
    locale = getCliLocale();
  }
  return createTranslator({ locale, catalog: cliCatalog });
}
