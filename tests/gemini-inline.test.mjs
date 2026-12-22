import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { validateDone, buildTaskBrief } from '../src/backends/gemini-desktop/index.mjs';
import { createWriteProof } from '../src/backends/gemini-desktop/write-proof.mjs';

function outbox(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'inline-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = join(dir, 'RESULT.md');
  const done = join(dir, 'DONE.json');
  const send = fields => writeFileSync(done, JSON.stringify({
    task_id:'gd', turn:2, handoff_nonce:'active', status:'completed', ...fields
  }));
  const check = opts => validateDone(done, result, { taskId:'gd', turn:2, nonce:'active', inlineOutbox:dir, ...opts });
  return { result, done, send, check, dir };
}

test('single receipt generates a private Markdown copy exactly once', t => {
  const {result,send,check} = outbox(t);
  const answer = '## 结论\n\n蓝色「A」和 🟢';
  send({result_markdown:answer,summary:'short'});
  assert.equal(check().resultText,answer);
  assert.equal(readFileSync(result,'utf8'),answer);
  const st = statSync(result);
  assert.equal(st.mode & 0o777,0o600);
  assert.equal(check().inline,true);
  assert.equal(statSync(result).ino,st.ino);
  send({result_markdown:'different'});
  assert.equal(check().conflict,true);
  assert.equal(check().invalid,true);
  assert.equal(readFileSync(result,'utf8'),answer);
});

test('old nonce, wrong turn/session, cancelled or disabled delivery cannot publish', t => {
  const {result,send,check} = outbox(t);
  for (const bad of [{task_id:'else'},{turn:3},{handoff_nonce:'old'},{status:'input_required'},
                     {result_markdown:42},{result_markdown:' \u200b'},{result_markdown:'a'.repeat(1048577)}]) {
    send({result_markdown:'test',...bad});
    assert.equal(check().invalid,true);
  }
  send({result_markdown:'test'});
  for (const inlineOutbox of [null,'/unrelated']) assert.equal(check({inlineOutbox}).invalid,true);
  assert.equal(existsSync(result),false);
});

test('inline result cannot follow a link or overwrite existing files', t => {
  const {result,send,check,dir} = outbox(t);
  const dest = join(dir,'keep');
  writeFileSync(dest,'keep');
  symlinkSync(dest,result);
  send({result_markdown:'other'});
  assert.equal(check().invalid,true);
  assert.equal(readFileSync(dest,'utf8'),'keep');
});

test('fallback retains traditional dual files and image requests', t => {
  const {result,send,check} = outbox(t);
  send({status:'input_required',result_markdown:'',requested_images:['a.png']});
  assert.deepEqual(check().requestedImages,['a.png']);
  send({summary:'not the answer'});
  assert.equal(check().invalid,true);
  writeFileSync(result,'legacy');
  assert.equal(check({inlineOutbox:null}).resultText,'legacy');
});

test('remote inline proof requires a signed DONE observation, never just the derived file', () => {
  const proof = createWriteProof('/test','/test/outbox');
  const observed = name => proof.observe({tool:'fs_write',phase:'end',status:'ok',target_hint:'outbox/'+name});
  observed('RESULT.md');
  assert.deepEqual(proof.summary({inline:true}).missing,['DONE.json']);
  observed('DONE.json');
  assert.deepEqual(proof.summary({inline:true}),{complete:true,verifiedCount:1,missing:[]});
});

test('task offers exactly one file protocol depending on the structured delivery switch', () => {
  const brief = structuredDelivery => buildTaskBrief({taskId:'gd',runId:'r',turn:2,cwd:'/x',permission:'read-only',
    prompt:'task',nonce:'n',promptNonce:'p',outboxDir:'/o',resultPath:'/o/RESULT.md',donePath:'/o/DONE.json',structuredDelivery});
  assert.match(brief(true),/result_markdown/);
  assert.doesNotMatch(brief(true),/先将完整 Markdown/);
  assert.match(brief(false),/先将完整 Markdown/);
  assert.doesNotMatch(brief(false),/result_markdown/);
});
