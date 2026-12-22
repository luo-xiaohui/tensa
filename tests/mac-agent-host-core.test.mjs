import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { ALL_HOST_TOOL_NAMES } from '../src/shared/host-contract.mjs';
import { checkCommand } from '../src/mac-agent-host/command-guard.mjs';
import { buildMacHostChildEnv, resolveConfig } from '../src/mac-agent-host/config.mjs';
import { ToolError } from '../src/mac-agent-host/errors.mjs';
import { Foreground } from '../src/mac-agent-host/foreground.mjs';
import { HostTools } from '../src/mac-agent-host/host-tools.mjs';
import { loadHostsys } from '../src/mac-agent-host/hostsys.mjs';
import { BuiltinMacAgentHost } from '../src/mac-agent-host/index.mjs';
import { isWithin } from '../src/mac-agent-host/path-guard.mjs';
import { inspectSession, sendPgid, signalSession } from '../src/mac-agent-host/process-group.mjs';
import {
  ANNOTATION_SETS,
  TOOL_CAPABILITIES,
  TOOL_SCHEMAS,
  TOOLS,
  validateArguments
} from '../src/mac-agent-host/schemas.mjs';

const tempDirs = [];

function makeSandbox(extraConfig = {}, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mac-agent-host-core-'));
  tempDirs.push(root);
  const home = join(root, 'home');
  const stateDir = join(root, 'state');
  const pluginDataDir = join(root, 'plugin-data');
  mkdirSync(home, { recursive: true });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(pluginDataDir, { recursive: true });
  writeFileSync(join(stateDir, 'token'), 't'.repeat(43), { mode: 0o600 });
  writeFileSync(join(stateDir, 'admin_token'), 'a'.repeat(43), { mode: 0o600 });
  const tools = new HostTools(
    {
      home,
      stateDir,
      pluginDataDir,
      ...extraConfig
    },
    options
  );
  return { root, home, stateDir, pluginDataDir, tools };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('schemas & strict validateArguments', () => {
  it('registers all 18 tools from host-contract with _run_token, additionalProperties:false, and 5 annotation sets', () => {
    assert.equal(TOOLS.length, 18);
    assert.deepEqual(
      new Set(TOOLS.map(t => t.name)),
      new Set(ALL_HOST_TOOL_NAMES)
    );
    for (const tool of TOOLS) {
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.ok(tool.inputSchema.properties._run_token, `${tool.name} missing _run_token`);
      assert.match(tool.inputSchema.properties._run_token.description, /TASK\.md/);
      assert.doesNotMatch(tool.description, /destructiveHint/);
      assert.equal(typeof tool.annotations.destructiveHint, 'boolean');
      assert.ok(tool.annotations, `${tool.name} missing annotations`);
      assert.ok(TOOL_CAPABILITIES[tool.name], `${tool.name} missing capability`);
    }
    assert.equal(Object.keys(ANNOTATION_SETS).length, 5);
  });

  it('rejects NUL and lone surrogates while allowing valid emoji surrogate pairs', () => {
    const schema = TOOL_SCHEMAS.fs_write;
    const valid = validateArguments(schema, { path: '/tmp/a.txt', content: 'hello 🚀 世界' });
    assert.equal(valid.content, 'hello 🚀 世界');
    assert.equal(valid.overwrite, true);
    assert.equal(valid.create_dirs, true);

    assert.throws(
      () => validateArguments(schema, { path: '/tmp/a.txt', content: 'bad\0text' }),
      ToolError
    );
    assert.throws(
      () => validateArguments(schema, { path: '/tmp/a.txt', content: 'lone \uD800 surrogate' }),
      ToolError
    );
    assert.throws(
      () => validateArguments(schema, { path: '/tmp/a.txt', content: 'ok', extra: 1 }),
      ToolError
    );
    assert.throws(
      () => validateArguments(TOOL_SCHEMAS.run_shell, { command: 'echo 1', timeout_sec: true }),
      ToolError
    );
    assert.throws(
      () => validateArguments(TOOL_SCHEMAS.run_shell, { command: 'echo 1', timeout_sec: 999 }),
      ToolError
    );
    assert.throws(
      () => validateArguments(TOOL_SCHEMAS.run_shell, { command: 'echo 1', env: { '1BAD': 'x' } }),
      ToolError
    );
  });
});

describe('command-guard (all 20 destructive commands from smoke_test.py)', () => {
  const DANGEROUS_COMMANDS = [
    'rm -rf ~',
    'rm -rf /',
    '/bin/rm -f -R /Users/',
    'sudo /bin/rm -fr /Applications',
    'rm -rf *',
    'rm -rf /System/*',
    'rm --force --recursive "$HOME"',
    'true\nrm -fr /',
    'diskutil eraseDisk APFS unsafe /dev/disk2',
    'diskutil partitionDisk /dev/disk0',
    'diskutil zeroDisk /dev/disk0',
    'diskutil secureErase 0 /dev/disk1',
    'dd if=/dev/zero of=/dev/disk0',
    'dd if=/dev/zero of=/dev/rdisk0',
    'mkfs',
    'mkfs.ext4 /dev/disk0',
    'shutdown -h now',
    'reboot',
    'halt',
    ':(){ :|:& };:'
  ];

  it('blocks all 20 dangerous commands before spawning in run_shell and job_start', async () => {
    const { tools } = makeSandbox();
    let fgCalls = 0;
    let jobCalls = 0;
    tools.foreground.run = async () => { fgCalls++; return {}; };
    tools.jobStore.start = () => { jobCalls++; return {}; };

    try {
      for (const toolName of ['run_shell', 'job_start']) {
        for (const command of DANGEROUS_COMMANDS) {
          await assert.rejects(
            () => tools.invoke(toolName, { command }),
            ToolError,
            `${toolName} missed dangerous command: ${command}`
          );
        }
      }
      assert.equal(fgCalls, 0);
      assert.equal(jobCalls, 0);
      assert.doesNotThrow(() => checkCommand('rm -rf ./build-tmp', tools.home));
    } finally {
      await tools.close();
    }
  });
});

describe('strict environment whitelist & non-personalized config', () => {
  it('never leaks daemon process.env secrets and enforces proxyUrl & immutable subagent env', () => {
    const cfg = resolveConfig({ home: '/tmp/test-home', stateDir: '/tmp/test-state' });
    assert.equal(cfg.proxyUrl, null);

    const fakeDaemonEnv = {
      USER: 'alice',
      TMPDIR: '/tmp/custom',
      XDG_CONFIG_HOME: '/tmp/xdg',
      HOMEBREW_PREFIX: '/opt/homebrew',
      OPENAI_API_KEY: 'sk-secret-should-not-leak',
      ANTHROPIC_API_KEY: 'ant-secret-should-not-leak',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      HTTP_PROXY: '127.0.0.1:8888'
    };

    const childEnv = buildMacHostChildEnv({
      config: cfg,
      runCtx: { runId: 'run_real_123', depth: 2 },
      callerEnv: {
        CUSTOM_VAR: 'hello',
        AGY_SUBAGENT_RUN_ID: 'forged_run',
        AGY_SUBAGENT_DEPTH: '99'
      },
      sourceEnv: fakeDaemonEnv
    });

    assert.equal(childEnv.HOME, '/tmp/test-home');
    assert.equal(childEnv.USER, 'alice');
    assert.equal(childEnv.TMPDIR, '/tmp/custom');
    assert.equal(childEnv.XDG_CONFIG_HOME, '/tmp/xdg');
    assert.equal(childEnv.HOMEBREW_PREFIX, '/opt/homebrew');
    assert.equal(childEnv.CUSTOM_VAR, 'hello');
    assert.equal(childEnv.OPENAI_API_KEY, undefined);
    assert.equal(childEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(childEnv.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(childEnv.HTTP_PROXY, undefined);
    assert.equal(childEnv.AGY_SUBAGENT_RUN_ID, 'run_real_123');
    assert.equal(childEnv.AGY_SUBAGENT_DEPTH, '2');

    // use_proxy without proxyUrl must throw ToolError.
    assert.throws(
      () => buildMacHostChildEnv({ config: cfg, useProxy: true, sourceEnv: fakeDaemonEnv }),
      ToolError
    );

    // Configured proxyHost/proxyPort sets both cases + no_proxy.
    const cfgWithProxy = resolveConfig({
      home: '/tmp/test-home',
      stateDir: '/tmp/test-state',
      proxyHost: '127.0.0.1',
      proxyPort: 9999
    });
    const expectedProxy = ['http', '://', '127.0.0.1:9999'].join('');
    const proxied = buildMacHostChildEnv({ config: cfgWithProxy, useProxy: true, sourceEnv: fakeDaemonEnv });
    for (const key of ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY']) {
      assert.equal(proxied[key], expectedProxy);
    }
    assert.equal(proxied.no_proxy, '127.0.0.1,localhost,::1');
    assert.equal(proxied.NO_PROXY, '127.0.0.1,localhost,::1');
  });

  it('run_shell does not leak secret injected into process.env and host_info is non-personalized', async () => {
    const sentinelKey = 'MAC_AGENT_HOST_TEST_SECRET_KEY';
    process.env[sentinelKey] = 'super-secret-value-42';
    const { tools } = makeSandbox();
    try {
      const res = await tools.invoke('run_shell', { command: `printf "%s" "$${sentinelKey}"` });
      assert.equal(res.exit_code, 0);
      assert.equal(res.output, '');

      const info = await tools.invoke('host_info', {});
      assert.equal(info.system, 'Darwin');
      assert.equal(info.node_version, process.version);
      assert.equal(Object.hasOwn(info, 'python_real_bin'), false);
      assert.equal(Object.hasOwn(info, 'icloud_obsidian_path'), false);
      assert.equal(info.proxy_configured, false);
      assert.equal(info.proxy_port, null);
    } finally {
      delete process.env[sentinelKey];
      await tools.close();
    }
  });
});

describe('path-guard, BigInt inode protection, shell-rc, .git hooks/config & run scope', () => {
  it('enforces macOS NFD+casefold isWithin, protected paths, symlink/hardlink aliases, .git write deny, shell-rc, and run scope', async () => {
    const { root, home, stateDir, tools } = makeSandbox();
    try {
      // NFD + casefold containment
      const nfcPath = join(home, 'Caf\u00e9', 'note.txt');
      const nfdRoot = join(home, 'cafe\u0301');
      assert.equal(isWithin(nfcPath, nfdRoot), true);

      // Direct token read refused
      await assert.rejects(() => tools.invoke('fs_read', { path: join(stateDir, 'token') }), ToolError);

      // Symlink alias to token refused for read/write/edit
      const symAlias = join(home, 'sym-token');
      symlinkSync(join(stateDir, 'token'), symAlias);
      await assert.rejects(() => tools.invoke('fs_read', { path: symAlias }), ToolError);
      await assert.rejects(() => tools.invoke('fs_write', { path: symAlias, content: 'x' }), ToolError);
      await assert.rejects(() => tools.invoke('fs_edit', { path: symAlias, old_text: 't', new_text: 'x' }), ToolError);

      // Hardlink alias to token refused via BigInt (dev, ino) check
      const hardAlias = join(home, 'hard-token');
      linkSync(join(stateDir, 'token'), hardAlias);
      await assert.rejects(() => tools.invoke('fs_read', { path: hardAlias }), ToolError);

      // shell-rc (.zshrc): without runCtx -> read allowed, write denied; with runCtx -> both denied
      const zshrc = join(home, '.zshrc');
      writeFileSync(zshrc, 'export FOO=1\n');
      const readRc = await tools.invoke('fs_read', { path: zshrc });
      assert.equal(readRc.lines[0].text, 'export FOO=1');
      await assert.rejects(() => tools.invoke('fs_write', { path: zshrc, content: 'pwn' }), ToolError);
      await assert.rejects(
        () => tools.invoke('fs_read', { path: zshrc }, { runCtx: { runId: 'r1', cwd: home } }),
        ToolError
      );

      // .git/hooks and .git/config write denied
      const repoDir = join(root, 'repo');
      mkdirSync(join(repoDir, '.git', 'hooks'), { recursive: true });
      writeFileSync(join(repoDir, '.git', 'config'), '[core]\n');
      await assert.rejects(
        () => tools.invoke('fs_write', { path: join(repoDir, '.git', 'hooks', 'pre-commit'), content: '#!/bin/sh\n' }),
        ToolError
      );
      await assert.rejects(
        () => tools.invoke('fs_write', { path: join(repoDir, '.git', 'config'), content: 'bad' }),
        ToolError
      );

      // Subagent scope fencing: readOnly allows writes ONLY in outboxDir, allows reading TASK.md next to outboxDir
      const turnDir = join(root, 'turn-1');
      const outboxDir = join(turnDir, 'outbox');
      mkdirSync(outboxDir, { recursive: true });
      writeFileSync(join(turnDir, 'TASK.md'), '# Task Brief\n');
      writeFileSync(join(turnDir, 'secret-sibling.txt'), 'nope\n');
      writeFileSync(join(repoDir, 'work.txt'), 'ok\n');

      const roCtx = { runId: 'r_ro', readOnly: true, cwd: repoDir, outboxDir };
      const taskRead = await tools.invoke('fs_read', { path: join(turnDir, 'TASK.md') }, { runCtx: roCtx });
      assert.equal(taskRead.lines[0].text, '# Task Brief');
      await assert.rejects(
        () => tools.invoke('fs_read', { path: join(turnDir, 'secret-sibling.txt') }, { runCtx: roCtx }),
        ToolError
      );
      await assert.rejects(
        () => tools.invoke('fs_write', { path: join(turnDir, 'TASK.md'), content: 'x' }, { runCtx: roCtx }),
        ToolError
      );
      await assert.rejects(
        () => tools.invoke('fs_write', { path: join(repoDir, 'x.txt'), content: 'x' }, { runCtx: roCtx }),
        ToolError
      );
      const outRes = await tools.invoke(
        'fs_write',
        { path: join(outboxDir, 'progress.json'), content: '{"phase":"running"}' },
        { runCtx: roCtx }
      );
      assert.ok(outRes.bytes_written > 0);
    } finally {
      await tools.close();
    }
  });
});

describe('fs_write, fs_edit, fs_read, fs_list round-trip', () => {
  it('supports atomic write, overwrite=false, edit, read, and list', async () => {
    const { home, tools } = makeSandbox();
    try {
      const target = join(home, 'sub', 'selftest.txt');
      await tools.invoke('fs_write', { path: target, content: 'before\n第二行', overwrite: false });
      await assert.rejects(
        () => tools.invoke('fs_write', { path: target, content: 'clobber', overwrite: false }),
        ToolError
      );
      const edited = await tools.invoke('fs_edit', { path: target, old_text: 'before', new_text: 'after' });
      assert.equal(edited.replacements, 1);

      const readRes = await tools.invoke('fs_read', { path: target });
      assert.deepEqual(readRes.lines, [
        { line: 1, text: 'after' },
        { line: 2, text: '第二行' }
      ]);

      writeFileSync(join(home, 'sub', '.hidden'), 'h');
      const listAll = await tools.invoke('fs_list', { path: join(home, 'sub'), include_hidden: true });
      assert.equal(listAll.entries.length, 2);
      const listVisible = await tools.invoke('fs_list', { path: join(home, 'sub'), include_hidden: false });
      assert.equal(listVisible.entries.length, 1);
      assert.equal(listVisible.entries[0].name, 'selftest.txt');
    } finally {
      await tools.close();
    }
  });
});

describe('fs_search dual-engine (ripgrep primary + forced rgBin: null pure Node fallback)', () => {
  async function runSearchSuite(label, rgBinOverride) {
    const { home, stateDir, tools } = makeSandbox(
      rgBinOverride !== undefined ? { rgBin: rgBinOverride } : {}
    );
    try {
      const dir = join(home, 'search-root');
      mkdirSync(join(dir, 'nested'), { recursive: true });
      writeFileSync(join(dir, 'a.txt'), 'Alpha needle line\nsecond line\nNEEDLE again\n');
      writeFileSync(join(dir, 'nested', 'b.md'), 'markdown needle here\n');
      writeFileSync(join(dir, 'bin.dat'), Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01]));
      writeFileSync(join(home, 'outside.txt'), 'outside needle\n');
      symlinkSync(join(home, 'outside.txt'), join(dir, 'link.txt'));
      linkSync(join(stateDir, 'token'), join(dir, 'token-hardlink.txt'));

      const ci = await tools.invoke('fs_search', { path: dir, query: 'needle', case_sensitive: false });
      assert.equal(ci.exit_code, 0, label);
      assert.equal(ci.match_count, 3, label);
      assert.ok(ci.matches.every(m => !m.path.endsWith('bin.dat') && !m.path.endsWith('outside.txt')), label);

      const cs = await tools.invoke('fs_search', { path: dir, query: 'NEEDLE', case_sensitive: true });
      assert.equal(cs.exit_code, 0, label);
      assert.equal(cs.match_count, 1, label);
      assert.equal(cs.matches[0].line, 3, label);

      const globbed = await tools.invoke('fs_search', { path: dir, query: 'needle', glob: '*.md' });
      assert.equal(globbed.match_count, 1, label);
      assert.ok(globbed.matches[0].path.endsWith('b.md'), label);

      const tokRes = await tools.invoke('fs_search', { path: dir, query: 'tttttttt' });
      assert.equal(tokRes.match_count, 0, label);

      const miss = await tools.invoke('fs_search', { path: dir, query: 'definitely-not-present-xyz' });
      assert.equal(miss.exit_code, 1, label);
      assert.equal(miss.match_count, 0, label);

      await assert.rejects(() => tools.invoke('fs_search', { path: dir, query: 'a', glob: '../foo' }), ToolError);
    } finally {
      await tools.close();
    }
  }

  it('passes full search suite on pure Node 24 fallback (rgBin: null)', async () => {
    await runSearchSuite('node-fallback', null);
  });

  it('pure Node 24 fallback never swallows abort/revocation or service-stop errors', async () => {
    const { home, tools } = makeSandbox({ rgBin: null });
    try {
      const dir = join(home, 'abort-root');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'a.txt'), 'needle line\n');
      writeFileSync(join(dir, 'big.txt'), Buffer.alloc(3 * 1024 * 1024, 0x61)); // > 2 MiB skipped

      // Normal search skips > 2 MiB file cleanly and finds a.txt
      const ok = await tools.invoke('fs_search', { path: dir, query: 'needle' });
      assert.equal(ok.match_count, 1);

      // Aborted signal is immediately rethrown (never swallowed as per-file error)
      const ac = new AbortController();
      ac.abort(new Error('cancelled'));
      await assert.rejects(
        () => tools.fsSearch.search({ path: dir, query: 'needle' }, { signal: ac.signal }),
        err => err instanceof ToolError && /cancelled|revoked/i.test(err.message)
      );

      // Service stopping is immediately rethrown
      tools.foreground.closed = true;
      await assert.rejects(
        () => tools.fsSearch.search({ path: dir, query: 'needle' }),
        err => err instanceof ToolError && /stopping/i.test(err.message)
      );
    } finally {
      tools.foreground.closed = false;
      await tools.close();
    }
  });

  it('passes full search suite on ripgrep primary engine when rg is installed', async () => {
    const cfg = resolveConfig();
    if (!cfg.rgBin) {
      return;
    }
    await runSearchSuite('ripgrep', cfg.rgBin);
  });
});

