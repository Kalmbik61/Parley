import { request, type ClientRequest } from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import { createOpenCodeAgent } from './opencode-http.js';

type Json = Record<string, unknown>;
const error = () => new Error('OpenCode guest: the private API connection failed');

/** No redirects or generic URLs: every authenticated request uses the proved child's connected socket. */
export function createOpenCodeClient(input: { port: number; pid: number; password: string; isAlive(): boolean }) {
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(input.password)) throw error();
  const agent = createOpenCodeAgent(input);
  const requests = new Map<ClientRequest, (error: Error) => void>();
  let closed = false;
  const authorization = 'Basic ' + Buffer.from(`opencode:${input.password}`).toString('base64');
  const options = (path: string, authenticated = true) => {
    if (closed || !/^\/api\/[a-zA-Z0-9_/?=&%.-]+$/.test(path) || path.includes('..')) throw error();
    return { host: '127.0.0.1', port: input.port, path, agent,
      headers: { 'Content-Type': 'application/json', ...(authenticated ? { Authorization: authorization } : {}) } };
  };
  const close = () => {
    if (closed) return;
    closed = true;
    for (const [req, reject] of requests) { reject(error()); req.destroy(error()); }
    requests.clear(); agent.destroy();
  };
  return {
    close,
    request(method: 'GET' | 'POST' | 'DELETE', path: string, body?: Json, authenticated = true): Promise<{ status: number; data: unknown }> {
      return new Promise((resolve, reject) => {
        let opts;
        try { opts = options(path, authenticated); } catch { reject(error()); return; }
        const req = request({ ...opts, method }, response => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > 4 * 1024 * 1024) { req.destroy(error()); return; }
            chunks.push(chunk);
          });
          response.once('error', () => reject(error()));
          response.once('end', () => {
            try {
              const text = Buffer.concat(chunks).toString('utf8');
              resolve({ status: response.statusCode ?? 0, data: text === '' ? undefined : JSON.parse(text) });
            } catch { reject(error()); }
          });
        });
        requests.set(req, reject);
        req.once('close', () => requests.delete(req));
        req.once('error', () => reject(error()));
        req.setTimeout(10_000, () => req.destroy(error()));
        req.end(body === undefined ? undefined : JSON.stringify(body));
      });
    },
    events(onEvent: (event: Json) => Promise<void>, onFailure: () => void): Promise<void> {
      return new Promise((resolve, reject) => {
        let ready = false;
        let buffer = '';
        let chain = Promise.resolve();
        const fail = () => { if (closed) return; reject(error()); close(); onFailure(); };
        const timer = setTimeout(fail, 10_000);
        const req = request({ ...options('/api/event'), headers: { Authorization: authorization, Accept: 'text/event-stream' } }, response => {
          if (response.statusCode !== 200 || !response.headers['content-type']?.startsWith('text/event-stream')) { fail(); return; }
          const decoder = new StringDecoder('utf8');
          response.on('data', (chunk: Buffer) => {
            buffer += decoder.write(chunk);
            if (buffer.length > 1024 * 1024) { fail(); return; }
            let delimiter: RegExpExecArray | null;
            while ((delimiter = /\r?\n\r?\n/.exec(buffer)) !== null) {
              const block = buffer.slice(0, delimiter.index);
              buffer = buffer.slice(delimiter.index + delimiter[0].length);
              const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
              if (data === '') continue;
              try {
                const event: unknown = JSON.parse(data);
                if (!event || typeof event !== 'object' || Array.isArray(event)) throw error();
                const value = event as Json;
                if (value.type === 'server.connected') { ready = true; clearTimeout(timer); resolve(); }
                chain = chain.then(() => onEvent(value)).catch(fail);
              } catch { fail(); return; }
            }
          });
          response.once('error', fail);
          response.once('end', fail);
        });
        requests.set(req, reject);
        req.once('close', () => { requests.delete(req); clearTimeout(timer); if (!ready && !closed) fail(); });
        req.once('error', fail);
        req.end();
      });
    },
  };
}
