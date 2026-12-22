// Native macOS desktop tools (mac_applescript, mac_open, mac_clipboard, mac_notify)
// and non-personalized host_info.

import { randomUUID } from 'node:crypto';
import { accessSync, constants as fsConstants, readdirSync } from 'node:fs';
import { createConnection } from 'node:net';
import { arch, machine, release, type as osType } from 'node:os';
import { buildMacHostChildEnv } from './config.mjs';
import { ToolError } from './errors.mjs';

const URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

export class ClipboardCoordinator {
  #leases = new Set();
  #waiters = new Set();

  get isBusy() {
    return this.#leases.size > 0;
  }

  get activeLeases() {
    return this.#leases.size;
  }

  acquireLease(ownerId = randomUUID()) {
    const leaseObj = { ownerId, acquiredAt: Date.now() };
    this.#leases.add(leaseObj);
    let released = false;
    return {
      ownerId,
      release: () => {
        if (released) return;
        released = true;
        this.#leases.delete(leaseObj);
        if (this.#leases.size === 0) {
          for (const notify of [...this.#waiters]) {
            this.#waiters.delete(notify);
            notify();
          }
        }
      }
    };
  }

  waitIfBusy(timeoutMs = 30_000) {
    if (this.#leases.size === 0) return Promise.resolve(true);
    const ms = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : 30_000;
    return new Promise(resolve => {
      let settled = false;
      const done = free => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#waiters.delete(onFree);
        resolve(free);
      };
      const onFree = () => done(true);
      const timer = setTimeout(() => done(false), ms);
      timer.unref?.();
      this.#waiters.add(onFree);
    });
  }
}

export const clipboardCoordinator = new ClipboardCoordinator();

export function checkTcpReachable(host, port, timeoutMs = 500) {
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(false);
  }
  return new Promise(resolve => {
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    const socket = createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

export class MacNative {
  constructor({
    pathGuard,
    foreground,
    config,
    hostsys = null,
    clipboardCoordinator: coordinator = clipboardCoordinator,
    clipboardWaitTimeoutMs = 30_000
  } = {}) {
    this.pathGuard = pathGuard;
    this.foreground = foreground;
    this.config = config;
    this.hostsys = hostsys;
    this.clipboardCoordinator = coordinator ?? clipboardCoordinator;
    this.clipboardWaitTimeoutMs = clipboardWaitTimeoutMs;
  }

  _runNative(argv, { timeout = 30, stdin = null, runCtx = null } = {}) {
    const env = buildMacHostChildEnv({
      config: this.config,
      runCtx,
      useProxy: false,
      nativeOnly: true
    });
    return this.foreground.run(argv, {
      timeout,
      env,
      cwd: this.config.home,
      stdin,
      runCtx
    });
  }

  mac_applescript({ script, language = 'AppleScript', timeout_sec = 30 }, runCtx = null) {
    return this._runNative(['/usr/bin/osascript', '-l', language, '-'], {
      timeout: timeout_sec,
      stdin: Buffer.from(script, 'utf8'),
      runCtx
    });
  }

  mac_open({ target = null, app = null }, runCtx = null) {
    if (!target && !app) {
      throw new ToolError('Provide target, app, or both.');
    }
    const argv = ['/usr/bin/open'];
    if (app) {
      argv.push('-a', app);
    }
    if (target) {
      const resolvedTarget = URI_SCHEME_RE.test(target)
        ? target
        : this.pathGuard.resolvePath(target, { protect: false, enforceScope: false });
      argv.push(resolvedTarget);
    }
    return this._runNative(argv, { runCtx });
  }

  async mac_clipboard({ action, text = null }, runCtx = null) {
    if (this.clipboardCoordinator) {
      const free = await this.clipboardCoordinator.waitIfBusy(this.clipboardWaitTimeoutMs);
      if (!free) {
        return { ok: false, error: 'clipboard-busy', code: 'clipboard-busy' };
      }
    }
    if (action === 'get') {
      const result = await this._runNative(['/usr/bin/pbpaste'], { runCtx });
      const { output, ...rest } = result;
      return { ...rest, text: output };
    }
    if (text === null || text === undefined) {
      throw new ToolError('Provide text for the clipboard set action.');
    }
    return this._runNative(['/usr/bin/pbcopy'], {
      stdin: Buffer.from(text, 'utf8'),
      runCtx
    });
  }

  mac_notify({ message, title = 'Mac Agent', subtitle = '' }, runCtx = null) {
    const script =
      'on run argv\n' +
      'display notification (item 1 of argv) with title (item 2 of argv) ' +
      'subtitle (item 3 of argv)\nend run';
    return this._runNative(
      ['/usr/bin/osascript', '-e', script, '--', message, title, subtitle],
      { runCtx }
    );
  }

  async host_info() {
    const proxyReachable = this.config.proxyHost && this.config.proxyPort
      ? await checkTcpReachable(this.config.proxyHost, this.config.proxyPort)
      : false;

    const info = {
      system: osType(),
      platform: process.platform,
      machine: typeof machine === 'function' ? machine() : arch(),
      release: release(),
      uid: typeof process.getuid === 'function' ? process.getuid() : null,
      node_version: process.version,
      node_bin: process.execPath,
      hostsys_abi: this.hostsys ? this.hostsys.hostsysAbi : null,
      proxy_configured: Boolean(this.config.proxyUrl),
      proxy_host: this.config.proxyHost,
      proxy_port: this.config.proxyPort,
      proxy_reachable: proxyReachable,
      tools: this.config.tools,
      rg_available: Boolean(this.config.rgBin),
      fs_search_engine: this.config.rgBin ? 'ripgrep' : 'node-fallback'
    };

    if (this.config.icloudPath) {
      let readable = false;
      try {
        readdirSync(this.config.icloudPath);
        readable = true;
      } catch {
        readable = false;
      }
      let writable = false;
      try {
        accessSync(this.config.icloudPath, fsConstants.W_OK | fsConstants.X_OK);
        writable = true;
      } catch {
        writable = false;
      }
      info.icloud_path = this.config.icloudPath;
      info.icloud_readable = readable;
      info.icloud_writable = writable;
      info.icloud_accessible = readable && writable;
    }

    return info;
  }
}