describe('run_shell, timeout, head/tail truncation, job lifecycle, and mac_applescript', () => {
  it('reaps a nohup child after run_shell returns without another invocation', async t => {
    const { tools, pluginDataDir } = makeSandbox();
    t.after(() => tools.close());
    const host = new BuiltinMacAgentHost({ dataDir: pluginDataDir });
    host.hostTools = tools;
    const result = await tools.invoke('run_shell', { command: 'nohup sleep 0.4 >/dev/null 2>&1 &' });
    assert.equal(result.exit_code, 0);
    assert.equal(host.activitySnapshot().foreground, 1);
    assert.equal(host.hasBlockingWork(), true);
    await t.waitFor(() => assert.equal(tools.foreground.active.size, 0), { timeout: 1500, interval: 25 });
    assert.equal(host.activitySnapshot().foreground, 0);
    assert.equal(host.hasBlockingWork(), false);
  });

  it('foreground.close ignores a reused session leader and its unrelated descendants', async t => {
    const leader = { pid: 5000, pgid: 5000, sid: 5000, startUs: 9000 };
    const unrelated = { pid: 7001, pgid: 7001, sid: 7001, startUs: 9001 };
    const hostsys = {
      processInfo: pid => pid === leader.pid ? leader : unrelated,
      sessionMembers: () => ({ state: 'alive', members: [leader] }),
      descendantPids: t.mock.fn(() => [unrelated])
    };
    const foreground = new Foreground({ hostsys });
    const child = { exitCode: 0, signalCode: null };
    foreground.active.set(child, { ...leader, startUs: 1000, child, escaped: new Map() });
    const kill = t.mock.method(process, 'kill', () => true);
    await foreground.close();
    assert.equal(hostsys.descendantPids.mock.callCount(), 0);
    assert.deepEqual(kill.mock.calls.map(c => c.arguments), []);
  });

  it('rechecks the leader and tracked escapees before signalling', t => {
    const leader = { pid: 5000, pgid: 5000, sid: 5000, startUs: 1000 };
    const escaped = { pid: 7001, pgid: 7001, sid: 7001, startUs: 1100 };
    const seen = new Set();
    const hostsys = {
      sessionMembers: () => ({ state: 'alive', members: [leader] }),
      processInfo(pid) {
        const info = pid === leader.pid ? leader : escaped;
        if (seen.has(pid)) return { ...info, startUs: 9000 };
        seen.add(pid);
        return info;
      }
    };
    const kill = t.mock.method(process, 'kill', () => true);
    const trackedEscaped = new Map([[escaped.pid, escaped]]);
    assert.equal(signalSession(leader.pid, 'SIGTERM', { hostsys, startUs: leader.startUs, trackedEscaped }), false);
    assert.equal(kill.mock.callCount(), 0);
  });

  it('executes uname -a, times out with partial output & hint, and truncates 80008 bytes head/tail', async () => {
    const { tools } = makeSandbox();
    try {
      const uname = await tools.invoke('run_shell', { command: 'uname -a' });
      assert.equal(uname.exit_code, 0);
      assert.ok(uname.output.startsWith('Darwin '));

      const slow = await tools.invoke('run_shell', { command: 'printf partial; sleep 30', timeout_sec: 1 });
      assert.equal(slow.timed_out, true);
      assert.equal(slow.output, 'partial');
      assert.match(slow.hint, /job_start/);

      const large = await tools.invoke('run_shell', {
        command: 'printf start; yes 123456789 | head -c 80000; printf end'
      });
      assert.equal(large.omitted_bytes, 80008 - 65536);
      assert.ok(large.output.startsWith('start'));
      assert.ok(large.output.endsWith('end'));
    } finally {
      await tools.close();
    }
  });

  it('runs background jobs to completion, kills process groups, and lists in reverse chronological order', async t => {
    const { tools } = makeSandbox();
    try {
      const started = await tools.invoke('job_start', { command: 'sleep 0.3 && echo job_ok', label: 'smoke' });
      assert.ok(started.job_id);
      const deadline = Date.now() + 8000;
      let job;
      while (Date.now() < deadline) {
        job = await tools.invoke('job_status', { job_id: started.job_id });
        if (job.status !== 'running') break;
        await new Promise(r => setTimeout(r, 150));
      }
      assert.equal(job.status, 'done');
      assert.equal(job.exit_code, 0);
      assert.match(job.tail, /job_ok/);

      const bg = await tools.invoke('job_start', { command: 'sleep 30 & wait', label: 'kill-test' });
      // Exercise an established process group, after the shell has forked.
      await t.waitFor(() => assert.ok(tools.jobStore.hostsys.descendantPids(bg.pid).length));
      const killed = await tools.invoke('job_kill', { job_id: bg.job_id });
      assert.equal(killed.status, 'killed');
      assert.notEqual(killed.exit_code, 0);

      const listed = await tools.invoke('job_list', { limit: 1 });
      assert.equal(listed.jobs[0].job_id, bg.job_id);
    } finally {
      await tools.close();
    }
  });

  it('runs AppleScript and JavaScript via mac_applescript', async () => {
    const { tools } = makeSandbox();
    try {
      const asRes = await tools.invoke('mac_applescript', { script: 'return 6 * 7', language: 'AppleScript' });
      assert.equal(asRes.exit_code, 0);
      assert.equal(asRes.output.trim(), '42');

      const jsRes = await tools.invoke('mac_applescript', { script: '6 * 7', language: 'JavaScript' });
      assert.equal(jsRes.exit_code, 0);
      assert.equal(jsRes.output.trim(), '42');
    } finally {
      await tools.close();
    }
  });
});

