'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const script = fs.readFileSync(require.resolve('../app/js/drive-native.js'), 'utf8');
const key = 'a'.repeat(64);
const search = '?zn-awake-port=42510&zn-awake-token=' + key;

function launch(overrides = {}) {
  const sockets = [], calls = [], events = {};
  class WebSocket {
    constructor(url) {
      this.url = url;
      sockets.push(this);
      this.readyState = 0;
      setImmediate(() => {
        if (this.readyState === 0) { this.readyState = 1; this.onopen(); }
      });
    }
    send(data) {
      assert.equal(this.readyState, 1);
      calls.push(JSON.parse(data));
    }
    respond(value) { this.onmessage({ data: JSON.stringify(value) }); }
    close() { this.readyState = 3; }
  }
  const window = { WebSocket, location: { protocol: 'file:', search }, ZN: { createGoogleDrive: options => options },
    addEventListener: (name, fn) => { events[name] = fn; }, ...overrides };
  vm.runInNewContext(script, { window, WebSocket, URLSearchParams, DOMException, TextEncoder, Uint8Array,
    atob, btoa, clearTimeout, setTimeout });
  return { drive: window.ZN.desktopDrive, sockets, calls, events };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const sent = async () => { await tick(); await tick(); };

test('Windows Drive requires a launcher session and never opens a socket on load', () => {
  for (const location of [{ protocol: 'https:', search }, { protocol: 'file:', search: '' },
    { protocol: 'file:', search: search.replace('42510', '65536') }, { protocol: 'file:', search: search.slice(0, -1) }]) {
    assert.equal(launch({ location }).drive, null);
  }
  assert.equal(launch({ ZNoteMobileConfig: {} }).drive, null);
  assert.equal(launch({ WebSocket: null }).drive, null);
  const { drive, sockets } = launch();
  assert.equal(drive.platform, 'windows');
  assert.equal(sockets.length, 0);
});

test('Windows Drive serializes a full binary chunk and propagates native errors', async () => {
  const { drive, calls, sockets } = launch();
  const raw = Uint8Array.from({ length: drive.CHUNK }, (_, i) => i & 255);
  const base64 = drive.bytes64(raw);
  assert.deepEqual(drive.from64(base64), raw);
  const first = drive.request('google.folder.writeChunk', { base64 }, 2000);
  const next = drive.request('google.folder.writeCommit', { writeId: 'upload' }, 2000);
  await sent();
  assert.equal(sockets[0].url, 'ws://127.0.0.1:42510/drive/' + key);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.base64, base64);
  assert.ok(Buffer.byteLength(JSON.stringify(calls[0])) <= 65535);
  sockets[0].respond({ id: calls[0].id, ok: true, result: { offset: raw.length } });
  assert.equal((await first).offset, raw.length);
  await sent();
  assert.equal(sockets.length, 1);
  assert.equal(calls[1].method, 'google.folder.writeCommit');
  sockets[0].respond({ id: calls[1].id, ok: false, error: { name: 'InvalidModificationError', message: 'Changed' } });
  await assert.rejects(next, { name: 'InvalidModificationError', message: 'Changed' });
  await assert.rejects(drive.request('google.folder.writeChunk', { base64: 'x'.repeat(65535) }), /too large/);
  assert.equal(calls.length, 2);
});

test('Windows Drive never retries an unconfirmed write, ignores late replies and closes on pagehide', async () => {
  const { drive, calls, sockets, events } = launch();
  const write = drive.request('google.folder.writeCommit', { writeId: 'upload' }, 2000);
  await sent();
  sockets[0].onclose();
  await assert.rejects(write, { name: 'NetworkError' });
  const read = drive.request('google.status', {}, 2000);
  await sent();
  sockets[0].respond({ id: calls[0].id, ok: true, result: 'stale' });
  sockets[1].respond({ id: calls[1].id, ok: true, result: 'ready' });
  assert.equal(await read, 'ready');
  assert.deepEqual(calls.map(c => c.method), ['google.folder.writeCommit', 'google.status']);
  events.pagehide();
  assert.equal(sockets[1].readyState, 3);
});

test('Windows Drive rejects wrong IDs, invalid JSON and timeouts without replay', async () => {
  const { drive, calls, sockets } = launch();
  const first = drive.request('google.status', {}, 2000);
  await sent();
  sockets[0].respond({ id: 'wrong', ok: true });
  await assert.rejects(first, { name: 'NetworkError' });
  const next = drive.request('google.status', {}, 2000);
  await sent();
  sockets[1].onmessage({ data: 'bad json' });
  await assert.rejects(next, { name: 'NetworkError' });
  await assert.rejects(drive.request('google.folder.trash', {}, 40), { name: 'NetworkError' });
  assert.equal(calls.filter(c => c.method === 'google.folder.trash').length, 1);
  assert.ok(sockets.every(ws => ws.readyState === 3));
});
