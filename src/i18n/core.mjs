const sources = new WeakMap();
const slot = /\{(\d+)\}/g;

export function templateSource(strings) {
  if (!sources.has(strings)) {
    sources.set(strings, strings.reduce((key, part, i) => key + `{${i - 1}}` + part));
  }
  return sources.get(strings);
}

export function interpolate(pattern, values) {
  return pattern.replace(slot, (_, i) => String(values[i]));
}

export function interpolateNodes(pattern, values) {
  const parts = [];
  let start = 0;
  for (const match of pattern.matchAll(slot)) {
    if (match.index > start) parts.push(pattern.slice(start, match.index));
    parts.push(values[match[1]]);
    start = match.index + match[0].length;
  }
  if (start < pattern.length) parts.push(pattern.slice(start));
  return parts;
}

export function selectPattern(entry, values, rules) {
  return typeof entry === 'string' ? entry : entry[rules.select(values[entry.count])] ?? entry.other;
}

export function mergeCatalogs(...catalogs) {
  const messages = Object.create(null), contexts = Object.create(null), groups = Object.create(null);
  function merge(target, entries) {
    for (const [key, value] of Object.entries(entries)) {
      if (Object.hasOwn(target, key) && JSON.stringify(target[key]) !== JSON.stringify(value)) {
        throw Error(`Conflicting translations for ${key}`);
      }
      target[key] = value;
    }
  }
  for (const catalog of catalogs) {
    merge(messages, catalog.messages || {});
    for (const [name, entries] of Object.entries(catalog.contexts || {})) {
      merge(contexts[name] ??= Object.create(null), entries);
    }
    for (const [name, labels] of Object.entries(catalog.groups || {})) {
      const group = groups[name] ??= new Set();
      for (const label of labels) group.add(label);
    }
  }
  return { messages, contexts, groups };
}

export function msg(strings, ...values) {
  return { source: typeof strings === 'string' ? strings : templateSource(strings), values, context: '' };
}

export function createTranslator({ locale, catalog, strict = false, onMissing }) {
  const language = locale.locale || locale;
  const chinese = language.startsWith('zh');
  const rules = new Intl.PluralRules(language);
  function missing(source, context) {
    if (strict) throw Error(`Unknown message [${context}] ${source}`);
    onMissing?.(source, context);
  }
  function render(message, format = interpolate) {
    if (typeof message === 'string' || !message) return message;
    const { source, context, values } = message;
    let pattern = source;
    if (!chinese) {
      const entries = context ? catalog.contexts?.[context] : catalog.messages;
      if (entries && Object.hasOwn(entries, source)) pattern = selectPattern(entries[source], values, rules);
      else missing(source, context);
    }
    return format(pattern, values);
  }
  const t = (...args) => render(msg(...args));
  t.in = (context, source) => {
    const translate = (...args) => render({ ...msg(...args), context });
    return source === undefined ? translate : translate(source);
  };
  t.nodes = (...args) => render(msg(...args), interpolateNodes);
  t.group = (name, source) => {
    const group = catalog.groups?.[name];
    if (group instanceof Set ? group.has(source) : group?.includes?.(source)) return t(source);
    missing(source, name);
    return source;
  };
  t.render = render;
  return t;
}