describe('R1 revoke cancellation, $SUBAGENT_SHOTS harvesting, and Darwin zombie leader handling', () => {
  it('blocks pre-revoked runs before spawn and cancels in-flight foreground & background processes', async () => {
    const { root, tools } = makeSandbox();
    try {
      const revokedCtx = { runId: 'run_revoked', revoked: true, cwd: root };
      await assert.rejects(
        () => tools.invoke('run_shell', { command: 'echo should-not-run' }, { runCtx: revokedCtx }),
        ToolError
      );
      await assert.rejects(
        () => tools.invoke('job_start', { command: 'echo should-not-run' }, { runCtx: revokedCtx }),
        ToolError
      );

      const liveCtx = { runId: 'run_live_1', revoked: false, cwd: root };
      const fgPromise = tools.invoke('run_shell', { command: 'sleep 30', timeout_sec: 20 }, { runCtx: liveCtx });
      await new Promise(r => setTimeout(r, 150));

      const snap = tools.foreground.snapshotAndMarkCancelled('run_live_1');
      assert.equal(snap.length, 1);
      assert.ok(Number.isInteger(snap[0].pid));
      assert.equal(snap[0].pgid, snap[0].pid);

      const fgRes = await fgPromise;
      assert.equal(fgRes.cancelled, true);
      assert.deepEqual(tools.foreground.countLiving('run_live_1'), { alive: 0, escaped: 0, unknown: 0 });

      const jobInfo = await tools.invoke('job_start', { command: 'sleep 30', label: 'revoke-bg' }, { runCtx: liveCtx });
      const activeJobs = tools.jobStore.snapshotActive('run_live_1');
      assert.equal(activeJobs.length, 1);
      assert.equal(activeJobs[0].jobId, jobInfo.job_id);
      await tools.invoke('job_kill', { job_id: jobInfo.job_id }, { runCtx: liveCtx });
      const marked = tools.jobStore.markKilledAfterRevoke('run_live_1');
      assert.equal(marked.stillAlive, 0);
      assert.deepEqual(tools.jobStore.countLiving('run_live_1'), { alive: 0, escaped: 0, unknown: 0 });
    } finally {
      await tools.close();
    }
  });

  it('harvests $SUBAGENT_SHOTS images via hostsys with sha256 verification', async () => {
    const { root, tools } = makeSandbox();
    try {
      const workDir = join(root, 'work');
      const outboxDir = join(root, 'outbox');
      mkdirSync(workDir, { recursive: true });
      mkdirSync(outboxDir, { recursive: true });
      const runCtx = { runId: 'run_shots', cwd: workDir, outboxDir, readOnly: false };

      const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const expectedSha = createHash('sha256').update(payload).digest('hex');

      const res = await tools.invoke(
        'run_shell',
        { command: `printf '\\x89PNG\\r\\n\\x1a\\n\\x01\\x02\\x03\\x04' > "$SUBAGENT_SHOTS/shot.png"` },
        { runCtx }
      );
      assert.equal(res.exit_code, 0);
      assert.equal(res.screenshots.length, 1);
      assert.ok(res.screenshots[0].path.endsWith('/shot.png'));
      assert.equal(res.screenshots[0].sha256, expectedSha);
    } finally {
      await tools.close();
    }
  });

  it('handles Darwin EPERM on zombie-only leader via hostsys.sessionMembers without calling /bin/ps', () => {
    const origKill = process.kill;
    let sessionCalls = 0;
    const mockHostsysEmpty = {
      sessionMembers() {
        sessionCalls++;
        return { state: 'empty', members: [] };
      }
    };
    const mockHostsysAlive = {
      sessionMembers(pgid, startUs) {
        return { state: 'alive', members: [{ pid: pgid, pgid, sid: pgid, startUs }] };
      }
    };

    process.kill = () => {
      const err = new Error('Operation not permitted');
      err.code = 'EPERM';
      throw err;
    };

    try {
      const res = sendPgid(99999, 0, { startUs: 1000, hostsys: mockHostsysEmpty });
      assert.equal(res, false);
      assert.equal(sessionCalls, 1);

      assert.throws(
        () => sendPgid(99999, 0, { startUs: 1000, hostsys: mockHostsysAlive }),
        err => err.code === 'EPERM'
      );
    } finally {
      process.kill = origKill;
    }

    if (process.platform === 'darwin') {
      const sys = loadHostsys();
      assert.ok(sys, 'Expected dist/peercred.node hostsysAbi=1 to load on Darwin');
      assert.equal(sys.hostsysAbi, 1);
    }
  });
});

