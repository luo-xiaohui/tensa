import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { compileFunction } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { templateSource } from '../src/i18n/core.mjs';
import { catalog } from '../src/i18n/ui.mjs';
import { cliCatalog } from '../src/i18n/cli.mjs';
import { notificationsCatalog } from '../src/i18n/notifications.mjs';

// Node 24 bundles Acorn. Keep this private API confined to the development check.
const parser = process.binding('natives')['internal/deps/acorn/acorn/dist/acorn'];
if (!parser) throw Error('Run check-i18n with Node 24 (bundled Acorn required).');
const acorn = {};
compileFunction(parser, ['exports', 'module'])(acorn, { exports: acorn });

const root = new URL('../', import.meta.url);
const read = file => readFileSync(new URL(file, root), 'utf8');
const baseline = 'scripts/i18n-remaining.json';
const han = /\p{Script=Han}/u;
const slots = text => Array.from(text.matchAll(/\{(\d+)\}/g), m => Number(m[1]));
const indices = text => [...new Set(slots(text))].sort().join();
const patterns = value => typeof value === 'string' ? [value] : [value?.one, value?.other];

export function validate({ messages, contexts, groups }) {
  const errors = [];
  for (const [context, table] of Object.entries({ '': messages, ...contexts })) {
    for (const [source, value] of Object.entries(table)) {
      const fail = reason => errors.push(`[${context}] ${source}: ${reason}`);
      if (typeof value !== 'string' && (!Number.isInteger(value?.count) || !slots(source).includes(value.count))) fail('invalid plural count');
      for (const text of patterns(value)) {
        if (typeof text !== 'string' || !text.trim() || han.test(text)) fail('invalid English text');
        else if (indices(text) !== indices(source)) fail('placeholder mismatch');
      }
    }
  }
  for (const [name, labels] of Object.entries(groups)) {
    for (const label of labels) if (!Object.hasOwn(messages, label)) errors.push(`Missing ${name} label: ${label}`);
  }
  return errors;
}

const literal = n => n?.type === 'Literal' && typeof n.value === 'string' ? n.value : undefined;
const member = n => n?.type === 'MemberExpression' && n.object.name === 't' && n.property.name;
const isFunction = n => /Function/.test(n.type);
function bindsT(n) {
  if (!n) return false;
  if (n.type === 'ObjectPattern') return n.properties.some(p => bindsT(p.value || p.argument));
  if (n.type === 'ArrayPattern') return n.elements.some(bindsT);
  return n.name === 't' || bindsT(n.left || n.argument);
}

export function scan(file, code, dict = catalog) {
  const calls = [], errors = [], unmarked = [], warnings = [];
  const marked = new Set();
  const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  const reserved = file.startsWith('src/') ? ast.body.some(n => n.specifiers?.some(s => s.local?.name === 't')) : true;
  function visit(n, symbol = '', depth = 0) {
    if (!n?.type) return;
    const { line, column } = n.loc.start;
    const here = `${file}:${line}:${column + 1}`;
    const fail = reason => errors.push(`${here} ${reason}`);
    if (isFunction(n)) {
      depth++;
      if (n.id) symbol = n.id.name;
    } else if (n.type === 'VariableDeclarator' && n.id.name) symbol = n.id.name;
    if (reserved && (bindsT(n.id) || n.params?.some?.(bindsT) || bindsT(n.param))) fail('shadowed t');
    if (file.startsWith('src/i18n/en/') && n.type === 'ObjectExpression') {
      const seen = new Set();
      for (const prop of n.properties) {
        if (!prop.key) continue;
        const key = prop.key.name ?? prop.key.value;
        if (seen.has(key)) fail('duplicate key ' + key);
        seen.add(key);
      }
    }
    const tagged = n.type === 'TaggedTemplateExpression';
    const callee = tagged ? n.tag : n.type === 'CallExpression' ? n.callee : null;
    const method = member(callee);
    const scoped = member(callee?.callee) === 'in';
    const kind = scoped ? 'in' : method || callee?.name;
    if (['t', 'msg', 'nodes', 'in', 'group', 'render'].includes(kind) && (method || scoped || ['t', 'msg'].includes(kind))) {
      if (!depth && kind !== 'msg') fail('translation during module initialization');
      if (kind === 'group') {
        const name = literal(n.arguments?.[0]);
        if (!dict.groups[name]) fail('unknown group ' + name);
        if (n.arguments?.length !== 2) fail('expected group name and label');
      } else if (kind !== 'render') {
        const ctx = scoped ? callee.arguments[0] : method === 'in' ? n.arguments?.[0] : null;
        const context = ctx ? literal(ctx) : '';
        if (ctx) marked.add(ctx);
        const arg = tagged ? n.quasi : n.arguments[ctx && !scoped ? 1 : 0];
        const count = tagged ? arg.expressions.length : 0;
        const source = tagged ? templateSource(arg.quasis.map(q => q.value.cooked)) : literal(arg);
        if (context === undefined || (ctx && !dict.contexts[context])) fail('invalid context');
        if (method === 'in' && !arg && !tagged) {
          // The outer tagged template or call supplies the message.
        } else if (source === undefined || (!tagged && n.arguments.length !== (method === 'in' ? 2 : 1))) {
          fail('expected a literal or tagged template');
        } else {
          marked.add(arg);
          calls.push({ file, line, column: column + 1, source, context, count, kind });
          const table = context ? dict.contexts[context] : dict.messages;
          if (!table || !Object.hasOwn(table, source)) fail('missing translation ' + source);
          else if (slots(source).length !== count) fail('invalid source placeholders');
          else if (kind === 'nodes' && patterns(table[source]).some(p => slots(p).length !== count)) fail('repeated node');
          if (count > 1 && !/[a-zA-Z\p{Script=Han}]{2}/u.test(source)) warnings.push(`${here} review ${source}`);
        }
      }
    }
    if (!marked.has(n)) {
      const source = n.type === 'TemplateLiteral' ? templateSource(n.quasis.map(q => q.value.cooked)) : literal(n);
      if (source && han.test(source)) unmarked.push({ file, line, column: column + 1, symbol, source });
    }
    for (const child of Object.values(n)) {
      if (Array.isArray(child)) { for (const item of child) if (item?.type) visit(item, symbol, depth); }
      else if (child?.type) visit(child, symbol, depth);
    }
  }
  visit(ast);
  return { calls, unmarked, errors, warnings };
}

