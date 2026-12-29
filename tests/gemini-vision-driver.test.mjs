import test from 'node:test';
import assert from 'node:assert/strict';
import {detachLease, folderControls, verifyFolderBinding} from '../src/backends/gemini-desktop/vision-ui.mjs';
import {createNativeDriver} from '../src/backends/gemini-desktop/native-driver.mjs';
import {DesktopRuntime} from '../src/backends/gemini-desktop/desktop-runtime.mjs';

test('concurrent leases never authorize a namesake from another parent or conversation',async()=>{
  await Promise.all(['/one/relay','/two/relay'].map((folder,i)=>detachLease.run({folder,convId:'c'+i},async()=>{
    await Promise.resolve();
    const proof={folder,convId:'c'+i};
    assert.equal(verifyFolderBinding(proof),true);
    assert.equal(verifyFolderBinding({...proof,convId:'foreign'}),false);
    assert.equal(verifyFolderBinding({...proof,folder:'/other/relay'}),false);
    assert.equal(verifyFolderBinding({...proof,priorFolder:'/other/relay'}),false);
  })));
  assert.equal(verifyFolderBinding({folder:'/one/relay',convId:'c0'}),false);
});

test('remove controls require a single enabled folder and never a sidebar row',()=>{
  const row='[1] AXButton (Remove) [help=Remove this selection]';
  const chip='[2] AXButton (relay)';
  assert.equal(folderControls([row,chip].join('\n')).chip,'relay');
  assert.equal(folderControls([row,chip,row].join('\n')).chip,'');
  assert.equal(folderControls(row+' [id=sidebar.x]').count,0);
  assert.equal(folderControls(row+' [disabled]').hasDisabledRemove,true);
});

test('native detach verifies the complete binding before touching a window',async()=>{
  const runtime = new DesktopRuntime();
  runtime.cachedWindow={pid:1,windowId:2};
  const calls=[];
  const driver=createNativeDriver(runtime,{runHelper:async (cmd,args)=>{
    calls.push([cmd,args.convId]);
    return {ok:true,detached:true};
  }});
  for(const priorFolder of ['', '/wrong/relay']) {
    const result=await driver.detachVisionFolder({convId:'c1',folder:'/right/relay',priorFolder});
    assert.equal(result.code,'folder-mismatch');
    assert.equal(result.detached,false);
  }
  assert.deepEqual(calls,[]);
  const result=await driver.detachVisionFolder({convId:'c1',folder:'/right/relay',priorFolder:'/right/relay'});
  assert.equal(result.ok,true);
  assert.deepEqual(calls,[['detach-folder','c1']]);
});
