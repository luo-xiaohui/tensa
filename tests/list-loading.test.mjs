import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';

test('an empty list counts as empty only after the first answer', () => {
  const store = createRpcStore({ api: { postMessage() {} }, now: () => 0 });
  assert.equal(store.state.sessionsLoaded, false);
  store.dispose?.();
  assert.match(readFileSync('src/ui/native/components/workspace-sidebar.mjs', 'utf8'), /!listLoaded \? t\('正在读取会话…'\)/);
});
