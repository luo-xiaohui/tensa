import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkLogins } from '../src/cli/login-check.mjs';
import { detectToolBin } from '../src/shared/executable.mjs';
import { createGeminiAccountReader } from '../src/backends/gemini-desktop/account.mjs';
import { formatDoctorResult } from '../src/cli/format.mjs';

// These texts are checked in Chinese, whatever language the Mac is set to.
process.env.TENSA_LANG = 'zh-CN';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'tensa-login-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const fake = (name, script) => writeFileSync(join(bin, name), '#!/bin/sh\n' + script + '\n', { mode: 0o700 });
  const env = { HOME: home, PATH: bin, ANTIGRAVITY_SIDECAR_UI_TOKEN: 'private', HTTPS_PROXY: 'http://localhost:1234' };
  const check = (opts = {}) => checkLogins({
    env, settings: { platforms: { claude: { inheritProxy: false } } },
    applicationsDirs: [],
    detectBin: (name, options) => detectToolBin(name, { ...options, system: [], execPath: '' }),
    ...opts
  });
  return { home, fake, check };
}

test('uses service PATH, cwd and backend policy, retains only status and a fixed repair command', async t => {
  const { home, fake, check } = fixture(t);
  fake('claude', `
    [ "$*" = "auth status --json" ] && [ "$PWD" -ef "$HOME" ] && [ -z "$HTTPS_PROXY$ANTIGRAVITY_SIDECAR_UI_TOKEN" ] || exit 9
    echo '{"loggedIn":false,"email":"private@example.org","orgName":"secret-team"}'
    exit 1`);
  fake('codex', `
    [ "$*" = "login status" ] && [ "$HTTPS_PROXY" = http://localhost:1234 ] || exit 9
    echo 'Logged in using an API key - private' >&2`);
  assert.deepEqual(await check(), {
    claude: { loggedIn: false, source: 'cli', fix: join(home,'bin/claude') + ' auth login' },
    codex: { loggedIn: true, source: 'cli' }
  });
  fake('claude', `echo '{"loggedIn":true,"orgId":"private"}'`);
  fake('codex', "echo 'Not logged in' >&2; exit 1");
  assert.deepEqual(await check(), {
    claude: { loggedIn: true, source: 'cli' },
    codex: { loggedIn: false, source: 'cli', fix: join(home,'bin/codex') + ' login' }
  });
});

test('missing, malformed and failed probes stay unknown, uninstalled tools stay absent', async t => {
  const { fake, check } = fixture(t);
  assert.deepEqual(await check(), {});
  assert.deepEqual(await check({ clients: ['claude'] }), { claude: { loggedIn: null } });
  for (const [claude, codex] of [
    [`echo '{"loggedIn":"false"}'`, 'echo "keychain error" >&2; exit 1'],
    ['echo private', 'exit 0'],
    ['exec /nonexistent', 'exit 2']
  ]) {
    fake('claude', claude);
    fake('codex', codex);
    assert.deepEqual(await check(), {
      claude: { loggedIn: null, source: 'cli' },
      codex: { loggedIn: null, source: 'cli' }
    });
  }
});

test('agy is never invoked and Gemini reports only local record presence', async t => {
  const { home, fake, check } = fixture(t);
  fake('agy', 'echo called > "$HOME/agy-called"');
  const paths = { agy: join(home, 'bin/agy'), Gemini: join(home, 'Applications/Gemini.app') };
  const dir = join(home, 'Library/Application Support/com.google.GeminiMacOS');
  for (const present of [false, true]) {
    if (present) {
      mkdirSync(join(dir, 'Data/user7'), { recursive: true });
      writeFileSync(join(dir, 'account_config'), Buffer.from('\x22\x05user7'));
      assert.ok(createGeminiAccountReader({ dir }).read().fp);
    }
    const loginChecks = await check({ paths });
    assert.deepEqual(loginChecks, { agy: { deferred: true }, 'gemini-desktop': { hasLoginRecord: present } });
    const output = formatDoctorResult({ loginChecks });
    assert.match(output, /Antigravity CLI.*首次派活时会检查/);
    assert.match(output, present ? /Gemini.*本机有登录记录/ : /Gemini.*没有找到登录记录/);
  }
  assert.equal(existsSync(join(home, 'agy-called')), false);
});

test('both 3s timeouts run in parallel, mark timedOut separately from signed-out, and kill descendants ignoring TERM', async t => {
  const { home, fake, check } = fixture(t);
  for (const name of ['claude', 'codex']) {
    fake(name, `trap '' TERM
      /bin/sleep 15 &
      echo $! > "$HOME/${name}.pid"
      wait`);
  }
  const start = Date.now();
  const result = await check();
  const elapsed = Date.now() - start;
  assert.deepEqual(result, {
    claude: { loggedIn: null, timedOut: true, source: 'cli' },
    codex: { loggedIn: null, timedOut: true, source: 'cli' }
  });
  assert.ok(elapsed >= 2850 && elapsed < 5000, String(elapsed));
  for (const name of ['claude', 'codex']) {
    const pid = Number(readFileSync(join(home, name + '.pid'), 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
});

test('C11 quoted login fix runs from a terminal with no PATH, ChatGPT directs sign-in to the app',async t=>{
  const {home,check}=fixture(t);
  const bin=join(home,"a b'c");
  mkdirSync(bin);
  const command=join(bin,'codex');
  writeFileSync(command,'#!/bin/sh\nif [ "$*" = login ]; then echo fixed; exit 0; fi\necho "Not logged in"; exit 1\n',{mode:0o700});
  const result=await check({resolveCommand:key=>key==='codex'?command:null});
  const {execFileSync}=await import('node:child_process');
  assert.equal(execFileSync('/bin/sh',['-c',result.codex.fix],{env:{HOME:home,PATH:''},encoding:'utf8'}).trim(),'fixed');
  const text=formatDoctorResult({loginChecks:{codex:{loggedIn:false,fixApp:'ChatGPT'}}});
  assert.match(text,/ChatGPT/);
  assert.doesNotMatch(text,/undefined/);
});
