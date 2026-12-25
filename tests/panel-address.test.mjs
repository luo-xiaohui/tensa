import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPanelAddress, panelFile } from '../src/mcp/panel.mjs';

test('a process that outlives an upgrade follows the installed panel and reports it once', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'panel-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const install = (version, html) => {
    mkdirSync(join(home, 'versions', version, 'dist/ui'), { recursive: true });
    writeFileSync(join(home, 'versions', version, 'dist/ui/panel.html'), html);
    symlinkSync(join(home, 'versions', version), join(home, 'next'));
    renameSync(join(home, 'next'), join(home, 'current'));
  };
  install('1.0.0', 'old');
  const root = join(home, 'versions/1.0.0'), panel = createPanelAddress(() => panelFile(root));
  const first = panel.current();
  assert.match(first, /^ui:\/\/tensa\/[0-9a-f]{12}\/workbench\.html$/);
  const seen = [];
  t.after(panel.watch(uri => seen.push(uri), 5));
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(seen, []);
  install('1.0.1', 'new');
  for (let i = 0; i < 100 && !seen.length; i++) await new Promise(r => setTimeout(r, 5));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(seen.length, 1);
  assert.notEqual(seen[0], first);
  rmSync(join(home, 'current'));
  rmSync(join(home, 'versions'), { recursive: true });
  assert.equal(panel.current(), seen[0], 'nothing readable keeps the last address');
});

test('a source checkout uses its own panel', () => {
  assert.equal(panelFile('/repo/tensa'), '/repo/tensa/dist/ui/panel.html');
});
