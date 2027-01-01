import { createTranslator, mergeCatalogs } from './core.mjs';
import { resolveNotificationLocale } from './locale.mjs';
import { readMacPreferredLanguages } from './system-locale.mjs';
import * as notifications from './en/notifications.mjs';
import * as geminiVersion from './en/gemini-version.mjs';

export const notificationsCatalog = mergeCatalogs(notifications, geminiVersion);

export function createNotificationTranslator(settings, systemLanguages) {
  const locale = resolveNotificationLocale(settings, systemLanguages ?? readMacPreferredLanguages);
  return createTranslator({ locale, catalog: notificationsCatalog });
}
