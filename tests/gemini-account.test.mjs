import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeSlot, createGeminiAccountReader } from '../src/backends/gemini-desktop/account.mjs';
import { QuotaGuard } from '../src/core/quota-guard.mjs';

// field 4 = active slot, field 6 = repeated { 1: slot, 2: state }, as written by Gemini 1.159.
const entry = slot => Buffer.concat([Buffer.from([0x32, slot.length + 4, 0x0a, slot.length]), Buffer.from(slot), Buffer.from([0x10, 2])]);
const config = slot => Buffer.concat([Buffer.from([0x22, slot.length]), Buffer.from(slot), entry('user2'), entry('user1')]);

function home(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gemini-acc-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const slot of ['user1', 'user2']) mkdirSync(join(dir, 'Data', slot), { recursive: true });
  return { dir, use: slot => writeFileSync(join(dir, 'account_config'), config(slot)) };
}

test('the active slot is read only from a well-formed file', () => {
  assert.equal(activeSlot(config('user2')), 'user2');
  assert.equal(activeSlot(Buffer.concat([entry('user1'), config('user1')])), 'user1');
  for (const bad of [Buffer.alloc(0), Buffer.from('{"user":"user1"}'), entry('user1'), config('someone'), config('user2').subarray(0, 5), Buffer.from([0x22, 200, 1])]) {
    assert.equal(activeSlot(bad), '');
  }
});

test('any doubt about the account means no evidence of a switch', t => {
  const h = home(t);
  const reader = createGeminiAccountReader({ dir: h.dir });
  assert.equal(reader.read(), null, 'missing');
  h.use('user7');
  assert.equal(reader.read(), null, 'slot without data');
  rmSync(join(h.dir, 'account_config'));
  writeFileSync(join(h.dir, 'real'), config('user1'));
  symlinkSync(join(h.dir, 'real'), join(h.dir, 'account_config'));
  assert.equal(reader.read(), null, 'link');
});

test('a quota pause follows the account across a switch and back', t => {
  const h = home(t);
  const reader = createGeminiAccountReader({ dir: h.dir });
  const guard = new QuotaGuard();
  t.after(() => guard.dispose?.());
  const look = () => { const r = reader.read(); guard.switchAccount('gemini-desktop', r.fp, { mode: r.mode }); return r.fp; };
  const paused = () => Boolean(guard.getActive('gemini-desktop'));
  h.use('user1');
  const first = look();
  guard.recordHit('gemini-desktop', { isQuota: true, resetAtMs: Date.now() + 3_600_000 }, { runId: 'r1', sessionId: 's1', accountFp: first });
  assert.equal(paused(), true);
  assert.equal(look(), first);
  assert.equal(paused(), true, 'the same account stays paused');
  h.use('user2');
  assert.notEqual(look(), first);
  assert.equal(paused(), false, 'the other account can work');
  h.use('user1');
  look();
  assert.equal(paused(), true, 'the pause returns with its account');
});
