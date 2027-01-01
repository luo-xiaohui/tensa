import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpProxyServer, PRODUCT_TITLE, TOOL_TITLES } from '../src/mcp/server.mjs';
import { panelHtml, panelUri } from '../src/mcp/panel.mjs';
import { PLUGIN_ID } from '../src/shared/constants.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(join(root, rel), 'utf8');
const HAN = /[一-鿿]/;
const TOOL_IDS = ['subagent_list', 'subagent_run', 'subagent_wait', 'subagent_fork', 'subagent_read', 'subagent_abort'];

test('plugin.json shows Tensa while keeping the internal plugin ID and logo path', () => {
  const manifest = JSON.parse(read('plugin.json'));
  assert.equal(manifest.name, 'tensa');
  assert.equal(manifest.displayName, 'Tensa');
  assert.equal(manifest.logo, 'assets/logo.svg');
  assert.match(manifest.description, /Tensa/);
  assert.doesNotMatch(`${manifest.displayName} ${manifest.description}`, /\bagy\b|agy-subagents|Agy Subagents/i);
  assert.ok(manifest.description.length <= 120, 'description stays concise');
});

test('in-app mark is frameless, follows the three backend colours and the favicon uses assets/logo.svg', () => {
  const svg=read('assets/logo.svg');
  assert.doesNotMatch(svg,/<rect|<image|<style|href=|url\(|@import|@media/i);
  const dots=[...svg.matchAll(/<circle [^>]*fill="(#[a-f0-9]{6})"/gi)].map(m=>m[1]);
  assert.deepEqual(dots,['#d97757','#2563eb','#10a37f']);
  for(const color of dots)assert.ok(read('src/ui/web/styles.css').includes(color));
  assert.ok(read('dist/ui/index.html').includes('type="image/svg+xml" href="data:image/svg+xml;base64,'+readFileSync(join(root,'assets/logo.svg')).toString('base64')+'"'));
  assert.doesNotMatch(read('dist/ui/panel.html'),/rel="icon"[^>]*data:image/);
});

test('the panel starts in the chosen language', () => {
  assert.match(panelHtml('en'), /^<!doctype html>\n<html data-language="en">/i);
  assert.match(panelHtml(''), /^<!doctype html>\n<html>/i);
});

test('MCP metadata: Chinese titles, unchanged server name, tool IDs and resource URIs', async t => {
  // The titles follow the setting, and without one the language of the Mac.
  const data = mkdtempSync(join(tmpdir(), 'tensa-titles-')), before = process.env.TENSA_DATA_DIR;
  mkdirSync(join(data, 'state'));
  writeFileSync(join(data, 'state/settings.json'), JSON.stringify({ global: { uiLanguage: 'zh-CN' } }));
  process.env.TENSA_DATA_DIR = data;
  t.after(() => { if (before === undefined) delete process.env.TENSA_DATA_DIR; else process.env.TENSA_DATA_DIR = before; rmSync(data, { recursive: true, force: true }); });
  const server = createMcpProxyServer({ call: async () => ({}), sendCancelWait() {}, close() {} });
  const client = new Client({ name: 'brand-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const info = client.getServerVersion();
    assert.equal(info.name, PLUGIN_ID);
    assert.equal(info.name, 'tensa');
    assert.equal(info.title, 'Tensa');
    assert.equal(PRODUCT_TITLE, 'Tensa');

    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), [...TOOL_IDS].sort());
    for (const tool of tools) {
      assert.equal(tool.title, TOOL_TITLES[tool.name]);
      if (tool.name !== 'subagent_list') assert.match(tool.title, HAN, `${tool.name} title is Chinese`);
      assert.deepEqual(tool.icons.map(icon => icon.src), ['data:image/png;base64,' + readFileSync(join(root, 'assets/logo.png')).toString('base64')]);
      assert.doesNotMatch(tool.title, /agy|subagent/i, `${tool.name} title has no internal name`);
      assert.ok(tool.title.length <= 20, `${tool.name} title is short`);
    }
    const list = tools.find(t => t.name === 'subagent_list');
    assert.equal(list.title, 'Tensa', 'hosts name the panel after it');
    assert.deepEqual(list._meta['openai/ui'].entrypoints, [{ type: 'thread' }], 'a person can open the panel in any Codex conversation');
    assert.match(list._meta.ui.resourceUri, /^ui:\/\/tensa\/[0-9a-f]{12}\/workbench\.html$/, 'names the content, so a host cannot show an old panel');
    for (const uri of [list._meta.ui.resourceUri, 'ui://tensa/000000000000/workbench.html', panelUri]) {
      const { contents: [page] } = await client.readResource({ uri });
      assert.equal(page._meta['openai/ui'].preferredDisplayMode, 'inline', 'Codex does not open the side panel on every list call');
      assert.equal(page.uri, uri);
      assert.equal(page.mimeType, 'text/html;profile=mcp-app');
      assert.equal(page.text.replace(/<html data-language="[\w-]+">/, '<html>'), read('dist/ui/panel.html'));
    }

    const opened = await client.callTool({ name: 'subagent_list', arguments: { panel: true } });
    const answer = JSON.parse(opened.content[0].text);
    assert.deepEqual(Object.keys(answer), ['opened', 'language'], 'opening the panel leaves no list in the conversation');
    assert.ok(['zh-CN', 'en'].includes(answer.language));

    const { resources } = await client.listResources();
    const workbench = resources.find(r => r.uri === panelUri);
    assert.equal(panelUri, 'ui://tensa/workbench.html');
    assert.equal(workbench.name, 'Tensa workbench');
    assert.equal(workbench.title, 'Tensa');
    const { resourceTemplates } = await client.listResourceTemplates();
    const view = resourceTemplates.find(r => r.uriTemplate === 'agy-view://local/{query}');
    assert.ok(view, 'host-scoped view template URI unchanged');
    assert.match(view.title, HAN);
  } finally {
    await client.close();
    await server.close();
  }
});

test('web panel app keeps its protocol name and adds a Chinese display title', () => {
  const src = read('src/ui/web/panel.mjs');
  assert.match(src, /new App\(\{name:'tensa',title:'Tensa',version:PLUGIN_VERSION\}/);
});

test('install-facing registration names stay unchanged', () => {
  assert.ok(JSON.parse(read('mcp_config.json')).mcpServers.core, 'MCP config key core unchanged');
  assert.ok(JSON.parse(read('hooks.json'))['tensa/ownership-wakeup'], 'hook registration unchanged');
  assert.equal(JSON.parse(read('package.json')).name, 'tensa');
});
