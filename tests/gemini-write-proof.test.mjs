import test from 'node:test';
import assert from 'node:assert/strict';
import { createWriteProof } from '../src/backends/gemini-desktop/write-proof.mjs';

const CWD = '/workspace/project/run-work';
const OUTBOX = '/workspace/project/outbox';

test('accepts exact absolute and cwd-relative paths for RESULT.md and DONE.json', () => {
  const proof = createWriteProof(CWD, OUTBOX);

  assert.equal(
    proof.observe({
      phase: 'end',
      tool: 'fs_write',
      status: 'ok',
      target_hint: '/workspace/project/outbox/RESULT.md',
    }),
    true
  );

  assert.deepEqual(proof.summary(), {
    complete: false,
    verifiedCount: 1,
    missing: ['DONE.json'],
  });

  assert.equal(
    proof.observe({
      phase: 'end',
      tool: 'fs_write',
      status: 'ok',
      target_hint: '../outbox/DONE.json',
    }),
    true
  );

  assert.deepEqual(proof.summary(), {
    complete: true,
    verifiedCount: 2,
    missing: [],
  });
});

test('reports missing files cleanly with zero path leakage and defensive copy', () => {
  const proof = createWriteProof(CWD, OUTBOX);

  const initial = proof.summary();
  assert.deepEqual(initial, {
    complete: false,
    verifiedCount: 0,
    missing: ['RESULT.md', 'DONE.json'],
  });

  const serialized = JSON.stringify(initial);
  assert.equal(serialized.includes(CWD), false);
  assert.equal(serialized.includes(OUTBOX), false);
  assert.equal(serialized.includes('/'), false);

  initial.missing.push('TAMPERED.txt');
  assert.deepEqual(proof.summary().missing, ['RESULT.md', 'DONE.json']);
});

test('treats duplicate matching events as idempotent', () => {
  const proof = createWriteProof('/workspace/run', '/workspace/run/outbox');

  const resultEvents = [
    { phase: 'end', tool: 'fs_write', status: 'ok', target_hint: 'outbox/RESULT.md' },
    { phase: 'end', tool: 'fs_write', status: 'ok', target_hint: './outbox/RESULT.md' },
    { phase: 'end', tool: 'fs_write', status: 'ok', target_hint: '/workspace/run/outbox/RESULT.md' },
  ];

  for (const ev of resultEvents) {
    assert.equal(proof.observe(ev), true);
  }

  assert.deepEqual(proof.summary(), {
    complete: false,
    verifiedCount: 1,
    missing: ['DONE.json'],
  });

  assert.equal(
    proof.observe({
      phase: 'end',
      tool: 'fs_write',
      status: 'ok',
      target_hint: 'outbox/DONE.json',
    }),
    true
  );
  assert.equal(
    proof.observe({
      phase: 'end',
      tool: 'fs_write',
      status: 'ok',
      target_hint: '/workspace/run/outbox/DONE.json',
    }),
    true
  );

  assert.deepEqual(proof.summary(), {
    complete: true,
    verifiedCount: 2,
    missing: [],
  });
});

test('rejects non-success, wrong phase, wrong tool, and malformed events', () => {
  const proof = createWriteProof(CWD, OUTBOX);
  const validTarget = `${OUTBOX}/RESULT.md`;

  const rejectedEvents = [
    null,
    undefined,
    'not-an-object',
    { phase: 'start', tool: 'fs_write', status: 'ok', target_hint: validTarget },
    { phase: 'job_end', tool: 'fs_write', status: 'ok', target_hint: validTarget },
    { phase: 'end', tool: 'fs_edit', status: 'ok', target_hint: validTarget },
    { phase: 'end', tool: 'fs_read', status: 'ok', target_hint: validTarget },
    { phase: 'end', tool: 'fs_write', status: 'error', target_hint: validTarget },
    { phase: 'end', tool: 'fs_write', status: 'denied', target_hint: validTarget },
    { phase: 'end', tool: 'fs_write', target_hint: validTarget },
    { phase: 'end', tool: 'fs_write', status: 'ok' },
    { phase: 'end', tool: 'fs_write', status: 'ok', target_hint: 123 },
  ];

  for (const ev of rejectedEvents) {
    assert.equal(proof.observe(ev), false);
  }

  assert.deepEqual(proof.summary(), {
    complete: false,
    verifiedCount: 0,
    missing: ['RESULT.md', 'DONE.json'],
  });
});

