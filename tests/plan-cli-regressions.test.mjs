import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { registerPanel } from '../src/mcp/panel.mjs';
import { wait as orchestratorWait } from '../src/core/orchestrator-queries.mjs';
import { formatCliError } from '../src/cli/errors.mjs';
import { runWait } from '../src/cli/wait.mjs';
import { runCli } from '../bin/tensa.mjs';
import { explainFailure, failureHint } from '../src/shared/failure-guide.mjs';
import { NetworkError, classifyNetworkError } from '../src/shared/network-error.mjs';
import { describeRecoverableError, healthLabels } from '../src/ui/shared/diagnostics-model.mjs';

// These texts are checked in Chinese, whatever language the Mac is set to.
process.env.TENSA_LANG = 'zh-CN';

function makeStream() {
  let buf = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      buf += chunk.toString();
      cb();
    }
  });
  stream.readAll = () => buf;
  return stream;
}

test('panel resource handler rejects non-object JSON payloads cleanly (P3 #6)', async () => {
  let handler = null;
  const fakeServer = {
    registerResource(name, _uri, _info, fn) {
      if (name === 'Host-scoped views') handler = fn;
    }
  };
  registerPanel(fakeServer, { call: async () => ({ ok: true }) });
  assert.equal(typeof handler, 'function');

  for (const raw of ['null', '123', '"hello"', '[1,2]']) {
    const query = Buffer.from(raw, 'utf8').toString('base64url');
    await assert.rejects(
      handler(new URL(`agy-view://local/${query}`), { query }, {}),
      /Invalid panel query/
    );
  }
});

test('orchestrator wait omits hardcoded waitMs in nextWaitHint', async () => {
  const orch = {
    db: {
      async call(method) {
        if (method === 'resolveWaitRuns') return [{ original: 'run_1', runId: 'run_1' }];
        if (method === 'getRun') {
          return {
            runId: 'run_1',
            sessionId: 'sess_1',
            turn: 1,
            backend: 'codex',
            status: 'running',
            permission: 'read-only',
            statusLine: '',
            outputBytes: 0,
            finalText: ''
          };
        }
        if (method === 'getSession') return { sessionId: 'sess_1' };
        return null;
      }
    },
    eventBus: {
      holdRevision: 0,
      deferredRuns: new Set(),
      runItems: new Map(),
      resolveEffectiveRunId: id => id,
      flushThrough: async () => {},
      waitForRuns: async () => ({ reason: 'timeout' })
    },
    activeRuns: new Map(),
    _waitOutputPreview: async () => ({ output: '', previewOnly: false })
  };

  const res = await orchestratorWait(orch, { runIds: ['run_1'], waitMs: 0, noNativeWake: true });
  assert.deepEqual(res.nextWaitHint, { runIds: ['run_1'] });
  assert.equal('waitMs' in res.nextWaitHint, false);
});

test('formatCliError gives accurate recovery commands for config-json-invalid', () => {
  const base = { code: 'config-json-invalid', line: 3, column: 8, configPath: '/tmp/test.json' };
  const codexHook = formatCliError({ ...base, client: 'codexHook' });
  assert.match(codexHook, /tensa hook status --codex/);
  assert.doesNotMatch(codexHook, /tensa install --codexHook/);

  const claudeHook = formatCliError({ ...base, client: 'claudeHook' });
  assert.match(claudeHook, /tensa hook status --claude/);

  const claude = formatCliError({ ...base, client: 'claude' });
  assert.match(claude, /tensa install --claude --force/);

  const other = formatCliError({ ...base, client: 'unknownClient' });
  assert.match(other, /tensa doctor/);
  assert.doesNotMatch(other, /tensa install --unknownClient/);
});

test('tensa wait -h --json returns the same JSON help as --help', async () => {
  const help = async flag => {
    const stdout = makeStream();
    const { exitCode } = await runCli(['wait', flag, '--json'], { stdout, stderr: makeStream() });
    assert.equal(exitCode, 0);
    return JSON.parse(stdout.readAll());
  };
  const short = await help('-h');
  assert.match(short.help, /^tensa wait /);
  assert.deepEqual(short, await help('--help'));
});

test('tensa wait explains every exit code and adds the reason in words on stderr', async () => {
  const helpOut = makeStream();
  const helpErr = makeStream();
  const helpRes = await runWait(['--help'], { stdout: helpOut, stderr: helpErr });
  assert.equal(helpRes.exitCode, 0);
  assert.match(helpOut.readAll(), /^tensa wait <runId\.\.\.>/);
  assert.match(helpOut.readAll(), /退出码：/);
  assert.match(helpOut.readAll(), /124/);

  const errOut = makeStream();
  const errErr = makeStream();
  const badRes = await runWait([], { stdout: errOut, stderr: errErr });
  assert.equal(badRes.exitCode, 2);
  assert.equal(errOut.readAll(), 'invalid-arguments\n', 'scripts still read the reason and the runs from stdout');
  assert.match(errErr.readAll(), /参数无效/);

  const jsonOut = makeStream();
  const jsonErr = makeStream();
  const jsonRes = await runWait(['--json'], { stdout: jsonOut, stderr: jsonErr });
  assert.equal(jsonRes.exitCode, 2);
  assert.equal(JSON.parse(jsonOut.readAll()).reason, 'invalid-arguments');
  assert.equal(jsonErr.readAll(), '');
});

