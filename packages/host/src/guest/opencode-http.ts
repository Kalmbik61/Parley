import { execFile } from 'node:child_process';
import { Agent } from 'node:http';
import { createConnection, type Socket } from 'node:net';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const portNumber = (port: number) => Number.isSafeInteger(port) && port > 0 && port <= 65535;
const unavailable = () => new Error('OpenCode guest: the private server socket could not be verified');

/** Both ends are inspected before HTTP writes; checking a listening port alone has a takeover race. */
export function openCodeSocketProof(text: string, pid: number, port: number, clientPort: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !portNumber(port) || !portNumber(clientPort)) return false;
  const files: { name: string; state: string }[] = [];
  let owner = 0;
  let file: { name: string; state: string } | undefined;
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) { owner = Number(line.slice(1)); file = undefined; }
    else if (line.startsWith('f')) {
      file = owner === pid ? { name: '', state: '' } : undefined;
      if (file) files.push(file);
    } else if (line.startsWith('n') && file) file.name = line.slice(1);
    else if (line.startsWith('TST=') && file) file.state = line.slice(4);
  }
  const endpoint = `127.0.0.1:${port}`;
  const listeners = files.filter(value => value.state === 'LISTEN');
  return listeners.length === 1 && listeners[0]!.name === endpoint
    && files.some(value => value.state === 'ESTABLISHED' && value.name === `${endpoint}->127.0.0.1:${clientPort}`);
}

/** Host-only HTTP agent. A new connection never receives credentials until its actual peer is proved. */
export function createOpenCodeAgent(input: { port: number; pid: number; isAlive(): boolean }): Agent {
  if (!portNumber(input.port) || !Number.isSafeInteger(input.pid) || input.pid <= 0) throw unavailable();
  const agent = new Agent({ keepAlive: true, maxSockets: 2, maxFreeSockets: 1 });
  const pending = new Set<Socket>();
  let closed = false;
  // Node supports asynchronous createConnection through its callback, despite the synchronous return type.
  agent.createConnection = ((_options, done) => {
    const connect = async (): Promise<Socket> => {
      if (closed || !input.isAlive() || _options.host !== '127.0.0.1' || Number(_options.port) !== input.port) throw unavailable();
      const socket = createConnection({ host: '127.0.0.1', port: input.port });
      pending.add(socket);
      try {
        await new Promise<void>((resolve, reject) => {
          socket.setTimeout(3000, () => { socket.destroy(); reject(unavailable()); });
          socket.once('connect', resolve);
          socket.once('error', reject);
          socket.once('close', () => reject(unavailable()));
        });
        if (socket.localPort === undefined) throw unavailable();
        let verified = false;
        for (let attempt = 0; attempt < 5 && !verified && !closed && input.isAlive() && !socket.destroyed; attempt++) {
          const result = await exec('/usr/sbin/lsof', ['-nP', '-a', '-p', String(input.pid), `-iTCP:${input.port}`, '-FpcfnT'],
            { timeout: 2000, maxBuffer: 65536 });
          verified = openCodeSocketProof(result.stdout, input.pid, input.port, socket.localPort);
        }
        if (!verified || closed || !input.isAlive() || socket.destroyed) throw unavailable();
        socket.setTimeout(0);
        pending.delete(socket);
        return socket;
      } catch {
        pending.delete(socket);
        socket.destroy();
        throw unavailable();
      }
    };
    void connect().then(socket => done?.(null, socket), () => done?.(unavailable(), undefined as never));
    return undefined;
  }) as Agent['createConnection'];
  const destroy = agent.destroy.bind(agent);
  agent.destroy = () => { closed = true; for (const socket of pending) socket.destroy(); pending.clear(); destroy(); };
  return agent;
}
