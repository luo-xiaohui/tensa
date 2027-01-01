import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { cliCommand } from '../src/shared/cli-command.mjs';
import { renderReleaseInfo } from '../src/ui/shared/release-info.mjs';

function makeTempDir(prefix = 'tensa-cli-cmd-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function h(type, props, ...children) {
  return { type, props: props || {}, children: children.flat(Infinity).filter(x => x !== null && x !== undefined && x !== false) };
}

function findByTestId(node, id) {
  if (!node || typeof node !== 'object') return null;
  if (node.props?.['data-testid'] === id) return node;
  for (const child of node.children || []) {
    const hit = findByTestId(child, id);
    if (hit) return hit;
  }
  return null;
}

describe('cliCommand helper', () => {
  it('returns ~/.local/bin/tensa when the symlink belongs to Tensa and resolves', () => {
    const root = makeTempDir();
    try {
      const home = join(root, 'home');
      const tensaHome = join(home, '.local', 'share', 'tensa');
      const versionDir = join(tensaHome, 'versions', '1.5.0');
      const binEntry = join(versionDir, 'bin', 'tensa.mjs');
      mkdirSync(join(versionDir, 'bin'), { recursive: true });
      writeFileSync(binEntry, '#!/usr/bin/env node\n', 'utf8');
      chmodSync(binEntry, 0o755);
      symlinkSync(versionDir, join(tensaHome, 'current'));

      const localBin = join(home, '.local', 'bin');
      mkdirSync(localBin, { recursive: true });
      symlinkSync(join(tensaHome, 'current', 'bin', 'tensa.mjs'), join(localBin, 'tensa'));

      assert.equal(cliCommand({ home, pluginRoot: versionDir, tensaHome }), '~/.local/bin/tensa');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('falls back to the quoted real entry path when ~/.local/bin/tensa is missing, dangling, or owned by another program', () => {
    const root = makeTempDir();
    try {
      const home = join(root, 'home');
      const tensaHome = join(home, '.local', 'share', 'tensa');
      const devRoot = join(root, 'my dev repo');
      const devEntry = join(devRoot, 'bin', 'tensa.mjs');
      mkdirSync(join(devRoot, 'bin'), { recursive: true });
      writeFileSync(devEntry, '#!/usr/bin/env node\n', 'utf8');

      // 1. Missing ~/.local/bin/tensa -> quoted path (has spaces)
      assert.equal(
        cliCommand({ home, pluginRoot: devRoot, tensaHome }),
        `'${resolve(devEntry)}'`
      );

      // 2. Owned by another program -> still falls back to real entry
      const localBin = join(home, '.local', 'bin');
      mkdirSync(localBin, { recursive: true });
      const otherBin = join(root, 'other-tool');
      writeFileSync(otherBin, '#!/bin/sh\n', 'utf8');
      symlinkSync(otherBin, join(localBin, 'tensa'));
      assert.equal(
        cliCommand({ home, pluginRoot: devRoot, tensaHome }),
        `'${resolve(devEntry)}'`
      );

      // 3. Dangling symlink pointing to non-existent Tensa version -> falls back
      rmSync(join(localBin, 'tensa'));
      symlinkSync(join(tensaHome, 'versions', '9.9.9', 'bin', 'tensa.mjs'), join(localBin, 'tensa'));
      assert.equal(
        cliCommand({ home, pluginRoot: devRoot, tensaHome }),
        `'${resolve(devEntry)}'`
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('shell-escapes single quotes in fallback paths and uses current/bin/tensa.mjs for managed installs', () => {
    const root = makeTempDir();
    try {
      const home = join(root, "o'connor");
      const tensaHome = join(home, '.local', 'share', 'tensa');
      const versionDir = join(tensaHome, 'versions', '1.5.0');
      const binEntry = join(versionDir, 'bin', 'tensa.mjs');
      mkdirSync(join(versionDir, 'bin'), { recursive: true });
      writeFileSync(binEntry, '#!/usr/bin/env node\n', 'utf8');
      symlinkSync(versionDir, join(tensaHome, 'current'));

      const got = cliCommand({ home, pluginRoot: versionDir, tensaHome });
      const expectedPath = join(tensaHome, 'current', 'bin', 'tensa.mjs');
      assert.equal(got, `'${expectedPath.replace(/'/g, "'\\''")}'`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('cliCommand wiring in UI & daemon', () => {
  it('renderReleaseInfo uses status.cliCommand and hides the action without a trusted path', () => {
    let copied = '';
    const treeWithCli = renderReleaseInfo(
      h,
      { version: '1.4.0', cliCommand: '~/.local/bin/tensa' },
      [],
      {
        updateInfo: { hasUpdate: true, currentVersion: '1.4.0', latest: { version: '1.5.0' } },
        onCopyUpgrade: cmd => { copied = cmd; }
      }
    );
    const btn1 = findByTestId(treeWithCli, 'agysub-update-copy-cmd');
    assert.ok(btn1);
    btn1.props.onClick();
    assert.equal(copied, '~/.local/bin/tensa upgrade --version 1.5.0');

    let copiedFallback = '';
    const treeNoCli = renderReleaseInfo(
      h,
      { version: '1.4.0' },
      [],
      {
        updateInfo: { hasUpdate: true, currentVersion: '1.4.0', latest: { version: '1.5.0' } },
        onCopyUpgrade: cmd => { copiedFallback = cmd; }
      }
    );
    const btn2 = findByTestId(treeNoCli, 'agysub-update-copy-cmd');
    assert.ok(!btn2);
    assert.equal(copiedFallback, '');
  });

  it('daemon.mjs _buildStatusPayload exposes cliCommand', () => {
    const src = readFileSync(new URL('../src/core/daemon.mjs', import.meta.url), 'utf8');
    assert.match(src, /import\s*\{\s*cliCommand\s*\}\s*from\s*'\.\.\/shared\/cli-command\.mjs'/);
    assert.match(src, /cliCommand:\s*cliCommand\(\{\s*home:\s*this\.homeDir\s*\}\)/);
  });
});

it('C12 unauthenticated workbench offers Spotlight without a bare command', async t=>{
  const {initAuthSession}=await import('../src/ui/shared/api.mjs');
  const previous=globalThis.window;
  t.after(()=>{globalThis.window=previous});
  globalThis.window={location:{pathname:'/console',hash:''}};
  const {error}=await initAuthSession();
  assert.match(error,/⌘/);
  assert.doesNotMatch(error,/tensa open/i);
  for(const path of ['web/main','web/navigation','shared/api']){
    assert.doesNotMatch(readFileSync(new URL('../src/ui/'+path+'.mjs',import.meta.url),'utf8'),/\btensa (?:open|settings)\b/);
  }
});
