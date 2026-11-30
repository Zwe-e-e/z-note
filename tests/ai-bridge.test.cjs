'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const tick = () => new Promise(resolve => setImmediate(resolve));
const code = fs.readFileSync(path.join(__dirname, '../app/js/ai.js'), 'utf8');
const pairing = 'znote-ai:47821:' + 'ab'.repeat(32);
function harness({ jobs = [], connectWait, protocol = 'file:' } = {}) {
  const calls = [], executed = [], saved = new Map(), events = new Map();
  const ZN = { util: {}, store: { memoryOnly: false }, aiCommands: { async execute(name, args, permissions) {
    executed.push({ name, args, permissions }); return { saved: true };
  } } };
  const context = { ZN, console, AbortController, AbortSignal, setTimeout, clearTimeout,
    location: { pathname: '/test/Z Note.html', protocol },
    localStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key) },
    addEventListener: (name, fn) => events.set(name, fn),
    fetch: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/bridge/connect')) { if (connectWait) await connectWait; return { ok: true, json: async () => ({ sessionId: 'session-1' }) }; }
      if (url.endsWith('/bridge/poll')) {
        if (jobs.length) return { ok: true, json: async () => ({ request: jobs.shift() }) };
        return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('Aborted'))));
      }
      return { ok: true, json: async () => ({ accepted: true }) };
    }
  };
  context.window = context;
  vm.runInNewContext(code, context);
  return { ai: ZN.ai, calls, executed, saved, events, next: { pairing, notebookIds: ['notebook'], writeListIds: ['list'] } };
}
test('loading stored credentials does not automatically connect or share notes', () => {
  const h = harness(); h.saved.set('zn.ai./test/Z Note.html', JSON.stringify(h.next)); h.ai.init();
  assert.equal(h.calls.length, 0); assert.equal(h.ai.state().connected, false);
});
test('connection code accepts only loopback port and a full strong token', () => {
  const h = harness(); assert.equal(h.ai.parsePairing(pairing).url, 'http://127.0.0.1:47821');
  for (const value of ['https://evil.example', 'znote-ai:80:' + 'ab'.repeat(32), 'znote-ai:99999:' + 'ab'.repeat(32), 'znote-ai:47821:abc']) {
    assert.throws(() => h.ai.parsePairing(value));
  }
});
test('hosted pages and empty notebook selections cannot connect', async () => {
  const remote = harness({ protocol: 'https:' }); await assert.rejects(remote.ai.connect(remote.next), /downloaded/);
  const local = harness(); await assert.rejects(local.ai.connect({ ...local.next, notebookIds: [] }), /Select at least/);
  assert.equal(local.calls.length, 0); assert.equal(remote.calls.length, 0);
});
test('requests use scoped permissions, session header and bearer token; no credentials in URL', async () => {
  const h = harness({ jobs: [{ id: 'job1', name: 'list_tasks', arguments: { listId: 'list' }, expiresAt: Date.now() + 10000 }] });
  await h.ai.connect(h.next); await tick();
  assert.equal(h.executed.length, 1);
  assert.deepEqual(Array.from(h.executed[0].permissions.notebookIds), ['notebook']);
  const response = h.calls.find(call => call.url.endsWith('/bridge/result'));
  assert.equal(JSON.parse(response.options.body).result.saved, true);
  assert.equal(response.options.headers['X-ZNote-Session'], 'session-1');
  assert.equal(response.options.headers.Authorization, 'Bearer ' + 'ab'.repeat(32));
  assert.ok(h.calls.every(call => !call.url.includes('abab')));
  await h.ai.disconnect(); assert.equal(h.executed[0].permissions.isActive(), false);
});
test('expired requests never enter the command engine', async () => {
  const h = harness({ jobs: [{ id: 'expired', name: 'create_task', arguments: {}, expiresAt: Date.now() - 100 }] });
  await h.ai.connect(h.next); await tick(); assert.equal(h.executed.length, 0);
  const result = JSON.parse(h.calls.find(call => call.url.endsWith('/bridge/result')).options.body);
  assert.match(result.error.message, /expired/); await h.ai.disconnect();
});
test('disconnect while connecting cannot grant a late session', async () => {
  let release; const connectWait = new Promise(resolve => { release = resolve; });
  const h = harness({ connectWait }); const connecting = h.ai.connect(h.next);
  await tick(); await h.ai.disconnect(); release(); await connecting;
  assert.equal(h.ai.state().connected, false); assert.equal(h.saved.size, 0);
  assert.ok(h.calls.some(call => call.url.endsWith('/bridge/disconnect')));
  assert.ok(!h.calls.some(call => call.url.endsWith('/bridge/poll')));
});
