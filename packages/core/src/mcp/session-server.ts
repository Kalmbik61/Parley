// Сервер MCP сессии (ветка `server.ts` после запуска и помощника): из окружения процесса, с исполнителем инструментов.

import { loadConfig as loadParleyConfig } from '../config.js';
import { OWN_SANDBOX_ENV } from '../work/own-adapter.js';
import { contextFromEnv } from './context.js';
import { createRemoteToolRunner, launchOf } from './remote-tools.js';
import { createParleyServer, createToolRunner } from './tools.js';

/** Отказ старта под общей песочницей без канала к хосту: в stderr процесса и в код выхода `server.ts`. */
export const OWN_SANDBOX_NO_CHANNEL = 'this run is inside the Parley own sandbox and has no channel to the host; refusing to start';

export interface SessionServerDeps {
  /** Чтение настроек Parley; подменяют тесты (шпион: под общей песочницей вызова быть не должно). */
  loadConfig?: typeof loadParleyConfig;
}

/**
 * Сервер сессии. Под общей песочницей (`PARLEY_OWN_SANDBOX=1`, Р8 спеки `2026-12-11-own-sandbox-design.md`, задача 12.4)
 * он только канал к хосту: настройки Parley не читаются (`loadConfig` — дом человека, под песочницей закрыт; нужное
 * приходит окружением), запасного местного исполнителя нет, профиль инструментов — `own`; без канала агента или id сессии
 * — отказ старта с причиной, а не прямое чтение карты. Границу держит запись сессии на хосте (`isOwnSession`), признак в
 * окружении — только чтобы сервер не искал обход и падал понятно.
 */
export async function createSessionServer(env: NodeJS.ProcessEnv = process.env, deps: SessionServerDeps = {}): Promise<ReturnType<typeof createParleyServer>> {
  if (env[OWN_SANDBOX_ENV] === '1') {
    const context = { ...contextFromEnv(env), toolProfile: 'own' as const };
    if (context.agent === undefined || context.sessionId === null) throw new Error(OWN_SANDBOX_NO_CHANNEL);
    return createParleyServer(context, createRemoteToolRunner(context.agent, launchOf(context)));
  }
  // Потолок писем живёт в настройках, а не в окружении: сервер читает их сам
  // при старте, на время жизни процесса значение не меняется (4.7).
  const { config } = await (deps.loadConfig ?? loadParleyConfig)();
  const context = {
    ...contextFromEnv(env),
    messageRate: config.messageRate,
    resumeRate: config.resumeRate,
    worktreeRoot: config.worktreeRoot,
  };
  // Сессия запущена хостом (есть канал агента и id): инструменты исполняет он, и этот процесс карту не открывает
  // (спека хранилища 6.3). Без канала или сессии (старая, запущенная человеком или не Parley) — прежний путь,
  // прямое чтение карты (6.5). Хост прежней сборки отвечает на `/agent/tools` 404 (сразу после обновления он ещё
  // старый, а этот сервер уже новый): тогда удалённый исполнитель до конца процесса отдаёт всё запасному — тому же
  // местному исполнителю, что у сессии без канала, — вместо отказа каждому инструменту до перезапуска хоста (6.5).
  return context.agent !== undefined && context.sessionId !== null
    ? createParleyServer(context, createRemoteToolRunner(context.agent, launchOf(context), { fallback: createToolRunner(context) }))
    : createParleyServer(context);
}
