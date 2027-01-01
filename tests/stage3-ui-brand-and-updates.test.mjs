import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  MANUAL_CHECK_COOLDOWN_MS,
  MAX_MANIFEST_BYTES,
  UPDATE_CACHE_TTL_MS,
  UpdateCheckService,
  compareReleaseTuples,
  fetchManifestSafely
} from '../src/core/update-check-service.mjs';
import { SUPPORTED_UI_RPC_METHODS, UiRpcRouter } from '../src/core/ui-router.mjs';
import { renderReleaseInfo } from '../src/ui/shared/release-info.mjs';
import { sourceDirectory } from '../src/ui/native/components/handoff-params.mjs';
import { findGeminiProtectedPath } from '../src/backends/gemini-desktop/index.mjs';
import { customClaudeServers } from '../src/backends/claude/index.mjs';
import { getLegacyPluginDataDir, getPluginDataDir } from '../src/shared/constants.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const readRepo = rel => readFileSync(join(ROOT, rel), 'utf8');

function sampleManifest(overrides = {}) {
  const version = overrides.version || '1.2.0';
  const tag = overrides.tag || `v${version}`;
  return {
    schemaVersion: 1,
    epoch: 1,
    version,
    tag,
    buildId: 'a1b2c3d4',
    publishedAt: '2026-12-21T00:00:00Z',
    releaseUrl: `https://github.com/luo-xiaohui/tensa/releases/tag/${tag}`,
    assets: {
      'darwin-arm64': {
        file: `tensa-${tag}-darwin-arm64.tar.gz`,
        sha256: 'a'.repeat(64),
        size: 1024,
        url: `https://github.com/luo-xiaohui/tensa/releases/download/${tag}/tensa-${tag}-darwin-arm64.tar.gz`
      }
    },
    ...overrides
  };
}

function makeResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(body, { status, headers });
}

test('UpdateCheckService handles 200, 304 ETag, 60s manual throttle, 24h cache, and preferences', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-upd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cachePath = join(dir, 'update-check.json');

  const seenRequests = [];
  let mode = '200';
  const fetchImpl = async (url, init) => {
    seenRequests.push({ url, headers: Object.fromEntries(init.headers.entries()), redirect: init.redirect });
    if (mode === '304') {
      return new Response(null, { status: 304, headers: { etag: '"etag-1"' } });
    }
    return makeResponse(JSON.stringify(sampleManifest({ version: '1.2.0' })), {
      status: 200,
      headers: { etag: '"etag-1"', 'content-type': 'application/json' }
    });
  };

  const svc = new UpdateCheckService({
    cachePath,
    fetchImpl,
    currentVersion: '1.0.0',
    currentEpoch: 1
  });

  const t0 = 1_700_000_000_000;
  const r1 = await svc.check({ now: t0 });
  assert.equal(r1.ok, true);
  assert.equal(r1.offline, false);
  assert.equal(r1.hasUpdate, true);
  assert.equal(r1.latest.version, '1.2.0');
  assert.equal(r1.etag, '"etag-1"');
  assert.equal(r1.activeRuns, 0);
  assert.equal(r1.upgradeReady, true);
  assert.equal(seenRequests.length, 1);
  assert.equal(seenRequests[0].redirect, 'manual');

  // Within 60s manual cooldown -> throttled without hitting fetch
  const r2 = await svc.check({ now: t0 + 15_000 });
  assert.equal(r2.ok, true);
  assert.equal(r2.throttled, true);
  assert.equal(r2.retryAfterMs, MANUAL_CHECK_COOLDOWN_MS - 15_000);
  assert.equal(seenRequests.length, 1);

  // Within 24h -> automatic check uses local cache without hitting fetch
  const rAutoCached = await svc.check({ now: t0 + 120_000, manual: false });
  assert.equal(rAutoCached.ok, true);
  assert.equal(rAutoCached.cached, true);
  assert.equal(seenRequests.length, 1);

  // After 60s -> manual check sends If-None-Match and handles 304
  mode = '304';
  const r3 = await svc.check({ now: t0 + MANUAL_CHECK_COOLDOWN_MS + 1000 });
  assert.equal(r3.ok, true);
  assert.equal(r3.notModified, true);
  assert.equal(r3.latest.version, '1.2.0');
  assert.equal(seenRequests.length, 2);
  assert.equal(seenRequests[1].headers['if-none-match'], '"etag-1"');

  // After 24h -> autoCheck in getStatus refreshes from network
  const rExpired = await svc.getStatus({ now: t0 + MANUAL_CHECK_COOLDOWN_MS + 1000 + UPDATE_CACHE_TTL_MS + 1, autoCheck: true });
  assert.equal(rExpired.ok, true);
  assert.equal(seenRequests.length, 3);

  // Preferences persist across restarts
  await svc.getStatus({ dismissVersion: '1.2.0', autoCheckDaily: false });
  const reloaded = new UpdateCheckService({ cachePath, fetchImpl, currentVersion: '1.0.0', currentEpoch: 1 });
  const status = await reloaded.getStatus({ now: t0 + UPDATE_CACHE_TTL_MS * 3, autoCheck: true });
  assert.equal(status.dismissedVersion, '1.2.0');
  assert.equal(status.autoCheckDaily, false);
  // Because autoCheckDaily is false, no extra fetch happened
  assert.equal(seenRequests.length, 3);
});

