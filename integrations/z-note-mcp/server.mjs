#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { BrowserRelay, DEFAULT_PORT, loadToken, pairingString } from './relay.mjs';
import { makeMcpServer } from './tools.mjs';

const args = process.argv.slice(2);
let port = DEFAULT_PORT, stateDir, mode = 'stdio';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--stdio') mode = 'stdio';
  else if (args[i] === '--http') mode = 'http';
  else if (args[i] === '--pairing') mode = 'pairing';
  else if (args[i] === '--port') port = Number(args[++i]);
  else if (args[i] === '--state-dir') stateDir = args[++i];
  else if (args[i] === '--help') mode = 'help';
  else throw new Error('Unknown option: ' + args[i]);
}
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Port must be between 1024 and 65535.');
if (mode === 'help') {
  console.log('Z Note MCP\n  --stdio    Start the Codex MCP server and local browser bridge (default)\n  --http     Start the local bridge and authenticated HTTP MCP endpoint\n  --pairing  Print the private code to paste into Z Note → AI connection\n  --port N   Override the default 47821 port\nKeep pairing codes private. The bridge never reads notebook files directly.');
} else {
  try {
    const token = await loadToken(stateDir);
    if (mode === 'pairing') console.log(pairingString(port, token));
    else {
      const relay = new BrowserRelay({ token, port });
      const mcpHttp = createMcpHandler(() => makeMcpServer(relay, { revealPairing: false }), { legacy: 'stateless', maxRequestBodySize: 65536, onerror: () => {} });
      relay.mcpHandler = toNodeHandler(mcpHttp);
      await relay.listen();
      let stdio, closing = false;
      async function close() {
        if (closing) return; closing = true;
        await mcpHttp.close(); await relay.close(); await stdio?.close();
      }
      process.once('SIGINT', () => void close()); process.once('SIGTERM', () => void close());
      if (mode === 'stdio') {
        stdio = serveStdio(() => makeMcpServer(relay), { onerror: () => process.stderr.write('Z Note MCP protocol error.\n') });
        process.stdin.once('end', () => void close());
      } else process.stderr.write(`Z Note MCP is listening only on 127.0.0.1:${port}. Run --pairing to obtain your private connection code.\n`);
    }
  } catch (error) {
    process.stderr.write(error.code === 'EADDRINUSE'
      ? `Z Note AI bridge port ${port} is already in use. Close the other bridge process or configure another port.\n`
      : `Z Note MCP could not start: ${error.message}\n`);
    process.exitCode = 1;
  }
}
