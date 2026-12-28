import {isAbsolute, resolve} from 'node:path';
import {realpathSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {detachLease} from './vision-ui.mjs';
import {acquireRelay} from './vision-relay.mjs';

// Positive proof gate: only a cleanly unmutated, menu-closed, no-folder-chip, pre-Send
// `relay-not-connected` receipt may close the relay slot and re-send via native attachments.
export function canFallbackRelay(res) {
  return Boolean(
    res
    && res.code === 'relay-not-connected'
    && res.folderState === 'absent'
    && res.menuClosed === true
    && res.contextStable === true
    && res.folderSelectionAttempted === false
    && res.pasteAttempted === false
    && res.submitted === false
    && !res.submissionUnconfirmed
    && !res.attachedInUi
    && !res.visionConnected
  );
}

// A slot lives for the entire logical run, including all image requests.
// The client can see only the random names for the current batch.
export function relaySession({permission, settings, allowRelay = false, accessMode = settings.folderAccess ?? 'off', cwd, stateDir, runId, driver, shortTag, taskRoot, notify}) {
  let slot, closing, invalid = false, attachedInUi = false;
  const validPermission = ['read-only', 'workspace-write', 'workspace-exec', 'full-access'].includes(permission);
  const canonical = path => {
    if (typeof path !== 'string' || !isAbsolute(path)) return null;
    try { return realpathSync.native(path); } catch { return null; }
  };
  const folders = settings.relayFolders;
  const overlap = (a,b) => !a || !b || a === '/' || b === '/' || a === b || a.startsWith(b+'/') || b.startsWith(a+'/');
  return {
    get folder() { return slot?.folder || ''; },
    get files() { return slot?.files; },
    markAttached() { attachedInUi = true; },
    prepare(images, exclude=[]) {
      if (allowRelay !== true || accessMode === 'off' || accessMode === 'temp-view' ||
          settings.folderAccess === 'off') return;
      if (closing) return;
      if (invalid) throw new Error('中转目录已停用');
      if (!validPermission || !images.length || settings.visionAutoConnect === false ||
          !Array.isArray(folders) || !folders.length || folders.length > 2) return;
      if (slot) {
        try { return slot.replace(images); }
        catch (err) { invalid = true; throw err; }
      }
      if (settings.visionFolders != null && !Array.isArray(settings.visionFolders)) return;
      const protectedPaths = [cwd, ...(settings.visionFolders || [])].map(canonical);
      const candidates = folders.filter(f => {
        const path = canonical(f);
        return path && resolve(f) === path && !protectedPaths.some(other => overlap(path, other));
      });
      if (!candidates.length) { notify('中转目录与项目重叠，改用原生附件'); return; }
      slot = acquireRelay({folders:candidates, images, runId, stateDir, exclude:exclude.filter(Boolean)});
      if (!slot) notify('中转目录不可用，改用原生附件');
    },
    options(images, visionFolder='', priorFolder='') {
      if (!validPermission || permission === 'read-only') visionFolder = '';
      if (!slot || invalid || closing) return {images, visionFolder, priorFolder};
      return {images:[], visionFolder:slot.folder, requireVisionFolder:true, priorFolder};
    },
    // Only the driver's explicit, pre-Send no-chip observation permits switching transports.
    async send(method,args,original,rewrite) {
      if (!args.requireVisionFolder) return method(args);
      let result;
      try { result = await method(args); }
      catch (err) {
        if (err.submissionUnconfirmed || err.submitted || err.attachedInUi) attachedInUi = true;
        if (!canFallbackRelay(err)) throw err;
        result = err;
      }
      if (result?.visionConnected || result?.attachedInUi || result?.submissionUnconfirmed || result?.submitted)
        attachedInUi = true;
      if (!canFallbackRelay(result)) return result;
      attachedInUi = false;
      const firstFgMs = Number.isInteger(result?.folderForegroundMs) && result.folderForegroundMs >= 0
        ? result.folderForegroundMs
        : null;
      const attachFg = target => {
        if (firstFgMs === null || !target || typeof target !== 'object') return;
        const secondFgMs = Number.isInteger(target.folderForegroundMs) && target.folderForegroundMs >= 0
          ? target.folderForegroundMs
          : 0;
        try { target.folderForegroundMs = firstFgMs + secondFgMs; } catch {}
      };
      let again;
      try {
        await this.close('');
        if (args.signal?.aborted) {
          const aborted = { ok: false, code: 'aborted' };
          attachFg(aborted);
          return aborted;
        }
        notify('未找到已连接的中转目录，改用原生附件');
        rewrite();
        Object.assign(args,{images:original,visionFolder:'',priorFolder:'',requireVisionFolder:false});
        again = await method(args);
      } catch (err) {
        attachFg(err);
        throw err;
      }
      attachFg(again);
      if (again && !again.ok && result.folderMutationAttempted) again.folderMutationAttempted = true;
      return again;
    },
    close(convId) {
      return closing ??= this.finish(convId);
    },
    async finish(convId) {
      if (!slot) return;
      let detached = !attachedInUi;
      try {
        if (attachedInUi && convId) {
          const signal = AbortSignal.timeout(15000);
          while (!signal.aborted) {
            const res = await detachLease.run({convId, folder:slot.folder}, () =>
              driver.detachVisionFolder({convId,taskRoot,shortTag,folder:slot.folder,signal}));
            if (res?.code !== 'conversation-busy') { detached = res?.ok === true; break; }
            await delay(1000, undefined, {signal});
          }
        }
      } catch { /* No proof of detach. Leave the lock in place. */ }
      const released = slot.release({detached});
      slot = null;
      if (!released.released) notify(released.cleaned
        ? '中转副本已清理，目录关联待核实，已暂停复用'
        : '中转目录内容有变化，已暂停复用，请检查文件');
      return released;
    }
  };
}