test('UpdateCheckService blocks cross-domain redirects, strips auth headers, enforces 64KiB cap, and degrades silently on 403/429', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-upd-sec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Auth header stripping + allowed redirect hop
  const seenHeaders = [];
  const resOk = await fetchManifestSafely('https://github.com/luo-xiaohui/tensa/releases/latest/download/release-manifest.json', {
    headers: {
      authorization: 'Bearer secret',
      cookie: 'session=abc',
      'proxy-authorization': 'Basic xyz',
      'if-none-match': '"e1"'
    },
    fetchImpl: async (url, init) => {
      seenHeaders.push(Object.fromEntries(init.headers.entries()));
      if (url.startsWith('https://github.com/')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://objects.githubusercontent.com/tensa/release-manifest.json' }
        });
      }
      return makeResponse(JSON.stringify(sampleManifest()), { status: 200 });
    }
  });
  assert.equal(resOk.status, 200);
  for (const h of seenHeaders) {
    assert.equal(h.authorization, undefined);
    assert.equal(h.cookie, undefined);
    assert.equal(h['proxy-authorization'], undefined);
  }

  // Cross-domain 302 to untrusted host must be blocked and silently degrade
  const evilSvc = new UpdateCheckService({
    cachePath: join(dir, 'evil.json'),
    fetchImpl: async () => new Response(null, {
      status: 302,
      headers: { location: 'https://evil.example.com/release-manifest.json' }
    })
  });
  const evilRes = await evilSvc.check({ now: 1000 });
  assert.equal(evilRes.ok, false);
  assert.equal(evilRes.offline, true);
  assert.equal(evilRes.errorCode, 'unsafe-redirect');

  // > 64 KiB payload must be rejected cleanly
  const bigBody = 'x'.repeat(MAX_MANIFEST_BYTES + 10);
  const bigSvc = new UpdateCheckService({
    cachePath: join(dir, 'big.json'),
    fetchImpl: async () => makeResponse(bigBody, { status: 200 })
  });
  const bigRes = await bigSvc.check({ now: 2000 });
  assert.equal(bigRes.ok, false);
  assert.equal(bigRes.offline, true);
  assert.equal(bigRes.errorCode, 'size-limit');

  // 403 / 429 / network error silently returns offline without throwing
  for (const code of [403, 429]) {
    const svc = new UpdateCheckService({
      cachePath: join(dir, `http-${code}.json`),
      fetchImpl: async () => new Response('rate limited', { status: code })
    });
    const res = await svc.check({ now: 3000 });
    assert.equal(res.ok, false);
    assert.equal(res.offline, true);
    assert.equal(res.status, code);
  }
});

