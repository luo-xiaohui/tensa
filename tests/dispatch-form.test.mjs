import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { backendChoices, backendProfile, initialBackend, initialPermission, isPlainEscape, trapTab } from '../src/ui/web/dispatch-form.mjs';

test('defaults follow saved settings: backend, model, ceiling and disabled state', () => {
  const s = createDefaultSettings();
  assert.equal(initialBackend(s), 'codex');
  s.platforms.codex.enabled = false;
  assert.equal(initialBackend(s), 'claude');
  assert.equal(backendChoices(s).find(c => c.key === 'codex').enabled, false);
  assert.equal(initialBackend(s, 'codex'), 'codex', 'restored draft keeps its backend for receipt reuse');
  assert.equal(backendProfile(s, 'codex').enabled, false);
  for (const k of ['claude','codex','agy','gemini-desktop']) s.platforms[k].enabled = false;
  assert.equal(initialBackend(s), '');
  const p = backendProfile(createDefaultSettings(), 'claude');
  assert.equal(p.model, 'claude-opus-5-6');
  assert.equal(p.savedPermission, 'workspace-exec');
  assert.equal(p.ceiling, 'workspace-exec');
});

test('permission options never include Codex workspace-write or exceed the ceiling, start read-only', () => {
  const s = createDefaultSettings();
  assert.ok(!backendProfile(s, 'codex').options.includes('workspace-write'));
  assert.ok(backendProfile(s, 'claude').options.includes('workspace-write'));
  s.global.permissionCeiling = 'workspace-write';
  assert.deepEqual(backendProfile(s, 'claude').options, ['read-only','workspace-write']);
  const codex = backendProfile(s, 'codex');
  assert.deepEqual(codex.options, ['read-only']);
  assert.equal(codex.savedPermission, 'read-only');
  assert.equal(initialPermission(backendProfile(createDefaultSettings(), 'claude')), 'workspace-exec');
  assert.equal(initialPermission(backendProfile(null, 'claude')), 'read-only');
  assert.equal(initialPermission(backendProfile(createDefaultSettings(), 'claude'), 'workspace-exec'), 'workspace-exec');
  assert.equal(initialPermission(codex, 'workspace-exec'), 'read-only');
  const unknown = backendProfile(null, 'codex');
  assert.equal(unknown.known, false);
  assert.deepEqual(unknown.options, ['read-only','workspace-exec']);
  assert.equal(backendProfile(createDefaultSettings(), 'agy').modelOverride, true);
  const locked = createDefaultSettings(); locked.global.allowCallerModelOverride = false;
  assert.equal(backendProfile(locked, 'agy').modelOverride, false);
});

test('malformed ceilings, unknown backends and partial settings fail safe to read-only / disabled', () => {
  const badCeiling = createDefaultSettings();
  badCeiling.platforms.claude.permissionCeiling = 'typo-level';
  const claude = backendProfile(badCeiling, 'claude');
  assert.equal(claude.ceiling, 'read-only');
  assert.equal(claude.savedPermission, 'read-only');
  assert.deepEqual(claude.options, ['read-only']);

  const badGlobal = createDefaultSettings();
  badGlobal.global.permissionCeiling = 'admin';
  assert.equal(backendProfile(badGlobal, 'codex').ceiling, 'read-only');
  assert.deepEqual(backendProfile(badGlobal, 'codex').options, ['read-only']);

  const badDefault = createDefaultSettings();
  badDefault.platforms.claude.defaultPermission = 'bogus';
  assert.equal(backendProfile(badDefault, 'claude').savedPermission, 'read-only');

  const partial = { global: { permissionCeiling: 'read-only' }, platforms: {} };
  const missingPlatform = backendProfile(partial, 'claude');
  assert.equal(missingPlatform.known, false);
  assert.equal(missingPlatform.enabled, false, 'unknown backend must not appear enabled once settings exist');
  assert.equal(missingPlatform.ceiling, 'read-only');
  assert.deepEqual(missingPlatform.options, ['read-only']);
  assert.equal(initialPermission(null, 'workspace-exec'), 'read-only');
});

test('Tab and Shift+Tab wrap inside the dialog; Escape ignores IME, modifiers and handled events', () => {
  const mk = (name, extra = {}) => ({name, hidden:false, disabled:false, tabIndex:0, getAttribute:()=>null, closest:()=>null, focus(){ doc.activeElement = this; }, ...extra});
  const [a, b, c] = [mk('a'), mk('b'), mk('c')];
  const hiddenAncestor = mk('d', { closest: sel => sel.includes('[hidden]') ? {} : null });
  const negTab = mk('e', { tabIndex: -2 });
  const doc = { activeElement: c };
  const box = { querySelectorAll: () => [a, b, c, hiddenAncestor, negTab], contains: el => [box,a,b,c,hiddenAncestor,negTab].includes(el) };
  const ev = (shiftKey=false, extra={}) => ({ key:'Tab', shiftKey, prevented:false, preventDefault(){ this.prevented = true; }, ...extra });

  let e = ev(); assert.equal(trapTab(e, box, doc), true); assert.equal(doc.activeElement, a); assert.ok(e.prevented);
  e = ev(true); assert.equal(trapTab(e, box, doc), true); assert.equal(doc.activeElement, c, 'hidden-ancestor and negative-tabindex items are skipped');
  doc.activeElement = b; e = ev(); assert.equal(trapTab(e, box, doc), false); assert.equal(e.prevented, false);
  doc.activeElement = {}; e = ev(true); trapTab(e, box, doc); assert.equal(doc.activeElement, c, 'focus outside returns into dialog');
  doc.activeElement = box; e = ev(true); assert.equal(trapTab(e, box, doc), true); assert.equal(doc.activeElement, c, 'Shift+Tab on container wraps to last item');
  doc.activeElement = c; e = ev(false, { ctrlKey: true }); assert.equal(trapTab(e, box, doc), false, 'Ctrl+Tab is not hijacked'); assert.equal(e.prevented, false);

  assert.equal(isPlainEscape({key:'Escape'}), true);
  assert.equal(isPlainEscape({key:'Escape', nativeEvent:{isComposing:true}}), false);
  assert.equal(isPlainEscape({key:'Escape', keyCode:229}), false);
  assert.equal(isPlainEscape({key:'Escape', metaKey:true}), false);
  assert.equal(isPlainEscape({key:'Escape', defaultPrevented:true}), false);
  assert.equal(isPlainEscape(null), false);
});

test('web form keeps receipt field names, retries and capability-gated creation in embedded mode', () => {
  const mainSrc = readFileSync(new URL('../src/ui/web/main.mjs', import.meta.url), 'utf8');
  const dialogSrc = readFileSync(new URL('../src/ui/shared/new-run-dialog.mjs', import.meta.url), 'utf8');
  for (const name of ['backend', 'hostKind', 'cwd', 'permission', 'prompt']) {
    assert.match(dialogSrc, new RegExp(`name:\\s*'${name}'`));
  }
  assert.match(mainSrc, /newRun&&canList&&h\(NewRunDialog/);
  assert.match(mainSrc, /canStart=canList&&!adapter\.readOnly/);
  assert.match(mainSrc, /renderHome:canStart&&\(!embedded\|\|creating\)\?/);
  assert.match(mainSrc, /恢复填写/);
  assert.match(dialogSrc, /hasPendingReceipt/);
  assert.doesNotMatch(mainSrc, /\['read-only','workspace-write','workspace-exec'\]/);
  assert.doesNotMatch(mainSrc, /新会话归属 Antigravity/);
  assert.match(dialogSrc, /HOST_CHOICES/);
});