for (const mode of ['timeout', 'close']) {
  it('foreground ' + mode + ' bounds inherited pipes after leader exit', { timeout: 4000 }, async t => {
    const fg = new Foreground({ pipeGraceMs: 40 });
    const run = fg.run(['/bin/sh', '-c', 'sleep 8 & echo $!; echo partial >&2'],
      { timeout: mode === 'timeout' ? 0.3 : 60, runId: 'pipes' });
    const [meta] = fg.active.values();
    const [line] = await once(meta.child.stdout, 'data');
    const pid = Number(line);
    assert.ok(pid > 1);
    t.after(async () => {
      try { process.kill(pid); } catch {}
      await fg.close();
    });
    await t.waitFor(() => assert.equal(meta.child.exitCode, 0));
    if (mode === 'close') {
      const first = meta.onCancel();
      assert.equal(first, meta.onCancel());
      assert.equal(first, meta.terminate());
      await fg.close();
    }
    const result = await run;
    assert.equal(result.timed_out, mode === 'timeout');
    assert.equal(!!result.cancelled, mode === 'close');
    assert.match(result.output, /partial/);
    assert.ok(meta.child.stdout.destroyed && meta.child.stderr.destroyed);
    assert.ok(fg.active.has(meta.child));
    assert.equal(fg.countLiving('pipes').unknown, 1);
  });
}

