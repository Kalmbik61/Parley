/** Правило запуска колонки для проекта: своё у копии, иначе у общего пути. */
import type { ScheduleView } from '@parley/protocol';
import type { BoardProject } from './board-model.js';

export function columnRule(schedules: readonly ScheduleView[], project: BoardProject, column: 'in-progress' | 'review'): ScheduleView | undefined {
  if (project.inbox) return undefined;
  const rules = schedules.filter(row => row.kind === 'column' && row.columnKey === column);
  return rules.find(row => row.projectPath === project.projectPath)
    ?? rules.find(row => row.projectPath === project.key || project.paths.includes(row.projectPath));
}
