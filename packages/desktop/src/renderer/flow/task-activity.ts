/**
 * Задача глазами прежних правил доски: записи диспетчера, отчёты и цели ищутся по номеру карточки и `taken`, как у
 * карточки бэклога. Второй версии этих правил в окне нет.
 */
import { folderName } from '../sidebar/sort.js';
import { useBoardStore } from '../board/board-store.js';
import type { BoardCard } from '../board/board-model.js';
import type { FlowTask } from './task-model.js';

/** Пути того же проекта (связанные worktree): сессия-владелец может работать в любом из них. */
function sharedPaths(projectPath: string): string[] {
  const { slots } = useBoardStore.getState();
  const shared = slots.get(projectPath)?.snapshot?.sharedProjectPath;
  const paths = [...slots].filter(([, slot]) => shared !== undefined && slot.snapshot?.sharedProjectPath === shared).map(([path]) => path);
  return paths.length === 0 ? [projectPath] : paths;
}

export function taskCard(task: FlowTask, projectPath: string): BoardCard {
  // Карточку «Входящих» шлют в любой проект: по признаку собираются цели и идёт переезд перед `take`.
  const inbox = projectPath === useBoardStore.getState().inboxPath;
  // После сдачи запуск закрыт, и владельца у задачи нет: кто сдал (его отчёт и изменения), помнит снимок доски.
  const taken = task.taken ?? (task.column === 'review'
    ? useBoardStore.getState().slots.get(projectPath)?.snapshot?.items.find(item => item.id === task.number)?.taken
    : undefined);
  return {
    project: {
      key: projectPath, projectPath, paths: sharedPaths(projectPath), title: folderName(projectPath), inbox, live: true,
      // Снимок пустой: версию записи действия над карточкой берут из стора доски.
      snapshot: { projectPath, sharedProjectPath: projectPath, version: '', items: [] } as unknown as BoardCard['project']['snapshot'],
    },
    item: {
      id: task.number, title: task.title, details: task.description, checked: task.column === 'done', section: task.section,
      ...(taken === undefined || taken === null ? {} : { taken }),
      ...(task.column === 'review' && task.submittedAt ? { review: task.submittedAt } : {}),
    },
    state: task.column,
    index: 0,
    stored: true,
  };
}
