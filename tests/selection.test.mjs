import test from 'node:test';
import assert from 'node:assert/strict';
import { createSelection } from '../src/ui/web/selection.mjs';

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: k => { map.delete(k); },
    dump: () => Object.fromEntries(map.entries())
  };
}

function makeEnv(href = 'http://localhost/console') {
  const current = new URL(href);
  const location = {
    get href() { return current.href; },
    get pathname() { return current.pathname; },
    get search() { return current.search; },
    get hash() { return current.hash; }
  };
  const calls = [];
  const history = {
    replaceState(state, title, url) {
      calls.push({ state, title, url });
      const next = new URL(url, current.origin);
      current.pathname = next.pathname;
      current.search = next.search;
      current.hash = next.hash;
    }
  };
  return {
    location,
    history,
    calls,
    setUrl(nextHref) {
      const next = new URL(nextHref, current.origin);
      current.pathname = next.pathname;
      current.search = next.search;
      current.hash = next.hash;
    }
  };
}

test('explicit URL session wins on initial load over stored selection', () => {
  const storage = makeStorage();
  const env1 = makeEnv('http://localhost/console');
  createSelection({ embedded: false, location: env1.location, history: env1.history, storage }).remember('sess_stored');

  const env2 = makeEnv('http://localhost/console?session=sess_url');
  const sel = createSelection({ embedded: false, location: env2.location, history: env2.history, storage });
  assert.equal(sel.initialId, 'sess_url');
  assert.equal(env2.calls.length, 0);
});

test('switching session without URL session param only writes sessionStorage and preserves URL', () => {
  const storage = makeStorage();
  const env = makeEnv('http://localhost/console?tab=settings&filter=running');
  const sel = createSelection({ embedded: false, location: env.location, history: env.history, storage });
  assert.equal(sel.initialId, '');

  sel.remember('sess_a');
  assert.equal(env.calls.length, 0);
  assert.equal(env.location.search, '?tab=settings&filter=running');

  const reloaded = createSelection({ embedded: false, location: env.location, history: env.history, storage });
  assert.equal(reloaded.initialId, 'sess_a');
});

test('switching session with existing URL session param updates it via replaceState without touching other query params', () => {
  const storage = makeStorage();
  const env = makeEnv('http://localhost/console?tab=settings&session=sess_old&conversationId=conv-1#t=demo1');
  const sel = createSelection({ embedded: false, location: env.location, history: env.history, storage });
  assert.equal(sel.initialId, 'sess_old');

  sel.remember('sess_new');
  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].url, '/console?tab=settings&session=sess_new&conversationId=conv-1');
  assert.equal(env.location.hash, '');

  const reloaded = createSelection({ embedded: false, location: env.location, history: env.history, storage });
  assert.equal(reloaded.initialId, 'sess_new');

  env.setUrl('/console?session=sess_new&conversationId=conv-1&tab=settings');
  sel.remember('sess_third');
  assert.equal(env.calls.length, 2);
  assert.equal(env.calls[1].url, '/console?session=sess_third&conversationId=conv-1&tab=settings');
});

test('isolates selection by tab (separate sessionStorage) and by conversationId', () => {
  const tabA = makeStorage();
  const tabB = makeStorage();

  const envA1 = makeEnv('http://localhost/console?conversationId=conv-1');
  const envA2 = makeEnv('http://localhost/console?conversationId=conv-2');
  const envARoot = makeEnv('http://localhost/console');
  const envB1 = makeEnv('http://localhost/console?conversationId=conv-1');

  createSelection({ embedded: false, location: envA1.location, history: envA1.history, storage: tabA }).remember('sess_c1');
  createSelection({ embedded: false, location: envA2.location, history: envA2.history, storage: tabA }).remember('sess_c2');
  createSelection({ embedded: false, location: envARoot.location, history: envARoot.history, storage: tabA }).remember('sess_root');

  assert.equal(createSelection({ embedded: false, location: envA1.location, history: envA1.history, storage: tabA }).initialId, 'sess_c1');
  assert.equal(createSelection({ embedded: false, location: envA2.location, history: envA2.history, storage: tabA }).initialId, 'sess_c2');
  assert.equal(createSelection({ embedded: false, location: envARoot.location, history: envARoot.history, storage: tabA }).initialId, 'sess_root');
  assert.equal(createSelection({ embedded: false, location: envB1.location, history: envB1.history, storage: tabB }).initialId, '');
});

