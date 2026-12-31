/**
 * Чип «N shell» в тулбаре сессии и список выполняющихся команд её PTY (план shell-processes, этап C). Рядом с «N agents
 * running»: нет данных, хост без `processes.subscribe`, `available: false` или ноль процессов — чипа нет.
 * Пока список раскрыт, чип остаётся (иначе фокус клавиатуры потерялся бы вместе с кнопкой), а список
 * показывает загрузку, пустое или недоступное состояние. В строке — только безопасное имя (`ucomm`), время
 * работы и метрики; ни `title`, ни подсказок с чем-либо ещё. У Codex список помечен приблизительным.
 * Остановка — только у строки со `stoppable` и при `processes.stop` у хоста; что сигналить, решает хост.
 */

import { useEffect, useState } from 'react';
import { Activity, Square } from 'lucide-react';
import { toast } from 'sonner';
import { refKey } from '@parley/protocol';
import type { SessionProcess, SessionRef } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.js';
import { useSessionProcesses } from '../terminal/use-session-processes.js';
import { useHostSupports } from '../lib/capabilities.js';
import { cn } from '../lib/cn.js';
import { COMPACT_CHIP } from './compact-chip.js';

export interface SessionProcessesChipProps {
  bridge: ParleyBridge;
  sessionRef: SessionRef;
  /** Вкладка на экране и сессия живая — только тогда есть подписка. */
  active: boolean;
}

export function SessionProcessesChip({ bridge, sessionRef, active }: SessionProcessesChipProps): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const { phase, snapshot } = useSessionProcesses(bridge, sessionRef, active);
  const canStop = useHostSupports('processes.stop');
  // Команды, по которым остановка уже нажата: ключ — сессия и pid.
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  const session = refKey(sessionRef);
  const release = (key: string): void => setStopping((current) => new Set([...current].filter((other) => other !== key)));

  // Строка ушла из снимка — pid свободен, и новая команда с ним не должна встать с погашенной кнопкой.
  useEffect(() => {
    if (snapshot?.available !== true) return;
    const present = new Set(snapshot.processes.map((row) => `${refKey(snapshot.ref)}:${row.pid}`));
    const own = `${refKey(snapshot.ref)}:`;
    setStopping((current) => {
      const next = [...current].filter((key) => !key.startsWith(own) || present.has(key));
      return next.length === current.size ? current : new Set(next);
    });
  }, [snapshot]);

  const stop = (row: SessionProcess): void => {
    const key = `${session}:${row.pid}`;
    setStopping((current) => new Set(current).add(key));
    const refused = (): void => {
      release(key);
      toast(S.chat.processes.stopFailed(row.name));
    };
    bridge.call('processes.stop', { ref: sessionRef, pid: row.pid, elapsed: row.elapsed }).then((result) => {
      if (!result.stopped) refused();
    }, refused);
  };

  const count = snapshot?.available === true ? snapshot.processes.length : 0;
  if (!open && count === 0) return null;

  const rows = snapshot?.available === true ? snapshot.processes : [];
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" size="xs" variant="outline" data-testid="chat-processes" data-work-chip data-count={count} aria-label={S.chat.processes.chipLabel(count)} className={cn('shrink-0', COMPACT_CHIP)}>
          <Activity className="hidden size-3 @max-[784px]/toolbar:block" aria-hidden="true" />
          {S.chat.processes.chip(count)}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" data-testid="processes-popover" aria-label={S.chat.processes.title} className="w-72 p-2">
        {phase === 'loading' ? (
          <p data-testid="processes-loading" className="px-1 py-1 text-xs text-muted-foreground">{S.chat.processes.loading}</p>
        ) : phase !== 'ready' || snapshot?.available !== true ? (
          <p data-testid="processes-unavailable" className="px-1 py-1 text-xs text-muted-foreground">{S.chat.processes.unavailable}</p>
        ) : rows.length === 0 ? (
          <p data-testid="processes-empty" className="px-1 py-1 text-xs text-muted-foreground">{S.chat.processes.empty}</p>
        ) : (
          <ul aria-label={S.chat.processes.list} data-testid="processes-list" className="max-h-64 overflow-y-auto">
            {rows.map((row) => (
              <li key={row.pid} data-testid="processes-row" className="flex min-w-0 items-baseline gap-2 px-1 py-0.5 text-xs">
                <span className="min-w-0 flex-1 truncate font-mono">{row.name}</span>
                <span className="shrink-0 text-muted-foreground">{row.elapsed}</span>
                {row.cpuPct === null ? null : <span className="shrink-0 text-muted-foreground">{S.chat.processes.cpu(row.cpuPct)}</span>}
                {row.rssKb === null ? null : <span className="shrink-0 text-muted-foreground">{S.chat.processes.memory(row.rssKb)}</span>}
                {canStop && row.stoppable === true ? (
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    className="shrink-0 self-center"
                    aria-label={S.chat.processes.stop(row.name)}
                    disabled={stopping.has(`${session}:${row.pid}`)}
                    onClick={() => stop(row)}
                  >
                    <Square className="size-3" aria-hidden="true" />
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {snapshot?.approximate === true ? (
          <p data-testid="processes-approximate" className="mt-1 border-t border-border px-1 pt-1 text-xs text-muted-foreground">
            {S.chat.processes.approximate}
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
