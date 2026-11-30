import http from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, open, lstat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

export const DEFAULT_PORT = 47821;
export const MAX_BODY = 2 * 1024 * 1024;
const TOKEN_RE = /^[a-f0-9]{64}$/;
export class BridgeError extends Error {
  constructor(message, code = 'BRIDGE_ERROR', status = 400) { super(message); this.code = code; this.status = status; }
}
export function defaultStateDir() {
  return process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Z Note', 'AI Bridge')
    : path.join(os.homedir(), '.local', 'state', 'z-note', 'ai-bridge');
}
export async function loadToken(stateDir = defaultStateDir()) {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  if ((await lstat(stateDir)).isSymbolicLink()) throw new Error('The AI Bridge settings folder must not be a symbolic link.');
  const file = path.join(stateDir, 'credentials.json');
  try {
    const handle = await open(file, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify({ version: 1, token: randomBytes(32).toString('hex') })); }
    finally { await handle.close(); }
  } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error('Invalid AI Bridge credentials file.');
  const config = JSON.parse(await readFile(file, 'utf8'));
  if (config.version !== 1 || !TOKEN_RE.test(config.token)) throw new Error('Invalid AI Bridge credentials.');
  return config.token;
}
export function pairingString(port, token) { return `znote-ai:${port}:${token}`; }
export function authorized(value, token) {
  if (typeof value !== 'string') return false;
  const expected = Buffer.from(`Bearer ${token}`), actual = Buffer.from(value);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
export async function readJSON(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw new BridgeError('Expected application/json.', 'CONTENT_TYPE', 415);
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new BridgeError('Request exceeds the size limit.', 'TOO_LARGE', 413);
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch { throw new BridgeError('Expected a JSON object.', 'INVALID_JSON'); }
}
function send(res, status, value) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(value));
}

