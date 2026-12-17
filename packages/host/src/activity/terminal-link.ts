/**
 * Связка «терминал codex → активность» (спека комнат Organic, 3.6). Менеджер PTY разбирает поток
 * сессий `provider: 'codex'` в сигналы (`pty/codex-terminal.ts`), сервис активности выводит из них
 * состояние. Друг про друга они не знают — их сводит эта функция, одна на хост и на тесты.
 */

import type { PtyManager } from '../pty/pty-manager.js';
import type { ActivityService } from './activity-service.js';

/** Подписывает сервис активности на процесс и сигналы codex; возвращает отписку. */
export function linkTerminalActivity(
  pty: Pick<PtyManager, 'on' | 'get'>,
  activity: Pick<
    ActivityService,
    'terminalStarted' | 'terminalSignal' | 'terminalStopped' | 'processStarted' | 'qwenStatus' | 'setTerminalStatus'
  >,
): () => void {
  const off = [
    // Ручка уже в `get()`: событие `start` идёт после регистрации процесса. Срок экранов старта и чистое состояние — у
    // codex с настоящим экраном; процесс без экрана (`headless`) и любой другой `provider` — обычный запуск процесса:
    // от него считаются срок экрана старта и «новые» строки журнала (`processStarted`).
    // The spawn time is taken before the spawn: a Qwen journal line stamped earlier is a past process's (spec 3.4).
    pty.on('start', (ref) => {
      activity.setTerminalStatus(ref, null);
      const handle = pty.get(ref);
      // Процесс без экрана (headless-адаптер) OSC не шлёт: регистрация — как обычный запуск процесса, без срока
      // экрана старта терминала. Реальный PTY, в том числе гостевой, этой метки не имеет и сигналы сохраняет.
      if (handle?.headless === true) activity.processStarted(ref, handle.startedAt, handle.provider);
      else if (handle?.provider === 'codex') activity.terminalStarted(ref);
      else activity.processStarted(ref, handle?.startedAt, handle?.provider);
    }),
    pty.on('signal', (ref, signal) => activity.terminalSignal(ref, signal)),
    // Qwen Code readiness and startup screens (OSC 7501); the pty manager reports only the current process.
    pty.on('program-status', (ref, status) => activity.qwenStatus(ref, status)),
    pty.on('terminal-status', (ref, status) => activity.setTerminalStatus(ref, status)),
    // Без состояния (не codex) `terminalStopped` ничего не делает.
    pty.on('exit', (ref) => {
      activity.setTerminalStatus(ref, null);
      activity.terminalStopped(ref);
    }),
  ];
  return () => {
    for (const unsubscribe of off) unsubscribe();
  };
}
