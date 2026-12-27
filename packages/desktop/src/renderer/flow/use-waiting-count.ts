/** Число «Ждёт вас» проекта Flow для пункта в сайдбаре — тот же счёт, что на вкладке Overview. */
import { useEffect, useState } from 'react';
import type { ParleyBridge } from '../../shared/bridge.js';
import { useHostSupports } from '../lib/capabilities.js';
import type { BoardProject } from '../board/board-model.js';

const TICK_MS = 60_000;

/**
 * `null` — считать нечем (проект в файлах, старый хост). Своей подписки не заводит: перечитывает по новому снимку доски,
 * по `tasks.changed` чужой подписки и раз в минуту.
 */
export function useWaitingCount(bridge: Pick<ParleyBridge, 'call' | 'on'>, project: BoardProject | undefined): number | null {
  const needs = useHostSupports('tasks.needs');
  const transitions = useHostSupports('tasks.transition.get');
  const projectPath = needs && transitions ? project?.projectPath : undefined;
  const [count, setCount] = useState<{ path: string; value: number | null }>();
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (projectPath === undefined) return;
    const bump = (): void => setTick(value => value + 1);
    const timer = setInterval(bump, TICK_MS);
    const off = bridge.on('tasks.changed', bump);
    return () => { clearInterval(timer); off(); };
  }, [bridge, projectPath]);
  useEffect(() => {
    if (projectPath === undefined) return;
    let stale = false;
    void (async () => {
      const { mode, projectId } = await bridge.call('tasks.transition.get', { projectPath });
      const items = mode === 'db' ? (await bridge.call('tasks.needs', { projectId })).items : null;
      if (!stale) setCount({ path: projectPath, value: items === null ? null : items.filter(item => item.snoozedUntil === null).length });
    })().catch(() => {});
    return () => { stale = true; };
  }, [bridge, projectPath, project?.snapshot, tick]);
  return count !== undefined && count.path === projectPath ? count.value : null;
}
