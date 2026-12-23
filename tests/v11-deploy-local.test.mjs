import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { manage, servicePlist } from '../scripts/universal.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';

const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'];

function withShellProxy(t, values) {
  const previous = Object.fromEntries(PROXY_KEYS.map(k => [k, process.env[k]]));
  for (const k of PROXY_KEYS) delete process.env[k];
  Object.assign(process.env, values);
  t.after(() => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

test('upgrading keeps the service proxy rules instead of adopting the shell proxy', t => {
  withShellProxy(t, { HTTPS_PROXY: 'http://127.0.0.1:1111', NO_PROXY: 'localhost' });
  const existingPlist = '<key>EnvironmentVariables</key><dict>' +
    '<key>HTTPS_PROXY</key><string>http://127.0.0.1:7890</string>' +
    '<key>NO_PROXY</key><string>localhost,192.168.0.0/16,updates.example.com</string></dict>';
  const base = { label: 'io.tensa.test', home: '/tmp/none', dataDir: '/tmp/none/data', settings: {} };
  const upgraded = servicePlist({ ...base, existingPlist });
  assert.match(upgraded, /127\.0\.0\.1:7890/);
  assert.match(upgraded, /192\.168\.0\.0\/16,updates\.example\.com/);
  assert.doesNotMatch(upgraded, /1111/);

  // A first install, or a service without proxy rules, still adopts the shell.
  assert.match(servicePlist(base), /127\.0\.0\.1:1111/);
  assert.match(servicePlist({ ...base, existingPlist: '<key>EnvironmentVariables</key><dict><key>LANG</key><string>C</string></dict>' }), /127\.0\.0\.1:1111/);

  // An explicit setting wins over both.
  const configured = servicePlist({ ...base, existingPlist, settings: { global: { serviceProxyEnv: { HTTPS_PROXY: 'http://127.0.0.1:2222' } } } });
  assert.match(configured, /2222/);
  assert.doesNotMatch(configured, /7890|1111/);
});

test('a development checkout cannot take over a service installed from another directory', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'tensa-dev-guard-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const live = join(home, 'live');
  mkdirSync(join(live, 'sidecars/core'), { recursive: true });
  writeFileSync(join(live, 'sidecars/core/main.mjs'), '');
  const agent = join(home, 'Library/LaunchAgents/io.tensa.daemon.plist');
  mkdirSync(join(home, 'Library/LaunchAgents'), { recursive: true });
  const plist = servicePlist({ label: 'io.tensa.daemon', home, dataDir: join(home, 'data'), settings: {}, pluginRoot: live });
  writeFileSync(agent, plist);
  const calls = [];
  const opt = { home, paths: getDataPaths(join(home, 'data'), { home }), ctl(...args) { calls.push(args[0]); throw Error('not registered'); } };
  for (const args of [['--dry-run'], ['--install', '--service-only'], ['--upgrade'], ['--upgrade', '--force']]) {
    await assert.rejects(manage(args, opt), err => err.code === 'service-registered-elsewhere' && err.message.includes(live), args.join(' '));
  }
  assert.equal(readFileSync(agent, 'utf8'), plist);
  assert.equal(calls.some(c => ['bootstrap', 'bootout', 'kickstart'].includes(c)), false);

  // Once the other installation is gone, the checkout may register itself again.
  rmSync(live, { recursive: true });
  await manage(['--dry-run'], opt);
});
