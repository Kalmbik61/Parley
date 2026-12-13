/**
 * Добивание процессов общей песочницы `own` после остановки (Р9 спеки `docs/specs/2026-12-11-own-sandbox-design.md`,
 * задача 12.6): `killGroup` не достаёт процессы, ушедшие в свою группу или сессию (`setsid`, `detached`, ppid 1), а они
 * остаются в песочнице запуска. Помощник `parley-own-reaper` (`packages/host/native/own-reaper.c`) находит их по метке
 * запуска `RUN_SERVICE`, сразу останавливает (`SIGSTOP`: остановленный не делает fork — цепочка fork не уходит, 12.6b),
 * сверяет членство и время старта pid и, когда новых членов нет, шлёт замороженным `SIGKILL`; повторяет, пока членов нет.
 */

import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ownSandboxRunService } from '@parley/core';

/**
 * Собранный помощник: `dist/bin` хоста (`scripts/build-own-reaper.mjs`). Путь один и тот же из `src/pty` (тесты) и
 * `dist/pty` (сборка), в приложении — `Contents/Resources/host/dist/bin`.
 */
export const OWN_REAPER_PATH = fileURLToPath(new URL('../../dist/bin/parley-own-reaper', import.meta.url));

/** Предел на один вызов помощника: проход занимает миллисекунды, свой срок у помощника — 5 с (`DEADLINE_MS`). */
const REAP_TIMEOUT_MS = 10_000;
const RUN_SERVICE_PREFIX = 'dev.parley.own.';

export type OwnReapResult =
  | { ok: true; killed: number; left: 0 }
  | { ok: false; killed?: number; left?: number; error: string };

/**
 * Есть ли помощник: только macOS и только собранный. Без него запуск общей песочницы должен отказывать — процессы
 * агента пережили бы остановку (проверка — в запуске, задача 12.4).
 */
export function ownReaperAvailable(helper: string = OWN_REAPER_PATH): boolean {
  if (process.platform !== 'darwin') return false;
  try {
    accessSync(helper, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Метка того же формата, что выдаёт core (`ownSandboxRunService`): иначе помощник не вызывается. */
function validRunService(runService: string): boolean {
  if (!runService.startsWith(RUN_SERVICE_PREFIX)) return false;
  try {
    return ownSandboxRunService(runService.slice(RUN_SERVICE_PREFIX.length)) === runService;
  } catch {
    return false;
  }
}

/**
 * Добить процессы песочницы запуска с меткой `runService`. Не бросает: любой сбой (нет помощника, неверная метка,
 * остаток к сроку помощника, срок вызова) — `ok: false` с причиной: остановка из-за него не падает, а захват копии
 * по ней отказывает (`SessionsService.ownReapFailure`, 12.6b).
 */
export function reapOwnSandbox(runService: string, helper: string = OWN_REAPER_PATH): Promise<OwnReapResult> {
  if (!validRunService(runService)) return Promise.resolve({ ok: false, error: `bad run service ${JSON.stringify(runService)}` });
  if (!ownReaperAvailable(helper)) return Promise.resolve({ ok: false, error: `own reaper not available at ${helper}` });
  return new Promise((resolve) => {
    execFile(helper, [runService], { timeout: REAP_TIMEOUT_MS, killSignal: 'SIGKILL', env: {} }, (error, stdout, stderr) => {
      const counts = /^killed=(\d+) left=(\d+) passes=\d+$/m.exec(stdout);
      const killed = counts === null ? undefined : Number(counts[1]);
      const left = counts === null ? undefined : Number(counts[2]);
      if (error === null && killed !== undefined && left === 0) {
        resolve({ ok: true, killed, left: 0 });
        return;
      }
      const reason = stderr.trim() || (error === null ? `unexpected output ${JSON.stringify(stdout.trim())}` : error.message);
      resolve({
        ok: false,
        ...(killed === undefined ? {} : { killed }),
        ...(left === undefined ? {} : { left }),
        error: left !== undefined && left > 0 ? `${left} sandbox process(es) left after all passes` : reason,
      });
    });
  });
}
