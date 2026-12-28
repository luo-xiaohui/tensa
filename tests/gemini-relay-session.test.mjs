import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,mkdirSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {getDataPaths} from '../src/shared/constants.mjs';
import {createGeminiDesktopBackend} from '../src/backends/gemini-desktop/index.mjs';
import {sha256Hex} from '../src/backends/gemini-desktop/native-attach.mjs';

for (const mode of ['album','generated','busy','unconfirmed','disabled','occupied','workspace','lost','missing']) {
  test('Gemini relay lifecycle: '+mode,async t=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),'gem-relay-')));
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    const cwd=join(root,'project'), folder=join(mode==='workspace'?cwd:root,'slot');
    mkdirSync(cwd); mkdirSync(folder,{mode:0o700}); mkdirSync(join(cwd,'shots'));
    const png=Buffer.from('89504e470d0a1a0a00000000','hex');
    for(let i=0;i<9;i++)writeFileSync(join(cwd,'shots',i+'.png'),Buffer.concat([png,Buffer.from([i])]));
    if(mode==='occupied')writeFileSync(join(folder,'note'),'keep');
    const paths=getDataPaths(join(root,'data'));
    const fallback=['occupied','disabled','workspace'].includes(mode);
    let out,detach=0,send=0,attempts=0;
    const previous=new Set();
    const brief=()=>readFileSync(join(out,'..','TASK.md'),'utf8');
    function deliver(data){
      const nonce=brief().match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
      writeFileSync(join(out,'DONE.json'),JSON.stringify({task_id:'gd',turn:1,handoff_nonce:nonce,...data}));
    }
    function verify(args,count){
      send++;
      if(fallback || !count) {
        assert.ok(!args.visionFolder);
        assert.equal(args.images.length,count);
        return;
      }
      assert.equal(args.visionFolder,folder);
      assert.equal(args.requireVisionFolder,true);
      assert.deepEqual(args.images,[]);
      const files=readdirSync(folder);
      assert.equal(files.length,count);
      assert.ok(!brief().includes(folder));
      assert.ok(!brief().includes('## Attached Images'));
      for(const file of files){
        assert.ok(brief().includes(file));
        assert.ok(!previous.has(file));
        previous.add(file);
      }
    }
    const backend=createGeminiDesktopBackend({paths,thinkingReader:null,isScreenLocked:async()=>false,notify(){},
      submissionVerify:{liveVerifyMs:25,totalVerifyMs:80,axProbeTimeoutMs:30},
      driver:{
        async dispatchNewTask(args){
          if(mode==='missing'){
            if(++attempts===1){
              assert.ok(args.requireVisionFolder);
              throw Object.assign(new Error('no chip'),{
                code:'relay-not-connected',
                folderState:'absent',
                menuClosed:true,
                contextStable:true,
                folderSelectionAttempted:false,
                pasteAttempted:false,
                submitted:false,
                submissionUnconfirmed:false
              });
            }
            assert.equal(args.images.length,1);
            assert.ok(!args.visionFolder);
            assert.ok(brief().includes('## Attached Images'));
            assert.deepEqual(readdirSync(folder),[]);
            send++;
          } else verify(args,mode==='album'?8:mode==='generated'?0:1);
          if(mode==='lost')throw Object.assign(new Error('lost'),{submissionUnconfirmed:true});
          return {ok:true,submitted:true,started:true,convId:'target',visionConnected:!!args.visionFolder};
        },
        async replyToConversation(args){
          assert.equal(args.convId,'target');
          assert.equal(args.priorFolder,mode==='album'?folder:'');
          verify(args,1);
          writeFileSync(join(out,'RESULT.md'),'checked');
          deliver({status:'completed'});
          return {ok:true,submitted:true,visionConnected:true};
        },
        async detachVisionFolder(args){
          assert.equal(args.convId,'target');
          assert.equal(args.folder,folder);
          detach++;
          if(mode==='busy' && detach===1)return {ok:false,code:'conversation-busy'};
          return {ok:mode!=='unconfirmed'};
        }
      },
      adminClient:{paths:{eventsJsonl:join(root,'log')},async issueRun({outboxDir}){out=outboxDir;return {run_token:'abc',run_secret:'def'}},
        async revokeRun(){return {state:'drained',still_alive:[],in_flight_calls:0}}},
      watchOutbox(dir){
        out=dir;
        const watcher=new EventEmitter();watcher.close=()=>{};
        if(mode==='generated'){
          writeFileSync(join(cwd,'new.png'),png);
          backend.registerScreenshot('run','new.png',sha256Hex(png));
          deliver({status:'input_required',requested_images:['new.png']});
        } else if(mode!=='lost'){
          writeFileSync(join(out,'RESULT.md'),mode==='album'?'partial':'checked');
          deliver({status:'completed'});
        }
        return watcher;
      }
    });
    const r=await backend.execute({sessionId:'gd',runId:'run',turn:1,prompt:'看图',permission:'read-only',
      settings:{platforms:{'gemini-desktop':{folderAccess:'workspace',tempImageView:false,relayFolders:[folder],visionAutoConnect:mode!=='disabled'}}},
      model:'neon',effectiveCwd:cwd,images:mode==='album'?['shots/']:mode==='generated'?[]:['shots/0.png'],
      registerAbortHandler(){},async onBackendSessionId(){},async onUsage(){},onEvent(){},onStatusLine(){}});
    if(mode==='lost')assert.equal(r.errorCode,'submission-unknown');
    else assert.equal(r.finalText,'checked');
    assert.equal(send,['album','generated'].includes(mode)?2:1);
    assert.deepEqual(readdirSync(folder),mode==='occupied'?['note']:[]);
    assert.equal(detach,fallback||mode==='missing'||mode==='lost'?0:mode==='busy'?2:1);
    if(!fallback) assert.equal(readdirSync(join(paths.geminiDir,'.relay-locks','gemini-relay-locks')).length,
      ['lost','unconfirmed'].includes(mode)?1:0);
  });
}

