// Unconditional fs_search: ripgrep primary engine + pure Node 24 fallback engine.
// Both paths enforce no-symlink traversal, 2 MiB max file size, 30s timeout,
// AbortSignal/revocation, protected-path filtering, and BigInt inode checks.

import { lstatSync, realpathSync, statSync } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';
import { basename, dirname, join, matchesGlob, normalize, relative } from 'node:path';
import { buildMacHostChildEnv } from './config.mjs';
import { ToolError } from './errors.mjs';
import { isRunRevoked } from './foreground.mjs';
import { openRegularReadOnlyAsync } from './fs-tools.mjs';
import { HEAD_ONLY_LIMIT } from './output-buffer.mjs';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const BINARY_PROBE_BYTES = 8 * 1024;
const SEARCH_TIMEOUT_MS = 30_000;
const YIELD_EVERY_FILES = 32;
const MAX_LINE_CHARS = 500;

function matchesGlobPattern(relPath, fileName, glob) {
  if (!glob) return true;
  if (!glob.includes('/')) {
    return matchesGlob(fileName, glob) || matchesGlob(relPath, glob);
  }
  return matchesGlob(relPath, glob);
}

function yieldEventLoop() {
  return new Promise(resolve => setImmediate(resolve));
}

export class FsSearch {
  constructor({ pathGuard, foreground, config } = {}) {
    this.pathGuard = pathGuard;
    this.foreground = foreground;
    this.config = config;
  }

  async search(
    { path, query, case_sensitive = false, glob = null, max_results = 100, max_per_file = 20 },
    runCtx = null
  ) {
    if (typeof query !== 'string' || !query) {
      throw new ToolError('query must be nonempty.');
    }
    if (glob !== null && glob !== undefined) {
      if (typeof glob !== 'string' || !glob || glob.startsWith('-') || glob.includes('..')) {
        throw new ToolError('Invalid glob pattern.');
      }
    }

    const target = this.pathGuard.resolvePath(path, {
      isWrite: false,
      runCtx,
      toolName: 'fs_search'
    });

    if (this.config.rgBin) {
      return this._searchWithRg(
        { target, query, case_sensitive, glob, max_results, max_per_file },
        runCtx
      );
    }
    return this._searchWithNode(
      { target, query, case_sensitive, glob, max_results, max_per_file },
      runCtx
    );
  }

  async _searchWithRg(
    { target, query, case_sensitive, glob, max_results, max_per_file },
    runCtx
  ) {
    const argv = [
      this.config.rgBin,
      '--no-config',
      '--no-follow',
      '--fixed-strings',
      '--json',
      '--max-filesize',
      '2M',
      '--max-count',
      String(max_per_file),
      '--max-columns',
      String(MAX_LINE_CHARS),
      '--max-columns-preview',
      case_sensitive ? '-s' : '-i'
    ];
    if (glob) {
      argv.push('--glob', glob);
    }
    argv.push('-e', query, '--', target);

    const env = buildMacHostChildEnv({
      config: this.config,
      runCtx,
      useProxy: false,
      extraEnv: { RIPGREP_CONFIG_PATH: '' }
    });

    let searchCwd;
    try {
      searchCwd = statSync(target).isDirectory() ? target : dirname(target);
    } catch (err) {
      throw new ToolError(err.message, { code: err.code, cause: err });
    }

    const result = await this.foreground.run(argv, {
      timeout: SEARCH_TIMEOUT_MS / 1000,
      env,
      cwd: searchCwd,
      runCtx,
      headOnly: true,
      outputLimit: HEAD_ONLY_LIMIT
    });

    if (result.cancelled) {
      throw new ToolError('fs_search cancelled because run was revoked.');
    }
    if (result.timed_out) {
      throw new ToolError('fs_search timed out after 30s.');
    }
    if (result.exit_code !== 0 && result.exit_code !== 1) {
      throw new ToolError(`fs_search failed with exit code ${result.exit_code}.`);
    }

    const matches = [];
    let truncated = Boolean(result.omitted_bytes);

    if (result.exit_code === 0) {
      for (const line of result.output.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let item;
        try {
          item = JSON.parse(line);
        } catch {
          continue;
        }
        if (item?.type !== 'match') continue;
        const data = item.data || {};
        const rawFile = data.path?.text;
        if (!rawFile || !this.pathGuard.isSafeSearchFile(rawFile, target, { runCtx })) {
          continue;
        }
        if (matches.length >= max_results) {
          truncated = true;
          break;
        }
        let resolvedFile = rawFile;
        try {
          resolvedFile = realpathSync(rawFile);
        } catch {
          // Keep rawFile if realpath fails after check.
        }
        const rawText = (data.lines?.text || '').replace(/\r?\n$/, '');
        matches.push({
          path: resolvedFile,
          line: data.line_number,
          text: rawText.slice(0, MAX_LINE_CHARS)
        });
      }
    }

    return {
      path: target,
      matches,
      match_count: matches.length,
      truncated,
      exit_code: result.exit_code
    };
  }

