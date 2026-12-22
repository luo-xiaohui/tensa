// Unified HostTools kernel assembling all 18 mac-agent-host tools for B3b-2 integration.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { checkCommand } from './command-guard.mjs';
import { buildMacHostChildEnv, resolveConfig } from './config.mjs';
import { ToolError } from './errors.mjs';
import {
  Foreground,
  getRunId,
  harvestScreenshots,
  isRunRevoked,
  prepareCaptureDirectory
} from './foreground.mjs';
import { FsSearch } from './fs-search.mjs';
import { atomicWriteBytes, FsTools } from './fs-tools.mjs';
import { loadHostsys } from './hostsys.mjs';
import { IMAGE_KEY } from './image-meta.mjs';
import { JobStore } from './job-store.mjs';
import { MacNative } from './mac-native.mjs';
import { PathGuard } from './path-guard.mjs';
import { TOOL_CAPABILITIES, TOOL_SCHEMAS, TOOLS, validateArguments } from './schemas.mjs';

export {
  atomicWriteBytes,
  IMAGE_KEY,
  TOOL_CAPABILITIES,
  TOOL_SCHEMAS,
  ToolError,
  TOOLS
};

export class HostTools {
  constructor(rawConfig = {}, options = {}) {
    const mergedRaw = {
      ...rawConfig,
      ...(options.stateDir ? { stateDir: options.stateDir } : {})
    };
    this.config = resolveConfig(mergedRaw);
    this.stateDir = this.config.stateDir;
    this.home = this.config.home;
    this.hostsys = options.hostsys !== undefined ? options.hostsys : loadHostsys();
    this.deliveryHandler = typeof options.deliveryHandler === 'function' ? options.deliveryHandler : null;

    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });

    this.pathGuard = new PathGuard({
      home: this.config.home,
      stateDir: this.stateDir,
      pluginDataDir: this.config.pluginDataDir,
      extraProtectedFiles: options.extraProtectedFiles || []
    });

    this.foreground = new Foreground({ hostsys: this.hostsys });
    this.jobStore = new JobStore(join(this.stateDir, 'jobs'), {
      hostsys: this.hostsys,
      onJobEnd: options.onJobEnd || null
    });
    this.jobs = this.jobStore;

    this.fsTools = new FsTools({
      pathGuard: this.pathGuard,
      hostsys: this.hostsys
    });
    this.fsSearch = new FsSearch({
      pathGuard: this.pathGuard,
      foreground: this.foreground,
      config: this.config
    });
    this.macNative = new MacNative({
      pathGuard: this.pathGuard,
      foreground: this.foreground,
      config: this.config,
      hostsys: this.hostsys
    });
  }

  resolvePath(raw, opts = {}) {
    return this.pathGuard.resolvePath(raw, opts);
  }

  async invoke(name, args = {}, { runCtx = null, callId = null } = {}) {
    if (!Object.hasOwn(TOOL_SCHEMAS, name)) {
      throw new ToolError('Unknown tool.');
    }
    const schema = TOOL_SCHEMAS[name];
    let cleanArgs = args;
    if (args !== null && typeof args === 'object' && !Array.isArray(args) && Object.hasOwn(args, '_run_token')) {
      cleanArgs = { ...args };
      delete cleanArgs._run_token;
    }

    const checked = validateArguments(schema, cleanArgs);
    delete checked._run_token;

    if (name.startsWith('subagent_')) {
      if (!this.deliveryHandler) {
        throw new ToolError('Delivery handler is not configured.');
      }
      try {
        return await this.deliveryHandler(runCtx, name, checked, {
          atomicWriteBytes: (targetPath, data, opts) =>
            atomicWriteBytes(targetPath, data, { ...opts, hostsys: this.hostsys })
        });
      } catch (err) {
        if (err instanceof ToolError) throw err;
        throw new ToolError(`Delivery rejected: ${err.message}`, { cause: err });
      }
    }

    switch (name) {
      case 'run_shell':
        return this._runShell(checked, runCtx);
      case 'job_start':
        return this._jobStart(checked, runCtx, callId);
      case 'job_status':
        return this.jobStore.status(checked.job_id, checked.tail_lines, { runId: getRunId(runCtx) });
      case 'job_kill':
        return this.jobStore.kill(checked.job_id, { runId: getRunId(runCtx) });
      case 'job_list':
        return this.jobStore.list(checked.limit, { runId: getRunId(runCtx) });
      case 'fs_read':
        return this.fsTools.fs_read(checked, runCtx);
      case 'fs_write':
        return this.fsTools.fs_write(checked, runCtx);
      case 'fs_edit':
        return this.fsTools.fs_edit(checked, runCtx);
      case 'fs_list':
        return this.fsTools.fs_list(checked, runCtx);
      case 'fs_search':
        return this.fsSearch.search(checked, runCtx);
      case 'mac_applescript':
        return this.macNative.mac_applescript(checked, runCtx);
      case 'mac_open':
        return this.macNative.mac_open(checked, runCtx);
      case 'mac_clipboard':
        return this.macNative.mac_clipboard(checked, runCtx);
      case 'mac_notify':
        return this.macNative.mac_notify(checked, runCtx);
      case 'host_info':
        return this.macNative.host_info();
      default:
        throw new ToolError('Unknown tool.');
    }
  }

  async _runShell({ command, cwd = null, timeout_sec = 60, use_proxy = false, env = null }, runCtx) {
    // Prepare everything before entering foreground.run's R1 synchronous critical section.
    checkCommand(command, this.config.home);
    const resolvedCwd = cwd
      ? this.pathGuard.resolvePath(cwd, { protect: false, enforceScope: false })
      : (runCtx?.cwd ? this.pathGuard.resolvePath(runCtx.cwd, { protect: false, enforceScope: false }) : this.config.home);

    const startedMs = Date.now();
    const captureFolder = prepareCaptureDirectory(runCtx, command);
    const childEnv = buildMacHostChildEnv({
      config: this.config,
      runCtx,
      useProxy: use_proxy,
      callerEnv: env,
      extraEnv: captureFolder ? { SUBAGENT_SHOTS: captureFolder } : null
    });

    // Controlled non-login shell (/bin/zsh -c) prevents login rc files from re-injecting secrets.
    const result = await this.foreground.run([this.config.shell, '-c', command], {
      timeout: timeout_sec,
      env: childEnv,
      cwd: resolvedCwd,
      runCtx
    });

    if (captureFolder && result.exit_code === 0 && !isRunRevoked(runCtx)) {
      result.screenshots = harvestScreenshots(captureFolder, startedMs, { hostsys: this.hostsys });
    }
    if (result.timed_out) {
      result.hint = 'Use job_start for longer-running commands.';
    }
    return result;
  }

  _jobStart({ command, cwd = null, label = '', use_proxy = false, env = null }, runCtx, callId) {
    checkCommand(command, this.config.home);
    const resolvedCwd = cwd
      ? this.pathGuard.resolvePath(cwd, { protect: false, enforceScope: false })
      : (runCtx?.cwd ? this.pathGuard.resolvePath(runCtx.cwd, { protect: false, enforceScope: false }) : this.config.home);

    const childEnv = buildMacHostChildEnv({
      config: this.config,
      runCtx,
      useProxy: use_proxy,
      callerEnv: env
    });

    return this.jobStore.start([this.config.shell, '-c', command], {
      env: childEnv,
      cwd: resolvedCwd,
      label,
      runCtx,
      callId
    });
  }

  async close() {
    await this.foreground.close();
    await this.jobStore.close();
  }
}
