// Gemini Desktop limits each model on its own: the menu greys out "Deeper analysis" (Neon) while "Everyday help" (Helium) still works.
const LABELS = { neon: 'Neon', helium: 'Helium' };

/** 'neon' or 'helium', or '' for anything else, including "whatever is selected in the app". */
export function geminiModel(model) {
  const name = String(model || '').toLowerCase().replace(/^gemini-(?:4-)?/, '');
  return Object.hasOwn(LABELS, name) ? name : '';
}
export const geminiModelLabel = model => LABELS[geminiModel(model)] || '';
/** The model to offer while this one is out of quota. */
export const otherGeminiModel = model => ({ neon: 'helium', helium: 'neon' })[geminiModel(model)] || '';

/** The model a quota belongs to. Other backends share one quota among their models. */
export const quotaModel = (backend, model) => backend === 'gemini-desktop' ? geminiModel(model) : '';

/** Whether this health record stops the model. */
export const coolsModel = (health, backend, model) => health?.state === 'cooldown'
  && !(health.model && quotaModel(backend, model) && health.model !== quotaModel(backend, model));
