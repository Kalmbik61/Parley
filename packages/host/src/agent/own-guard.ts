import type { IncomingMessage, ServerResponse } from 'node:http';
import { isOwnSession, isTrustedGuest, readMap } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { hostText } from '../host-text.js';

type Route = (req: IncomingMessage, res: ServerResponse) => void;

/** Проверка прав по записи, на которую указывает токен канала агента. */
export async function isOwnSessionRef(ref: SessionRef): Promise<boolean> {
  return isOwnSession(await sessionOf(ref));
}

async function sessionOf(ref: SessionRef) {
  const session = (await readMap(ref.projectPath, ref.workId)).sessions.find((candidate) => candidate.id === ref.sessionId);
  if (session === undefined) throw new Error(hostText('ownSessionCheckFailed').english);
  return session;
}

const isGuest = (session: Awaited<ReturnType<typeof sessionOf>>): boolean =>
  Object.hasOwn(session, 'guestLaunch') || Object.hasOwn(session, 'guest');

export const GUEST_TOOL_REFUSED = 'Parley tools are unavailable to guest sessions.';

export async function isGuestSessionRef(ref: SessionRef): Promise<boolean> {
  return isGuest(await sessionOf(ref));
}

/** Гость в песочнице: доверенный гость (решение владельца при запуске) работает с инструментами как обычная сессия. */
const isSandboxed = (session: Awaited<ReturnType<typeof sessionOf>>): boolean => isGuest(session) && !isTrustedGuest(session);

export async function isSandboxedGuestRef(ref: SessionRef): Promise<boolean> {
  return isSandboxed(await sessionOf(ref));
}

/** Прямые маршруты недоступны гостю в песочнице и штатному own; неизвестные права дают отказ. */
export async function isRestrictedSessionRef(ref: SessionRef): Promise<boolean> {
  const session = await sessionOf(ref);
  return isSandboxed(session) || isOwnSession(session);
}

/**
 * Сессии `own` используют `/agent/tools` для отчёта и почты; там запись проверяет сам исполнитель.
 * Остальные маршруты канала получают 403 до чтения тела, в том числе для гостя. Неизвестные права прерывают вызов.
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
