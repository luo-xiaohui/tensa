import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createCliTranslator } from '../i18n/cli.mjs';
import { msg } from '../i18n/core.mjs';
import { readSubagentRecursionEnv } from '../shared/env.mjs';
import { getDataPaths } from '../shared/constants.mjs';
import { createDaemonClient } from '../shared/daemon-client.mjs';
import { validRunId } from '../core/run-watch.mjs';

function formatUsage(t) {
  return [
    'tensa wait <runId...> [--watch] [--mode all|any] [--timeout <ms>] [--json]',
    '',
    t('等待 1–16 个子代理任务结束，或只查当前状态。'),
    '',
    t('选项：'),
    t('  --watch              一直等到结束，并向 stderr 输出进度'),
    t('  --mode all|any       all 等待全部结束（默认）；any 任一结束即返回'),
    t('  --timeout <ms>       最多等多少毫秒；不写时只查当前状态，配合 --watch 则不限时'),
    t('  --json               向 stdout 输出单行 JSON（进度仍输出到 stderr）'),
    '',
    t('退出码：'),
    t('  0    已满足条件或快照查询成功（请继续检查各 run 的最终状态）'),
    t('  2    参数无效'),
    t('  3    目标运行不存在或无权观察'),
    t('  4    Tensa 后台服务未运行或不可用'),
    t('  5    当前进程无权调用，或后台服务版本不兼容'),
    t('  124  等待超时'),
    t('  130  收到 SIGINT（仅停止等待，子代理继续运行）'),
    t('  143  收到 SIGTERM（仅停止等待，子代理继续运行）')
  ].join('\n');
}

const REASON_MESSAGES = {
  'invalid-arguments': msg('参数无效，请运行 tensa wait --help 查看用法。'),
  'target-unavailable': msg('找不到指定的运行记录，或当前无权观察该运行。请运行 tensa status 检查状态。'),
  'daemon-unavailable': msg('无法连接到 Tensa 后台服务，请运行 tensa status 或 tensa doctor 检查服务状态。'),
  'peer-denied': msg('当前进程无权调用 tensa wait（不能在子代理内部调用）。'),
  'incompatible-daemon': msg('当前运行的 Tensa 后台服务版本过旧，不支持等待协议。请先运行 tensa upgrade --version latest 更新。'),
  timeout: msg('等待超时，部分任务仍在运行中。可重新执行 tensa wait 或运行 tensa status 查看状态。'),
  SIGINT: msg('已停止等待（子代理仍在后台继续运行）。'),
  SIGTERM: msg('已停止等待（子代理仍在后台继续运行）。')
};
const UNCONFIRMED_TIMEOUT = msg('等待超时，还没查到任务状态。请重新运行 tensa wait 查询。');
const codes = new Map(Object.entries({
  settled: 0, snapshot: 0, 'invalid-arguments': 2, 'target-unavailable': 3,
  'daemon-unavailable': 4, 'peer-denied': 5, 'incompatible-daemon': 5,
  timeout: 124, SIGINT: 130, SIGTERM: 143
}));

function parse(args) {
  const ids = [], seen = new Set();
  let mode = 'all', timeoutMs;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (validRunId(arg)) { ids.push(arg); continue; }
    if (seen.has(arg)) return null;
    seen.add(arg);
    if (arg === '--mode') {
      mode = args[++i];
      if (!['all', 'any'].includes(mode)) return null;
    } else if (arg === '--timeout') {
      const value = args[++i];
      if (!/^\d+$/.test(value) || Number(value) > 2147483647) return null;
      timeoutMs = Number(value);
    } else if (!['--json', '--watch', '--help', '-h'].includes(arg)) return null;
  }
  if (seen.has('--help') || seen.has('-h')) return { help: true };
  if (!ids.length || ids.length > 16) return null;
  const watch = seen.has('--watch');
  return { mode, runIds: [...new Set(ids)], timeoutMs: timeoutMs ?? (watch ? null : 0), reportProgress: watch };
}

