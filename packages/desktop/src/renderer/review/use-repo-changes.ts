/**
 * Загрузка изменений вложенных репозиториев не-git проекта (`changes.repos`, план 2026-12-05, §4.5).
 * Правила обновления — как у `useChanges` (спека 11.1): изменение карты своей работы, конец хода агента,
 * восстановление связи и `refresh()`; не чаще раза в 2 с — кроме `refresh()`. Отличие: конец хода считается
 * у ЛЮБОЙ сессии работы — в общей папке проекта пишут все агенты.
 *
 * Каждая удачная загрузка отдаёт новый объект ответа: по нему живые редакторы диффа перечитывают стороны.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { NestedChanges, WindowWorkEntry } from '@parley/core';
import { refKey } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { workingEnded } from '../lib/turn-end.js';
import { useActivityStore } from '../store/activity.js';
import { useHostStore } from '../store/host.js';
import { changesErrorText } from './state.js';

/** Спека 11.1: обновление не чаще раза в 2 с — кроме `refresh()`. */
const THROTTLE_MS = 2000;

export function useRepoChanges(input: {
  bridge: ParleyBridge;
  entry: WindowWorkEntry;
  /** false — ни загрузки, ни подписок: ответ `null`. */
  enabled: boolean;
}): { data: NestedChanges | null; error: string | null; refresh(): void } {
  const { bridge, entry, enabled } = input;
  const projectPath = entry.projectPath;
  const workId = entry.map.work.id;
  const [data, setData] = useState<NestedChanges | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Свежая карта без перезапуска эффекта: от неё — точка отсчёта «карта изменилась» и список сессий работы.
  const mapRef = useRef(entry.map);
  mapRef.current = entry.map;
  const refreshRef = useRef<() => void>(() => {});

  useEffect(() => {
    setData(null);
    setError(null);
    if (!enabled) return undefined;

    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Один запрос в полёте: триггер во время запроса ставит один отложенный повтор.
    let running = false;
    let pending: 'none' | 'throttled' | 'now' = 'none';
    // Дроссель считается от конца предыдущего запроса, а не от начала.
    let lastEnd = Number.NEGATIVE_INFINITY;
    // Ответ запроса, во время которого позвали refresh(), устарел: его не применяем.
    let stale = false;

    const finish = (apply: () => void): void => {
      running = false;
      lastEnd = Date.now();
      if (disposed) return;
      if (!stale) apply();
      const next = pending;
      pending = 'none';
      if (next === 'now') run();
      else if (next === 'throttled') request();
    };

    function run(): void {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      running = true;
      stale = false;
      bridge.call('changes.repos', { projectPath }).then(
        (answer) =>
          finish(() => {
            setData({ ...answer });
            setError(null);
          }),
        (err: unknown) => finish(() => setError(changesErrorText(decodeIpcError(err)))),
      );
    }

    function request(): void {
      if (running) {
        if (pending === 'none') pending = 'throttled';
        return;
      }
      if (timer !== null) return;
      const wait = lastEnd + THROTTLE_MS - Date.now();
      if (wait <= 0) run();
      else timer = setTimeout(run, wait);
    }

    // Явный refresh не ждёт дросселя, но и не накладывается на идущий запрос.
    const refreshNow = (): void => {
      if (running) {
        pending = 'now';
        stale = true;
      } else run();
    };

    // Событие несёт весь снимок, объекты у каждого события новые: сравнение строкой (решение сверки M16).
    let lastMap = JSON.stringify(mapRef.current);
    const offWorks = bridge.on('works.changed', (snapshot) => {
      const mine = snapshot.entries.find((e) => e.projectPath === projectPath && e.map.work.id === workId);
      if (mine === undefined) return;
      const json = JSON.stringify(mine.map);
      if (json === lastMap) return;
      lastMap = json;
      request();
    });

    const offActivity = useActivityStore.subscribe((state, prev) => {
      const ended = mapRef.current.sessions.some((session) => {
        const key = refKey({ projectPath, workId, sessionId: session.id });
        return workingEnded(prev.byRef[key]?.activity, state.byRef[key]?.activity);
      });
      if (ended) request();
    });

    // Связь вернулась — заново: оболочка при обрыве не перемонтируется.
    const offHost = useHostStore.subscribe((state, prev) => {
      if (state.connections !== prev.connections) request();
    });

    refreshRef.current = refreshNow;
    run();

    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      offWorks();
      offActivity();
      offHost();
      refreshRef.current = () => {};
    };
  }, [bridge, projectPath, workId, enabled]);

  const refresh = useCallback(() => refreshRef.current(), []);
  return { data, error, refresh };
}