test('rejects basename guessing, truncated hints, and trailing slashes', () => {
  const proof = createWriteProof(CWD, OUTBOX);

  const rejectedHints = [
    'RESULT.md',
    'DONE.json',
    '../RESULT.md',
    '.../outbox/RESULT.md',
    '/workspace/.../outbox/DONE.json',
    '…/outbox/RESULT.md',
    `${OUTBOX}/RESULT.md...`,
    `${OUTBOX}/DONE.jso`,
    `${OUTBOX}/RESULT.md/`,
    `${OUTBOX}/DONE.json\\`,
    `${OUTBOX}/RESULT.md\0`,
    ` ${OUTBOX}/RESULT.md `,
    '',
    '   ',
  ];

  for (const target_hint of rejectedHints) {
    assert.equal(
      proof.observe({
        phase: 'end',
        tool: 'fs_write',
        status: 'ok',
        target_hint,
      }),
      false
    );
  }

  assert.deepEqual(proof.summary(), {
    complete: false,
    verifiedCount: 0,
    missing: ['RESULT.md', 'DONE.json'],
  });
});

test('rejects out-of-bounds targets and non-delivery files inside outbox', () => {
  const proof = createWriteProof(CWD, OUTBOX);

  const rejectedHints = [
    `${CWD}/RESULT.md`,
    `${CWD}/DONE.json`,
    '/workspace/other-outbox/RESULT.md',
    '/etc/passwd',
    '../../etc/hosts',
    `${OUTBOX}/nested/RESULT.md`,
    `${OUTBOX}/events.jsonl`,
    `${OUTBOX}/progress.json`,
    `${OUTBOX}/RESULT.md.bak`,
  ];

  for (const target_hint of rejectedHints) {
    assert.equal(
      proof.observe({
        phase: 'end',
        tool: 'fs_write',
        status: 'ok',
        target_hint,
      }),
      false
    );
  }

  assert.deepEqual(proof.summary(), {
    complete: false,
    verifiedCount: 0,
    missing: ['RESULT.md', 'DONE.json'],
  });
});

const receipt = {tool:'fs_write',phase:'end',status:'ok',target_hint:'DONE.json',
  delivery_kind:'handoff',receipt_sha256:'a'.repeat(64)};

for (const kind of ['run','handoff']) {
  test('registered '+kind+' receipt only verifies the accepted byte digest',()=>{
    const tracker=createWriteProof(CWD,OUTBOX,{bound:true});
    assert.equal(tracker.observe({...receipt,delivery_kind:kind}),true);
    assert.deepEqual(tracker.summary({inline:true,digest:receipt.receipt_sha256}),
      {receiptKind:kind,complete:true,verifiedCount:1,missing:[]});
    assert.deepEqual(tracker.summary({digest:receipt.receipt_sha256}).missing,['RESULT.md']);
    assert.equal(tracker.summary({inline:true,digest:'b'.repeat(64)}).complete,false);
    assert.equal(tracker.summary({inline:true}).complete,false);
  });
}

test('registered receipt cannot use a generic path hint or wrong event type',()=>{
  const tracker=createWriteProof(CWD,OUTBOX,{bound:true});
  for (const delta of [{tool:'fs_read'},{status:'error'},{phase:'start'},{delivery_kind:'other'},
    {target_hint:'RESULT.md'},{receipt_sha256:'invalid'}])
    assert.equal(tracker.observe({...receipt,...delta}),false);
  assert.equal(tracker.observe({tool:'fs_write',phase:'end',status:'ok',target_hint:OUTBOX+'/DONE.json'}),false);
  assert.equal(tracker.summary({inline:true,digest:receipt.receipt_sha256}).complete,false);
  assert.equal(createWriteProof(CWD,OUTBOX).observe(receipt),false);
});

test('late receipt from prior image round cannot prove the current handoff',()=>{
  const tracker=createWriteProof(CWD,OUTBOX,{bound:true});
  tracker.observe(receipt);
  const digest='b'.repeat(64);
  assert.equal(tracker.summary({inline:true,digest}).complete,false);
  tracker.observe({...receipt,receipt_sha256:digest});
  tracker.observe(receipt);
  assert.equal(tracker.summary({inline:true,digest}).complete,true);
});