test('UpdateCheckService compares (epoch, semver) tuples and surfaces activeRuns / upgradeReady gate', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-upd-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(compareReleaseTuples({ epoch: 2, version: '0.1.0' }, { epoch: 1, version: '9.9.9' }), 1);
  assert.equal(compareReleaseTuples({ epoch: 1, version: '1.0.0' }, { epoch: 1, version: '1.0.0' }), 0);
  assert.equal(compareReleaseTuples({ epoch: 1, version: '1.0.1' }, { epoch: 1, version: '1.0.0' }), 1);

  const orchestrator = { activeRuns: new Map([['run-1', {}]]) };
  const macAgentController = { snapshot: () => ({ activeRuns: 0, upgradeReady: true }) };
  const svc = new UpdateCheckService({
    cachePath: join(dir, 'gate.json'),
    orchestrator,
    macAgentController,
    currentVersion: '1.0.0',
    currentEpoch: 1,
    fetchImpl: async () => makeResponse(JSON.stringify(sampleManifest({ epoch: 2, version: '0.5.0' })), { status: 200 })
  });

  const busyRes = await svc.check({ now: 1000 });
  assert.equal(busyRes.ok, true);
  assert.equal(busyRes.hasUpdate, true);
  assert.equal(busyRes.activeRuns, 1);
  assert.equal(busyRes.upgradeReady, false);
  assert.equal(busyRes.busyReason, 'active-runs');

  orchestrator.activeRuns.clear();
  const idleRes = await svc.getStatus({ now: 2000 });
  assert.equal(idleRes.activeRuns, 0);
  assert.equal(idleRes.upgradeReady, true);
  assert.equal(idleRes.busyReason, '');
});

test('update.status and update.check are UI-only RPCs and strictly absent from MCP, proxy, and panel-api', async t => {
  assert.ok(SUPPORTED_UI_RPC_METHODS.includes('update.status'));
  assert.ok(SUPPORTED_UI_RPC_METHODS.includes('update.check'));

  const daemonSrc = readRepo('src/core/daemon.mjs');
  const mcpBlock = /const MCP_ALLOWED_METHODS = new Set\(\[([\s\S]*?)\]\);/.exec(daemonSrc)?.[1] || '';
  const proxyBlock = /const PROXY_ALLOWED_METHODS = new Set\(\[([\s\S]*?)\]\);/.exec(daemonSrc)?.[1] || '';
  const panelApiSrc = readRepo('src/ui/web/panel-api.mjs');

  for (const method of ['update.status', 'update.check']) {
    assert.ok(!mcpBlock.includes(method), `${method} must NOT be in MCP_ALLOWED_METHODS`);
    assert.ok(!proxyBlock.includes(method), `${method} must NOT be in PROXY_ALLOWED_METHODS`);
    assert.ok(!panelApiSrc.includes(method), `${method} must NOT be in panel-api.mjs`);
  }

  // Router dispatches update.status cleanly
  const dir = mkdtempSync(join(tmpdir(), 'tensa-router-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const router = new UiRpcRouter({
    orchestrator: { activeRuns: new Map(), paths: { updateCacheJson: join(dir, 'update-check.json') } },
    macAgentController: { snapshot: () => ({ activeRuns: 0, upgradeReady: true }) }
  });
  const reply = await router.invoke({ method: 'update.status', params: {} });
  assert.equal(reply.ok, true);
  assert.equal(reply.upgradeReady, true);

  // External RPC force: true must NOT bypass the 60s manual check cooldown
  let fetches = 0;
  router.updateCheckService = new UpdateCheckService({
    cachePath: join(dir, 'cooldown.json'),
    fetchImpl: async () => {
      fetches++;
      return makeResponse(JSON.stringify(sampleManifest()), { status: 200 });
    }
  });
  const firstCheck = await router.invoke({ method: 'update.check', params: { manual: true, force: true } });
  assert.equal(firstCheck.ok, true);
  assert.equal(fetches, 1);
  const secondCheck = await router.invoke({ method: 'update.check', params: { manual: true, force: true } });
  assert.equal(secondCheck.throttled, true);
  assert.equal(fetches, 1);
});

