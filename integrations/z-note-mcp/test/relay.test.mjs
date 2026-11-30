import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { BrowserRelay, MAX_BODY } from '../relay.mjs';

const token = 'ab'.repeat(32);
async function fixture(t, options = {}) {
  const relay = await new BrowserRelay({ token, port: 0, pollTimeoutMs: 30, callTimeoutMs: 500, ...options }).listen();
  t.after(() => relay.close());
  async function request(route, { method = 'POST', body = {}, auth = token, origin = 'null', session, host, headers = {} } = {}) {
    const data = method === 'GET' || method === 'OPTIONS' ? null : typeof body === 'string' ? body : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: relay.port, path: route, method, headers: {
        Host: host || `127.0.0.1:${relay.port}`, ...(origin === undefined ? {} : { Origin: origin }),
        ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...(session ? { 'X-ZNote-Session': session } : {}),
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers
      } }, res => {
        let result = ''; res.setEncoding('utf8'); res.on('data', c => { result += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: result ? JSON.parse(result) : null, headers: res.headers }));
      });
      req.on('error', reject); req.end(data);
    });
  }
  return { relay, request, connect: async () => (await request('/bridge/connect')).body.sessionId };
}
test('only authenticated null-origin browser requests can connect; no arbitrary host or CORS origin', async t => {
  const f = await fixture(t);
  for (const opts of [{ auth: null }, { auth: 'cc'.repeat(32) }, { origin: 'https://evil.example' }, { origin: '' }, { host: 'evil.example' }]) {
    const response = await f.request('/bridge/connect', opts);
    assert.ok([401,403].includes(response.status)); assert.equal(f.relay.status().connected, false);
  }
  const good = await f.request('/bridge/connect');
  assert.equal(good.status, 200); assert.ok(good.body.sessionId); assert.equal(good.headers['access-control-allow-origin'], 'null');
  assert.equal((await f.request('/bridge/connect')).status, 409);
});
test('preflight allows only known methods and headers, no credentials or notebook data', async t => {
  const f = await fixture(t);
  const good = await f.request('/bridge/connect', { method: 'OPTIONS', auth: null, headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization, content-type' } });
  assert.equal(good.status, 204); assert.equal(good.body, null);
  assert.equal((await f.request('/bridge/connect', { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'DELETE' } })).status, 403);
  assert.equal((await f.request('/bridge/connect', { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-evil' } })).status, 403);
});
test('MCP call is dispatched exactly once to paired browser, response resolves without direct file access', async t => {
  const f = await fixture(t); const session = await f.connect();
  const call = f.relay.call('search_notes', { query: 'synthetic' });
  const poll = await f.request('/bridge/poll', { method: 'GET', session });
  assert.equal(poll.body.request.name, 'search_notes'); assert.equal(poll.body.request.arguments.query, 'synthetic');
  assert.ok(poll.body.request.expiresAt > Date.now());
  assert.equal((await f.request('/bridge/poll', { method: 'GET', session })).body.request, null);
  assert.equal((await f.request('/bridge/result', { session: 'wrong', body: { id: poll.body.request.id, result: {} } })).status, 409);
  const reply = await f.request('/bridge/result', { session, body: { id: poll.body.request.id, result: { results: [{ title: 'Synthetic test' }] } } });
  assert.equal(reply.status, 200); assert.deepEqual(await call, { results: [{ title: 'Synthetic test' }] });
  assert.equal((await f.request('/bridge/result', { session, body: { id: poll.body.request.id, result: {} } })).status, 410);
});
test('unpaired and disconnected requests fail; pending calls are not replayed after reconnect', async t => {
  const f = await fixture(t);
  await assert.rejects(f.relay.call('list_notebooks', {}), e => e.code === 'NOT_CONNECTED');
  const session = await f.connect(); const call = f.relay.call('create_task', {});
  const rejected = assert.rejects(call, e => e.code === 'DISCONNECTED');
  await f.request('/bridge/disconnect', { session }); await rejected;
  const next = await f.connect(); assert.notEqual(session, next);
  assert.equal((await f.request('/bridge/poll', { session: next, method: 'GET' })).body.request, null);
});
test('timed out or cancelled queued requests never reach a later poll', async t => {
  const f = await fixture(t, { callTimeoutMs: 35 }); const session = await f.connect();
  await assert.rejects(f.relay.call('create_task', {}), e => e.code === 'TIMEOUT');
  assert.equal((await f.request('/bridge/poll', { session, method: 'GET' })).body.request, null);
  const controller = new AbortController(); const call = f.relay.call('create_task', {}, controller.signal);
  const rejected = assert.rejects(call, e => e.code === 'CANCELLED'); controller.abort(); await rejected;
  assert.equal((await f.request('/bridge/poll', { session, method: 'GET' })).body.request, null);
});
test('stale lease revokes pending work and browser errors propagate as errors', async t => {
  const f = await fixture(t); const session = await f.connect();
  const call = f.relay.call('update_task', {}), rejected = assert.rejects(call, e => e.code === 'CONFLICT');
  const poll = await f.request('/bridge/poll', { session, method: 'GET' });
  await f.request('/bridge/result', { session, body: { id: poll.body.request.id, error: { code: 'CONFLICT', message: 'Task changed.' } } }); await rejected;
  f.relay.session.lastSeen = Date.now() - 61000;
  assert.equal(f.relay.status().connected, false);
  assert.equal((await f.request('/bridge/poll', { session, method: 'GET' })).status, 409);
});
test('malformed requests are rejected and control routes expose no arbitrary read/write operation', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/bridge/connect', { body: '{oops' })).status, 400);
  assert.equal((await f.request('/bridge/connect', { body: '[]' })).status, 400);
  assert.equal((await f.request('/anything')).status, 404);
  assert.equal((await f.request('/mcp')).status, 403);
  const response = await f.request('/bridge/connect', { body: 'a'.repeat(MAX_BODY + 1) }).catch(e => ({ status: e.code === 'ECONNRESET' ? 413 : 0 }));
  assert.equal(response.status, 413);
  assert.equal(f.relay.status().connected, false);
});
test('a delayed old disconnect cannot revoke a newly paired browser session', async t => {
  const f = await fixture(t); const previousSession = await f.connect();
  let request;
  const received = new Promise(resolve => f.relay.server.once('request', resolve));
  const response = new Promise((resolve, reject) => {
    request = http.request({ hostname: '127.0.0.1', port: f.relay.port, path: '/bridge/disconnect', method: 'POST', headers: {
      Host: `127.0.0.1:${f.relay.port}`, Origin: 'null', Authorization: `Bearer ${token}`,
      'X-ZNote-Session': previousSession, 'Content-Type': 'application/json', 'Content-Length': 2
    } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    request.on('error', reject); request.write('{');
  });
  await received;
  f.relay.disconnect(); const nextSession = await f.connect();
  request.end('}');
  assert.equal(await response, 409); assert.equal(f.relay.session.id, nextSession);
});
