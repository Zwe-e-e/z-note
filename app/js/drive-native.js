/* Windows only. The portable host keeps OAuth credentials outside this page. */
(function () {
  'use strict';
  const ZN = window.ZN;
  ZN.desktopDrive = null;
  if (window.ZNoteMobileConfig || !ZN.createGoogleDrive || window.location.protocol !== 'file:' || !window.WebSocket) return;
  const params = new URLSearchParams(window.location.search);
  const port = params.get('zn-awake-port'), token = params.get('zn-awake-token');
  if (!/^\d+$/.test(port) || +port < 1024 || +port > 65535 || !/^[a-f0-9]{64}$/i.test(token)) return;
  const endpoint = 'ws://127.0.0.1:' + Number(port) + '/drive/' + token;
  const unavailable = 'The Google Drive connection closed. Reopen Z Note.exe v2.9.0 or later, then sync again.';
  let socket, sequence = 0, queue = Promise.resolve(), active;
  function finish(error, value) {
    const job = active;
    if (!job) return;
    active = null;
    clearTimeout(job.timer);
    if (error) job.reject(error); else job.resolve(value);
  }
  function drop(ws, message) {
    if (ws && socket !== ws) return;
    socket = null;
    if (ws) try { ws.close(); } catch (_) { /* already closed */ }
    finish(new DOMException(message || unavailable, 'NetworkError'));
  }
  function send(ws) {
    if (ws !== socket || !active || active.sent) return;
    active.sent = true;
    try { ws.send(active.data); } catch (_) { drop(ws); }
  }
  function transact(method, args, timeout) {
    return new Promise((resolve, reject) => {
      const id = 'w' + (++sequence);
      const data = JSON.stringify({ id, method, args: args || {} });
      if (new TextEncoder().encode(data).length > 65535) throw new Error('Google Drive transfer chunk is too large.');
      // Never replay a mutation if the reply was lost. The next sync scans
      // Drive from scratch to establish which revisions actually arrived.
      if (!socket || socket.readyState > 1) {
        const ws = socket = new WebSocket(endpoint);
        ws.onopen = () => send(ws);
        ws.onclose = ws.onerror = () => drop(ws);
        ws.onmessage = event => {
          if (ws !== socket) return;
          let reply;
          try { reply = JSON.parse(event.data); } catch (_) { drop(ws); return; }
          if (!active || reply?.id !== active.id || typeof reply.ok !== 'boolean') { drop(ws); return; }
          if (reply.ok) finish(null, reply.result);
          else finish(new DOMException(reply.error?.message || 'Google Drive could not complete the request.', reply.error?.name || 'OperationError'));
        };
      }
      const ws = socket;
      active = { id, data, resolve, reject, timer: setTimeout(() => drop(ws,
        'Google Drive did not confirm the operation. Wait for the connection to recover, then sync again.'), timeout || 180000) };
      if (ws.readyState === 1) send(ws);
    });
  }
  function request(method, args, timeout) {
    const next = queue.then(() => transact(method, args, timeout));
    queue = next.catch(() => {});
    return next;
  }
  function bytes64(bytes) {
    let text = '';
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(text);
  }
  const from64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
  ZN.desktopDrive = ZN.createGoogleDrive({ request, platform: 'windows', bytes64, from64, CHUNK: 32768, MAX_FILE: 100 * 1024 * 1024 });
  window.addEventListener('pagehide', () => { if (socket) drop(socket); });
})();
