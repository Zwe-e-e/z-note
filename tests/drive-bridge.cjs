'use strict';
// Called only by test-native-drive-bridge.ps1. No real OAuth implementation,
// user data, browser process, power requests or Google API calls.
const vm = require('node:vm');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const assert = require('node:assert/strict');

async function smoke() {
  const child = spawn(process.argv[2], [], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const timeout = setTimeout(() => child.kill(), 15000);
  try {
    const input = createInterface({ input: child.stdout });
    const [line] = await once(input, 'line');
    const [port, token] = line.split(' ');
    assert.ok(/^\d+$/.test(port) && /^[a-f0-9]{64}$/.test(token));
    const endpoint = 'ws://127.0.0.1:' + port + '/drive/';
    async function denied(path, origin) {
      const ws = new WebSocket(endpoint + path, { headers: { Origin: origin } });
      await new Promise((resolve, reject) => {
        ws.onopen = () => { ws.close(); reject(new Error('Unexpected WebSocket access')); };
        ws.onerror = resolve;
      });
    }
    await denied('invalid', 'null');
    await denied(token, 'https://example.invalid');
    class LocalSocket extends WebSocket {
      constructor(url) { super(url, { headers: { Origin: 'null' } }); }
    }
    const window = { ZN: { createGoogleDrive: o => o }, WebSocket: LocalSocket, addEventListener() {},
      location: { protocol: 'file:', search: '?zn-awake-port=' + port + '&zn-awake-token=' + token } };
    vm.runInNewContext(fs.readFileSync(require.resolve('../app/js/drive-native.js'), 'utf8'),
      { window, WebSocket: LocalSocket, atob, btoa, clearTimeout, setTimeout, DOMException, TextEncoder, Uint8Array, URLSearchParams });
    const { request, CHUNK, bytes64 } = window.ZN.desktopDrive;
    const call = (method, args) => request('google.' + method, args, 4000);
    const status = await call('status');
    assert.equal(status.folderConfigured, true);
    assert.equal(status.folderConnected, false);
    assert.equal(status.configured, true);
    assert.equal(status.connected, false);
    await assert.rejects(call('list'), { name: 'NotAllowedError' });
    await assert.rejects(call('folder.scan'), { name: 'NotAllowedError' });
    async function connectFile() {
      assert.equal((await call('signIn')).pending, true);
      let state;
      for (let i = 0; i < 20; i++) {
        state = await call('status');
        if (!state.authPending) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(state.connected, true);
      assert.equal((await call('list')).files[0], 'single');
      assert.equal((await call('writeChunk', { base64: bytes64(new Uint8Array(CHUNK)) })).bytes, CHUNK);
      return state;
    }
    assert.equal((await connectFile()).folderConnected, false);
    await assert.rejects(call('folder.scan'), { name: 'NotAllowedError' });
    assert.equal((await call('signOut')).connected, false);
    assert.equal((await call('folder.signIn')).pending, true);
    let ready;
    for (let i = 0; i < 20; i++) {
      ready = await call('status');
      if (!ready.folderAuthPending) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(ready.folderConnected, true);
    assert.equal(ready.folderTreeId, 'sample');
    assert.equal(ready.connected, false);
    await assert.rejects(call('list'), { name: 'NotAllowedError' });
    assert.equal((await connectFile()).folderConnected, true);
    const chunk = await call('folder.writeChunk', { base64: bytes64(new Uint8Array(CHUNK)) });
    assert.equal(chunk.bytes, CHUNK);
    assert.equal((await call('folder.scan')).data.length, 130000);
    const out = await call('signOut');
    assert.equal(out.folderConnected, false);
    assert.equal(out.connected, false);
    await assert.rejects(call('list'), { name: 'NotAllowedError' });
    await assert.rejects(call('folder.scan'), { name: 'NotAllowedError' });
    console.log('Windows Drive loopback passed including separate file/folder grants, both sign-in orders, 32 KiB chunks, large listing and sign-out.');
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null) { const stopped = once(child, 'exit'); child.kill(); await stopped; }
  }
}
smoke().catch(err => { console.error(err.name, err.message); process.exitCode = 1; });
