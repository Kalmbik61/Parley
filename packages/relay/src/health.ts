import type http from 'node:http';
import { GUEST_RELAY_PROTOCOL_HEADER, GUEST_RELAY_PROTOCOL_VERSION } from '@parley/protocol/remote';

/** `GET /v1/health` → 200; любой другой HTTP-запрос — 404. Тело не содержит состояния. */
export function handleHttp(req: http.IncomingMessage, res: http.ServerResponse, guestMode: 'off' | 'external' | 'hosted' = 'off'): void {
  const path = (req.url ?? '').split('?')[0];
  const ok = req.method === 'GET' && path === '/v1/health';
  const body = ok ? '{"ok":true}' : '{"error":"not_found"}';
  res.writeHead(ok ? 200 : 404, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...(ok ? {
      'X-Parley-Guest-Mode': guestMode,
      ...(guestMode !== 'off' ? { [GUEST_RELAY_PROTOCOL_HEADER]: GUEST_RELAY_PROTOCOL_VERSION } : {}),
      ...(guestMode === 'hosted' ? { 'X-Parley-Guest-Client': '1' } : {}),
    } : {}),
  });
  res.end(body);
}
