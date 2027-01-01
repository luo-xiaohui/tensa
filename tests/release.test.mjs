import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {buildId} from '../scripts/build-info.mjs';
import {PLUGIN_VERSION, RELEASES} from '../src/shared/release.mjs';
import {renderReleaseInfo, RELEASE_STYLES} from '../src/ui/shared/release-info.mjs';
import {ensureNativeStyles, STYLE_ID} from '../src/ui/native/styles.mjs';
import {setUiPreference} from '../src/i18n/ui.mjs';
const root = resolve(import.meta.dirname, '..');

test('release history matches the shipped version, is newest first, and has valid entries', () => {
  assert.equal(RELEASES[0].version, PLUGIN_VERSION);
  assert.ok(RELEASES.length > 5, 'full release history keeps pre-1.0 beta entries alongside 1.0.0');
  const stableRows = RELEASES.filter(r => r.channel !== 'beta');
  const betaRows = RELEASES.filter(r => r.channel === 'beta');
  assert.ok(stableRows.length >= 1 && betaRows.length > 5);
  assert.deepEqual(RELEASES, [...stableRows, ...betaRows], 'stable releases precede pre-1.0 beta archive');
  for (const group of [stableRows, betaRows]) {
    const versions = group.map(r => r.version);
    assert.deepEqual(versions, [...new Set(versions)].sort((a, b) => b.localeCompare(a, 'en', { numeric: true })));
  }
  const validTypes = new Set(['feat', 'improve', 'fix', 'refactor']);
  for (const row of RELEASES) {
    assert.ok(row.summary.trim());
    assert.doesNotMatch(row.summary, /[<>]/, `release ${row.version} summary must not contain raw angle brackets`);
    assert.match(row.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(Array.isArray(row.items) && row.items.length > 0, `release ${row.version} should provide structured items`);
    for (const item of row.items) {
      assert.ok(validTypes.has(item.type), `unexpected item type "${item.type}" in ${row.version}`);
      assert.ok(typeof item.text === 'string' && item.text.trim(), `empty item text in ${row.version}`);
      assert.doesNotMatch(item.text, /[<>]/, `release ${row.version} item must not contain raw angle brackets`);
    }
    if (row.channel !== 'beta' && row.version.localeCompare('1.3.0', 'en', { numeric: true }) >= 0) {
      assert.ok(row.en && typeof row.en === 'object', `release ${row.version} should include en localization`);
      assert.ok(typeof row.en.summary === 'string' && row.en.summary.trim(), `empty en summary in ${row.version}`);
      assert.doesNotMatch(row.en.summary, /[<>]/, `release ${row.version} en summary must not contain raw angle brackets`);
      assert.doesNotMatch(row.en.summary, /\p{Script=Han}/u, `release ${row.version} en summary must not contain Han characters`);
      assert.ok(Array.isArray(row.en.items) && row.en.items.length > 0, `release ${row.version} should provide en items`);
      for (const item of row.en.items) {
        assert.ok(validTypes.has(item.type), `unexpected en item type "${item.type}" in ${row.version}`);
        assert.ok(typeof item.text === 'string' && item.text.trim(), `empty en item text in ${row.version}`);
        assert.doesNotMatch(item.text, /[<>]/, `release ${row.version} en item must not contain raw angle brackets`);
        assert.doesNotMatch(item.text, /\p{Script=Han}/u, `release ${row.version} en item must not contain Han characters`);
      }
    }
  }
});

test('the same build fingerprint is shipped to the daemon, native, web and MCP Apps', () => {
  const id = buildId(root);
  assert.match(id,/^[a-f0-9]{8}$/);
  for (const file of ['sidecars/core/main.mjs','dist/native-ui.js','dist/ui/app.js','dist/ui/panel.html']) {
    const code = readFileSync(join(root,file),'utf8');
    assert.ok(code.includes(id),file);
    assert.ok(code.includes(PLUGIN_VERSION),file);
  }
  assert.ok(readFileSync(join(root,'dist/mcp-server.mjs'),'utf8').includes(PLUGIN_VERSION));
});

test('build refuses stale manifests before bundling and distinguishes source edits', t => {
  const dir = mkdtempSync(join(tmpdir(),'release-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  for(const sub of ['scripts','src','sidecars/core','assets']) mkdirSync(join(dir,sub),{recursive:true});
  for(const file of ['package.json','package-lock.json','plugin.json','sidecars/core/sidecar.json','scripts/build.mjs','scripts/build-info.mjs','assets/logo.svg'])
    writeFileSync(join(dir,file),readFileSync(join(root,file)));
  const id = buildId(dir);
  writeFileSync(join(dir,'src/test.mjs'),'export default 1');
  assert.notEqual(buildId(dir),id);
  for(const file of ['plugin.json','sidecars/core/sidecar.json','package.json','package-lock.json']){
    const path = join(dir,file), original = readFileSync(path,'utf8');
    writeFileSync(path,original.replace(PLUGIN_VERSION,'0.0.0'));
    assert.throws(()=>buildId(dir),/Version mismatch/);
    writeFileSync(path,original);
  }
});

test('release modal dialog shows all history, mismatch, missing status, tags and escaped local notes', () => {
  const view = (status, list) => renderToStaticMarkup(renderReleaseInfo(createElement, status, list));
  const emptyStatus = view(null);
  assert.match(emptyStatus, /<div class="asub-release"><div class="asub-release-summary">/);
  assert.doesNotMatch(emptyStatus, /<details class="asub-release"/);
  assert.match(emptyStatus, /<button type="button" class="asub-release-toggle"[^>]*aria-haspopup="dialog"[^>]*>更新记录/);
  assert.match(emptyStatus, /<dialog class="asub-release-dialog" closedby="any" aria-label="更新记录"/);
  assert.doesNotMatch(emptyStatus, /role="dialog"|aria-modal=/);
  assert.match(emptyStatus, /<form[^>]*method="dialog"/);
  assert.match(view({}), /后台版本未知/);
  assert.doesNotMatch(view({version: PLUGIN_VERSION}), /版本不一致/);

  const old = view({version: '<old>'});
  assert.match(old, /版本不一致/);
  assert.match(old, /&lt;old&gt;/);
  assert.ok(old.includes(RELEASES[0].items[0].text));
  assert.ok(old.includes(RELEASES[RELEASES.length - 1].items[0].text), 'oldest release is rendered without truncation');
  assert.ok(old.includes(`共 ${RELEASES.length} 个版本`));
  assert.match(old, /data-kind="feat">新增<\/span>/);
  assert.match(old, /data-kind="improve">优化<\/span>/);
  assert.match(old, /data-kind="fix">修复<\/span>/);
  const refactorHtml = view({version: PLUGIN_VERSION}, [{
    version: '1.0.0', date: '2026-12-21', summary: 's',
    items: [{type: 'refactor', text: 'clean module'}]
  }]);
  assert.match(refactorHtml, /data-kind="refactor">重构<\/span>/);

  // Verify summary-only fallback when a release has no structured items
  const legacyHtml = view({version: PLUGIN_VERSION}, [{version: '1.0.0', date: '2026-01-01', summary: 'legacy-only-summary'}]);
  assert.ok(legacyHtml.includes('legacy-only-summary'));

  // Verify no hidden cap even when there are > 5 releases
  const many = Array.from({length: 8}, (_, i) => ({
    version: `9.${8 - i}.0`,
    date: '2026-12-01',
    summary: `summary-${i}`,
    items: [{type: 'feat', text: `entry-${i}`}]
  }));
  const manyHtml = view({version: PLUGIN_VERSION}, many);
  for (let i = 0; i < 8; i++) assert.ok(manyHtml.includes(`entry-${i}`), `missing entry-${i}`);
  assert.ok(manyHtml.includes('共 8 个版本'));
  assert.doesNotMatch(old, /agysub-release-archive-note/);
});

test('English release dialog renders 1.3.0+ in English and links older releases to CHANGELOG.md', t => {
  t.after(() => setUiPreference('zh-CN'));
  setUiPreference('en');
  const html = renderToStaticMarkup(renderReleaseInfo(createElement, {version: PLUGIN_VERSION}));
  const localizedCount = RELEASES.filter((r) => Boolean(r.en)).length;
  assert.ok(localizedCount >= 6);
  assert.match(html, /data-kind="feat">New<\/span>/);
  assert.match(html, /data-kind="improve">Improved<\/span>/);
  assert.match(html, /data-kind="fix">Fixed<\/span>/);
  assert.ok(html.includes(RELEASES[0].en.items[0].text));
  assert.ok(html.includes('v1.3.0'));
  assert.ok(!html.includes('v1.2.2'), 'older releases below 1.3.0 should not be listed in English UI');
  assert.doesNotMatch(html, /agysub-release-beta-group/, 'pre-1.0 betas should not be listed in English UI');
  assert.match(html, /data-testid="agysub-release-archive-note"/);
  assert.ok(html.includes('https://github.com/luo-xiaohui/tensa/blob/main/CHANGELOG.md'));
  assert.ok(html.includes(`${localizedCount} releases`));
  assert.doesNotMatch(html, /\p{Script=Han}/u, 'English release dialog must not contain Chinese characters');
});

test('release dialog opens via showModal and closes via light-dismiss fallback only on full outside click', () => {
  const tree = renderReleaseInfo(createElement, {version: PLUGIN_VERSION});
  const [summaryEl, dialogEl] = tree.props.children;
  const findBtn = node => {
    if (!node || typeof node !== 'object') return null;
    if (node.props?.['data-testid'] === 'agysub-release-open') return node;
    const ch = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children];
    for (const c of ch) {
      const hit = findBtn(c);
      if (hit) return hit;
    }
    return null;
  };
  const openBtn = findBtn(summaryEl);
  assert.ok(openBtn?.props?.onClick);

  let opened = 0, closed = 0;
  const bodyEl = {scrollTop: 42};
  const fakeDialog = {
    open: false,
    returnValue: 'stale',
    showModal() { this.open = true; opened += 1; },
    close() { this.open = false; closed += 1; },
    querySelector(sel) { return sel === '.asub-release-body' ? bodyEl : null; },
    closest(sel) { return sel === 'dialog.asub-release-dialog' ? this : null; },
    getBoundingClientRect() { return {left: 100, right: 600, top: 80, bottom: 580}; }
  };
  const fakeTrigger = {
    closest(sel) {
      return sel === '.asub-release' ? {querySelector: q => (q === 'dialog.asub-release-dialog' ? fakeDialog : null)} : null;
    }
  };

  openBtn.props.onClick({currentTarget: fakeTrigger});
  assert.equal(opened, 1);
  assert.equal(fakeDialog.open, true);
  assert.equal(fakeDialog.returnValue, '');
  assert.equal(bodyEl.scrollTop, 0);

  // Dragging text from inside the dialog out onto the backdrop must not dismiss
  dialogEl.props.onPointerDown({currentTarget: fakeDialog, button: 0, clientX: 250, clientY: 200});
  dialogEl.props.onPointerUp({currentTarget: fakeDialog, button: 0, clientX: 20, clientY: 20});
  assert.equal(closed, 0);

  // Pressing and releasing outside the dialog closes it via fallback
  dialogEl.props.onPointerDown({currentTarget: fakeDialog, button: 0, clientX: 20, clientY: 20});
  dialogEl.props.onPointerUp({currentTarget: fakeDialog, button: 0, clientX: 24, clientY: 24});
  assert.equal(closed, 1);

  // Close handler resets stale returnValue
  fakeDialog.returnValue = 'done';
  dialogEl.props.onClose({currentTarget: fakeDialog});
  assert.equal(fakeDialog.returnValue, '');
});

test('release styles follow top-layer scroll containment and avoid backdrop-filter', () => {
  assert.match(RELEASE_STYLES, /\.asub-release-dialog\[open\]\{display:flex;flex-direction:column/);
  assert.match(RELEASE_STYLES, /\.asub-release-dialog:modal\{overscroll-behavior:contain\}/);
  assert.match(RELEASE_STYLES, /\.asub-release-dialog::backdrop\{[^}]*overflow:hidden;overscroll-behavior:contain\}/);
  assert.doesNotMatch(RELEASE_STYLES, /backdrop-filter/);
});

test('native reinjection refreshes stale v7 styles in place', t => {
  const previous=globalThis.document;
  t.after(()=>{if(previous===undefined)delete globalThis.document;else globalThis.document=previous;});
  const el={textContent:'old'};
  globalThis.document={getElementById:id=>id===STYLE_ID?el:null};
  assert.equal(ensureNativeStyles(),el);
  assert.match(el.textContent,/\.asub-release-summary/);
  assert.match(el.textContent,/\.asub-release-dialog\[open\]/);
});
