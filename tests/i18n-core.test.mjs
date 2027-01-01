import test from 'node:test';
import assert from 'node:assert/strict';
import { createTranslator, mergeCatalogs, msg } from '../src/i18n/core.mjs';
import { resolveLocale, resolveCliLocale, resolveNotificationLocale } from '../src/i18n/locale.mjs';
import { createFormats } from '../src/i18n/formats.mjs';
import { t, setHostLocale, setUiPreference, setSystemLanguages, subscribeUiLocale, getUiLocale } from '../src/i18n/ui.mjs';

test('literal interpolation, context, nodes, delayed rendering and strict mode', () => {
  const catalog = mergeCatalogs({messages: {
    '第 {0} 轮': 'Turn {0}', '{0} 和 {1}': '{1} and {0}',
    '有 {0} 条': {count: 0, one: '{0} item', other: '{0} items'}
  }, contexts: {范围: {'全部': 'All time'}}, groups: {labels: ['第 {0} 轮']}});
  const en = createTranslator({locale:'en', catalog, strict:true});
  const zh = createTranslator({locale:'zh-CN', catalog});
  const literal = '$& $1 {0} ${HOME} 中文路径 <script> 取消';
  assert.equal(en`第 ${literal} 轮`, 'Turn ' + literal);
  const m = msg`第 ${17} 轮`;
  assert.equal(zh.render(m), '第 17 轮');
  assert.equal(en.render(m), 'Turn 17');
  assert.equal(en.render('全部'), '全部');
  assert.equal(en.in('范围','全部'), 'All time');
  assert.throws(() => en.in('范围')`第 ${1} 轮`);
  assert.throws(() => en.group('labels','toString'));
  assert.throws(() => en('constructor'));
  const a = {}, b = {};
  assert.deepEqual(en.nodes`${a} 和 ${b}`, [b,' and ',a]);
  assert.equal(en`${17} 和 ${3}`, '3 and 17');
  for (const n of [0,1,2,1000]) assert.equal(en`有 ${n} 条`, n + (n===1?' item':' items'));
  assert.throws(() => mergeCatalogs({messages:{a:'b'}},{messages:{a:'c'}}));
});

test('locale precedence, regional formats and CLI isolation', () => {
  assert.deepEqual(resolveLocale({languages:['de','en-GB','zh']}), {language:'en',locale:'en-GB'});
  assert.equal(resolveLocale({hostLocale:'zh-Hant-TW', languages:['en']}).language,'zh');
  assert.equal(resolveLocale({preference:'en',hostLocale:'zh'}).language,'en');
  assert.equal(resolveLocale({languages:['fr']}).language,'en');
  assert.equal(resolveCliLocale({TENSA_LANG:'zh_CN.UTF-8', LC_ALL:'C'}).language,'zh');
  assert.equal(resolveCliLocale({LC_MESSAGES:'POSIX', LANG:'zh'}).language,'en');
  assert.equal(resolveNotificationLocale({global:{uiLanguage:'auto'}}, ['fr','zh-HK']).language,'zh');
  const fmt = createFormats('en-US');
  assert.equal(fmt.calendarDay('2027-01-01'), 'Jan 1');
  assert.equal(fmt.usd(0.0032),'$0.0032');
  assert.equal(fmt.duration(135*60000),'2 hr 15 min');
  assert.equal(fmt.number(12345),'12,345');
});

test('UI switches in place and preserves language across partial host events', () => {
  setSystemLanguages(['zh']);
  setUiPreference('auto');
  const snapshot = getUiLocale();
  let changes = 0;
  const off = subscribeUiLocale(() => changes++);
  const contextual = t.in('用量范围');
  assert.equal(contextual('全部'),'全部');
  setHostLocale('en-GB');
  setHostLocale(undefined);
  assert.equal(getUiLocale().locale,'en-GB');
  assert.equal(contextual('全部'),'All time');
  setUiPreference('zh-CN');
  setHostLocale('en-US');
  assert.deepEqual(getUiLocale(),snapshot);
  assert.equal(changes,2);
  off();
});
