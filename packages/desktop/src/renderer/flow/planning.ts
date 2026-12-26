/** Цели и циклы проекта (этап 8): чтение у хоста и общий отказ записи. Их же читают фильтр и поля задачи. */
import { createContext, useContext, useEffect, useState } from 'react';
import { toast } from 'sonner';
import type { TaskMethodResults } from '@parley/protocol';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { useHostSupports } from '../lib/capabilities.js';
import type { FlowBridge } from './task-store.js';

export type HostGoal = TaskMethodResults['tasks.goals']['goals'][number];
export type HostCycle = TaskMethodResults['tasks.cycles']['cycles'][number];

/** `null` — хост этого не умеет: раздел и поле не показываются. */
export interface Planning { goals: readonly HostGoal[] | null; cycles: readonly HostCycle[] | null }

const NONE: Planning = { goals: null, cycles: null };
export const PlanningContext = createContext<Planning>(NONE);
export const usePlanningData = (): Planning => useContext(PlanningContext);

/** `seq` — позиция журнала проекта: чужая правка двигает её, и списки читаются заново. */
export function usePlanning(bridge: FlowBridge, projectId: string | null, seq: number): Planning {
  const goalsSupported = useHostSupports('tasks.goals');
  const cyclesSupported = useHostSupports('tasks.cycles');
  const [data, setData] = useState<Planning>(NONE);
  useEffect(() => {
    if (projectId === null) return;
    let stale = false;
    // Отказ чтения оставляет прежнее: раздел не пропадает из-под руки.
    if (goalsSupported) void bridge.call('tasks.goals', { projectId }).then(result => { if (!stale) setData(current => ({ ...current, goals: result.goals })); }, () => {});
    if (cyclesSupported) void bridge.call('tasks.cycles', { projectId }).then(result => { if (!stale) setData(current => ({ ...current, cycles: result.cycles })); }, () => {});
    return () => { stale = true; };
  }, [bridge, projectId, seq, goalsSupported, cyclesSupported]);
  return data;
}

/** В завершённый цикл задачу не добавляют. */
export const openCycles = (planning: Planning): readonly HostCycle[] | null => planning.cycles?.filter(cycle => cycle.state !== 'closed') ?? null;

/** Запись с причиной отказа на экране; `false` — не записано, набранное остаётся. */
export async function planningWrite(run: () => Promise<unknown>): Promise<'done' | 'conflict' | 'failed'> {
  try {
    await run();
    return 'done';
  } catch (error) {
    const { data, message } = decodeIpcError(error);
    const conflict = data?.['code'] === 'task-conflict';
    toast(conflict ? S.flow.panel.conflict : data?.['code'] === undefined ? message : S.flow.panel.failed);
    return conflict ? 'conflict' : 'failed';
  }
}
