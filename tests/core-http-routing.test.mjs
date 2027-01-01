import { Readable } from 'node:stream';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SubagentsDaemon } from '../src/core/daemon.mjs';

async function request(isOwner, method, url, body, fail) {
  let status, result;
  const invoke = params => {
    if (fail) throw fail;
    return params;
  };
  const daemon = Object.assign(Object.create(SubagentsDaemon.prototype), {
    isOwner, paths: { daemonSock: process.execPath },
    _checkHostAndOrigin: () => ({ ok: true }), _checkHttpAuth: () => ({ ok: true }),
    _buildCspHeader: () => '',
    _callOwnerUds: async (op, params) => invoke(params),
    orchestrator: { fork: invoke, read: invoke, abort: invoke, inspectWorktree: invoke }
  });
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  await daemon._handleHttp(Object.assign(req, { method, url }), {
    writeHead(code) { status = code; },
    end(data) { result = JSON.parse(data); }
  });
  return [status, result];
}

for (const owner of [true, false]) {
  test('HTTP route scope, defaults and conflict privacy, owner=' + owner, async () => {
    const fork = '/api/sessions/s1/fork';
    assert.deepEqual(await request(owner, 'POST', fork, {
      sessionId: 'wrong', ownerKey: 'codex', _verifiedOwner: true, notifyOnComplete: true, prompt: 'do'
    }), [200, { sessionId: 's1', prompt: 'do', notifyOnComplete: false }]);
    assert.deepEqual(await request(owner, 'GET', '/api/runs/r1/output?offset=3'),
      [200, { runId: 'r1', section: 'output', offset: 3, limit: 16384 }]);
    assert.deepEqual(await request(owner, 'GET', '/api/runs/r1/diff'),
      [200, { runId: 'r1', section: 'diff', offset: 0, limit: 32768 }]);
    assert.deepEqual(await request(owner, 'POST', '/api/runs/r1/abort'), [200, { runId: 'r1', pauseQueue: true }]);
    for (const path of [fork, '/api/sessions/x%2Fy', '/api/runs/r1/abort']) {
      assert.equal((await request(owner, 'GET', path))[0], 404);
    }
    for (const body of [null, [], 1, 'text', true]) {
      for (const url of [fork, '/api/sessions/s1/archive']) {
        const [code, payload] = await request(owner, 'POST', url, body);
        assert.equal(code, 400);
        assert.equal(payload.code, 'invalid-json-body');
      }
    }
    const [status, result] = await request(owner, 'POST', fork, {}, {
      message: 'private', code: 'cwd-write-conflict', conflict: { crossOwner: true, cwd: 'private' }, retryAfterMs: 30
    });
    assert.equal(status, 409);
    assert.equal(result.retryAfterMs, 30);
    assert.ok(!result.conflict && !result.error.includes('private'));
  });
}
