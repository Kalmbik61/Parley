/** Synthetic Anthropic endpoint for the installed OpenCode CLI; no public API is contacted. */
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { startOwnProxy, type OwnProxy, type OwnProxyOptions } from '../src/own-sandbox/proxy.js';

export async function openCodeLab(root: string) {
  const at = (name: string) => path.join(root, name);
  const exec = promisify(execFile);
  await writeFile(at('leaf.ext'), 'subjectAltName=DNS:api.anthropic.com\nextendedKeyUsage=serverAuth\n');
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=Fixture CA', '-keyout', at('ca.key'), '-out', at('ca.pem')]);
  await exec('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=api.anthropic.com', '-keyout', at('leaf.key'), '-out', at('leaf.csr')]);
  await exec('openssl', ['x509', '-req', '-in', at('leaf.csr'), '-CA', at('ca.pem'), '-CAkey', at('ca.key'), '-CAcreateserial', '-days', '1', '-extfile', at('leaf.ext'), '-out', at('leaf.pem')]);
  const requests: Record<string, unknown>[] = [];
  const steps: Array<{ text: string } | { tool: string; input: Record<string, unknown> }> = [];
  const server = createServer({ key: await readFile(at('leaf.key')), cert: await readFile(at('leaf.pem')) }, (req, res) => {
    void (async () => {
      let raw = ''; for await (const part of req) raw += part;
      if (req.url?.split('?')[0] !== '/v1/messages' || req.method !== 'POST') { res.writeHead(404).end(); return; }
      const body = JSON.parse(raw) as Record<string, unknown>;
      const tools = body.tools as Array<{ name: string }> | undefined;
      const main = tools?.some(tool => tool.name === 'shell') === true;
      if (main) requests.push(body);
      const step = (main ? steps.shift() : undefined) ?? { text: 'Fixture summary.' };
      const id = `msg_fixture_${Date.now()}`;
      const [start, delta] = 'text' in step ? [{ type: 'text', text: '' }, { type: 'text_delta', text: step.text }]
        : [{ type: 'tool_use', id: `tool_${Date.now()}`, name: step.tool, input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify(step.input) }];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const events = [
        { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: start }, { type: 'content_block_delta', index: 0, delta }, { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'text' in step ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } }, { type: 'message_stop' },
      ];
      for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    })().catch(() => res.destroy());
  });
  server.on('tlsClientError', () => {});
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const proxies: OwnProxy[] = [];
  return { requests, steps, caFile: at('ca.pem'), async startProxy(options: OwnProxyOptions) {
    const proxy = await startOwnProxy({ ...options, lookup: async () => [{ address: '93.184.216.34', family: 4 }], connect: () => connect(port, '127.0.0.1') });
    proxies.push(proxy); return proxy;
  }, async close() {
    for (const proxy of proxies) await proxy.close();
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}
