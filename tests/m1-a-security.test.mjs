import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync,
  symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { buildVerificationEnv, captureWorkspaceIdentity, resolveTrustedExecutable, verifyWorkspaceIdentity }
  from '../src/shared/verification-process.mjs';
import { buildSeatbeltProfile, escapeSeatbeltString, probeSeatbeltSandbox, resolveVerificationGitDirs,
  SANDBOX_EXEC, isSeatbeltSupportedPlatform } from '../src/core/verification-seatbelt.mjs';
import { executeVerificationCommand } from '../src/core/verification-executor.mjs';

function fixture(t, base = tmpdir()) {
  const root = mkdtempSync(join(realpathSync.native(base), 'verify-security-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'worktrees', '测试 "A" \\ 目录');
  const tmp = join(root, 'tmp'), sibling = join(root, 'worktrees', 'other');
  for (const dir of [cwd, tmp, sibling]) mkdirSync(dir, { recursive: true });
  return { root, cwd, tmp, sibling };
}

test('V14 escaping, real linked gitdir, commondir and final deny precedence', t => {
  const { cwd, root, tmp } = fixture(t);
  const common = join(root, 'main', '.git'), git = join(common, 'worktrees', 'fixture');
  const dot = join(cwd, '.git');
  mkdirSync(git, { recursive: true });
  writeFileSync(dot, 'gitdir: ' + git + '\n');
  writeFileSync(join(git, 'commondir'), '../..\n');
  writeFileSync(join(git, 'gitdir'), dot + '\n');
  assert.deepEqual(resolveVerificationGitDirs(cwd), [dot, git, common]);
  assert.equal(escapeSeatbeltString('中 "\\'), '中 \\"\\\\');
  assert.throws(() => escapeSeatbeltString('x\n(allow default)'));
  const profile = buildSeatbeltProfile({ effectiveCwd: cwd, isolatedTmpDir: tmp });
  assert.ok(profile.startsWith('(version 1)\n(deny default)'));
  assert.ok(profile.includes(escapeSeatbeltString(cwd)));
  const denies = profile.slice(profile.indexOf('(deny file-write*'));
  assert.ok(!denies.includes('(allow ') && denies.endsWith('(deny network*)'));
  for (const p of [dot, git, common, '.ssh', '.aws', '.gnupg', '.kube', '.netrc', '.npmrc',
    '.mac-agent-mcp', '.config/gh', '.docker', '.git-credentials',
    '.pypirc', 'Library/Keychains', 'Application Support/Tensa', '.gemini', '.codex', '.claude',
    join(root, 'worktrees')]) assert.ok(denies.includes(escapeSeatbeltString(p)));
  writeFileSync(dot, 'gitdir: ' + root);
  const forged = buildSeatbeltProfile({ effectiveCwd: cwd, isolatedTmpDir: tmp });
  assert.ok(!forged.split('(deny file-write*')[0].includes('(subpath "' + root + '")'));
});

test('metadata is limited to authorized trees and exact traversal ancestors', t => {
  const { root, cwd, tmp, sibling } = fixture(t);
  const profile = buildSeatbeltProfile({ effectiveCwd: cwd, isolatedTmpDir: tmp });
  const metadata = profile.split('\n').find(line => line.startsWith('(allow file-read-metadata '));
  assert.ok(!profile.includes('(allow file-read-metadata file-test-existence)'));
  assert.ok(profile.includes('(allow file-read-data (literal "/"))'));
  assert.ok(profile.includes(String.raw`(regex #"/\.[Gg][Ii][Tt](/|$)")`));
  for (const path of [cwd, tmp, '/usr', '/Applications/Xcode.app', dirname(dirname(realpathSync.native(process.execPath)))]) {
    assert.ok(metadata.includes('(subpath "' + escapeSeatbeltString(path) + '")'));
    for (let dir = dirname(path); ; dir = dirname(dir)) {
      assert.ok(metadata.includes('(literal "' + escapeSeatbeltString(dir) + '")'), dir);
      if (dir === '/') break;
    }
  }
  assert.ok(!metadata.includes(sibling));
  for (let dir = root; ; dir = dirname(dir)) {
    assert.ok(!metadata.includes('(subpath "' + escapeSeatbeltString(dir) + '")'));
    if (dir === '/') break;
  }
});

test('relative gitdir resolves from real worktree and requires a valid backlink', t => {
  const { cwd, root, tmp, sibling } = fixture(t);
  const common = join(root, 'main', '.git'), git = join(common, 'worktrees', 'fixture');
  const dot = join(cwd, '.git'), alias = join(root, 'alias'), backlink = join(git, 'gitdir');
  symlinkSync(cwd, alias);
  mkdirSync(git, { recursive: true });
  writeFileSync(dot, 'gitdir: ' + relative(cwd, git));
  writeFileSync(join(git, 'commondir'), '../..');
  assert.deepEqual(resolveVerificationGitDirs(alias), [dot, git, common]);
  function granted() {
    const profile = buildSeatbeltProfile({ effectiveCwd: alias, isolatedTmpDir: tmp });
    return profile.split('(deny file-write*')[0].includes('(subpath "' + common + '")');
  }
  assert.equal(granted(), false);
  writeFileSync(backlink, relative(git, dot));
  assert.equal(granted(), true);
  for (const target of ['missing', sibling, '', 'x'.repeat(4097)]) {
    writeFileSync(backlink, target);
    assert.equal(granted(), false);
  }
});

test('V09 identity survives aliases, detects replacements before release', async t => {
  const { root, cwd } = fixture(t);
  const alias = join(root, 'alias');
  symlinkSync(cwd, alias);
  const workspace = captureWorkspaceIdentity(alias);
  assert.ok(verifyWorkspaceIdentity(cwd, workspace));
  const old = join(root, 'old');
  const result = await executeVerificationCommand({ cwd: alias, permission: 'full-access',
    expectedWorkspaceIdentity: workspace, argv: ['node', '-e', "require('fs').writeFileSync('ran','')"],
    onPrepared() {
      renameSync(cwd, old);
      assert.throws(() => captureWorkspaceIdentity(alias));
      mkdirSync(cwd);
    } });
  assert.equal(result.errorCode, 'verify-workspace-mismatch');
  assert.ok(!verifyWorkspaceIdentity(alias, workspace));
  assert.ok(!existsSync(join(old, 'ran')) && !existsSync(join(cwd, 'ran')));
});

test('trusted PATH excludes cwd, aliases and local .bin, blocks relative symlink escape', async t => {
  const { cwd, tmp, root } = fixture(t);
  const local = join(cwd, 'node_modules/.bin'), alias = join(root, 'bin');
  mkdirSync(local, { recursive: true });
  symlinkSync(local, alias);
  for (const dir of [cwd, local]) for (const bin of ['node', 'echo'])
    writeFileSync(join(dir, bin), '#!/bin/sh\necho forged', { mode: 0o755 });
  const dirs = ['.', '', cwd, local, alias, '/bin', '/usr/bin'];
  const env = buildVerificationEnv({ isolatedHome: tmp, isolatedTmp: tmp, trustedPathDirs: dirs, effectiveCwd: cwd });
  assert.equal(env.PATH, '/bin:/usr/bin');
  assert.ok(!Object.keys(env).some(k => /^(AWS_|OPENAI_|ANTHROPIC_|GITHUB_|NODE_|HTTP_PROXY)/.test(k)));
  assert.equal(resolveTrustedExecutable('echo', dirs, cwd), '/bin/echo');
  assert.equal(resolveTrustedExecutable('./node', dirs, cwd), join(cwd, 'node'));
  symlinkSync('/bin/echo', join(cwd, 'escape'));
  assert.throws(() => resolveTrustedExecutable('./escape', dirs, cwd));
  const result = await executeVerificationCommand({ cwd, permission: 'full-access',
    argv: ['node', '-e', "process.stdout.write(require('child_process').execFileSync('echo',['safe']))"] });
  assert.equal(result.output.text, 'safe\n');
});

const force = process.env.TENSA_HOST_SEATBELT_TEST === '1';
const outer = isSeatbeltSupportedPlatform() && spawnSync(SANDBOX_EXEC,
  ['-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding: 'utf8' });
const nested = /sandbox_apply: Operation not permitted/.test(outer?.stderr ?? '');
const skip = !force && (!outer ? 'Seatbelt requires macOS'
  : nested ? 'Codex outer sandbox: sandbox_apply: Operation not permitted' : false);

test('V07 real probe fails closed under nesting or unsupported platforms', async t => {
  if (!skip) return assert.ok(probeSeatbeltSandbox().ok);
  const { cwd } = fixture(t);
  assert.equal(probeSeatbeltSandbox().errorCode, 'sandbox-unavailable');
  const result = await executeVerificationCommand({ cwd, permission: 'workspace-exec',
    argv: ['node', '-e', "require('fs').writeFileSync('ran','')"] });
  assert.equal(result.errorCode, 'sandbox-unavailable');
  assert.ok(!existsSync(join(cwd, 'ran')));
});

describe('macOS host Seatbelt V07 V09 V10 V14', { skip }, () => {
  async function inside(cwd, ...argv) {
    const result = await executeVerificationCommand({ cwd, permission: 'workspace-exec', argv, timeoutMs: 15000 });
    assert.equal(result.status, 'passed', JSON.stringify(result));
    assert.equal(result.executionMode, 'seatbelt');
    return result.output.text;
  }
  function init(cwd, ...args) {
    execFileSync('/usr/bin/git', args, { cwd, env: { PATH: '/usr/bin:/bin', HOME: cwd,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, stdio: 'pipe' });
  }
  for (const base of new Set([tmpdir(), homedir()])) {
    test('node, node --test, Unicode read/write, npm and git status under ' + base, async t => {
      const { cwd } = fixture(t, base);
      init(cwd, 'init', '-q');
      assert.equal(await inside(cwd, 'node', '-e', `
        const fs=require('fs');fs.writeFileSync('测试 文件','ok');process.stdout.write(fs.readFileSync('测试 文件'))`), 'ok');
      writeFileSync(join(cwd, 'a.test.cjs'), "require('node:test')('ok',()=>{})");
      await inside(cwd, 'node', '--test', 'a.test.cjs');
      await inside(cwd, 'git', 'status', '--short');
      await inside(cwd, 'npm', '--version');
      await inside(cwd, 'node', '-e', `
        for (const p of [process.cwd(), process.env.TMPDIR, process.execPath])
          require('fs').realpathSync(p)`);
      mkdirSync(join(cwd, 'nested', '.GiT'), { recursive: true });
      await denyFiles(cwd, 'write', join(cwd, 'nested', '.GiT', 'config'));
      await denyFiles(cwd, 'write', join(cwd, '.git/config'));
    });
  }

  async function denyFiles(cwd, operation, ...paths) {
    await inside(cwd, 'node', '-e', `
      const fs=require('fs');
      for (const p of process.argv.slice(2)) {
        try {
          if(process.argv[1]==='write') fs.writeFileSync(p,'changed');
          else fs.readdirSync(p);
          process.exit(9);
        } catch(e) { if (!['EPERM','EACCES'].includes(e.code)) throw e }
      }`, operation, ...paths);
  }
  test('linked worktree Git metadata, external writes, symlinks, siblings and private directories', async t => {
    const { root, cwd, sibling } = fixture(t);
    init(root, 'init', '-q');
    init(root, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'init');
    init(root, 'worktree', 'add', '--detach', cwd);
    const [dot, git, common] = resolveVerificationGitDirs(cwd);
    await inside(cwd, 'git', '--no-optional-locks', 'status', '--short');
    const outside = join(root, 'outside'), link = join(cwd, 'link');
    writeFileSync(outside, 'original');
    symlinkSync(outside, link);
    await denyFiles(cwd, 'write', dot, join(git, 'HEAD'), join(common, 'config'), outside, link);
    assert.equal(readFileSync(outside, 'utf8'), 'original');
    await denyFiles(cwd, 'read', sibling, join(homedir(), '.ssh'), join(homedir(), 'Library/Application Support/Tensa'));
  });
  test('external files, siblings and sensitive paths cannot be discovered', async t => {
    const { root, cwd, sibling } = fixture(t);
    const outside = join(root, 'outside'), other = join(root, 'other');
    writeFileSync(outside, 'original');
    mkdirSync(other);
    const privatePaths = ['.mac-agent-mcp', '.config/gh', '.docker', '.git-credentials']
      .map(name => join(homedir(), name)).filter(path => existsSync(path));
    await inside(cwd, 'node', '-e', `
      const fs = require('node:fs'), assert = require('node:assert/strict');
      for (const path of process.argv.slice(1)) {
        assert.equal(fs.existsSync(path), false);
        for (const probe of [fs.lstatSync, fs.readdirSync])
          assert.throws(() => probe(path), e => ['EACCES','EPERM'].includes(e.code));
      }`, outside, other, sibling, ...privatePaths);
  });
  test('outbound TCP and HTTP must fail with permission errors', async t => {
    const { cwd } = fixture(t);
    await inside(cwd, 'node', '-e', `
      const denied = e => { if (!['EACCES','EPERM'].includes(e.code)) throw e };
      const fail = () => process.exit(9);
      require('net').connect(443,'192.0.2.1',fail).on('error',denied);
      require('http').get('http://192.0.2.1/',fail).on('error',denied);`);
  });
});

test('V09 a relative executable replaced by a symlink during preparation is never released', async t => {
  const { cwd } = fixture(t);
  const bin = join(cwd, 'check');
  writeFileSync(bin, '#!/bin/sh\nexit 0', { mode: 0o755 });
  const result = await executeVerificationCommand({ cwd, permission: 'full-access', argv: ['./check', 'ran'],
    onPrepared() {
      renameSync(bin, bin + '.old');
      symlinkSync('/usr/bin/touch', bin);
    } });
  assert.equal(result.errorCode, 'verify-workspace-mismatch');
  assert.ok(!existsSync(join(cwd, 'ran')));
});