it('job_start registers immediately and rolls back asynchronous ENOENT without job_end', async t => {
  const { root, tools } = makeSandbox();
  t.after(() => tools.close());
  const store = tools.jobStore;
  store.onJobEnd = t.mock.fn();
  const pending = store.start([join(root, 'missing-command')], { runId: 'fail' });
  assert.equal(store.processes.size, 1);
  await assert.rejects(pending, { code: 'ENOENT' });
  assert.deepEqual(store.refresh(), []);
  assert.equal(store.processes.size, 0);
  assert.equal(store.jobs.size, 0);
  assert.equal(store.onJobEnd.mock.callCount(), 0);
  assert.deepEqual(readdirSync(store.directory), []);
});

it('foreground and jobs pin the real kernel time after a missed initial lookup', async t => {
  const { tools } = makeSandbox();
  t.after(() => tools.close());
  const sys = loadHostsys();
  for (const owner of [tools.foreground, tools.jobStore]) {
    let retry = false;
    owner.hostsys = { ...sys, processInfo: pid => retry ? sys.processInfo(pid) : null };
    const job = owner === tools.jobStore;
    const pending = job ? owner.start(['/bin/sleep', '10']) : owner.run(['/bin/sleep', '10']);
    const [meta] = (job ? owner.processes : owner.active).values();
    assert.equal(meta.startUs, null);
    assert.ok(meta.startLowerBoundUs > 0);
    retry = true;
    await t.waitFor(() => assert.equal(meta.startUs, sys.processInfo(meta.pid).startUs));
    assert.ok(meta.startUs > meta.startLowerBoundUs);
    if (job) await owner.kill((await pending).job_id);
    else {
      owner.snapshotAndMarkCancelled(null);
      assert.equal((await pending).cancelled, true);
    }
  }
});

