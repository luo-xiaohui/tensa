/**
 * Browser-safe shared model catalog and display-label formatter.
 * Single source of truth for both Node (profiles/backends) and Native UI.
 */

const EFFORT_LABELS = Object.freeze({
  none: '无', minimal: '极简', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最大'
});
/** Unknown levels keep the provider's own name. */
export const effortLabel = effort => (Object.hasOwn(EFFORT_LABELS, effort) ? EFFORT_LABELS[effort] : String(effort || ''));
/** For menus, where users match the value against CLI documentation. */
export const effortOptionLabel = effort => (Object.hasOwn(EFFORT_LABELS, effort) ? `${EFFORT_LABELS[effort]} (${effort})` : String(effort || ''));

export const AGY_EFFORTS = Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
export const AGY_DEFAULT_MODEL = Object.freeze({ id: 'default', label: 'CLI default', efforts: AGY_EFFORTS });

function agyModelVariants(id, label, efforts) {
  return efforts.map(effort => ({
    id: `${id}-${effort}`,
    label: `${label} (${effort === 'xhigh' ? 'Extra High' : effort[0].toUpperCase() + effort.slice(1)})`,
    efforts: [effort]
  }));
}

export const MODEL_CATALOG = Object.freeze({
  claude: [
    { id: 'claude-opus-5-6', label: 'Claude Opus 5.6', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'opus', label: 'Claude Opus (Latest)', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'sonnet', label: 'Claude Sonnet (Latest)', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'haiku', label: 'Claude Haiku (Latest)', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'] },
    { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', efforts: ['low', 'medium'] }
  ],
  codex: [
    { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] },
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { id: 'gpt-6-astra', label: 'GPT-6-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { id: 'gpt-6-sol', label: 'GPT-6-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { id: 'gpt-6-luna', label: 'GPT-6-Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'gpt-5.6-luna', label: 'GPT-5.6-Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'gpt-5.4', label: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', efforts: ['low', 'medium', 'high'] }
  ],
  'gemini-desktop': [
    { id: 'neon', label: 'Neon', efforts: [] },
    { id: 'helium', label: 'Helium', efforts: [] },
    { id: 'active', label: '保持当前模型', efforts: [] }
  ],
  agy: [
    AGY_DEFAULT_MODEL,
    ...agyModelVariants('gemini-4-neon', 'Gemini Neon', ['low', 'medium', 'high', 'xhigh']),
    ...agyModelVariants('gemini-helium', 'Gemini Helium', ['low', 'medium', 'high', 'xhigh']),
    ...agyModelVariants('gemini-4-carbon', 'Gemini Carbon', ['low', 'medium', 'high']),
    ...agyModelVariants('gemini-4-hydrogen', 'Gemini Hydrogen', ['low', 'medium', 'high', 'xhigh']),
    { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', efforts: [] },
    { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', efforts: [] },
    { id: 'gemini-pro-orchestrator-argon', label: 'Orchestrator (Argon)', efforts: [] },
    ...agyModelVariants('claude-opus-5-5', 'Claude Opus 5.5', ['low', 'medium', 'high']),
    ...agyModelVariants('claude-sonnet-5-5', 'Claude Sonnet 5.5', ['low', 'medium', 'high'])
  ],
  'direct-api': [
    { id: 'custom', label: 'Custom Endpoint', efforts: [] }
  ]
});

function geminiAliasVariants(lower) {
  const keys = new Set([lower]);
  if (/^gemini-4-[a-z]/.test(lower)) keys.add(`gemini-${lower.slice('gemini-4-'.length)}`);
  else if (/^gemini-(?:neon|helium|carbon|hydrogen|argon)(?:-|$)/.test(lower)) keys.add(`gemini-4-${lower.slice('gemini-'.length)}`);
  if (/^gemini 4 [a-z]/.test(lower)) keys.add(`gemini ${lower.slice('gemini 4 '.length)}`);
  else if (/^gemini (?:neon|helium|carbon|hydrogen|argon)(?:\s|$)/.test(lower)) keys.add(`gemini 4 ${lower.slice('gemini '.length)}`);
  return keys;
}

function findCatalogEntry(backend, modelId, catalog = MODEL_CATALOG) {
  const clean = String(modelId || '').trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();
  const candidates = geminiAliasVariants(lower);
  const matches = m => candidates.has(m.id.toLowerCase()) || candidates.has(m.label.toLowerCase());
  const list = backend && Array.isArray(catalog?.[backend]) ? catalog[backend] : null;
  if (list) {
    const exact = list.find(m => m.id.toLowerCase() === lower || m.label.toLowerCase() === lower);
    if (exact) return exact;
    const hit = list.find(matches);
    if (hit) return hit;
    return null;
  }
  for (const entries of Object.values(catalog || {})) {
    if (!Array.isArray(entries)) continue;
    const exact = entries.find(m => m.id.toLowerCase() === lower || m.label.toLowerCase() === lower);
    if (exact) return exact;
    const hit = entries.find(matches);
    if (hit) return hit;
  }
  return null;
}

/**
 * Format a canonical model slug (e.g. `neon`, `claude-opus-5-5`) into its
 * consistent display label (`Neon`, `Claude Opus 5.5`). Unknown or custom
 * IDs fall back safely to the raw `modelId`.
 */
export function formatModelLabel(backend, modelId, catalog = MODEL_CATALOG) {
  const clean = String(modelId || '').trim();
  if (!clean) return '';
  return findCatalogEntry(backend, clean, catalog)?.label || clean;
}

/**
 * Normalize a model display label or slug (e.g. `Neon` -> `neon`) back to its canonical catalog ID.
 */
export function normalizeModelId(backend, modelOrLabel, catalog = MODEL_CATALOG) {
  const clean = String(modelOrLabel || '').trim();
  if (!clean) return '';
  return findCatalogEntry(backend, clean, catalog)?.id || clean;
}
