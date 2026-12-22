import test from 'node:test';
import assert from 'node:assert/strict';
import {CuaGeminiDriver} from '../src/backends/gemini-desktop/cua-driver.mjs';
import {findVisionItem, visionConfig} from '../src/backends/gemini-desktop/vision-ui.mjs';

const folder='/project/shots';
const menu={role:'AXMenu',element_index:30};
const item={role:'AXMenuItem',title:'shots',value:folder,element_index:32,element_token:'s1:32',parent_index:30,actions:['AXPress']};
test('only an unambiguous folder menu entry with the exact absolute path and current token is eligible',()=>{
  const find=(...items)=>findVisionItem({snapshot_id:'s1',elements:[menu,...items]},visionConfig({visionFolder:folder}));
  assert.equal(find({...item,value:'/other/shots'},item),'s1:32');
  for (const bad of [{value:'/other/shots'},{value:folder+'/nested'},{parent_index:0},{role:'AXButton'},{enabled:false},{element_token:'s0:32'},{title:'Add new folder…'}]) assert.equal(find({...item,...bad}),null);
  assert.equal(find(item,item),null);
});

function harness({tag='x',draft='', missing=false, wrong=false, drift=false, approval=false, deepChip=false, previous=false}={}){
  const driver=new CuaGeminiDriver({checkPreflight:async()=>({ok:true})});
  const clicks=[];
  let selected=previous?'shots':'', text=draft, open=false, sent=false, t=0;
  const clock={now:()=>t+=10};
  const cua={sleep:async ms=>{t+=ms;}};
  const app={
    async getState(opts={}){
      const tree_markdown=['- [0] AXWindow "Gemini — '+(previous?'Test':'New chat')+'"',
        '- [1] AXTextArea ('+(previous?'What’s next?':'Assign a task')+')',
        previous?'- [11] AXHeading ([GD:'+tag+'] QA /trial/turn-1-b01/TASK.md，test)':'',
        selected?'- [2] AXButton (Remove) [help="Remove this selection"]\n- [3] AXButton ('+selected+')':'- [4] AXButton (Folders)',
        open?'- [7] AXMenuItem "Add new folder…"':'',
        approval&&clicks.includes('s1:32')?'- [8] AXButton (Allow)':'',
        deepChip && opts.max_elements === 1500 ? '  - [40] AXButton (Remove image) [id=attachment_chip_1]' : '',
        text?'- [5] AXButton (Send) [id=send_button]':'',
        sent?'- [6] AXButton (Stop) [id=stop_button]\n- [9] AXButton ([GD:x] new) [id=sidebar.conversation.c_new]':''
      ].join('\n');
      return {tree_markdown,snapshot_id:'s1',elements:[{role:'AXTextArea',element_index:1,value:text},...(open&&!missing?[menu,item]:[])]};
    },
    async pressKey(key){assert.equal(key,'escape');open=false;},
    async click(i){
      clicks.push(i);
      if(i===4)open=true;
      else if(i===2)selected='';
      else if(i==='s1:32'){open=false;selected=approval?'':wrong?'other':'shots';}
      else if(i===5)sent=true;
      else throw Error('unexpected click '+i);
    },
    async setValue(i,v){assert.equal(i,1);text=v;if(drift)selected='other';}
  };
  const Async=Object.getPrototypeOf(async()=>{}).constructor;
  driver._execScriptUnlocked=async(js,opts)=>{
    opts.onWindowUsed?.({pid:1,windowId:2});
    return new Async('app','cua','__gdJustLaunched','Date',js)(app,cua,false,clock);
  };
  driver._runOnConversationUnlocked=async opts=>{
    const win={pid:1,windowId:2};
    const r=await driver._execScriptUnlocked(opts.buildScript({skipFocus:true,expectedTitle:'Test'}),{});
    return opts.postResult ? opts.postResult(r,win) : r;
  };
  return {clicks,
    detach:()=>driver.detachVisionFolder({convId:'c_old',taskRoot:'/trial',shortTag:'x',folder,priorFolder:folder}),
    strict:()=>previous?
      driver.replyToConversation({convId:'c_old',taskRoot:'/trial',shortTag:'x',text:'prompt',visionFolder:folder,priorFolder:folder,requireVisionFolder:true}):
      driver.dispatchNewTask({text:'prompt',visionFolder:folder,requireVisionFolder:true,shortTag:'x'}),
    text:()=>text, send:(visionFolder=folder)=>previous?
    driver.replyToConversation({convId:'c_old',text:'prompt',visionFolder,priorFolder:folder}):
    driver.dispatchNewTask({text:'prompt',visionFolder,shortTag:'x'})};
}
test('connect once, verify chip again at send, distinguish a missing entry',async()=>{
  const h=harness();
  assert.ok((await h.send()).visionConnected);
  assert.deepEqual(h.clicks,[4,'s1:32',5]);assert.match(h.text(),/图片目录已连接/);
  const m=harness({missing:true});
  assert.equal((await m.send()).submitted,true);
  assert.deepEqual(m.clicks,[4,5]);assert.equal(m.text(),'prompt');
});
test('draft, wrong chip, approval and last-second drift block Send without granting anything',async()=>{
  for(const opts of [{draft:'my draft'},{wrong:true},{approval:true},{drift:true}]){
    const h=harness(opts);
    await assert.rejects(h.send());
    assert.ok(!h.clicks.some(i=>[5,7,8].includes(i)));
    if(opts.draft) assert.equal(h.text(),opts.draft);
  }
});
test('follow-up detaches previous folder and rechecks path, plain turn removes it',async()=>{
  const v=harness({previous:true});
  assert.ok((await v.send()).visionConnected);
  assert.deepEqual(v.clicks,[2,4,'s1:32',5]);
  const p=harness({previous:true});
  assert.ok((await p.send('')).submitted);
  assert.deepEqual(p.clicks,[2,5]);assert.equal(p.text(),'prompt');
});

test('relay never sends without a verified path, detaches with no additional prompt',async()=>{
  const missing=harness({missing:true});
  await assert.rejects(missing.strict(),{code:'relay-not-connected'});
  assert.deepEqual(missing.clicks,[4]);
  assert.equal(missing.text(),'');
  const reply=harness({previous:true,missing:true});
  assert.equal((await reply.strict()).code,'relay-not-connected');
  assert.equal(reply.text(),'');
  assert.ok((await harness({previous:true}).strict()).visionConnected);
  const h=harness({previous:true});
  assert.ok((await h.detach()).ok);
  assert.deepEqual(h.clicks,[2]);
  for (const opt of [{tag:'y'},{draft:'abc'}]) {
    const changed=harness({previous:true,...opt});
    assert.equal((await changed.detach()).ok,false);
    assert.deepEqual(changed.clicks,[]);
  }
});

test('folder tasks reject a hidden attachment visible only in the full tree', async () => {
  for (const previous of [false, true]) {
    const h = harness({previous, deepChip:true});
    const result = await h.send().catch(error => ({code:error.code}));
    assert.equal(result.code, 'composer-has-attachments');
    assert.equal(h.text(), '');
    assert.ok(!h.clicks.includes(5));
  }
});
