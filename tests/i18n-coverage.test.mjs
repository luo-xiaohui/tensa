import test from 'node:test';
import assert from 'node:assert/strict';
import { audit, scan, validate } from '../scripts/check-i18n.mjs';
import { mergeCatalogs } from '../src/i18n/core.mjs';

const catalog = mergeCatalogs({messages:{'归档':'Archive','第 {0} 轮':'Turn {0}'}, contexts:{范围:{全部:'All'}}});
test('extract cooked literals, nested templates and exact source positions', () => {
  const result = scan('sample.mjs', [
    '// 中文', "function view() { t('\\u5f52档'); t.in('范围', '全部');",
    't`第 ${fn(`nested ${n}`)} 轮`; msg`第 ${n} 轮`; return "归档"; }'
  ].join('\n'),catalog);
  assert.deepEqual(result.errors,[]);
  assert.deepEqual(result.calls.map(c=>[c.line,c.source,c.count]),[[2,'归档',0],[2,'全部',0],[3,'第 {0} 轮',1],[3,'第 {0} 轮',1]]);
  assert.equal(result.unmarked.length,1);
  assert.equal(result.unmarked[0].symbol,'view');
});
test('reject unsafe or missing calls, invalid catalogs and repeated nodes', () => {
  for (const code of [
    "const a = t('归档')", "function f(t){ t('归档') }", "function f(){ const t = 2; }",
    "function f(){ t('取消') }", "function f(){ t.in('范围','归档') }",
    'function f(){ t(error.message) }', 'function f(){ t(`第 ${n} 轮`) }',
    "function f(){ t(t('归档')) }", "function f(){ t.group('foo',value) }"
  ]) assert.ok(scan('x.mjs',code,catalog).errors.length,code);
  for (const entry of ['', '中文', 'Turn', 'Turn {0} {1}', {count:2,one:'{0}',other:'{0}'},{count:0,one:'{0}'}]) {
    assert.ok(validate(mergeCatalogs({messages:{'第 {0} 轮':entry}})).length);
  }
  const repeated = mergeCatalogs({messages:{'第 {0} 轮':'Turn {0} {0}'}});
  assert.ok(scan('x.mjs','function f(){ t.nodes`第 ${el} 轮` }', repeated).errors.length);
});
test('repository stays within each file’s remaining count', () => {
  assert.deepEqual(audit().errors,[]);
});
