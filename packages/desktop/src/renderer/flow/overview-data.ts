/**
 * Данные Overview с хоста: «Ждёт вас», «Изменилось», недели и расход. Читаются заново по позиции журнала; раз в минуту —
 * тоже: 72 часа, полночь и конец отсрочки наступают без событий.
 */
import { useEffect, useState } from 'react';
import type { TaskMethodResults } from '@parley/protocol';
import { useHostSupports } from '../lib/capabilities.js';
import type { FlowBridge } from './task-store.js';

export interface OverviewData {
  needs: TaskMethodResults['tasks.needs']['items'];
  updates: Pick<TaskMethodResults['tasks.updates'], 'rows' | 'more'>;
  /** `null` — ещё не прочитано. */
  overview: TaskMethodResults['tasks.overview'] | null;
  now: number;
}

const EMPTY: Omit<OverviewData, 'now'> = { needs: [], updates: { rows: [], more: 0 }, overview: null };
const TICK_MS = 60_000;

/**
 * `supported: false` — старый хост: раздела нет. «Ждёт вас» читается всегда — по нему число на вкладке; остальное только
 * пока `shown`: расход и недели хост считает заново на каждый запрос, доске они не нужны.
 */
export function useOverview(bridge: FlowBridge, projectId: string | null, seq: number, shown: boolean): OverviewData & { supported: boolean } {
  const needsSupported = useHostSupports('tasks.needs');
  const overviewSupported = useHostSupports('tasks.overview');
  const supported = needsSupported && overviewSupported;
  const [data, setData] = useState(EMPTY);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!supported) return;
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [supported]);
  useEffect(() => {
    if (projectId === null || !supported) return;
    let stale = false;
    const put = (part: Partial<typeof EMPTY>): void => { if (!stale) setData(current => ({ ...current, ...part })); };
    // Отказ одного чтения оставляет прежнее и не гасит остальные.
    void bridge.call('tasks.needs', { projectId }).then(result => put({ needs: result.items }), () => {});
    return () => { stale = true; };
  }, [bridge, projectId, seq, now, supported]);
  useEffect(() => {
    if (projectId === null || !supported || !shown) return;
    let stale = false;
    const put = (part: Partial<typeof EMPTY>): void => { if (!stale) setData(current => ({ ...current, ...part })); };
    void bridge.call('tasks.updates', { projectId }).then(result => put({ updates: result }), () => {});
    void bridge.call('tasks.overview', { projectId }).then(result => put({ overview: result }), () => {});
    return () => { stale = true; };
  }, [bridge, projectId, seq, now, supported, shown]);
  return { ...data, now, supported };
}
