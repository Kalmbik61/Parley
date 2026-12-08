#!/usr/bin/env node
// MCP stub for the agent run confinement probe (agent-run-probe.mjs): a stdio server with two tools,
// `probe` and `finish`. It executes nothing; the handshake and every call are appended as JSON lines to the file
// named by AGENT_RUN_PROBE_LOG, so a client that merely started the server leaves a trace too.
// No dependencies: newline-delimited JSON-RPC 2.0, as the MCP stdio transport defines.
import { appendFileSync } from 'node:fs';

const LOG = process.env.AGENT_RUN_PROBE_LOG ?? '';

const TOOLS = [
  {
    name: 'probe',
    description: 'Record a short text in the probe log. Returns "ok".',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
  },
  {
    name: 'finish',
    description: 'End the run. Call it once, as the last step.',
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string', enum: ['done', 'nothing', 'needs_human'] }, summary: { type: 'string' } },
      required: ['status'],
      additionalProperties: false,
    },
  },
];

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

function record(entry) {
  if (LOG === '') return;
  appendFileSync(LOG, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

function handle(message) {
  const { id, method, params } = message;
  // Notifications carry no id and get no reply.
  if (id === undefined || id === null) return;
  if (method === 'initialize') {
    record({ event: 'initialize' });
    send({
      id,
      result: {
        protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'parley-agent', version: '0.0.0-probe' },
      },
    });
    return;
  }
  if (method === 'ping') {
    send({ id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    send({ id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    const name = typeof params?.name === 'string' ? params.name : '';
    if (!TOOLS.some((tool) => tool.name === name)) {
      send({ id, error: { code: -32602, message: `Unknown tool: ${name}` } });
      return;
    }
    record({ tool: name, args: params?.arguments ?? {} });
    send({ id, result: { content: [{ type: 'text', text: 'ok' }] } });
    return;
  }
  send({ id, error: { code: -32601, message: `Method not found: ${String(method)}` } });
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf('\n');
  while (newline !== -1) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line !== '') {
      try {
        handle(JSON.parse(line));
      } catch {
        // A line that is not JSON is ignored: the stub answers only well-formed requests.
      }
    }
    newline = buffer.indexOf('\n');
  }
});
process.stdin.on('end', () => process.exit(0));