const exemptions = JSON.parse(read('scripts/i18n-exceptions.json'));
function catalogFor(file) {
  if (file.startsWith('src/cli/')) return cliCatalog;
  if (['src/core/notifications.mjs', 'src/core/ui-router.mjs'].includes(file)) return notificationsCatalog;
  return catalog;
}

export function audit({ tighten = false, filter = '' } = {}) {
  const limits = JSON.parse(read(baseline));
  const remaining = {}, errors = [...validate(catalog), ...validate(cliCatalog), ...validate(notificationsCatalog)], warnings = [], calls = [], unmarked = [];
  const files = readdirSync(new URL('src/', root), { recursive: true }).sort();
  for (const path of files) {
    const file = 'src/' + path;
    if (!/\.(mjs|html)$/.test(path)) continue;
    const code = read(file);
    if (path.endsWith('.html')) {
      if (han.test(code)) errors.push(file + ': localize initial HTML');
      continue;
    }
    if (path.startsWith('i18n/') && !path.startsWith('i18n/en/') && path !== 'i18n/legacy.mjs') continue;
    const result = scan(file, code, catalogFor(file));
    errors.push(...result.errors);
    warnings.push(...result.warnings);
    calls.push(...result.calls);
    if (path.startsWith('i18n/en/')) continue;
    const left = result.unmarked.filter(item => !exemptions.some(e =>
      e.file === file && e.symbol === item.symbol && e.source === item.source && e.reason));
    if (left.length) remaining[file] = left.length;
    if (file.includes(filter)) unmarked.push(...left);
    const limit = limits[file] ?? 0;
    if (left.length > limit) errors.push(`${file}: ${left.length} unmarked (limit ${limit})`);
  }
  for (const file in limits) {
    if ((remaining[file] ?? 0) < limits[file] && !tighten) errors.push(`${file}: run check-i18n --tighten`);
  }
  if (tighten && !errors.length) writeFileSync(new URL(baseline, root), JSON.stringify(remaining, null, 2) + '\n');
  return { remaining, errors, warnings, calls, unmarked };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const result = audit({ tighten: args.includes('--tighten'), filter: args.find(a => !a.startsWith('--')) });
  if (args.includes('--list')) for (const item of result.unmarked) console.log(JSON.stringify(item));
  if (args.includes('--calls')) for (const item of result.calls) console.log(JSON.stringify(item));
  for (const warning of result.warnings) console.warn(warning);
  for (const error of result.errors) console.error(error);
  console.log(`${result.calls.length} calls, ${result.unmarked.length} unmarked, ${result.errors.length} errors`);
  if (result.errors.length) process.exitCode = 1;
}
