import test from 'node:test';
import assert from 'node:assert/strict';
import {
  closeSync, fstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync
} from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadHostsys } from '../src/mac-agent-host/hostsys.mjs';

const native = process.platform === 'darwin' ? test : test.skip;
const h = loadHostsys();
function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'agy-hostsys-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('hostsys fails closed for an invalid addon', t => {
  const root = directory(t);
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'dist/peercred.node'), 'fake-addon');
  const script = `import { loadHostsys } from './src/mac-agent-host/hostsys.mjs';
    if (loadHostsys() !== null) process.exit(1);`;
  execFileSync(process.execPath, ['--input-type=module', '-e', script],
    { env: { ...process.env, AGY_SUBAGENTS_PLUGIN_ROOT: root } });
});

native('hostsys ABI 1 validates both names, disallows symlinks and preserves errno', t => {
  assert.equal(h.hostsysAbi, 1);
  for (const key of ['getPeerCredentials', 'processInfo', 'processCommand']) assert.equal(typeof h[key], 'function');
  const root = directory(t);
  const dir = h.openDir(root);
  t.after(() => closeSync(dir));
  assert.throws(() => h.openDir(join(root, 'missing')), { code: 'ENOENT' });
  for (const name of ['', '.', '..', 'a/b', 'a\0b', '界'.repeat(86), 'x'.repeat(256), null]) {
    assert.throws(() => h.openAt(dir, name, 'rdonly', 0), { code: 'EINVAL' });
    assert.throws(() => h.unlinkAt(dir, name), { code: 'EINVAL' });
    for (const fn of [h.renameAt, h.renameAtExcl, h.linkAt]) {
      assert.throws(() => fn(dir, name, dir, 'x'), { code: 'EINVAL' });
      assert.throws(() => fn(dir, 'x', dir, name), { code: 'EINVAL' });
    }
  }
  assert.throws(() => h.openAt(dir, 'x', 'rdonly\0x'), { code: 'EINVAL' });
  assert.throws(() => h.openAt(dir, 'x', 'rw'), { code: 'EINVAL' });
  const file = h.openAt(dir, 'x', 'wronly_excl', 0o600);
  writeFileSync(file, 'a');
  closeSync(file);
  const append = h.openAt(dir, 'x', 'wronly_append', 0o600);
  writeFileSync(append, 'b');
  closeSync(append);
  const fd = h.openAt(dir, 'x', 'rdonly_nonblock', 0);
  assert.equal(readFileSync(fd, 'utf8'), 'ab');
  closeSync(fd);
  symlinkSync('x', join(root, 'link'));
  assert.throws(() => h.openAt(dir, 'link', 'rdonly', 0), { code: 'ELOOP' });
  h.linkAt(dir, 'x', dir, 'y');
  assert.throws(() => h.linkAt(dir, 'x', dir, 'y'), { code: 'EEXIST' });
  h.renameAt(dir, 'y', dir, 'z');
  h.renameAtExcl(dir, 'z', dir, 'y');
  closeSync(h.openAt(dir, 'other', 'wronly_excl', 0o600));
  assert.throws(() => h.renameAtExcl(dir, 'other', dir, 'x'), { code: 'EEXIST' });
  h.unlinkAt(dir, 'other');
  for (let i = 0; i < 2; i++) assert.deepEqual(h.listDirAt(dir).sort(), ['link', 'x', 'y']);
});

native('open directory stays pinned after parent replacement and CLOEXEC hides both fds from lsof', t => {
  const root = directory(t);
  const path = join(root, 'parent');
  mkdirSync(path);
  const dir = h.openDir(path);
  t.after(() => closeSync(dir));
  renameSync(path, join(root, 'old'));
  mkdirSync(path);
  const identity = stat => [stat.dev, stat.ino];
  assert.notDeepEqual(identity(fstatSync(dir)), identity(statSync(path)));
  assert.deepEqual(identity(fstatSync(dir)), identity(statSync(join(root, 'old'))));
  const file = h.openAt(dir, 'marker', 'wronly_excl', 0o600);
  t.after(() => closeSync(file));
  assert.deepEqual(h.listDirAt(dir), ['marker']);
  const files = execFileSync('/bin/sh', ['-c', 'exec /usr/sbin/lsof -nP -p $$ -Fn'], { encoding: 'utf8' });
  assert.match(files, /^p\d+/);
  assert.ok(!files.includes(root));
});