export async function runWait(rawArgs, context = {}) {
  const { stdout = process.stdout, stderr = process.stderr, signals = process,
    paths = context.dataPaths ?? getDataPaths(), createClient = createDaemonClient,
    env = process.env, home, t = createCliTranslator({ env, home }) } = context;
  const json = rawArgs.includes('--json');
  const args = parse(rawArgs);
  const finish = (reason, { results = [], ready = [], pending = [], satisfied = false } = {}) => {
    if (!codes.has(reason)) reason = 'incompatible-daemon';
    const exitCode = codes.get(reason);
    const data = { ok: exitCode === 0, schemaVersion: 1, reason, ...(reason === 'invalid-arguments' && { code: reason }), mode: args?.mode ?? 'all',
      satisfied, results, ready, pending, exitCode };
    stdout.write((json ? JSON.stringify(data) : [reason, ...results.map(r => r.runId + ' ' + r.status)].join('\n')) + '\n');
    if (!json && exitCode !== 0) stderr.write(t.render(reason === 'timeout' && !pending.length ? UNCONFIRMED_TIMEOUT : REASON_MESSAGES[reason]) + '\n');
    return { exitCode, data };
  };
  if (!args) return finish('invalid-arguments');
  if (args.help) { stdout.write(formatUsage(t) + '\n'); return { exitCode: 0 }; }

  if (readSubagentRecursionEnv(context.env).isManagedChild) return finish('peer-denied');
  const deadline = args.timeoutMs ? Date.now() + args.timeoutMs : Infinity;
  const waitId = randomUUID();
  const controller = new AbortController();
  let client, connected = false, watching = false, timer;
  function stop(reason) {
    if (controller.signal.aborted) return;
    if (watching) {
      try { void client.request('runs.watchCancel', { waitId }).catch(() => {}); } catch {}
    }
    controller.abort(reason);
    client?.close();
  }
  const interrupt = () => stop('SIGINT');
  const terminate = () => stop('SIGTERM');
  signals.on('SIGINT', interrupt);
  signals.on('SIGTERM', terminate);
  let offlineSince = null, backoff = 50;
  const retryBudget = now => offlineSince === null ? 15000 : 15000 - (now - offlineSince);
  const onProgress = ({ runId, observed }) => {
    if (observed === true || args.runIds.includes(runId)) {
      offlineSince = null;
      backoff = 50;
    }
    if (!args.reportProgress || !args.runIds.includes(runId) || controller.signal.aborted) return;
    stderr.write((json ? JSON.stringify({ type: 'progress', runId }) : 'Waiting for ' + runId) + '\n');
  };
  async function execute() {
    while (!controller.signal.aborted) {
      const start = Date.now();
      if (start >= deadline) return { reason: 'timeout' };
      const budget = retryBudget(start);
      if (connected && budget <= 0) return { reason: 'daemon-unavailable' };
      try {
        client = createClient(paths, { autoActivate: false, role: 'cli-wait',
          handshakeTimeoutMs: Math.max(1, Math.min(10000, budget, deadline - start)) });
        const hello = await client.connect();
        if (controller.signal.aborted) break;
        if (!hello.capabilities?.watchV1) return { reason: 'incompatible-daemon' };
        if (retryBudget(Date.now()) <= 0) return { reason: 'daemon-unavailable' };
        connected = true;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return { reason: 'timeout' };
        watching = true;
        return await client.watchRuns({ ...args, waitId, timeoutMs: args.timeoutMs ? remaining : args.timeoutMs }, { onProgress });
      } catch (err) {
        if (controller.signal.aborted) break;
        if (['target-unavailable', 'invalid-arguments', 'peer-denied', 'incompatible-daemon'].includes(err.code))
          return { reason: err.code };
        if (['forbidden-method', 'method-not-found'].includes(err.code)) return { reason: 'incompatible-daemon' };
        if (Date.now() >= deadline) return { reason: 'timeout' };
        if (!connected || !['connection-lost', 'daemon-unavailable', 'daemon-stopping', 'ECONNRESET', 'EPIPE'].includes(err.code))
          return { reason: 'daemon-unavailable' };
        offlineSince ??= Date.now();
      } finally {
        watching = false;
        client?.close();
      }
      const before = Date.now();
      if (before >= deadline) return { reason: 'timeout' };
      const remainingBudget = retryBudget(before);
      if (remainingBudget <= 0) return { reason: 'daemon-unavailable' };
      await delay(Math.min(backoff, remainingBudget, deadline - before), undefined, { signal: controller.signal });
      backoff = Math.min(backoff * 2, 1000);
    }
    return { reason: controller.signal.reason };
  }
  try {
    // At the deadline the daemon still needs to read and return its final snapshot.
    // Allow only the in-flight reply to drain; never reconnect beyond the deadline.
    if (args.timeoutMs) timer = setTimeout(() => {
      if (watching) timer = setTimeout(() => stop('timeout'), 50);
      else stop('timeout');
    }, args.timeoutMs);
    const stopped = new Promise(done => controller.signal.addEventListener('abort',
      () => done({ reason: controller.signal.reason }), { once: true }));
    const result = await Promise.race([stopped, execute()]);
    return finish(result.reason, result);
  } finally {
    clearTimeout(timer);
    signals.off('SIGINT', interrupt);
    signals.off('SIGTERM', terminate);
  }
}
