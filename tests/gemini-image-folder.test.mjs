import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GEMINI_IMAGE_MAX, resolveGeminiImages } from '../src/backends/gemini-desktop/index.mjs';

function setup(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'gd-img-folder-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cwd = join(base, 'ws');
  const outside = join(base, 'outside');
  mkdirSync(join(cwd, '样图', 'nested'), { recursive: true });
  mkdirSync(join(cwd, '样图', 'nested.png'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(cwd, 'a.png'), 'x');
  writeFileSync(join(outside, 'evil.png'), 'x');
  return { base, cwd, outside };
}

function assertInvalidImage(fn, re, msg) {
  assert.throws(fn, err => err.code === 'invalid-image' && re.test(err.message), msg);
}

test('expands explicit relative subdirectory with case-insensitive extensions, deterministic sort, ignores hidden/non-image/nested dirs', t => {
  const { cwd, outside } = setup(t);
  const dir = join(cwd, '样图');
  writeFileSync(join(dir, 'z.webp'), 'x');
  writeFileSync(join(dir, 'B.JPG'), 'x');
  writeFileSync(join(dir, 'a.PNG'), 'x');
  writeFileSync(join(dir, 'c.jpeg'), 'x');
  writeFileSync(join(dir, '.hidden.png'), 'x');
  symlinkSync(join(outside, 'evil.png'), join(dir, '.hidden-link.png'));
  writeFileSync(join(dir, 'readme.txt'), 'x');
  writeFileSync(join(dir, 'anim.gif'), 'x');
  symlinkSync(outside, join(dir, 'non-img-link'));
  writeFileSync(join(dir, 'nested', 'deep.png'), 'x');
  writeFileSync(join(dir, 'nested.png', 'deep2.png'), 'x');

  const res = resolveGeminiImages(['样图/'], cwd);
  assert.deepEqual(
    res.map(r => r.relPath),
    ['样图/B.JPG', '样图/a.PNG', '样图/c.jpeg', '样图/z.webp']
  );
  assert.equal(res[0].absPath, join(cwd, '样图', 'B.JPG'));
  assert.equal(typeof res[0].dev, 'number');
  assert.equal(typeof res[0].ino, 'number');
});

test('does not trim filenames inside directory and preserves single-file compatibility & dedupe', t => {
  const { cwd } = setup(t);
  const dir = join(cwd, '样图');
  writeFileSync(join(dir, ' lead.png'), 'x');
  writeFileSync(join(dir, 'b.jpg'), 'x');
  for (let i = 1; i <= 6; i++) writeFileSync(join(dir, `n${i}.png`), 'x');

  const res = resolveGeminiImages(['样图/b.jpg', '样图/', '样图/'], cwd);
  assert.equal(res.length, GEMINI_IMAGE_MAX);
  assert.equal(res[0].relPath, '样图/b.jpg');
  assert.equal(res[1].relPath, '样图/ lead.png');
  assert.equal(res[1].absPath, join(cwd, '样图', ' lead.png'));
});

test('rejects invalid directory path forms (root, absolute, dot/dotdot, hidden, empty segment, missing slash, non-dir)', t => {
  const { cwd } = setup(t);
  mkdirSync(join(cwd, '.secret'), { recursive: true });
  mkdirSync(join(cwd, '样图', '.inner'), { recursive: true });
  writeFileSync(join(cwd, '.secret', '1.png'), 'x');
  writeFileSync(join(cwd, '样图', '.inner', '1.png'), 'x');
  writeFileSync(join(cwd, '样图', '1.png'), 'x');

  const bad = [
    [['/'], /relative subdirectory/],
    [['//'], /relative subdirectory|empty/],
    [[`${cwd}/样图/`], /relative subdirectory/],
    [['./'], /hidden|'\.'|\.\./],
    [['../'], /hidden|'\.'|\.\./],
    [['./样图/'], /hidden|'\.'|\.\./],
    [['样图/./'], /hidden|'\.'|\.\./],
    [['样图/../样图/'], /hidden|'\.'|\.\./],
    [['.secret/'], /hidden/],
    [['样图/.inner/'], /hidden/],
    [['样图//'], /empty/],
    [['样图'], /unsupported extension/],
    [['missing/'], /not found/],
    [['a.png/'], /not a directory/]
  ];
  for (const [input, re] of bad) {
    assertInvalidImage(() => resolveGeminiImages(input, cwd), re, JSON.stringify(input));
  }
});

test('rejects symlinks at any directory path level and matching-image symlinks inside directory', t => {
  const { cwd, outside } = setup(t);
  mkdirSync(join(cwd, 'real', 'sub'), { recursive: true });
  writeFileSync(join(cwd, 'real', 'sub', '1.png'), 'x');
  symlinkSync(join(cwd, 'real'), join(cwd, 'link-parent'));
  symlinkSync(join(cwd, 'real', 'sub'), join(cwd, 'link-leaf'));
  symlinkSync(outside, join(cwd, 'link-outside'));

  assertInvalidImage(() => resolveGeminiImages(['link-parent/sub/'], cwd), /symbolic link/);
  assertInvalidImage(() => resolveGeminiImages(['link-leaf/'], cwd), /symbolic link/);
  assertInvalidImage(() => resolveGeminiImages(['link-outside/'], cwd), /symbolic link/);

  const dir = join(cwd, '样图');
  writeFileSync(join(dir, 'ok.png'), 'x');
  symlinkSync(join(cwd, 'a.png'), join(dir, 'sym.png'));
  assertInvalidImage(() => resolveGeminiImages(['样图/'], cwd), /symbolic link/);
});

test('fails whole batch on empty folder, >8 deduped images, or unsafe filename inside folder', t => {
  const { cwd } = setup(t);
  mkdirSync(join(cwd, 'empty'), { recursive: true });
  mkdirSync(join(cwd, 'only-ignored', 'sub'), { recursive: true });
  writeFileSync(join(cwd, 'only-ignored', '.h.png'), 'x');
  writeFileSync(join(cwd, 'only-ignored', 'a.txt'), 'x');
  writeFileSync(join(cwd, 'only-ignored', 'sub', '1.png'), 'x');
  assertInvalidImage(() => resolveGeminiImages(['empty/'], cwd), /no supported images/);
  assertInvalidImage(() => resolveGeminiImages(['only-ignored/'], cwd), /no supported images/);

  mkdirSync(join(cwd, 'nine'), { recursive: true });
  for (let i = 0; i < GEMINI_IMAGE_MAX + 1; i++) writeFileSync(join(cwd, 'nine', `i${i}.png`), 'x');
  assertInvalidImage(() => resolveGeminiImages(['nine/'], cwd), /at most 8/);

  mkdirSync(join(cwd, 'eight'), { recursive: true });
  for (let i = 0; i < GEMINI_IMAGE_MAX; i++) writeFileSync(join(cwd, 'eight', `i${i}.png`), 'x');
  assert.equal(resolveGeminiImages(['eight/'], cwd).length, GEMINI_IMAGE_MAX);
  assertInvalidImage(() => resolveGeminiImages(['a.png', 'eight/'], cwd), /at most 8/);

  mkdirSync(join(cwd, 'badchar'), { recursive: true });
  writeFileSync(join(cwd, 'badchar', 'bad`name.png'), 'x');
  assertInvalidImage(() => resolveGeminiImages(['badchar/'], cwd), /invalid image path|unsupported characters/);
});

test('whitespace must not redirect an explicit directory to a different one', t => {
  const { cwd } = setup(t);
  assert.throws(() => resolveGeminiImages([' shots/'], cwd), /whitespace/);
});