test('embedded mode never writes to storage or history and ignores stored standalone selection', () => {
  const storage = makeStorage();
  const standaloneEnv = makeEnv('http://localhost/console');
  createSelection({ embedded: false, location: standaloneEnv.location, history: standaloneEnv.history, storage }).remember('sess_standalone');
  const snapshotBefore = storage.dump();

  const embedEnv = makeEnv('http://localhost/embed?session=sess_embed&tab=sessions');
  const sel = createSelection({ embedded: true, location: embedEnv.location, history: embedEnv.history, storage });
  assert.equal(sel.initialId, 'sess_embed');

  sel.remember('sess_other');
  sel.remember('');
  assert.equal(embedEnv.calls.length, 0);
  assert.deepEqual(storage.dump(), snapshotBefore);

  const embedNoParam = makeEnv('http://localhost/embed');
  const sel2 = createSelection({ embedded: true, location: embedNoParam.location, history: embedNoParam.history, storage });
  assert.equal(sel2.initialId, '');
});

test('never records tickets, prompts, or search terms in storage', () => {
  const storage = makeStorage();
  const ticketHash = '#' + 'ticket' + '=demo002';
  const env = makeEnv(`http://localhost/console?q=my+search+term&tab=settings${ticketHash}`);
  const sel = createSelection({ embedded: false, location: env.location, history: env.history, storage });

  sel.remember('sess_clean_1');
  sel.remember('fix the login bug in app');
  sel.remember('ticket=demo002');

  const dumped = JSON.stringify(storage.dump());
  assert.ok(dumped.includes('sess_clean_1'));
  assert.ok(!dumped.includes('demo002'));
  assert.ok(!dumped.includes('my search term'));
  assert.ok(!dumped.includes('fix the login bug'));
});

test('handles empty selection by clearing storage and removing existing URL session param', () => {
  const storage = makeStorage();
  const env = makeEnv('http://localhost/console?tab=settings&session=sess_1');
  const sel = createSelection({ embedded: false, location: env.location, history: env.history, storage });

  sel.remember('sess_1');
  assert.equal(Object.values(storage.dump())[0], 'sess_1');

  sel.remember('');
  assert.deepEqual(storage.dump(), {});
  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].url, '/console?tab=settings');

  sel.remember(null);
  sel.remember(undefined);
  sel.remember('   ');
  assert.equal(env.calls.length, 1);
});

test('handles invalid values in URL, storage, and remember() safely', () => {
  const storage = makeStorage();
  const env = makeEnv('http://localhost/console?session=bad%20prompt%20value');
  const sel = createSelection({ embedded: false, location: env.location, history: env.history, storage });
  assert.equal(sel.initialId, '');

  storage.setItem('agysub.web.selection.v1', 'not a valid session id with spaces');
  const sel2 = createSelection({ embedded: false, location: makeEnv().location, history: makeEnv().history, storage });
  assert.equal(sel2.initialId, '');

  const env3 = makeEnv('http://localhost/console?session=sess_ok');
  const sel3 = createSelection({ embedded: false, location: env3.location, history: env3.history, storage });
  sel3.remember('sess_ok');
  sel3.remember(12345);
  sel3.remember({ id: 'x' });
  sel3.remember('invalid value with spaces');
  sel3.remember('a'.repeat(200));
  sel3.remember('sess?extra=1');

  assert.equal(storage.getItem('agysub.web.selection.v1'), 'sess_ok');
  assert.equal(env3.calls.length, 0);
});

test('degrades gracefully when storage or history is unavailable or throws', () => {
  const brokenStorage = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('QuotaExceededError'); },
    removeItem() { throw new Error('SecurityError'); }
  };
  const brokenHistory = {
    replaceState() { throw new Error('SecurityError'); }
  };

  const env = makeEnv('http://localhost/console?session=sess_url');
  const sel = createSelection({ embedded: false, location: env.location, history: brokenHistory, storage: brokenStorage });
  assert.equal(sel.initialId, 'sess_url');
  assert.doesNotThrow(() => sel.remember('sess_next'));
  assert.doesNotThrow(() => sel.remember(''));

  const envNoParam = makeEnv('http://localhost/console');
  const selNull = createSelection({ embedded: false, location: envNoParam.location, history: null, storage: null });
  assert.equal(selNull.initialId, '');
  assert.doesNotThrow(() => selNull.remember('sess_next'));
});

