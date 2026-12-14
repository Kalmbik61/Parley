/**
 * Инструменты Parley — в первом запросе запуска общей песочницы (задача 12.5г) и своего провайдера с toolsUpFront.
 * Claude Code шлёт первый запрос, не дожидаясь сервера MCP, а агент за промежуточным адресом видит набор инструментов
 * только этого запроса: без `report`
 * он кончал ход молча. Поэтому хост придерживает ответ на первый `UserPromptSubmit` запуска, пока сервер MCP сессии не
 * получил `tools/list`, но не дольше `FIRST_TURN_LIMIT_MS`.
 *
 * Задерживается только ответ CLI: событие журнал, лента и письма получают сразу. Придерживается один хук на запуск.
 *
 * Qwen (12.9) зовёт этот хук уже после старта сервера, поэтому без инструментов ход не начинается вовсе (`block`), а до
 * ответа хост успевает вернуть файл проекта, который CLI переписал на старте (`FirstTurnGate`).
 */

import { refKey, type SessionRef } from '@parley/protocol';
import type { Log } from '../log.js';
import type { HookResponse } from './decisions.js';
import type { HookRequest } from './hook-server.js';

/** Сколько ждём инструменты: заметно меньше срока самого хука. */
export const FIRST_TURN_LIMIT_MS = 5000;
/** Пауза после ответа на `tools/list`: CLI ещё принимает список. */
export const FIRST_TURN_SETTLE_MS = 150;

export interface FirstTurnHold {
  /** Запрос, чей ответ придерживается до инструментов; не наш случай — тот же самый. */
  wrap(request: HookRequest): HookRequest;
  /** Хост ответил серверу MCP сессии на `tools/list`. */
  toolsListed(ref: SessionRef): void;
  /** Процесс сессии кончился: следующий запуск ждёт заново. */
  forget(ref: SessionRef): void;
  /** Остановка хоста: придержанные ответы уходят сразу, новые не придерживаются. */
  stop(): void;
}

/** Что ещё решается до первого запроса запуска к модели. */
export interface FirstTurnGate {
  /** Сделать до ответа; сбой — забота того, кто делает: ответ уходит всё равно. */
  before(): Promise<void>;
  /** Инструментов так и нет: ход не начат. */
  blocked(): void;
}

interface Launch {
  /** Когда ответили на первый `tools/list`. */
  listedAt?: number;
  /** Первый хук уже прошёл (по готовности или по пределу): остальные не ждут. */
  passed: boolean;
  /** Идущее удержание: `release` отдаёт ответ, `listed` переставляет таймер на конец паузы. */
  held?: { release(): void; listed(): void };
}

export function createFirstTurnHold(deps: { log: Log; now?(): number; gate?(ref: SessionRef): FirstTurnGate | undefined }): FirstTurnHold {
  const now = deps.now ?? Date.now;
  const launches = new Map<string, Launch>();
  let stopped = false;

  const launchOf = (ref: SessionRef): Launch => {
    const key = refKey(ref);
    let launch = launches.get(key);
    if (launch === undefined) launches.set(key, (launch = { passed: false }));
    return launch;
  };

  return {
    wrap(request) {
      if (stopped || (request.journal !== true && request.holdFirstTurn !== true) || request.body['hook_event_name'] !== 'UserPromptSubmit') return request;
      const launch = launchOf(request.ref);
      if (launch.passed || launch.held !== undefined) return request;
      const startedAt = now();
      const settledIn = (): number => (launch.listedAt === undefined ? Infinity : launch.listedAt + FIRST_TURN_SETTLE_MS - now());
      const gate = deps.gate?.(request.ref);
      if (settledIn() <= 0 && gate === undefined) {
        launch.passed = true;
        return request;
      }

      const before = gate?.before().catch(() => {});
      let reply: HookResponse | undefined;
      let blocked: HookResponse | undefined;
      let open = false;
      let abandoned: (() => void) | undefined;
      let timer: NodeJS.Timeout | undefined;
      const send = (): void => {
        if (open && reply !== undefined) request.respond(blocked ?? reply);
      };
      const release = (): void => {
        clearTimeout(timer);
        delete launch.held;
        launch.passed = true;
        const answer = (): void => { open = true; send(); };
        if (before === undefined) answer();
        else void before.then(answer);
      };
      const arm = (): void => {
        clearTimeout(timer);
        const limitIn = startedAt + FIRST_TURN_LIMIT_MS - now();
        timer = setTimeout(() => {
          if (launch.listedAt === undefined) {
            deps.log.warn('first turn hold: the MCP server has not listed its tools in time, the hook is answered without them', { ref: request.ref });
            if (gate !== undefined) {
              blocked = { decision: 'block', reason: 'the Parley tools did not start' };
              gate.blocked();
            }
          }
          release();
        }, Math.max(0, Math.min(settledIn(), limitIn)));
      };
      launch.held = { release, listed: arm };
      arm();
      // Слушатель обрыва у запроса один: свой ставим здесь, чужой (лента, письма) зовём из него.
      request.onAbandon(() => {
        clearTimeout(timer);
        delete launch.held;
        abandoned?.();
      });

      return {
        ...request,
        respond(json) {
          reply ??= json;
          send();
        },
        answered: () => reply !== undefined || request.answered(),
        onAbandon(listener) {
          abandoned = listener;
        },
      };
    },
    toolsListed(ref) {
      const launch = launchOf(ref);
      if (launch.listedAt !== undefined) return;
      launch.listedAt = now();
      launch.held?.listed();
    },
    forget(ref) {
      const key = refKey(ref);
      launches.get(key)?.held?.release();
      launches.delete(key);
    },
    stop() {
      stopped = true;
      for (const launch of launches.values()) launch.held?.release();
      launches.clear();
    },
  };
}
