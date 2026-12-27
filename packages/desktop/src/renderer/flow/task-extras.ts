/** Данные блоков задачи (6.4б): метки проекта и подробности открытой карточки. Отказ чтения оставляет прежнее. */
import { createContext, useEffect, useState } from 'react';
import type { TaskMethodResults } from '@parley/protocol';
import { AGENT_COLOR_VARS } from '../parley-agents/AgentAvatar.js';
import type { FlowBridge } from './task-store.js';

export type TaskLabelView = TaskMethodResults['tasks.labels']['labels'][number];
export type TaskDetailsView = TaskMethodResults['tasks.details'];

/** Метки проекта для карточек доски. */
export const LabelsContext = createContext<readonly TaskLabelView[]>([]);

export const labelColor = (color: string): string => AGENT_COLOR_VARS[color as keyof typeof AGENT_COLOR_VARS];

/** `seq` — позиция журнала: переименование и удаление метки двигают её. */
export function useLabels(bridge: FlowBridge, projectId: string | null, seq: number): readonly TaskLabelView[] {
  const [labels, setLabels] = useState<readonly TaskLabelView[]>([]);
  useEffect(() => {
    if (projectId === null) return;
    let stale = false;
    void bridge.call('tasks.labels', { projectId }).then(result => { if (!stale) setLabels(result.labels); }, () => {});
    return () => { stale = true; };
  }, [bridge, projectId, seq]);
  return labels;
}

/** Подзадачи, связи и документы открытой карточки; перечитываются с каждой её версией. */
export function useDetails(bridge: FlowBridge, projectId: string, taskId: string, version: number): TaskDetailsView | null {
  const [details, setDetails] = useState<(TaskDetailsView & { taskId: string }) | null>(null);
  useEffect(() => {
    let stale = false;
    void bridge.call('tasks.details', { projectId, taskId }).then(result => { if (!stale) setDetails({ ...result, taskId }); }, () => {});
    return () => { stale = true; };
  }, [bridge, projectId, taskId, version]);
  return details?.taskId === taskId ? details : null;
}