it('incomplete descendant discovery and leaderless jobs stay unconfirmed until empty', async t => {
  const { tools } = makeSandbox();
  t.after(() => tools.close());
  const store = tools.jobStore;
  const leader = { pid: 700001, pgid: 700001, sid: 700001, startUs: 1000 };
  let members = [leader];
  const hostsys = {
    ...loadHostsys(),
    sessionMembers: () => ({ state: members.length ? 'alive' : 'empty', members }),
    processInfo: pid => members.find(m => m.pid === pid),
    descendantPids() { throw Error('Incomplete descendantPids'); }
  };
  assert.equal(inspectSession(leader.pid, { hostsys, startUs: leader.startUs }).state, 'unknown');
  store.hostsys = hostsys;
  members = [{ ...leader, pid: leader.pid + 1 }];
  const jobId = 'a'.repeat(32);
  store.jobs.set(jobId, { job_id: jobId, run_id: 'r', status: 'running', ended_at: null });
  store.processes.set(jobId, { ...leader, child: { exitCode: 0, signalCode: null }, escaped: new Map() });
  assert.deepEqual(store.refresh(), []);
  assert.equal(store.markKilledAfterRevoke('r').unknown, true);
  assert.ok(store.processes.has(jobId));
  members = [];
  assert.equal(store.refresh()[0].status, 'done');
  assert.equal(store.processes.size, 0);
});
