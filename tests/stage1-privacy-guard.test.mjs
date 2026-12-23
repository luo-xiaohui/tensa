import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const ignored = new Set(['.git', 'node_modules', 'dist']);
const storageFixtures = new Set([
  'tests/wave-b-storage-docs.test.mjs',
  'tests/wave1b-storage-hygiene.test.mjs',
  'tests/wave2-diagnostics-cleanup.test.mjs'
]);
const privacyRules = [
  ['temporary reference', /[.]b3-ref/],
  ['personal home', /\/Users\/(?!(?:Shared|example|test|tester|me|alice|bob|charlie|charlie-dev|alice-dev|dev|demo|user|x|private|<USER>|\.\.\.)(?:\/|$|[^A-Za-z0-9._-]))[A-Za-z0-9._-]+/],
  ['personal launchd domain', /\bcom\.[a-z0-9_-]+\.mac-agent-mcp\b/i],
  ['personal migration backup', /state-\d{14}-pre-v\d+\.db/]
];
const uiRules = [
  ['HTML injection', /(?:dangerouslySet)?innerHTML/i],
  ['backdrop filter', /backdrop-filter/i],
  ['browser confirmation', /window\s*\.\s*confirm\b/],
  ['Node built-in', /['"`]node:/]
];

function* files(dir = '') {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = join(dir, entry.name);
    // Local notes. The next test keeps them out of the repository.
    if (ignored.has(entry.name) || path === 'docs/handoff') continue;
    if (entry.isDirectory()) yield* files(path);
    if (entry.isFile() && path !== 'sidecars/core/main.mjs') yield path;
  }
}

test('sources, public docs and fixtures contain no personal artifacts and UI stays browser-safe', () => {
  const hits = [];
  for (const path of files()) {
    const text = readFileSync(join(root, path), 'utf8');
    const rules = path.startsWith('src/ui/') ? [...privacyRules, ...uiRules] : privacyRules;
    for (const [label, pattern] of rules) {
      if (path === 'tests/stage1-privacy-guard.test.mjs' && ['personal home', 'personal launchd domain'].includes(label)) continue;
      // Storage tests need concrete timestamps to exercise backup retention.
      if (label === 'personal migration backup' && storageFixtures.has(path)) continue;
      if (pattern.test(text)) hits.push(`${path} (${label})`);
    }
  }
  assert.deepEqual(hits, []);
});

test('local handoff notes are ignored and never tracked', () => {
  assert.match(readFileSync(join(root, '.gitignore'), 'utf8'), /^docs\/handoff\/$/m);
  const tracked = spawnSync('git', ['ls-files', '--', 'docs/handoff'], { cwd: root, encoding: 'utf8' });
  if (tracked.status === 0) assert.equal(tracked.stdout, '');
});

test('native startup installs styles directly and the unused workspace helper stays removed', () => {
  const api = readFileSync(join(root, 'src/ui/shared/api.mjs'), 'utf8');
  const entry = readFileSync(join(root, 'src/ui/native/index.mjs'), 'utf8');
  assert.doesNotMatch(api, /\bgetHostWorkspaces\b/);
  assert.match(entry, /^\s*ensureNativeStyles\(\);/m);
});