test('bin/tensa.mjs localizes flag errors while preserving Unknown command contract', async () => {
  const out1 = makeStream();
  const err1 = makeStream();
  const r1 = await runCli(['upgrade', '--sha256', 'short', '--version', '1.4.0'], { stdout: out1, stderr: err1 });
  assert.equal(r1.exitCode, 2);
  assert.match(err1.readAll(), /64 位十六进制/);

  const out2 = makeStream();
  const err2 = makeStream();
  const r2 = await runCli(['no-such-cmd'], { stdout: out2, stderr: err2 });
  assert.equal(r2.exitCode, 2);
  assert.match(err2.readAll(), /Unknown command/);
});

test('failure-guide covers agy-not-found, split composer-cleanup-required, verify-invalid-input, backend-error, and generic Gemini quota', () => {
  assert.match(failureHint('agy-not-found'), /命令行工具/);
  assert.match(failureHint('composer-cleanup-required'), /未能确认图片是否贴好.*只移除本次任务留下的附件/);
  assert.doesNotMatch(failureHint('backend-error', 'external composer-cleanup-required'), /移除|清空/);
  assert.match(failureHint('cwd-write-conflict'), /支持独立工作区的后端/);
  assert.match(failureHint('backend-error'), /tensa doctor/);
  assert.match(failureHint('verify-invalid-input'), /8 条.*Shell/);
  const be = explainFailure({ status: 'failed', backend: 'codex', errorCode: 'backend-error' });
  assert.doesNotMatch(be.what, /重试/);
  const quota = explainFailure({ status: 'paused_quota', backend: 'gemini-desktop', errorCode: 'quota-exceeded' });
  assert.match(quota.next, /Neon 和 Helium 的额度分开算/);
});

test('network-error handles system proxy-invalid, owner-health verbs, and proxy-request classification (P3 #14)', () => {
  const sysProxy = new NetworkError({ code: 'proxy-invalid', proxySource: 'scutil' });
  assert.match(sysProxy.summary, /系统代理配置无效/);
  assert.match(sysProxy.hint, /系统设置/);

  const healthErr = new NetworkError({ code: 'connect-failed', resource: 'owner-health', targetHost: '127.0.0.1' });
  assert.match(healthErr.summary, /请求本地服务健康检查失败/);
  assert.doesNotMatch(healthErr.summary, /下载/);

  const proxyRefused = classifyNetworkError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), {
    stage: 'proxy-request',
    proxySource: 'HTTP_PROXY',
    targetHost: 'example.com'
  });
  assert.equal(proxyRefused.code, 'proxy-connect-failed');

  const proxyDns = classifyNetworkError(Object.assign(new Error('dns'), { code: 'ENOTFOUND' }), {
    stage: 'proxy-request',
    proxySource: 'HTTP_PROXY',
    targetHost: 'example.com'
  });
  assert.equal(proxyDns.code, 'proxy-dns-failed');
});

test('diagnostics-model aligns composer-cleanup-required and hides disabled agy ACP labels', () => {
  const err = describeRecoverableError({ code: 'composer-cleanup-required', pastedCount: 0, pasteState: 'unknown' });
  assert.equal(err.cause, '未能确认图片是否贴好，已停止发送。');
  assert.equal(err.nextStep, '请检查 Gemini 对应会话的输入框，只移除本次任务留下的附件，再重试。');
  assert.equal(err.cause + err.nextStep, failureHint(err.detailCode));
  for (const code of ['', 'unauthorized']) {
    const other = describeRecoverableError({ code, message: 'external composer-cleanup-required' });
    assert.notEqual(other.detailCode, err.detailCode);
    assert.doesNotMatch(other.nextStep, /移除|清空/);
  }

  const perms = [
    { value: 'read-only', title: '只读' },
    { value: 'workspace-exec', title: '受限执行' },
    { value: 'full-access', title: '完全访问' }
  ];
  const labels = healthLabels(
    'agy',
    { global: { permissionCeiling: 'full-access', defaultPermission: 'workspace-exec' }, platforms: { agy: { transport: 'acp' } } },
    { acp: { available: true } },
    perms
  );
  assert.ok(labels.includes('stream-json'));
  assert.equal(labels.some(l => /ACP/.test(l)), false);
});