test('a damaged slot is retired once and never consumes later batches',async t=>{
  const {relaySession}=await import('../src/backends/gemini-desktop/relay-session.mjs');
  const {snapshotImagesForUpload}=await import('../src/backends/gemini-desktop/native-attach.mjs');
  const root=realpathSync(mkdtempSync(join(tmpdir(),'gem-close-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const cwd=join(root,'project'),folder=join(root,'slot');
  mkdirSync(cwd);mkdirSync(folder,{mode:0o700});
  const absPath=join(cwd,'file.png');
  writeFileSync(absPath,Buffer.from('89504e470d0a1a0a00000000','hex'));
  const images=snapshotImagesForUpload([{absPath,relPath:'file.png'}],join(root,'stage'));
  let attempts=0;
  const session=relaySession({allowRelay:true,accessMode:'workspace',permission:'read-only',cwd,stateDir:join(root,'state'),runId:'one',
    settings:{folderAccess:'workspace',tempImageView:false,relayFolders:[folder]},notify(){},
    driver:{async detachVisionFolder(){attempts++;return {ok:true}}}});
  session.prepare(images);
  assert.equal(session.options(images).requireVisionFolder,true);
  await session.send(async()=>({ok:true,submitted:true,visionConnected:true}),session.options(images));
  writeFileSync(join(folder,'foreign'),'mine');
  assert.throws(()=>session.prepare(images));
  assert.equal(session.options(images).images,images);
  const [a,b]=await Promise.all([session.close('conversation'),session.close('conversation')]);
  assert.equal(a.quarantined,true);
  assert.deepEqual(a,b);
  assert.equal(attempts,1);
  assert.equal(session.options(images).images,images);
  assert.deepEqual(readdirSync(folder),['foreign']);
});
