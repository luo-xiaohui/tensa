import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(join(root, rel), 'utf8');

const stubReact = {
  createElement(type, props, ...children) {
    return {
      type,
      props: props || {},
      children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false)
    };
  }
};

function collectNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  for (const child of node.children || []) collectNodes(child, out);
  return out;
}

function extractCssRuleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  return match ? match[1] : null;
}

function extractMediaBlocks(css) {
  const blocks = [];
  const re = /@media\s*\(([^)]+)\)\s*\{/g;
  let m;
  while ((m = re.exec(css))) {
    let depth = 1;
    let i = re.lastIndex;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
      i++;
    }
    blocks.push({ condition: m[1].trim(), body: css.slice(re.lastIndex, i - 1) });
  }
  return blocks;
}

test('createUiKit subagents SVG renders three brand-colored dots matching logo.svg and UI brand tokens', () => {
  const { Icon } = createUiKit({ React: stubReact });
  const mark = Icon({ name: 'subagents', size: 20 });

  assert.equal(mark.type, 'svg');
  assert.equal(mark.props.viewBox, '0 0 24 24');
  assert.equal(mark.props.width, 20);
  assert.equal(mark.props.height, 20);
  assert.equal(mark.props.fill, 'none');
  assert.equal(mark.props['aria-hidden'], true);
  assert.equal(mark.props.style?.display,undefined,'embedded header visibility is controlled by CSS');
  assert.ok(String(mark.props.className || '').split(/\s+/).includes('asub-mark'));

  const nodes = collectNodes(mark);
  const paths = nodes.filter(n => n.type === 'path');
  const circles = nodes.filter(n => n.type === 'circle');
  assert.equal(paths.length, 1);
  assert.equal(paths[0].props.d, 'M12 5 4.5 18h15Z');
  assert.equal(paths[0].props.stroke, 'currentColor');
  assert.equal(circles.length, 3);

  const expected = [
    { cx: 12, cy: 5, r: 3.75, token: '--asub-brand-claude', hex: '#d97757' },
    { cx: 4.5, cy: 18, r: 3.75, token: '--asub-brand-codex', hex: '#2563eb' },
    { cx: 19.5, cy: 18, r: 3.75, token: '--asub-brand-gemini', hex: '#10a37f' }
  ];

  circles.forEach((circle, idx) => {
    const exp = expected[idx];
    assert.equal(circle.props.cx, exp.cx);
    assert.equal(circle.props.cy, exp.cy);
    assert.equal(circle.props.r, exp.r);
    assert.equal(circle.props.fill, `var(${exp.token},${exp.hex})`);
  });

  // Match assets/logo.svg geometry & hex colors
  const logoSvg = read('assets/logo.svg');
  assert.match(logoSvg, /d="M12 5 4\.5 18h15Z"/);
  const logoDots = [...logoSvg.matchAll(/<circle\s+cx="([^"]+)"\s+cy="([^"]+)"\s+r="([^"]+)"\s+fill="(#[0-9a-f]{6})"/gi)]
    .map(([, cx, cy, r, hex]) => ({ cx: Number(cx), cy: Number(cy), r: Number(r), hex: hex.toLowerCase() }));
  assert.deepEqual(
    logoDots,
    expected.map(({ cx, cy, r, hex }) => ({ cx, cy, r, hex }))
  );

  // Match CSS brand variables in both Web styles.css and Native styles.mjs
  const webCss = read('src/ui/web/styles.css');
  for (const { token, hex } of expected) {
    assert.match(webCss, new RegExp(`${token}:\\s*light-dark\\(${hex},`), `web styles.css defines ${token} with light-mode ${hex}`);
    assert.match(NATIVE_STYLES, new RegExp(`${token}:`), `native styles.mjs defines ${token}`);
  }
  assert.match(webCss, /--asub-brand-agy:\s*light-dark\(#0e7490,/, 'web styles.css defines distinct teal --asub-brand-agy');
  assert.match(NATIVE_STYLES, /--asub-brand-agy:#0e7490;/, 'native styles.mjs defines distinct teal --asub-brand-agy');
});

test('brand mark is frameless in rendered SVG, logo.svg, and native/web containers', () => {
  const { Icon } = createUiKit({ React: stubReact });
  const mark = Icon({ name: 'subagents', size: 24 });
  const nodes = collectNodes(mark);

  for (const forbidden of ['rect', 'image', 'style', 'defs']) {
    assert.equal(nodes.filter(n => n.type === forbidden).length, 0, `rendered SVG must not contain <${forbidden}>`);
  }
  assert.equal(mark.props.fill, 'none');

  const logoSvg = read('assets/logo.svg');
  assert.doesNotMatch(logoSvg, /<rect|<image|<style|href=|url\(|@import|@media/i);

  for (const sel of ['.asub-brand-icon', '.asub-ws-empty-icon']) {
    const body = extractCssRuleBody(NATIVE_STYLES, sel);
    assert.ok(body, `native styles define ${sel}`);
    assert.doesNotMatch(body, /background|border|box-shadow/i, `${sel} stays frameless`);
  }

  const webCss = read('src/ui/web/styles.css');
  const brandBody = extractCssRuleBody(webCss, '.brand');
  assert.ok(brandBody, 'web styles.css defines .brand');
  assert.doesNotMatch(brandBody, /background|border|box-shadow/i, 'web .brand stays frameless');
});

test('subagents brand mark is visually distinct from Worktree account_tree icon across native and web', () => {
  const { Icon } = createUiKit({ React: stubReact });
  const mark = Icon({ name: 'subagents', size: 16 });
  const worktree = Icon({ name: 'account_tree', size: 16 });

  assert.equal(worktree.type, 'svg');
  assert.equal(worktree.props.stroke, 'currentColor');
  assert.doesNotMatch(String(worktree.props.className || ''), /\basub-mark\b/);

  const worktreeNodes = collectNodes(worktree);
  assert.ok(worktreeNodes.every(n => !String(n.props.fill || '').includes('--asub-brand-')), 'worktree icon uses no brand dot fills');
  const worktreePaths = worktreeNodes.filter(n => n.type === 'path').map(n => n.props.d);
  assert.ok(!worktreePaths.includes('M12 5 4.5 18h15Z'), 'worktree icon geometry differs from brand triangle');

  // Web icon registry keeps account_tree monochrome and does not shadow subagents
  const navSrc = read('src/ui/web/navigation.mjs');
  assert.match(navSrc, /account_tree:\s*'/);
  assert.doesNotMatch(navSrc, /\bsubagents:\s*'/);

  // Source call sites use account_tree for Worktree and subagents for brand marks
  const wsSrc = read('src/ui/native/components/workspace.mjs');
  const wtSrc = read('src/ui/native/components/worktree-inspector.mjs');
  const auxSrc = read('src/ui/native/components/overview-and-aux.mjs');
  assert.match(wsSrc, /name:\s*'account_tree'.*Worktree/s);
  assert.match(wtSrc, /name:\s*'account_tree'/);
  assert.match(wsSrc, /asub-ws-empty-icon.*name:\s*'subagents'/);
  assert.match(auxSrc, /name:\s*'subagents'/);
});

test('compact and wide web views never show duplicate brand marks simultaneously', () => {
  const mainSrc = read('src/ui/web/main.mjs');
  const webCss = read('src/ui/web/styles.css');

  assert.match(mainSrc, /className:'brand'\},h\(UI\.Icon,\{name:'subagents',size:20\}\)/);
  assert.match(mainSrc, /PanelSettings,\{mark:h\(UI\.Icon,\{name:'subagents',size:19\}\)/);

  const mediaBlocks = extractMediaBlocks(webCss);
  const hideBarBlock = mediaBlocks.find(b => /\.bar\s+\.brand\s*\{[^}]*display:\s*none/.test(b.body));
  const hidePrefWideBlock = mediaBlocks.find(b => /^width >\s*\d+px$/.test(b.condition) && /\.pref-head\s+\.asub-mark\s*\{[^}]*display:\s*none/.test(b.body));
  const hidePrefTinyBlock = mediaBlocks.find(b => /^max-width:\s*\d+px$/.test(b.condition) && /\.pref-head\s+\.asub-mark\s*\{[^}]*display:\s*none/.test(b.body));

  assert.ok(hideBarBlock, 'hides .bar .brand on compact widths');
  assert.ok(hidePrefWideBlock, 'hides .pref-head .asub-mark on wide widths');
  assert.ok(hidePrefTinyBlock, 'hides .pref-head .asub-mark on ultra-narrow widths');

  const barMax = Number(hideBarBlock.condition.match(/max-width:\s*(\d+)px/)[1]);
  const prefMin = Number(hidePrefWideBlock.condition.match(/width >\s*(\d+)px/)[1]);
  const prefTinyMax = Number(hidePrefTinyBlock.condition.match(/max-width:\s*(\d+)px/)[1]);
  assert.equal(barMax, 700);
  assert.equal(prefMin, 700);
  assert.equal(prefTinyMax, 280);

  for (const width of [240, 280, 304, 375, 560, 700, 700.5, 701, 960, 1280]) {
    const barBrandVisible = !(width <= barMax);
    const prefMarkVisible = !(width > prefMin) && !(width <= prefTinyMax);
    const visibleCount = Number(barBrandVisible) + Number(prefMarkVisible);
    assert.ok(visibleCount <= 1, `width ${width}px must not show duplicate marks (got ${visibleCount})`);
    if (width > prefTinyMax) {
      assert.equal(visibleCount, 1, `width ${width}px should show exactly one brand mark`);
    }
  }
});

test('new-run form layout keeps directory row flexible and responsive on narrow viewports', () => {
  const dialogSrc = read('src/ui/shared/new-run-dialog.mjs');
  const webCss = read('src/ui/web/styles.css');

  assert.match(dialogSrc, /className:\s*'asub-form-field'/);
  assert.match(dialogSrc, /className:\s*'cwd-row'/);
  assert.match(dialogSrc, /id:\s*'asub-new-run-cwd'[\s\S]*?name:\s*'cwd'/);
  assert.match(dialogSrc, /className:\s*'asub-cwd-pick'/);

  assert.match(webCss, /\.cwd-row\{[^}]*display:flex[^}]*min-width:0/);
  assert.match(webCss, /#app \.asub-cwd-pick\{[^}]*flex:none/);
  const mediaBlocks = extractMediaBlocks(webCss);
  const narrowFormBlock = mediaBlocks.find(b => b.condition === 'max-width:560px' && b.body.includes('#app .shade form'));
  const tinyDirBlock = mediaBlocks.find(b => b.condition === 'max-width:390px' && b.body.includes('.asub-cwd-pick'));
  assert.ok(narrowFormBlock, 'defines <=560px form layout block');
  assert.match(narrowFormBlock.body, /#app \.shade form\{[^}]*width:100%/);
  assert.match(narrowFormBlock.body, /\.shade footer button\{flex:1\}/);
  assert.ok(tinyDirBlock, 'defines <=390px directory compact block');
  assert.match(tinyDirBlock.body, /#app \.asub-cwd-pick\{padding-inline:7px\}/);
});