test('release-info renders restrained Tensa update bar, dismisses hidden versions, and warns when busy', () => {
  // Embedded mode (no onCheckUpdate): no check-update button, brand is Tensa
  const embeddedHtml = renderToStaticMarkup(renderReleaseInfo(createElement, { version: '1.0.0' }));
  assert.ok(embeddedHtml.includes('>Tensa<'));
  assert.ok(!embeddedHtml.includes('agysub-release-check-update'));
  assert.ok(!embeddedHtml.includes('agysub-release-update-bar'));

  // Settings mode with update available + busy tasks
  const updateHtml = renderToStaticMarkup(renderReleaseInfo(createElement, { version: '1.0.0', cliCommand: '~/.local/bin/tensa' }, undefined, {
    updateInfo: {
      ok: true,
      hasUpdate: true,
      currentVersion: '1.0.0',
      latest: { version: '1.2.0', releaseUrl: 'https://github.com/luo-xiaohui/tensa/releases/tag/v1.2.0' },
      dismissedVersion: '',
      activeRuns: 2,
      upgradeReady: false
    },
    onCheckUpdate: () => {},
    onCopyUpgrade: () => {},
    onDismissUpdate: () => {}
  }));
  assert.ok(updateHtml.includes('agysub-release-check-update'));
  assert.ok(updateHtml.includes('agysub-release-update-bar'));
  assert.ok(updateHtml.includes('当前 v1.0.0 → 最新 v1.2.0'));
  assert.ok(updateHtml.includes('rel="noopener noreferrer"'));
  assert.ok(updateHtml.includes('~/.local/bin/tensa upgrade --version 1.2.0'));
  assert.ok(updateHtml.includes('隐藏此版本'));
  assert.ok(updateHtml.includes('当前有任务运行中，请待结束后再执行'));
  assert.ok(!updateHtml.includes('⚠'));

  // Verify copy button passes validated versioned upgrade command
  const copied = [];
  const tree = renderReleaseInfo(createElement, { version: '1.0.0', cliCommand: '~/.local/bin/tensa' }, undefined, {
    updateInfo: {
      ok: true,
      hasUpdate: true,
      currentVersion: '1.0.0',
      latest: { version: '1.2.0', releaseUrl: 'https://github.com/luo-xiaohui/tensa/releases/tag/v1.2.0' },
      dismissedVersion: '',
      activeRuns: 0,
      upgradeReady: true
    },
    onCopyUpgrade: cmd => copied.push(cmd),
    onDismissUpdate: () => {}
  });
  const findButton = node => {
    if (!node || typeof node !== 'object') return null;
    if (node.props?.['data-testid'] === 'agysub-update-copy-cmd') return node;
    const ch = node.props?.children;
    if (Array.isArray(ch)) {
      for (const c of ch) {
        const hit = findButton(c);
        if (hit) return hit;
      }
    } else if (ch) {
      return findButton(ch);
    }
    return null;
  };
  const copyBtn = findButton(tree);
  assert.ok(copyBtn, 'copy upgrade button must exist');
  copyBtn.props.onClick();
  assert.deepEqual(copied, ['~/.local/bin/tensa upgrade --version 1.2.0']);

  // Unsafe non-https releaseUrl is stripped
  const unsafeLinkHtml = renderToStaticMarkup(renderReleaseInfo(createElement, { version: '1.0.0' }, undefined, {
    updateInfo: {
      ok: true,
      hasUpdate: true,
      currentVersion: '1.0.0',
      latest: { version: '1.2.0', releaseUrl: 'javascript:alert(1)' },
      dismissedVersion: '',
      activeRuns: 0,
      upgradeReady: true
    },
    onCopyUpgrade: () => {},
    onDismissUpdate: () => {}
  }));
  assert.ok(!unsafeLinkHtml.includes('javascript:'));
  assert.ok(!unsafeLinkHtml.includes('agysub-update-release-link'));
  assert.ok(!unsafeLinkHtml.includes('agysub-update-busy-note'));

  // Dismissed version hides update bar
  const dismissedHtml = renderToStaticMarkup(renderReleaseInfo(createElement, { version: '1.0.0' }, undefined, {
    updateInfo: {
      ok: true,
      hasUpdate: true,
      currentVersion: '1.0.0',
      latest: { version: '1.2.0', releaseUrl: 'https://github.com/luo-xiaohui/tensa/releases/tag/v1.2.0' },
      dismissedVersion: '1.2.0',
      activeRuns: 0,
      upgradeReady: true
    },
    onCheckUpdate: () => {}
  }));
  assert.ok(!dismissedHtml.includes('agysub-release-update-bar'));
});