/** The relay holds no notebook snapshot and never reads or writes notebook files. */
export class BrowserRelay {
  constructor({ token, port = DEFAULT_PORT, callTimeoutMs = 30000, pollTimeoutMs = 20000, leaseTimeoutMs = 60000 } = {}) {
    if (!TOKEN_RE.test(token || '')) throw new Error('A 256-bit bridge token is required.');
    this.token = token; this.port = port; this.callTimeoutMs = callTimeoutMs;
    this.pollTimeoutMs = pollTimeoutMs; this.leaseTimeoutMs = leaseTimeoutMs;
    this.session = null; this.pending = new Map(); this.closed = false;
    this.server = http.createServer((req, res) => void this.handle(req, res));
    this.server.maxHeadersCount = 40;
    this.server.requestTimeout = 15000; this.server.headersTimeout = 10000;
    this.server.on('clientError', (_error, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); });
    this.sweep = setInterval(() => this.expireLease(), 1000); this.sweep.unref();
  }
  async listen() {
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, '127.0.0.1', () => { this.server.removeListener('error', reject); resolve(); });
    });
    this.port = this.server.address().port;
    return this;
  }
  status({ revealPairing = false } = {}) {
    this.expireLease();
    return { connected: !!this.session, port: this.port, ...(revealPairing ? { pairing: pairingString(this.port, this.token) } : {}),
      message: this.session ? 'Z Note is connected. Access is limited to the notebooks and to-do lists enabled in its AI connection dialog.' : 'Open Z Note → AI connection, paste the pairing code, choose allowed notebooks and task lists, and connect.' };
  }
  expireLease() { if (this.session && Date.now() - this.session.lastSeen > this.leaseTimeoutMs) this.disconnect('Z Note stopped responding. Reconnect it before retrying.', 'DISCONNECTED'); }
  disconnect(message = 'Z Note disconnected.', code = 'DISCONNECTED') {
    if (this.session?.poll) this.finishPoll(this.session.poll, { request: null, disconnected: true });
    this.session = null;
    for (const item of [...this.pending.values()]) this.finish(item, null, new BridgeError(message, code));
  }
  finish(item, result, error) {
    if (!this.pending.delete(item.request.id)) return;
    clearTimeout(item.timer); item.signal?.removeEventListener('abort', item.cancel);
    if (error) item.reject(error); else item.resolve(result);
  }
  call(name, args, signal) {
    this.expireLease();
    if (!this.session || this.closed) return Promise.reject(new BridgeError('Z Note is not connected. Open AI connection in Z Note and connect first.', 'NOT_CONNECTED'));
    if (signal?.aborted) return Promise.reject(new BridgeError('Request cancelled.', 'CANCELLED'));
    if (this.pending.size >= 20) return Promise.reject(new BridgeError('Too many pending Z Note requests. Try again after they finish.', 'BUSY'));
    const request = { id: randomUUID(), name, arguments: args, expiresAt: Date.now() + this.callTimeoutMs };
    return new Promise((resolve, reject) => {
      const item = { request, resolve, reject, delivered: false, signal };
      item.cancel = () => this.finish(item, null, new BridgeError('Request cancelled. If a write was already delivered, check the list before retrying with the same operationId.', 'CANCELLED'));
      item.timer = setTimeout(() => this.finish(item, null, new BridgeError('Z Note did not confirm this request. No queued request will be replayed. If it was a write, check the list and retry with the same operationId.', 'TIMEOUT')), this.callTimeoutMs);
      this.pending.set(request.id, item); signal?.addEventListener('abort', item.cancel, { once: true });
      this.deliver();
    });
  }
  finishPoll(poll, body) {
    clearTimeout(poll.timer);
    if (this.session?.poll === poll) this.session.poll = null;
    send(poll.res, 200, body);
  }
  deliver() {
    const poll = this.session?.poll;
    if (!poll) return;
    const item = [...this.pending.values()].find(p => !p.delivered && p.request.expiresAt > Date.now());
    if (item) { item.delivered = true; this.finishPoll(poll, { request: item.request }); }
  }
  async handle(req, res) {
    try {
      if (req.headers.host !== `127.0.0.1:${this.port}`) throw new BridgeError('Host not allowed.', 'HOST', 403);
      const pathname = new URL(req.url, `http://127.0.0.1:${this.port}`).pathname;
      if (pathname === '/mcp') {
        // The MCP endpoint is for non-browser clients or an explicitly configured secure tunnel.
        // It is never exposed to arbitrary website origins.
        if (req.headers.origin !== undefined) throw new BridgeError('Browser origins are not allowed on the MCP endpoint.', 'ORIGIN', 403);
        if (!authorized(req.headers.authorization, this.token)) throw new BridgeError('Unauthorized.', 'AUTH', 401);
        if (!this.mcpHandler) throw new BridgeError('MCP transport unavailable.', 'NOT_FOUND', 404);
        res.setHeader('Cache-Control', 'no-store');
        await this.mcpHandler(req, res); return;
      }
      if (!['/bridge/connect', '/bridge/poll', '/bridge/result', '/bridge/disconnect'].includes(pathname)) throw new BridgeError('Not found.', 'NOT_FOUND', 404);
      if (req.headers.origin !== 'null') throw new BridgeError('Only the local Z Note page can connect.', 'ORIGIN', 403);
      res.setHeader('Access-Control-Allow-Origin', 'null'); res.setHeader('Vary', 'Origin');
      if (req.method === 'OPTIONS') {
        const wanted = (req.headers['access-control-request-headers'] || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
        if (!['GET', 'POST'].includes(req.headers['access-control-request-method']) || wanted.some(h => !['authorization', 'content-type', 'x-znote-session'].includes(h))) throw new BridgeError('Preflight denied.', 'CORS', 403);
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-ZNote-Session', 'Access-Control-Allow-Private-Network': 'true', 'Access-Control-Max-Age': '60', 'Cache-Control': 'no-store' }); res.end(); return;
      }
      if (!authorized(req.headers.authorization, this.token)) throw new BridgeError('Unauthorized.', 'AUTH', 401);
      this.expireLease();
      if (pathname === '/bridge/connect' && req.method === 'POST') {
        await readJSON(req);
        if (this.session) throw new BridgeError('Another Z Note window is connected. Disconnect it first.', 'ALREADY_CONNECTED', 409);
        this.session = { id: randomUUID(), lastSeen: Date.now(), poll: null };
        send(res, 200, { sessionId: this.session.id }); return;
      }
      if (!this.session || req.headers['x-znote-session'] !== this.session.id) throw new BridgeError('The Z Note connection has ended. Connect again.', 'SESSION', 409);
      const authorizedSession = this.session;
      const requireCurrentSession = () => {
        if (this.session !== authorizedSession) throw new BridgeError('The Z Note connection has ended. Connect again.', 'SESSION', 409);
      };
      this.session.lastSeen = Date.now();
      if (pathname === '/bridge/poll' && req.method === 'GET') {
        if (this.session.poll) throw new BridgeError('A poll is already active.', 'POLL_ACTIVE', 409);
        const poll = { res };
        poll.timer = setTimeout(() => this.finishPoll(poll, { request: null }), this.pollTimeoutMs);
        this.session.poll = poll;
        res.on('close', () => { if (this.session?.poll === poll) { clearTimeout(poll.timer); this.session.poll = null; } });
        this.deliver(); return;
      }
      if (pathname === '/bridge/result' && req.method === 'POST') {
        const body = await readJSON(req);
        requireCurrentSession();
        const item = this.pending.get(body.id);
        if (!item || !item.delivered || item.request.expiresAt <= Date.now()) throw new BridgeError('Request expired or cancelled. This result will not be replayed.', 'EXPIRED', 410);
        if (Object.hasOwn(body, 'error') === Object.hasOwn(body, 'result')) throw new BridgeError('Supply exactly one result or error.', 'INVALID_RESULT');
        if (Object.hasOwn(body, 'error')) {
          if (!body.error || typeof body.error.message !== 'string' || body.error.message.length > 4000) throw new BridgeError('Invalid error result.', 'INVALID_RESULT');
          this.finish(item, null, new BridgeError(body.error.message, typeof body.error.code === 'string' ? body.error.code.slice(0, 100) : 'APP_ERROR'));
        } else this.finish(item, body.result);
        send(res, 200, { accepted: true }); return;
      }
      if (pathname === '/bridge/disconnect' && req.method === 'POST') { await readJSON(req); requireCurrentSession(); this.disconnect(); send(res, 200, { disconnected: true }); return; }
      throw new BridgeError('Method not allowed.', 'METHOD', 405);
    } catch (error) { send(res, error.status || 500, { error: { code: error.code || 'INTERNAL', message: error instanceof BridgeError ? error.message : 'The AI bridge could not complete this request.' } }); }
  }
  async close() {
    this.closed = true; clearInterval(this.sweep); this.disconnect();
    await new Promise(resolve => { this.server.close(resolve); this.server.closeAllConnections(); });
  }
}