native('sessionMembers tracks set -m groups, nested descendants and spawn time', async t => {
  const shell = spawn('/bin/bash', ['-c', 'set -m; /bin/sleep 20 & echo $!; wait'],
    { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => shell.kill());
  const [line] = await once(shell.stdout, 'data');
  const child = Number(line);
  t.after(() => { try { process.kill(child); } catch {} });
  const leader = h.processInfo(shell.pid);
  const alive = h.sessionMembers(shell.pid, leader.startUs);
  assert.equal(alive.state, 'alive');
  assert.ok(alive.members.some(m => m.pid === shell.pid && m.startUs === leader.startUs));
  const nested = alive.members.find(m => m.pid === child);
  assert.equal(nested.sid, shell.pid);
  assert.equal(nested.pgid, child);
  assert.ok(nested.startUs >= leader.startUs);
  assert.deepEqual(h.descendantPids(process.pid).find(m => m.pid === child), nested);
  assert.deepEqual(h.sessionMembers(shell.pid, nested.startUs + 1), { state: 'empty', members: [] });
});

native('sessionMembers filters an exited leader before libuv reaps the zombie', async () => {
  const leader = spawn('/bin/sleep', ['0.2'], { detached: true, stdio: 'ignore' });
  const exited = once(leader, 'exit');
  const pid = leader.pid;
  assert.equal(h.sessionMembers(pid, 0).state, 'alive');
  // Keep this event loop from calling waitpid until the scan has completed.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 450);
  assert.equal(leader.exitCode, null);
  process.kill(pid, 0);
  assert.deepEqual(h.sessionMembers(pid, 0), { state: 'empty', members: [] });
  assert.ok(!h.descendantPids(process.pid).some(m => m.pid === pid));
  await exited;
});

native('ABI 1 skips unrelated getsid EPERM and reports incomplete member and descendant reads', t => {
  const addon = join(directory(t), 'faults.node');
  const src = fileURLToPath(new URL('../src/native/', import.meta.url));
  // Inject deterministic libproc failures in a test-only translation unit.
  execFileSync('/usr/bin/cc', ['-shared', '-undefined', 'dynamic_lookup',
    '-I' + join(dirname(process.execPath), '../include/node'), '-I' + src,
    '-x', 'c', '-', '-o', addon], { input: `
    #include <libproc.h>
    #include <unistd.h>
    #include <errno.h>
    static int list(uint32_t type, uint32_t parent, void *buf, int size) {
      if (parent == 101) return -1;
      if (buf) {
        ((pid_t *)buf)[0] = 42;
        ((pid_t *)buf)[1] = 43;
      }
      return 2 * sizeof(pid_t);
    }
    static int fake_sid(pid_t pid) {
      if (pid == 43) return 103;
      errno = EPERM;
      return -1;
    }
    static int denied(void) { errno = EPERM; return -1; }
    #define proc_pidinfo(...) denied()
    #define proc_listpids list
    #define getsid fake_sid
    #include "hostsys.c"
    NAPI_MODULE(faults, register_hostsys)
  ` });
  const sys = createRequire(import.meta.url)(addon);
  assert.equal(sys.hostsysAbi, 1);
  assert.deepEqual(sys.sessionMembers(100, 0), { state: 'empty', members: [] });
  assert.equal(sys.sessionMembers(42, 0).state, 'unknown');
  assert.equal(sys.sessionMembers(103, 0).state, 'unknown');
  assert.throws(() => sys.descendantPids(100), /inspection failed/);
  assert.throws(() => sys.descendantPids(101), /enumeration failed/);
});
