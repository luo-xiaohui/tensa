import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { detectClaudeBin } from '../src/backends/claude/index.mjs';
import { detectCodexBin } from '../src/backends/codex/index.mjs';
import { sanitizeForBundle } from '../src/cli/doctor-bundle.mjs';
import { WorktreeManager } from '../src/core/worktree-manager.mjs';
import { createMcpProxyServer } from '../src/mcp/server.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { redactObject, redactText } from '../src/shared/redact.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';

function temp(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'v101-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---- Markdown fallback -------------------------------------------------------------------------

const Widgets = createSharedWidgets(createUiKit({ React }));
const md = markdown => renderToStaticMarkup(React.createElement(Widgets.NativeMarkdownView, { markdown }))
  .replace(/^<div class="asub-md">|<\/div>$/g, '');

test('fallback Markdown keeps one ordered list across blank lines, continuations and nested blocks', () => {
  assert.equal(md('1. a\n\n2. b\n\n3. c'), '<ol><li>a</li><li>b</li><li>c</li></ol>');
  assert.equal(md('1. a\n   - x\n   - y\n2. b'), '<ol><li>a<ul><li>x</li><li>y</li></ul></li><li>b</li></ol>');
  // Models often indent children by two spaces, below the CommonMark content column.
  assert.equal(md('1. a\n  - x\n2. b'), '<ol><li>a<ul><li>x</li></ul></li><li>b</li></ol>');
  assert.equal(md('1. a\n   more\n2. b'), '<ol><li>a more</li><li>b</li></ol>');
  assert.equal(md('- a\n\n  second\n- b'), '<ul><li>a<p>second</p></li><li>b</li></ul>');
  const code = md('1. a\n   ```sh\n   ls\n\n     -l\n   ```\n2. b');
  assert.equal(code.match(/<ol>/g).length, 1);
  assert.match(code, /<pre><code>ls\n\n {2}-l<\/code><\/pre>/);
  assert.match(code, /<li>b<\/li><\/ol>$/);
});

test('fallback Markdown resumes numbering after an interruption and separates list kinds', () => {
  assert.match(md('1. a\n```sh\nls\n```\n2. b'), /<ol start="2"><li>b<\/li><\/ol>$/);
  assert.equal(md('1. a\n\ntext\n\n2. b'), '<ol><li>a</li></ol><p>text</p><ol start="2"><li>b</li></ol>');
  assert.equal(md('1. a\n- x'), '<ol><li>a</li></ol><ul><li>x</li></ul>');
  assert.equal(md('- a\n- b\n\npara'), '<ul><li>a</li><li>b</li></ul><p>para</p>');
  assert.equal(md('1. a\n\n| c |\n| --- |\n| v |').startsWith('<ol><li>a</li></ol><div class="asub-md-table-wrap">'), true);
});

test('fallback Markdown renders code inside bold and stays fast on hostile nesting', () => {
  assert.equal(md('**`foo*bar`** and **a `b` c**'),
    '<p><strong><code>foo*bar</code></strong> and <strong>a <code>b</code> c</strong></p>');
  assert.equal(md('**a ` b**'), '<p><strong>a ` b</strong></p>');
  const deep = Array.from({ length: 400 }, (_, i) => `${' '.repeat(i * 2)}- x`).join('\n');
  const wide = '1. a\n\n'.repeat(4000);
  const ticks = '**' + '`a'.repeat(20_000);
  for (const text of [deep, wide, ticks]) {
    const started = performance.now();
    md(text);
    assert.ok(performance.now() - started < 1500, 'renderer must stay close to linear');
  }
});

// ---- Redaction ---------------------------------------------------------------------------------

const SECRET = 'hunter2' + 'secret';

test('redactText covers prefixed, camelCase and cookie secrets', () => {
  const lines = [
    `DB_PASSWORD=${SECRET}`, `JWT_SECRET=${SECRET}`, `MYSQL_ROOT_PASSWORD: ${SECRET}`, `"client_secret": "${SECRET}"`,
    `CLOUDFLARE_API_TOKEN=${SECRET}`, `export MY_API_KEY="${SECRET}"`, `PGPASSWORD=${SECRET} psql`, `passwd: ${SECRET}`,
    `Cookie: session=${SECRET}; other=1`, `{"db_password":"${SECRET}"}`, `{"clientSecret":"${SECRET}"}`,
    `config: DB_PASSWORD=${SECRET}`, `db_password = ${SECRET}`, `{\\"db_password\\":\\"${SECRET}\\"}`, `-e DB_PASSWORD='${SECRET}'`
  ];
  for (const line of lines) {
    const out = redactText(line);
    assert.equal(out.includes(SECRET), false, line);
    assert.match(out, /<redacted>/, line);
  }
  assert.equal(redactText(`Authorization: Basic ${SECRET}`), 'Authorization: Basic <redacted>');
  assert.equal(redactText('Authorization: Bearer <redacted>'), 'Authorization: Bearer <redacted>');
  assert.equal(redactText(`PGPASSWORD=${SECRET} psql -h db`), 'PGPASSWORD=<redacted> psql -h db');
  assert.equal(redactText(`{"db_password":"${SECRET}","port":5432}`), '{"db_password":"<redacted>","port":5432}');
});

test('redactText leaves counters, types and code expressions readable', () => {
  for (const line of [
    'token_count: 123456', 'max_tokens: 4096000', 'outputTokens=1234567', 'accessTokenCount=1234567',
    'PWD=/Users/demo/project', 'OLDPWD=/Users/demo/project', 'next_page_token: abcdef123456',
    'interface A { clientSecret: string }', 'const dbPassword = config.password;', 'db_password = os.environ["X_Y_Z"]',
    'user_password = hash_password(raw)', 'password_hint_enabled=truthy', 'secretary: somebody', 'csrfToken: CsrfToken', 'clientSecret = clientSecret', 'Cookie: see the docs'
  ]) assert.equal(redactText(line), line, line);
});

test('redactObject and the doctor bundle share the extended key rules', () => {
  const input = { dbPassword: SECRET, JWT_SECRET: SECRET, cookie: `a=${SECRET}`, hasToken: true, tokenCount: 3, nested: { client_secret: SECRET } };
  const out = redactObject(input);
  assert.deepEqual(out, { dbPassword: '<redacted>', JWT_SECRET: '<redacted>', cookie: '<redacted>', hasToken: true, tokenCount: 3,
    nested: { client_secret: '<redacted>' } });
  const bundle = JSON.stringify(sanitizeForBundle({ ...input, line: `DB_PASSWORD=${SECRET} failed` }, { home: '/Users/demo' }));
  assert.equal(bundle.includes(SECRET), false);
  assert.match(bundle, /"hasToken":true/);
  assert.match(bundle, /"tokenCount":3/);
});

test('extended redaction stays linear on adversarial input', () => {
  const n = 50 * 1024;
  for (const text of ['a_'.repeat(n / 2), 'password'.repeat(n / 8), 'a '.repeat(n / 2), 'A_TOKEN='.repeat(n / 8), 'x' + ' '.repeat(n), 'Cookie: ' + 'a'.repeat(n)]) {
    const started = performance.now();
    redactText(text);
    assert.ok(performance.now() - started < 400, text.slice(0, 16));
  }
});

// ---- Git LFS -----------------------------------------------------------------------------------

function lfsRepo(t) {
  const root = temp(t), home = join(root, 'home'), repo = join(root, 'repo');
  mkdirSync(home); mkdirSync(repo);
  // Same shape as the `git lfs install` global config, with small stand-in filters.
  const clean = join(root, 'clean.mjs'), smudge = join(root, 'smudge.mjs'), store = join(root, 'store');
  mkdirSync(store);
  writeFileSync(clean, `import{createHash}from'node:crypto';import{readFileSync,writeFileSync}from'node:fs';
const b=readFileSync(0),h=createHash('sha256').update(b).digest('hex');writeFileSync(${JSON.stringify(store)}+'/'+h,b);
process.stdout.write('version https://git-lfs.github.com/spec/v1\\noid sha256:'+h+'\\nsize '+b.length+'\\n');`);
  writeFileSync(smudge, `import{readFileSync}from'node:fs';const s=readFileSync(0,'utf8');
process.stdout.write(readFileSync(${JSON.stringify(store)}+'/'+/sha256:(\\w+)/.exec(s)[1]));`);
  writeFileSync(join(home, '.gitconfig'), `[user]\n\tname = t\n\temail = t@example.com\n[filter "lfs"]\n\tclean = ${process.execPath} ${clean}\n\tsmudge = ${process.execPath} ${smudge}\n\trequired = true\n`);
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = previous; });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  writeFileSync(join(repo, 'a.bin'), 'large binary payload');
  writeFileSync(join(repo, 'b.txt'), 'x\n');
  git('add', '-A'); git('commit', '-qm', 'init');
  const manager = new WorktreeManager(getDataPaths(join(root, 'data')));
  const create = (id, extra = {}) => manager.createWorktree({ sessionId: id, backend: 'claude', sourceCwd: repo, ...extra });
  return { repo, git, manager, create };
}

