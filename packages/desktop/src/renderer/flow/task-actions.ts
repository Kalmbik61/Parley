/**
 * Записи задач доски: перенос с вопросом там, где он меняет чужую работу, приёмка, возврат с замечанием и приоритет.
 * Карточка встаёт на место сразу; при отказе список перечитывается, а причина показывается. Повтора нет.
 */
import { toast } from 'sonner';
import { decideTaskMove, type TaskMoveState } from '@parley/core/task-move';
import type { TaskColumn } from '@parley/core';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { moveOption, type MoveNames } from './move-text.js';
import { moveNeighbours } from './filters.js';
import { tasksByColumn, type FlowTask } from './task-model.js';
import type { FlowBridge, TaskStore } from './task-store.js';

export interface MoveQuestion { title: string; text: string; note: boolean }
/** `null` — человек отказался. */
export type AskMove = (question: MoveQuestion) => Promise<{ note: string } | null>;

export interface MoveRequest {
  /** Перед какой задачей колонки встать; `null` — в конец. */
  before?: string | null;
  /** Замечание уже написано (Return на карточке): второго вопроса нет. */
  note?: string;
  /** Кнопка уже названа действием (Accept на карточке): переспрашивать нечего. */
  confirmed?: boolean;
}

export interface TaskActions {
  move(task: FlowTask, to: TaskColumn, request?: MoveRequest): Promise<boolean>;
  setPriority(task: FlowTask, priority: FlowTask['priority']): Promise<boolean>;
  create(title: string): Promise<boolean>;
  /** Факты о задаче для меню и перетаскивания. */
  moveState(task: FlowTask): TaskMoveState;
  names(task: FlowTask): MoveNames;
}

export const moveState = (task: FlowTask, rule: boolean): TaskMoveState => ({
  from: task.column,
  owner: task.execution.owner === null ? null : { exclusive: task.execution.owner.exclusive },
  submitted: task.execution.submitted,
  unaccepted: task.execution.unaccepted,
  analysis: task.execution.analysis,
  proposal: null,
  rule,
});

export function createTaskActions(bridge: FlowBridge, store: TaskStore, options: {
  ask: AskMove;
  /** Агент правила колонки In progress; `undefined` — правила нет. */
  ruleAgent(): string | undefined;
}): TaskActions {
  /** Задачи, чья запись ещё идёт: второе нажатие ничего не отправляет. */
  const busy = new Set<string>();
  /** Своя запись, меняющая порядок колонок, ещё не перечитана: версия порядка в сторе старая. */
  let reorder: Promise<void> | null = null;
  const state = (task: FlowTask): TaskMoveState => moveState(task, options.ruleAgent() !== undefined);
  const names = (task: FlowTask): MoveNames => ({ room: task.taken?.includes('/r-') === true, agent: options.ruleAgent() });
  const fail = (error: unknown): false => {
    toast(decodeIpcError(error).data?.['code'] === 'task-conflict' ? S.flow.panel.conflict : S.flow.panel.failed);
    void store.refresh();
    return false;
  };
  const write = async (key: string, run: (commandId: string, projectId: string) => Promise<unknown>, reorders = false): Promise<boolean> => {
    const { projectId } = store.getState();
    if (projectId === null || busy.has(key)) return false;
    busy.add(key);
    let done = (): void => {};
    if (reorders) reorder = new Promise(resolve => { done = () => { reorder = null; resolve(); }; });
    try {
      await run(crypto.randomUUID(), projectId);
      return true;
    } catch (error) {
      return fail(error);
    } finally {
      busy.delete(key);
      if (reorders) void store.refresh().finally(done);
    }
  };
  return {
    moveState: state,
    names,
    async move(task, to, request = {}) {
      const facts = state(task);
      const decision = decideTaskMove(facts, to);
      if (!decision.allowed) { toast(moveOption(facts, to).text); return false; }
      if (busy.has(task.id)) return false;
      // Переносы подряд: следующий берёт версию порядка после того, как прежний перечитан.
      while (reorder !== null) await reorder;
      // Порядок, который видел человек: его версия уйдёт с командой.
      const orderVersion = store.getState().orderVersions[to];
      const column = tasksByColumn(store.getState().tasks)[to];
      const neighbours = moveNeighbours(column, task.id, request.before ?? null);
      const needsNote = decision.requires.includes('return-note') && request.note === undefined;
      let note = request.note;
      const { question } = moveOption(facts, to, names(task));
      if (question !== null && (needsNote || (request.confirmed !== true && request.note === undefined))) {
        // Возврат без исполнителя разрешён, но человек должен знать, что замечание никто не получит.
        const lost = decision.requires.includes('return-note') && task.execution.owner === null;
        const answer = await options.ask({ title: `${task.number} ${task.title}`, ...question, ...(lost ? { text: `${question.text} ${S.flow.noRecipient}` } : {}) });
        if (answer === null) return false;
        if (decision.requires.includes('return-note')) note = answer.note;
      }
      return write(task.id, async (commandId, projectId) => {
        const next = column.find(row => row.id === neighbours.nextTaskId);
        const previous = column.find(row => row.id === neighbours.previousTaskId);
        const position = previous !== undefined && next !== undefined ? (previous.position + next.position) / 2
          : previous !== undefined ? previous.position + 1 : next !== undefined ? next.position - 1 : 0;
        store.preview(task.id, { column: to, position });
        // Назначение, которое человек видел на карточке: если оно сменилось, хост откажет и ничего не остановит.
        const { owner } = task.execution;
        await bridge.call('tasks.move', {
          projectId, commandId, taskId: task.id, version: task.version, toColumn: to, orderVersion, ...neighbours,
          run: owner === null ? null : { id: owner.runId, owner: owner.ref },
          ...(decision.requires.length === 0 ? {} : { requires: decision.requires }),
          ...(decision.requires.includes('return-note') ? { note: note ?? '' } : {}),
        });
      }, true);
    },
    setPriority: (task, priority) => write(task.id, (commandId, projectId) =>
      bridge.call('tasks.update', { projectId, commandId, taskId: task.id, version: task.version, patch: { priority } })),
    create: title => write('create', (commandId, projectId) => bridge.call('tasks.create', { projectId, commandId, title }), true),
  };
}
