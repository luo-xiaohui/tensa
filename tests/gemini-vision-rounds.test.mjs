import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDataPaths } from '../src/shared/constants.mjs';
import {createGeminiDesktopBackend} from '../src/backends/gemini-desktop/index.mjs';
import {sha256Hex} from '../src/backends/gemini-desktop/native-attach.mjs';

for (const mode of ['bound-album','rotation-failed-album','generated','unverified','album','partial-album','unknown','disabled','stale','paste-failed','paste-empty','lost-ack','busy-unknown','busy-submitted']) {
  test('Gemini image continuation: '+mode,async t=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),'rounds-')));
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    const png=Buffer.from('89504e470d0a1a0a00000000','hex');
    mkdirSync(join(root,'shots'));
    for(let i=0;i<10;i++) writeFileSync(join(root,'shots',i+'.png'),Buffer.concat([png,Buffer.from([i])]));
    let out, last, sends=0;
    const counts=[], copies=[];
    function record(images,text) {
      counts.push(images.length);
      const brief=readFileSync(text.match(/\S+TASK\.md/)[0],'utf8');
      copies.push(brief.split('\n').filter(line=>line.startsWith('["') && line.includes('/private/tmp/tensa-view-')).length);
    }
    function deliver(data) {
      if (bound) {
        const brief=readFileSync(join(out,'..','TASK.md'),'utf8');
        canonicalBriefs.push(brief.includes('path='+join(realpathSync(out),'DONE.json')));
      }
      const nonce=readFileSync(join(out,'..','TASK.md'),'utf8').match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
      assert.notEqual(nonce,last);
      last=nonce;
      writeFileSync(join(out,'DONE.json'),JSON.stringify({task_id:'gd',turn:1,handoff_nonce:nonce,...data}));
    }
    const bound=mode==='bound-album'||mode==='rotation-failed-album';
    const registrations=[];
    const canonicalBriefs=[];
    const alias=join(root,'alias');
    if(bound) symlinkSync(root,alias,'dir');
    const backend=createGeminiDesktopBackend({
      paths:getDataPaths(bound ? alias : root), thinkingReader:null, isScreenLocked:async()=>false,notify(){},
      submissionVerify:{liveVerifyMs:25,totalVerifyMs:80,axProbeTimeoutMs:30},
      driver:{
        async dispatchNewTask({images,text}){
          sends++;
          record(images,text);
          if(mode==='unknown') throw Object.assign(new Error('lost'),{submissionUnconfirmed:true});
          return {ok:true,submitted:true,convId:'target',started:true};
        },
        async replyToConversation({convId,images,text}){
          sends++;
          assert.equal(convId,'target');
          if(mode==='partial-album'||bound) {
            const prior=JSON.parse(readFileSync(join(out,'..','DONE-1.json'),'utf8'));
            assert.equal(prior.result_markdown,'first eight');
            assert.throws(()=>readFileSync(join(out,'RESULT.md')),{code:'ENOENT'});
          }
          record(images,text);
          if(mode==='paste-failed'||mode==='paste-empty')
            throw Object.assign(new Error('paste failed'),{code:'attachment-not-detected'});
          if(mode.startsWith('busy-')) return {ok:false, code:'conversation-busy',
            submitted: mode==='busy-submitted', submissionUnconfirmed:mode==='busy-unknown'};
          if(mode==='lost-ack') throw Object.assign(new Error('lost'),{submissionUnconfirmed:true});
          writeFileSync(join(out,'RESULT.md'),'verified');
          deliver({status:'completed'});
          return {ok:true,submitted:true};
        }
      },
      adminClient:{
        paths:{eventsJsonl:join(root,'log')},
        async issueRun({delivery}){
          registrations.push(delivery);
          return {run_token:'abc',run_secret:'def',receipt_bound:bound};
        },
        async renewRun(id,ttl,delivery){
          registrations.push(delivery);
          if(mode==='rotation-failed-album') throw Error('unavailable');
        },
        async revokeRun(){return {state:'drained',still_alive:[],in_flight_calls:0}}
      },
      watchOutbox(dir) {
        out=dir;
        const watcher=new EventEmitter();
        watcher.close=()=>{};
        if(mode==='unknown') return watcher;
        if(mode==='partial-album'||bound) {
          deliver({status:'input_required',requested_images:['shots/8.png','shots/9.png'],result_markdown:'first eight'});
        } else if(mode==='album') { writeFileSync(join(out,'RESULT.md'),'partial'); deliver({status:'completed'}); }
        else {
          const p=join(root,'new.png');
          writeFileSync(p,png);
          if(mode==='paste-failed') writeFileSync(join(out,'RESULT.md'),'work retained');
          if(['generated','stale','paste-failed','paste-empty','lost-ack','busy-unknown','busy-submitted'].includes(mode)) backend.registerScreenshot('run','new.png',sha256Hex(png));
          if(mode==='stale') writeFileSync(p,Buffer.concat([png,png]));
          deliver({status:'input_required',requested_images:['new.png']});
        }
        return watcher;
      }
    });
    const result=await backend.execute({sessionId:'gd',runId:'run',turn:1,prompt:'看图',permission:'read-only',
      settings:{platforms:{'gemini-desktop':{folderAccess:'workspace',tempImageView:!mode.startsWith('paste-'),autoImages:mode!=='disabled'}}},
      model:'neon',effectiveCwd:root,images:mode.endsWith('album')?['shots/']:[],
      registerAbortHandler(){},async onBackendSessionId(){},async onUsage(){},onEvent(){},onStatusLine(){}});
    if(bound) {
      assert.equal(registrations.length,2);
      assert.ok(canonicalBriefs.length && canonicalBriefs.every(Boolean), 'brief must use registered canonical delivery path');
      assert.notEqual(registrations[0].handoff_nonce,registrations[1].handoff_nonce);
      assert.equal(registrations[1].task_id,'gd');
      assert.equal(registrations[1].turn,1);
      assert.equal(registrations.at(-1).handoff_nonce===last,mode==='bound-album');
    }
    if(mode==='rotation-failed-album'){
      assert.equal(result.status,'input_required');
      assert.equal(result.errorCode,'delivery-rotation-failed');
      assert.equal(sends,1);
      assert.match(result.finalText,/first eight/);
      assert.equal(JSON.parse(readFileSync(join(out,'DONE.json'),'utf8')).handoff_nonce,last);
    } else if(['generated','album','partial-album','bound-album'].includes(mode)) {
      assert.equal(result.finalText,'verified');
      assert.deepEqual(counts,[0,0]);
      assert.deepEqual(copies,mode.endsWith('album')?[8,2]:[0,1]);
    } else if(mode.startsWith('paste-')) {
      assert.equal(result.status,'input_required');
      assert.equal(result.errorCode,'attachment-not-detected');
      assert.deepEqual(counts,[0,1]);
      assert.deepEqual(copies,[0,0]);
      assert.match(result.finalText,/"requested_images":\["new.png"\]/);
      if(mode==='paste-failed') assert.match(result.finalText,/work retained/);
      assert.equal(sends,2);
    } else if(mode==='lost-ack'||mode.startsWith('busy-')) {
      assert.equal(sends,2);
      assert.equal(result.errorCode,'submission-unknown');
      assert.doesNotMatch(result.finalText,/requested_images/);
    } else if(mode==='unknown') {
      assert.equal(result.status,'failed');
      assert.equal(result.errorCode,'submission-unknown');
      assert.equal(sends,1);
    } else {
      assert.equal(result.status,'input_required');
      assert.equal(sends,1);
    }
    assert.throws(()=>backend.registerScreenshot('run','new.png',sha256Hex(png)));
  });
}
