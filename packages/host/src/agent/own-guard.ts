import type { IncomingMessage, ServerResponse } from 'node:http';
import { hasRestrictedSessionTools, readMap } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { hostText } from '../host-text.js';

type Route = (req: IncomingMessage, res: ServerResponse) => void;

/** Проверка прав по записи, на которую указывает токен канала агента. */
export async function hasRestrictedSessionToolsRef(ref: SessionRef): Promise<boolean> {
  const session = (await readMap(ref.projectPath, ref.workId)).sessions.find((candidate) => candidate.id === ref.sessionId);
  if (session === undefined) throw new Error(hostText('ownSessionCheckFailed').english);
  return hasRestrictedSessionTools(session);
}

/**
 * Сессии `own` и сессии по расписанию используют `/agent/tools` для отчёта и почты; там запись проверяет сам исполнитель.
 * Остальные маршруты канала получают 403 до чтения тела. Неизвестные права прерывают вызов.
 * Без токена или с чужим — маршрут отвечает сам (401), как прежде.
 */
export function refuseRestrictedSessions(
  route: Route,
  deps: {
    authenticate(req: IncomingMessage): SessionRef | undefined;
    hasRestrictedTools(ref: SessionRef): Promise<boolean>;
  },
): Route {
  return (req, res) => {
    const ref = deps.authenticate(req);
    if (ref === undefined) { route(req, res); return; }
    void deps.hasRestrictedTools(ref).then(
      (restricted) => {
        if (!restricted) { route(req, res); return; }
        reply(req, res, 403, { ok: false, error: { code: 'forbidden', message: hostText('ownSessionToolRefused').english } });
      },
      // Записи не прочесть — граница не проверена: маршрут не исполняется.
      () => reply(req, res, 503, { ok: false, error: { code: 'internal', message: hostText('ownSessionCheckFailed').english } }),
    );
  };
}

function reply(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void {
  if (!res.headersSent && !res.destroyed) {
    res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify(body));
  }
  req.resume();
}
