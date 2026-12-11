import type { IncomingMessage, ServerResponse } from 'node:http';
import { isOwnSession, readMap } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { hostText } from '../host-text.js';

type Route = (req: IncomingMessage, res: ServerResponse) => void;

/** Сессия `own` по записи в карте (`isOwnSession`: доска и копия), а не по окружению процесса MCP (задача 11.3 плана agents v2). */
export async function isOwnSessionRef(ref: SessionRef): Promise<boolean> {
  const session = (await readMap(ref.projectPath, ref.workId)).sessions.find((candidate) => candidate.id === ref.sessionId);
  return session !== undefined && isOwnSession(session);
}

/**
 * Отказ сессии `own` на маршрутах канала агента (задача 11.3 плана agents v2, Р10). Граница — запись сессии в карте
 * (`isOwn` по токену), а не профиль инструментов в окружении процесса MCP: его агент мог бы подменить. Из всего канала
 * сессии `own` нужны только `report`, `check_inbox` и `wait_for`; они идут маршрутом `/agent/tools`, который этим
 * отказом не оборачивается — там запись проверяет сам исполнитель инструментов (`createToolRunner`). Остальные маршруты
 * (браузер, создание сессий и роя, рецепты, замена агента, попытки, строки провайдеров) получают 403 до чтения тела.
 * Без токена или с чужим — маршрут отвечает сам (401), как прежде.
 */
export function refuseOwnSessions(
  route: Route,
  deps: {
    authenticate(req: IncomingMessage): SessionRef | undefined;
    isOwn(ref: SessionRef): Promise<boolean>;
  },
): Route {
  return (req, res) => {
    const ref = deps.authenticate(req);
    if (ref === undefined) { route(req, res); return; }
    void deps.isOwn(ref).then(
      (own) => {
        if (!own) { route(req, res); return; }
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
