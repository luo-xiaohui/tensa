import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './m1-harness.mjs';
import { attributeChanges } from '../src/core/handoff-attribution.mjs';

const tool = (name,target,extra={},status='ok') => ({type:'tool_call_update',status,payload:{name,target,...extra}});

test('H03 dirty M to M, pending tool, mixed ownership, shell hints', async t => {
  const { cwd, orch, run, finish } = await fixture(t, ctx => {
    for (const path of ['mine','user','uncertain']) writeFileSync(join(ctx.effectiveCwd,path),'changed');
    for (const ev of [tool('Write','mine'),tool('Bash','touch user'),tool('Edit','uncertain',{},'running')])
      ctx.onEvent({...ev,itemId:ev.payload.name});
  });
  const git = (...args) => execFileSync('git',args,{cwd});
  git('init','-qb','main');
  for (const path of ['mine','user']) writeFileSync(join(cwd,path),'base');
  git('add','.');
  git('-c','user.name=test','-c','user.email=test@example.com','commit','-qm','base');
  for (const path of ['mine','user']) writeFileSync(join(cwd,path),'dirty');
  const {runId} = await run();
  await finish({runId});
  const page = await orch.read({runId,section:'handoff'});
  assert.deepEqual(page.changes.confirmedWrites.map(f=>f.path),['mine']);
  assert.deepEqual(page.changes.workspaceChanges.map(f=>f.path),['uncertain','user']);
  assert.ok(page.changes.workspaceChanges.every(f=>f.mixedOwnership));
  assert.deepEqual(page.changes.toolHints.map(h=>h.status),['ok','unknown']);
  assert.equal(page.continuation.canStartWritable,false);
});

test('all write formats, complete Codex arrays and conservative fallbacks', () => {
  const names = ['Write','Edit','MultiEdit','NotebookEdit','write_to_file','write_file','replace_file_content','fs_edit','fs_write'];
  const events = names.map(name=>tool(name,name));
  for (const name of ['file_change','fileChange'])
    events.push(tool(name,name,{output:JSON.stringify([{path:name},{path:name+'2'}])}));
  events.push(tool('Write','error',{isError:true}),tool('Edit','short',{truncated:true}),
    tool('Edit','../outside'),tool('Edit','a'.repeat(120)),tool('Write','conflict'),tool('Edit','conflict',{},'running'));
  const valid = [...names,'file_change','file_change2','fileChange','fileChange2'];
  const changes = [...valid,'error','short','outside','a'.repeat(120),'conflict'].map(path=>({path}));
  const result = attributeChanges({cwd:'/repo',events,changes});
  assert.deepEqual(result.confirmedWrites.map(f=>f.path),valid);
  assert.equal(result.toolHints.length,5);
});

test('H12 exact target, previous conclusions only, redacted UTF-16 pages', async t => {
  const {orch,cwd,run,finish} = await fixture(t,ctx=>({finalText:ctx.prompt+' conclusion'}));
  const first = await run(undefined,{prompt:'goal 😀 '+cwd});
  await finish(first);
  const second = await run(undefined,{sessionId:first.sessionId,prompt:'second'});
  await finish(second);
  await finish(await run(undefined,{sessionId:first.sessionId,prompt:'LATER_ONLY'}));
  const read = (offset,limit) => orch.read({runId:second.runId,section:'handoff',offset,limit});
  const full = await read();
  assert.equal(full.goal.currentInstruction,'second');
  assert.deepEqual(full.completedTurns.map(r=>r.runId),[first.runId]);
  assert.ok(!JSON.stringify(full).includes(cwd));
  assert.doesNotMatch(JSON.stringify(full),/LATER_ONLY/);
  assert.equal(full.continuation.canDerive,false);
  assert.equal((await read(full.text.indexOf('😀'),1)).text,'😀');
  let text = '', offset = 0;
  do {
    const page = await read(offset,13);
    assert.ok(page.text.isWellFormed());
    text += page.text;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(text,full.text);
});