test('deep link: URL session is persisted on first remember and survives reload without the param', () => {
  const storage = makeStorage();
  createSelection({ embedded: false, location: makeEnv('http://localhost/console').location, history: makeEnv().history, storage }).remember('sess_old');

  const env = makeEnv('http://localhost/console?session=sess_deep');
  const sel = createSelection({ embedded: false, location: env.location, history: env.history, storage });
  assert.equal(sel.initialId, 'sess_deep');
  sel.remember(sel.initialId); // workspace reports the seeded selection on mount
  assert.equal(env.calls.length, 0, 'same id must not rewrite the URL');

  const plain = makeEnv('http://localhost/console');
  assert.equal(createSelection({ embedded: false, location: plain.location, history: plain.history, storage }).initialId, 'sess_deep');
});

test('deep link scoped to one conversation does not overwrite another conversation or the unscoped slot', () => {
  const storage = makeStorage();
  const root = makeEnv('http://localhost/console');
  createSelection({ embedded: false, location: root.location, history: root.history, storage }).remember('sess_root');
  const c1 = makeEnv('http://localhost/console?conversationId=conv-1');
  createSelection({ embedded: false, location: c1.location, history: c1.history, storage }).remember('sess_c1');

  const deep = makeEnv('http://localhost/console?conversationId=conv-2&session=sess_c2');
  createSelection({ embedded: false, location: deep.location, history: deep.history, storage }).remember('sess_c2');

  assert.equal(createSelection({ embedded: false, location: root.location, history: root.history, storage }).initialId, 'sess_root');
  assert.equal(createSelection({ embedded: false, location: c1.location, history: c1.history, storage }).initialId, 'sess_c1');
  const c2 = makeEnv('http://localhost/console?conversationId=conv-2');
  assert.equal(createSelection({ embedded: false, location: c2.location, history: c2.history, storage }).initialId, 'sess_c2');
});

test('URL rewrite keeps the auth token query param, never re-adds a ticket fragment, and storage holds neither', () => {
  const storage = makeStorage();
  const fragment = '#' + 'ticket' + '=frag123';
  const env = makeEnv(`http://localhost/console?token=tok456&session=sess_1${fragment}`);
  const sel = createSelection({ embedded: false, location: env.location, history: env.history, storage });
  sel.remember('sess_2');
  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].url, '/console?token=tok456&session=sess_2');
  assert.ok(!env.calls[0].url.includes('frag123'));
  assert.equal(env.calls[0].state, null);
  const dumped = JSON.stringify(storage.dump());
  assert.ok(!dumped.includes('tok456') && !dumped.includes('frag123'));
});

test('embedded mode with conversationId reads the URL session but writes nothing anywhere', () => {
  const storage = makeStorage();
  const env = makeEnv('http://localhost/embed?conversationId=conv-9&session=sess_e');
  const sel = createSelection({ embedded: true, location: env.location, history: env.history, storage });
  assert.equal(sel.initialId, 'sess_e');
  sel.remember('sess_f');
  assert.equal(env.calls.length, 0);
  assert.deepEqual(storage.dump(), {});
});

test('malformed or repeated session params are handled deterministically', () => {
  const storage = makeStorage();
  const env = makeEnv('http://localhost/console?session=sess_a&session=sess_b');
  const sel = createSelection({ embedded: false, location: env.location, history: env.history, storage });
  assert.equal(sel.initialId, 'sess_a');
  sel.remember('sess_a');
  assert.equal(env.calls.at(-1).url, '/console?session=sess_a', 'duplicates collapse to one value');

  const empty = makeEnv('http://localhost/console?session=');
  const sel2 = createSelection({ embedded: false, location: empty.location, history: empty.history, storage });
  assert.equal(sel2.initialId, 'sess_a', 'empty param falls back to stored selection');
});
