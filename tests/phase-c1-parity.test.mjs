import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { SUPPORTED_UI_RPC_METHODS } from '../src/core/ui-router.mjs';
import { panelReads, panelWrites } from '../src/shared/panel-contract.mjs';
import { createPanelCall } from '../src/ui/web/panel-api.mjs';
import { methods, controls, reasons } from '../src/ui/shared/panel-parity.mjs';

test('every router method has a disposition, and supported methods agree with the negotiated adapter', async()=>{
  assert.deepEqual(Object.keys(methods).sort(),[...SUPPORTED_UI_RPC_METHODS].sort());
  const call=createPanelCall({getHostCapabilities:()=>({serverTools:{},serverResources:{}}),getHostContext:()=>({}),
    readServerResource:async()=>({contents:[{text:JSON.stringify({panelAction:true,supportedMethods:[...panelReads,...panelWrites]})}]})});
  const status=await call('status.get');
  const offered=new Set(status.supportedMethods);
  for(const [method,reason] of Object.entries(methods)){
    assert.ok(reason==='yes'||reasons[reason],method);
    if(['settings.get','status.get','clipboard.copy'].includes(method))continue;
    assert.equal(offered.has(method),reason==='yes',method);
  }
  for(const method of [...panelWrites,...panelReads])assert.ok(offered.has(method),method);
});

test('new UI action bindings require an explicit panel decision',()=>{
  const found={};
  for(const dir of ['native/components','native','shared','web']){
    const root=new URL('../src/ui/'+dir+'/',import.meta.url);
    for(const file of readdirSync(root).filter(name=>name.endsWith('.mjs')&&name!=='panel-parity.mjs')){
      if(dir==='native'&&!['bindings.mjs','shared.mjs'].includes(file))continue;
      const source=readFileSync(new URL(file,root),'utf8');
      const entries=[...source.matchAll(/(?<!\.)\b(on[A-Z]\w*)['"]?\s*:|\baction\(['"]([\w-]+)['"]|(?<=[{,])\s*(?:async\s+)?(on[A-Z]\w*)(?=\s*(?:[,}]|\([^)]*\)\s*\{))|addEventListener\(['"]keydown['"],\s*(\w+)/g)];
      if(!entries.length)continue;
      const key=dir+'/'+file.slice(0,-4);
      found[key]=entries.map(m=>{
        if(m[2]||m[4])return m[2]||m[4];
        if(m[3])return m[3];
        const body=source.slice(m.index+m[0].length).replace(/^\s*(?:async\s+)?(?:\([^)]*\)|\w+)\s*=>\s*\{?\s*(?:void\s+)?/,'');
        // Prefer the button's own test ID. For shared buttons record the callback or action argument.
        const prefix=source.slice(0,m.index);
        const props=prefix.slice(prefix.lastIndexOf('h('));
        const id=/^on(?:Change|Click|KeyDown|Submit|CheckedChange)$/.test(m[1]) && props.match(/'data-testid':\s*['`"]agysub-([\w-]+)/)?.[1];
        const handler=body.trim().match(/^[\w.]+/)?.[0]||'inline';
        const target=handler==='resumeAfterQuota'?body.match(/^resumeAfterQuota\('([\w-]+)'/)?.[1]:'';
        return m[1].slice(2)+'.'+(id||handler)+(target?'.'+target:'');
      });
    }
  }
  const registered={};
  for(const [file,entries] of Object.entries(controls)){
    registered[file]=entries.trim().split(/\s+/).map(item=>{
      const [key,reason='yes']=item.split('/');
      assert.ok(reason==='yes'||reasons[reason],file+' '+item);
      return key;
    });
  }
  assert.deepEqual(found,registered);
});

test('narrow panel wraps the home controls, settings header and usage filters', async () => {
  const { NATIVE_STYLES } = await import('../src/ui/native/styles.mjs');
  const web = readFileSync(new URL('../src/ui/web/styles.css', import.meta.url), 'utf8');
  for (const name of ['home-bar', 'settings-head', 'usage-ranges']) {
    assert.match(NATIVE_STYLES, new RegExp('\\.asub-' + name + '\\{[^}]*flex-wrap:wrap'), name);
  }
  assert.match(NATIVE_STYLES, /\.asub-table-scroll\{[^}]*overflow-x:auto/);
  assert.match(web, /\.bar\[data-embedded=true\] \.connection[^{}]*\{[^}]*text-overflow:ellipsis/);
});

test('embedded sidebar archive footer controls are explicitly registered as exceptions', () => {
  const entries = controls['native/components/workspace-sidebar'].trim().split(/\s+/);
  for (const name of ['Click.const', 'Click.ws-clear']) {
    const match = entries.find(item => item === name || item.startsWith(name + '/'));
    assert.ok(match, `${name} must be registered in workspace-sidebar`);
    const [, reason] = match.split('/');
    assert.ok(reason && reasons[reason], `${name} must record a valid exception suffix, got: ${match}`);
  }
});
