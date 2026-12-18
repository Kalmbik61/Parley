/**
 * Сеть гостя на стенде (G53a): HTTP CONNECT-прокси только для Chromium участника, с задержкой и общей полосой на
 * каждое направление. Origin гостевой страницы не меняется, Bridge идёт в Relay напрямую. Только loopback и только стенд.
 */
import { createServer } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';

/**
 * Столько байтов ждут передачи в очереди направления — и источник встаёт на паузу. Летящие по сети сюда не входят:
 * иначе полосу ограничивала бы не скорость, а этот предел, делённый на задержку.
 */
const QUEUE_LIMIT = 256 * 1024;

export async function startThrottleProxy({ rttMs, bitsPerSecond }: { rttMs: number; bitsPerSecond: number }) {
  const bytesPerMs = bitsPerSecond / 8 / 1000;
  const sockets = new Set<Socket>();
  const down = { freeAt: 0 };
  const up = { freeAt: 0 };

  function forward(from: Socket, to: Socket, lane: { freeAt: number }) {
    const queue: Array<{ due: number; chunk: Buffer }> = [];
    let timer: NodeJS.Timeout | undefined;
    let paused: NodeJS.Timeout | undefined;
    let ended = false;
    const pump = () => {
      timer = undefined;
      while (queue.length && queue[0]!.due <= performance.now() + 0.5) {
        const { chunk } = queue.shift()!;
        if (!to.destroyed) to.write(chunk);
      }
      if (queue.length) timer = setTimeout(pump, queue[0]!.due - performance.now());
      else if (ended) to.end();
    };
    from.on('data', (chunk: Buffer) => {
      // Полоса: куски уходят один за другим; затем половина круга в пути.
      lane.freeAt = Math.max(lane.freeAt, performance.now()) + chunk.length / bytesPerMs;
      queue.push({ due: lane.freeAt + rttMs / 2, chunk });
      const waiting = (lane.freeAt - performance.now()) * bytesPerMs;
      if (waiting > QUEUE_LIMIT) {
        from.pause();
        clearTimeout(paused);
        paused = setTimeout(() => from.resume(), (waiting - QUEUE_LIMIT / 2) / bytesPerMs);
      }
      timer ??= setTimeout(pump, queue[0]!.due - performance.now());
    });
    from.on('end', () => { ended = true; if (!queue.length) to.end(); });
    from.on('close', () => { clearTimeout(timer); clearTimeout(paused); to.destroy(); });
    from.on('error', () => to.destroy());
  }

  const server = createServer((_request, response) => { response.writeHead(405).end(); });
  server.on('connect', (request, client: Socket, head: Buffer) => {
    const [host, port] = (request.url ?? '').split(':');
    if (host !== '127.0.0.1') { client.destroy(); return; }
    const upstream = connect(Number(port), host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      client.setNoDelay(true);
      upstream.setNoDelay(true);
      forward(client, upstream, up);
      forward(upstream, client, down);
      if (head.length) client.unshift(head);
    });
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => socket.destroy());
    }
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