  async _searchWithNode(
    { target, query, case_sensitive, glob, max_results, max_per_file },
    runCtx
  ) {
    this.foreground.assertLive(runCtx);

    const deadline = Date.now() + SEARCH_TIMEOUT_MS;
    const timeoutController = new AbortController();
    const timeoutTimer = setTimeout(() => {
      timeoutController.abort(new ToolError('fs_search timed out after 30s.', { code: 'ETIMEDOUT' }));
    }, SEARCH_TIMEOUT_MS);
    timeoutTimer.unref?.();
    const effectiveSignal = AbortSignal.any(
      runCtx?.signal ? [timeoutController.signal, runCtx.signal] : [timeoutController.signal]
    );

    const needle = case_sensitive ? query : query.toLowerCase();
    const matches = [];
    let truncated = false;
    let processedFiles = 0;

    const checkAbort = () => {
      if (this.foreground.closed) {
        throw new ToolError('The service is stopping.', { code: 'ESERVICESTOPPING' });
      }
      if (isRunRevoked(runCtx)) {
        throw new ToolError('fs_search cancelled because run was revoked.', { code: 'ECANCELLED' });
      }
      if (timeoutController.signal.aborted || Date.now() > deadline) {
        throw new ToolError('fs_search timed out after 30s.', { code: 'ETIMEDOUT' });
      }
      if (effectiveSignal.aborted) {
        throw new ToolError('fs_search cancelled.', { code: 'ECANCELLED' });
      }
    };

    const isAbortOrStop = err => (
      this.foreground.closed
      || isRunRevoked(runCtx)
      || timeoutController.signal.aborted
      || effectiveSignal.aborted
      || err?.name === 'AbortError'
      || err?.code === 'ABORT_ERR'
      || err?.code === 'ECANCELLED'
      || err?.code === 'ETIMEDOUT'
      || err?.code === 'ESERVICESTOPPING'
    );

    const readChunkCancellable = (handle, buffer, offset, length, position) => {
      checkAbort();
      const readPromise = handle.read(buffer, offset, length, position);
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          try {
            checkAbort();
            reject(new ToolError('fs_search cancelled.', { code: 'ECANCELLED' }));
          } catch (err) {
            reject(err);
          }
        };
        if (effectiveSignal.aborted) {
          readPromise.catch(() => {});
          onAbort();
          return;
        }
        effectiveSignal.addEventListener('abort', onAbort, { once: true });
        readPromise.then(
          val => {
            effectiveSignal.removeEventListener('abort', onAbort);
            resolve(val);
          },
          err => {
            effectiveSignal.removeEventListener('abort', onAbort);
            reject(err);
          }
        );
      });
    };

    const searchFile = async (filePath, baseDir) => {
      checkAbort();
      if (matches.length >= max_results) {
        truncated = true;
        return;
      }

      if (!this.pathGuard.isSafeSearchFile(filePath, target, { runCtx })) {
        return;
      }

      const rel = relative(baseDir, filePath) || basename(filePath);
      if (!matchesGlobPattern(rel, basename(filePath), glob)) {
        return;
      }

      processedFiles += 1;
      if (processedFiles % YIELD_EVERY_FILES === 0) {
        await yieldEventLoop();
        checkAbort();
      }

      let handle = null;
      let buf;
      try {
        const opened = await openRegularReadOnlyAsync(filePath, {
          pathGuard: this.pathGuard,
          notRegularMessage: 'A regular file is required.',
          maxBytes: MAX_FILE_BYTES
        });
        handle = opened.handle;
        checkAbort();
        const size = Number(opened.info.size);
        if (size === 0) return;

        const probeLen = Math.min(size, BINARY_PROBE_BYTES);
        const probeBuf = Buffer.allocUnsafe(probeLen);
        const { bytesRead } = await readChunkCancellable(handle, probeBuf, 0, probeLen, 0);
        const probed = probeBuf.subarray(0, bytesRead);
        // Skip binary files containing NUL in the first 8 KiB.
        if (probed.includes(0)) return;

        if (size <= probeLen) {
          buf = probed;
        } else {
          const full = Buffer.allocUnsafe(size);
          probed.copy(full, 0);
          let offset = bytesRead;
          while (offset < size) {
            const step = Math.min(64 * 1024, size - offset);
            const { bytesRead: n } = await readChunkCancellable(handle, full, offset, step, offset);
            if (n === 0) break;
            offset += n;
          }
          buf = full.subarray(0, offset);
        }
      } catch (err) {
        if (isAbortOrStop(err)) {
          checkAbort();
          throw err;
        }
        return;
      } finally {
        if (handle) {
          await handle.close().catch(() => {});
        }
      }

      checkAbort();
      let realFile;
      try {
        realFile = realpathSync(filePath);
      } catch (err) {
        if (isAbortOrStop(err)) {
          checkAbort();
          throw err;
        }
        return;
      }

      const text = buf.toString('utf8');
      const lines = text.split(/\r?\n/);
      let fileMatches = 0;

      for (let idx = 0; idx < lines.length; idx++) {
        const lineText = lines[idx];
        const haystack = case_sensitive ? lineText : lineText.toLowerCase();
        if (!haystack.includes(needle)) continue;

        if (matches.length >= max_results) {
          truncated = true;
          return;
        }
        matches.push({
          path: realFile,
          line: idx + 1,
          text: lineText.slice(0, MAX_LINE_CHARS)
        });
        fileMatches += 1;
        if (fileMatches >= max_per_file) {
          break;
        }
      }
    };

    try {
      let targetStat;
      try {
        targetStat = lstatSync(target);
      } catch (err) {
        throw new ToolError(err.message, { code: err.code, cause: err });
      }

      if (targetStat.isFile()) {
        await searchFile(target, dirname(target));
      } else if (targetStat.isDirectory()) {
        const queue = [target];
        while (queue.length > 0 && !truncated) {
          checkAbort();
          const dirPath = queue.shift();
          let dir;
          try {
            dir = await opendir(dirPath);
          } catch (err) {
            if (isAbortOrStop(err)) {
              checkAbort();
              throw err;
            }
            continue;
          }
          try {
            for await (const entry of dir) {
              checkAbort();
              if (truncated) break;
              const fullPath = join(dirPath, entry.name);
              let st;
              try {
                st = await lstat(fullPath, { bigint: true });
              } catch (err) {
                if (isAbortOrStop(err)) {
                  checkAbort();
                  throw err;
                }
                continue;
              }
              if (st.isSymbolicLink()) continue;
              if (st.isDirectory()) {
                // Skip protected directories without descending into them.
                let realDir = fullPath;
                try { realDir = realpathSync(fullPath); } catch {}
                if (this.pathGuard.isProtectedPath(normalize(fullPath), realDir, { isWrite: false, runCtx })) {
                  continue;
                }
                queue.push(fullPath);
              } else if (st.isFile()) {
                await searchFile(fullPath, target);
              }
            }
          } finally {
            // opendir async iterator closes automatically on normal completion,
            // but close explicitly on early break.
            try { await dir.close(); } catch {}
          }
        }
      }

      checkAbort();
      return {
        path: target,
        matches,
        match_count: matches.length,
        truncated,
        exit_code: matches.length > 0 ? 0 : 1
      };
    } finally {
      clearTimeout(timeoutTimer);
    }
  }
}
