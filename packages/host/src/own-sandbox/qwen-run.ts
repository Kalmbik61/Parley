/**
 * Причина сбоя запуска Qwen под общей песочницей (задача 12.9). `qwen -p` при отказе службы хуков не зовёт, поэтому причину
 * хост читает в выводе CLI. Туда же попадает и текст агента: по выводу запуск можно только остановить, не принять.
 */

import { cliLine, cliLines, type OwnRunFault } from './run-fault.js';

/** С какой попытки повтор после 429 — уже предел, а не помеха: к этому времени CLI прождал около трёх минут. */
export const QWEN_LIMIT_ATTEMPT = 3;

/** Сервер Parley не отдал инструменты к первому ходу, и хост ход не начал (`first-turn-hold.ts`). */
export const NO_TOOLS: OwnRunFault = { kind: 'tools', line: '' };

/** Последняя строка вывода, если она что-то говорит. Обёртка `[API Error: …]` снята. */
function lastLine(tail: string): string | null {
  const line = cliLines(tail).findLast(part => part !== '') ?? '';
  return line === '' ? null : cliLine(/^\[API Error: (.*)\]$/.exec(line)?.[1] ?? line);
}

/** Живой запуск ждёт службу: последняя строка — очередной повтор. Вывод после неё — ход продолжился. */
export function qwenWaitFault(tail: string): OwnRunFault | null {
  const line = lastLine(tail) ?? '';
  const attempt = Number(/^Retrying in \d+s \(attempt (\d+)\/\d+\)/.exec(line)?.[1] ?? 0);
  return attempt >= QWEN_LIMIT_ATTEMPT ? { kind: 'limit', line } : null;
}

/** Сервер MCP Parley не поднялся: Qwen об этом предупреждает и продолжает без инструментов. */
export function qwenToolsFault(tail: string): OwnRunFault | null {
  const failed = cliLines(tail).find(line => /^Warning: MCP server\(s\) failed to start: .*\bparley\b/.test(line));
  return failed === undefined ? null : { kind: 'tools', line: cliLine(failed.replace(/^Warning: /, '').replace(/ Continuing with .*/, '')) };
}

/** CLI вышел, а работа не сдана. `refused` — прокси отклонил обновление входа. */
export function qwenExitFault(code: number, tail: string, refused: boolean): OwnRunFault {
  const tools = qwenToolsFault(tail);
  if (tools !== null) return tools;
  if (code === 0) return { kind: 'unreported' };
  const line = lastLine(tail);
  if (line !== null && /^(You've used up your (weekly )?credits|Quota exhausted: )/.test(line)) return { kind: 'limit', line };
  return refused ? { kind: 'sign-in' } : { kind: 'exited', code, line };
}
