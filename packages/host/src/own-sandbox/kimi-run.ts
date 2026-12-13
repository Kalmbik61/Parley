/**
 * Журнал Kimi живого запуска `own` (задача 12.8): `kimi -p` хуков не зовёт, поэтому ленту, активность и причину сбоя хост
 * берёт из `wire.jsonl` в `state`. Файл пишет агент: доверия нет ни к пути (`createKimiWire`), ни к содержимому — по нему
 * запуск можно только остановить.
 */

import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { workspaceKey } from '../kimi/date-provenance.js';
import { createKimiWire, KIMI_SESSION_ID, parleyCatalogChange, projectKimiWire, record, type KimiWireEvent, type WireRow } from '../kimi/native-wire.js';
import { cliLine, type OwnRunFault } from './run-fault.js';

const POLL_MS = 300;

export interface KimiRunWatch {
  /** Ход начался; журнал незнакомого вида — неизвестно, и запуск по нему не останавливают. */
  started(): boolean;
  fault(): OwnRunFault | null;
  /** Процесс вышел: дочитать журнал и снять наблюдение. */
  finish(): Promise<void>;
}

/** Причина, по которой продолжать запуск незачем. */
export function kimiRowFault(row: WireRow, clean: (text: string) => string = text => text, server?: string): OwnRunFault | null {
  if (parleyCatalogChange(row, server) === null) return { kind: 'tools', line: cliLine(clean(typeof row.error === 'string' ? row.error : '')) };
  if (row.type !== 'turn.ended' || row.agentId !== 'main' || row.reason !== 'failed') return null;
  const error = record(row.error);
  const status = record(error?.details)?.statusCode;
  if (status === 401) return { kind: 'sign-in' };
  if (status === 429) return { kind: 'limit' };
  return { kind: 'exited', code: 1, line: typeof error?.message === 'string' ? cliLine(clean(error.message)) : null };
}

export function watchKimiRun(input: {
  /** Дом Kimi в `state` и настоящий путь копии. */
  home: string; cwd: string;
  /** Разговор запуска найден: первый и единственный. */
  bound(sessionId: string): Promise<void>;
  event(sessionId: string, event: KimiWireEvent): void;
  /** Каждая строка журнала как есть: по ним считается расход читающего запуска. */
  row?(row: WireRow): void;
  /** Вырезает вход из строки ошибки раньше, чем она обрезана. */
  clean?(text: string): string;
  /** Имя сервера MCP, которым агент сдаёт работу; по умолчанию `parley`. */
  server?: string;
}): KimiRunWatch {
  const folder = path.join(input.home, 'sessions', workspaceKey(input.cwd));
  let wire: Awaited<ReturnType<typeof createKimiWire>> | undefined;
  let sessionId: string | undefined;
  let fault: OwnRunFault | null = null;
  let turn: 'none' | 'open' | 'ended' = 'none';
  let blind = false;
  let reading: Promise<void> | undefined;

  async function read(): Promise<void> {
    if (sessionId === undefined) {
      sessionId = (await readdir(folder).catch(() => [] as string[])).find(name => KIMI_SESSION_ID.test(name));
      if (sessionId === undefined) return;
      await input.bound(sessionId);
    }
    wire ??= await createKimiWire({ home: input.home, cwd: input.cwd, sessionId }, { exactHome: true });
    for (;;) {
      const { rows, more, limitation } = await wire.read();
      blind ||= limitation !== undefined;
      for (const row of rows) {
        fault ??= kimiRowFault(row, input.clean, input.server);
        input.row?.(row);
        const event = projectKimiWire(row);
        if (event === undefined) continue;
        if (event.kind === 'prompt' || event.kind === 'working') turn = 'open';
        if (event.kind === 'end') turn = 'ended';
        input.event(sessionId, event);
      }
      if (more !== true) return;
    }
  }
  // Сбой чтения запуску не мешает: ленты не будет, итог решат `report`, выход процесса и предел времени.
  const tick = (): Promise<void> => (reading ??= read().catch(() => { blind = true; }).finally(() => { reading = undefined; }));
  const timer = setInterval(() => void tick(), POLL_MS);
  timer.unref();

  return {
    started: () => blind || turn !== 'none',
    fault: () => fault,
    async finish() {
      clearInterval(timer);
      await reading;
      await tick();
      if (turn === 'open' && sessionId !== undefined) input.event(sessionId, { kind: 'end', reason: 'interrupted', at: Date.now() });
    },
  };
}