test('handoff-params blocks Tensa and legacy managed worktree directories', () => {
  const blocked = [
    '/Users/alice/Library/Application Support/Tensa/worktrees/sess-1',
    '/Users/alice/.gemini/antigravity/plugin_data/tensa/worktrees/sess-2',
    '/Users/alice/.gemini/antigravity/plugin_data/agy-subagents/worktrees/sess-3',
    '/var/tmp/tensa/worktrees/sess-4'
  ];
  for (const cwd of blocked) {
    assert.throws(() => sourceDirectory({ cwd }), /避免使用旧独立工作区/, `must block ${cwd}`);
  }
  assert.equal(sourceDirectory({ cwd: '/Users/alice/workspace/my-repo' }), '/Users/alice/workspace/my-repo');
});

test('dual-track backend protections and manifests reflect Tensa brand', t => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'tensa-home-'));
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));

  const tensaState = join(getPluginDataDir(fakeHome), 'state');
  const legacyState = join(getLegacyPluginDataDir(fakeHome), 'state');
  assert.ok(findGeminiProtectedPath(tensaState, { home: fakeHome }));
  assert.ok(findGeminiProtectedPath(legacyState, { home: fakeHome }));

  // Claude customClaudeServers filters both tensa / tensa_core and agy-subagents
  const cfgPath = join(fakeHome, '.claude.json');
  writeFileSync(cfgPath, JSON.stringify({
    mcpServers: {
      tensa: { command: 'node', args: ['a.mjs'] },
      tensa_core: { command: 'node', args: ['b.mjs'] },
      'agy-subagents_core': { command: 'node', args: ['c.mjs'] },
      safe_tool: { command: 'npx', args: ['safe-mcp'] }
    }
  }));
  const filtered = customClaudeServers('/tmp/repo', cfgPath);
  assert.deepEqual(Object.keys(filtered), ['safe_tool']);

  // Manifests, assets, skills, and R22 slice preservation
  const pluginJson = JSON.parse(readRepo('plugin.json'));
  assert.equal(pluginJson.name, 'tensa');
  assert.equal(pluginJson.displayName, 'Tensa');

  const hooksJson = JSON.parse(readRepo('hooks.json'));
  assert.ok(Object.hasOwn(hooksJson, 'tensa/ownership-wakeup'));

  const sidecarJson = JSON.parse(readRepo('sidecars/core/sidecar.json'));
  assert.equal(sidecarJson.display_name, 'Tensa');
  assert.equal(sidecarJson.ui_config.views[0].title, 'Tensa');

  assert.ok(readRepo('assets/logo.svg').includes('aria-label="Tensa"'));
  assert.ok(existsSync(join(ROOT, 'assets/Tensa.icns')));
  assert.ok(!existsSync(join(ROOT, 'assets/Subagents.icns')));
  assert.ok(existsSync(join(ROOT, 'skills/tensa/SKILL.md')));
  assert.ok(!existsSync(join(ROOT, 'skills/agy-subagents')));

  const overviewSrc = readRepo('src/ui/native/components/overview-and-aux.mjs');
  assert.ok(overviewSrc.includes("useStoreSlices(R, store, ['sessions', 'sessions:live', 'status'])"));
});

test('src/ui/** strictly adheres to all UI safety redlines', () => {
  const redlines = [
    ['innerHTML', /(?:dangerouslySet)?innerHTML/i],
    ['backdrop-filter', /backdrop-filter/i],
    ['window.confirm', /window\s*\.\s*confirm\b/],
    ['node:* import', /['"`]node:/],
    ['warning emoji', /⚠/]
  ];
  function* walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) yield* walk(full);
      else if (entry.isFile()) yield full;
    }
  }
  const hits = [];
  for (const file of walk(join(ROOT, 'src/ui'))) {
    const text = readFileSync(file, 'utf8');
    for (const [label, re] of redlines) {
      if (re.test(text)) hits.push(`${file.slice(ROOT.length + 1)} (${label})`);
    }
  }
  assert.deepEqual(hits, []);
});