test('worktree isolation works in a Git LFS repository and applies ordinary changes', async t => {
  const { repo, manager, create } = lfsRepo(t);
  const wt = await create('claude_lfsok00001');
  assert.match(readFileSync(join(wt.worktreePath, 'a.bin'), 'utf8'), /^version https:\/\/git-lfs/);
  writeFileSync(join(wt.worktreePath, 'b.txt'), 'y\n');
  const snap = await manager.createSealedSnapshot(wt);
  assert.deepEqual(snap.files.map(f => f.path), ['b.txt']);
  const { targetHead, targetRef } = await manager.inspectSourceState(repo);
  const res = await manager.applyWorktreeSnapshot(wt, { expectedSnapshotHash: snap.snapshotHash, expectedTargetHead: targetHead, expectedTargetRef: targetRef });
  assert.equal(res.ok, true);
  assert.equal(readFileSync(join(repo, 'b.txt'), 'utf8'), 'y\n');
  assert.equal(readFileSync(join(repo, 'a.bin'), 'utf8'), 'large binary payload');
});

test('worktree isolation refuses to seal or snapshot Git LFS content', async t => {
  const { repo, manager, create } = lfsRepo(t);
  const wt = await create('claude_lfsno00002');
  writeFileSync(join(wt.worktreePath, 'a.bin'), 'raw bytes');
  const snap = await manager.createSealedSnapshot(wt);
  const { targetHead, targetRef } = await manager.inspectSourceState(repo);
  await assert.rejects(manager.applyWorktreeSnapshot(wt, { expectedSnapshotHash: snap.snapshotHash, expectedTargetHead: targetHead, expectedTargetRef: targetRef }), { code: 'unsupported-lfs-change' });
  assert.equal(readFileSync(join(repo, 'a.bin'), 'utf8'), 'large binary payload');
  writeFileSync(join(repo, 'a.bin'), 'edited payload');
  await assert.rejects(create('claude_lfsno00003', { worktreeBase: 'snapshot' }), { code: 'unsupported-lfs-change' });
});

// ---- CLI discovery and tool guidance -----------------------------------------------------------

test('Claude and Codex are found in common per-user install locations', t => {
  for (const rel of ['.claude/local', '.nvm/versions/node/v24.9.0/bin', '.bun/bin', '.volta/bin', 'Library/pnpm', '.npm-global/bin']) {
    for (const [name, detect] of [['claude', detectClaudeBin], ['codex', detectCodexBin]]) {
      if (rel === '.claude/local' && name === 'codex') continue;
      const home = temp(t), bin = join(home, rel, name);
      mkdirSync(dirname(bin), { recursive: true });
      writeFileSync(bin, '#!/bin/sh\n'); chmodSync(bin, 0o755);
      assert.equal(detect({ home, path: '', execPath: '/nonexistent/node', system: [] }), bin, `${name} in ${rel}`);
    }
  }
});

test('subagent_run guidance matches in-place permission changes on resume', () => {
  const tool = createMcpProxyServer({ call() {} }, { enableMcpApp: false })._registeredTools.subagent_run;
  assert.doesNotMatch(tool.description, /fresh\) for blind review or permission\/model/);
  assert.match(tool.description, /Only agy needs a fresh session for permission changes/);
});
