/**
 * Записи задач доски: перенос с вопросом там, где он меняет чужую работу, приёмка, возврат с замечанием и приоритет.
 * Карточка встаёт на место сразу; при отказе список перечитывается, а причина показывается. Повтора нет.
 */
import { toast } from 'sonner';
import { decideTaskMove, type TaskMoveState } from '@parley/core/task-move';
import type { TaskColumn } from '@parley/core';
import type { TaskFlowMethodName, TaskFlowMethodParams, TaskFlowMethodResults, TaskMethodParams, TaskMethodResults } from '@parley/protocol';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { implementQuestion } from './Discussion.js';
import { columnTitle, moveOption, type MoveNames } from './move-text.js';
import { moveNeighbours } from './filters.js';
import { tasksByColumn, type FlowTask } from './task-model.js';
import type { FlowBridge, TaskStore } from './task-store.js';

export interface MoveQuestion {
  title: string; text: string; note: boolean; confirm?: string; alternative?: string;
  /** Поле, которое можно оставить пустым. */
  hint?: string;
  /** Выбрать надо один; отмечен первый. */
  options?: readonly { title: string; text: string }[];
}
export interface MoveAnswer { note: string; alternative?: boolean; option?: number }
/** `null` — человек отказался. */
export type AskMove = (question: MoveQuestion) => Promise<MoveAnswer | null>;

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
  setDue(task: FlowTask, dueDate: string | null): Promise<boolean>;
  setPlanning(task: FlowTask, to: { goalId?: string | null; cycleId?: string | null }): Promise<boolean>;
  /** Удаление только после вопроса. */
  remove(task: FlowTask): Promise<boolean>;
  /** Задача из формы New task. Отказ пробрасывается: форма сама показывает причину и бережёт черновик. */
  create(params: Omit<TaskMethodParams<'tasks.create'>, 'projectId'>): Promise<TaskMethodResults['tasks.create']>;
  /** Приоритет и срок выбранных задач: меняются все или ни одна. */
  bulkPatch(ids: readonly string[], patch: Pick<NonNullable<TaskMethodParams<'tasks.bulk'>['patch']>, 'priority' | 'dueDate' | 'addLabelIds' | 'removeLabelIds' | 'goalId' | 'cycleId'>): Promise<boolean>;
  /** Выбранные задачи в колонку. Возвращает тех, с кого человек согласился снять выбор: их переносят по одной. */
  bulkMove(ids: readonly string[], to: TaskColumn): Promise<string[]>;
  /** Факты о задаче для меню и перетаскивания. */
  moveState(task: FlowTask): TaskMoveState;
  names(task: FlowTask): MoveNames;
}

const FINAL: ReadonlySet<string> = new Set(['stop-run', 'withdraw', 'accept', 'return-note']);

/** «Отменить» после приёмки. Хост отменяет её 8 секунд, уведомление гаснет чуть раньше: последнее нажатие должно успеть. */
export const offerAcceptUndo = (undo: () => void): void => {
  toast(S.flow.movedTo(columnTitle('done')), { duration: 7_000, action: { label: S.flow.undo, onClick: undo } });
};

export const moveState = (task: FlowTask, rule: boolean): TaskMoveState => ({
  from: task.column,
  owner: task.execution.owner === null ? null : { exclusive: task.execution.owner.exclusive },
  submitted: task.execution.submitted,
  unaccepted: task.execution.unaccepted,
  analysis: task.execution.analysis,
  // Несостоявшийся разбор перенос не держит.
  proposal: task.execution.proposal?.state === 'failed' ? null : task.execution.proposal?.state ?? null,
  rule,
});

export function createTaskActions(bridge: FlowBridge, store: TaskStore, options: {
  ask: AskMove;
  /** Агент правила колонки In progress; `undefined` — правила нет. */
  ruleAgent(): string | undefined;
  /** ID записи с отсчётом до запуска агента по задаче. */
  scheduled?(task: FlowTask): string | undefined;
}): TaskActions {
  /** Задачи, чья запись ещё идёт: второе нажатие ничего не отправляет. */
  const busy = new Set<string>();
  /** Своя запись, меняющая порядок колонок, ещё не перечитана: версия порядка в сторе старая. */
  let reorder: Promise<void> | null = null;
  const state = (task: FlowTask): TaskMoveState => moveState(task, options.ruleAgent() !== undefined);
  const names = (task: FlowTask): MoveNames => ({ room: task.taken?.includes('/r-') === true, agent: options.ruleAgent() });
  const fail = (error: unknown): false => {
    const { data, message } = decodeIpcError(error);
    const code = data?.['code'];
    // Отказ команды агентов хост объясняет словами: что не готово или какую ветку сдвинули.
    toast(code === 'task-conflict' ? S.flow.panel.conflict : typeof code === 'string' && code.startsWith('flow-') ? message : S.flow.panel.failed);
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
  /** Команда над набором. Ответ потерян — тот же ключ уходит снова по кнопке: хост не выполнит её дважды. */
  const sendBulk = async (params: TaskMethodParams<'tasks.bulk'> | TaskMethodParams<'tasks.undoBulk'>, sent: () => void): Promise<void> => {
    if (busy.has('bulk')) return;
    busy.add('bulk');
    let done = (): void => {};
    reorder = new Promise(resolve => { done = () => { reorder = null; resolve(); }; });
    try {
      if ('moveCommandId' in params) await bridge.call('tasks.undoBulk', params);
      else await bridge.call('tasks.bulk', params);
      sent();
    } catch (error) {
      const { code, data, message } = decodeIpcError(error);
      // `failed` — ошибка не от хоста: дошла ли команда, неизвестно.
      if (code === 'failed') toast(S.flow.bulk.lost, { action: { label: S.flow.bulk.retry, onClick: () => { void sendBulk(params, sent); } } });
      else toast(data?.['gone'] !== undefined ? message : typeof data?.['number'] === 'string' ? S.flow.bulk.refused(data['number']) : data?.['code'] === undefined ? message : S.flow.panel.failed);
    } finally {
      busy.delete('bulk');
      void store.refresh().finally(done);
    }
  };
  const flowCall = bridge.call as unknown as <M extends TaskFlowMethodName>(method: M, params: TaskFlowMethodParams<M>) => Promise<TaskFlowMethodResults[M]>;
  /** «Implement» переносом в In progress: какой вариант делать, человек выбирает по выводам. */
  const implement = async (task: FlowTask, scheduled: string | undefined): Promise<boolean> => {
    const { projectId } = store.getState();
    const { flow } = task.execution;
    if (projectId === null || flow === undefined || busy.has(task.id)) return false;
    busy.add(task.id);
    let view: TaskFlowMethodResults['tasks.flow.get'];
    try {
      view = await flowCall('tasks.flow.get', { projectId, taskId: task.id });
    } catch (error) {
      return fail(error);
    } finally {
      busy.delete(task.id);
    }
    const findings = view.discussion?.findings;
    if (view.discussion?.runId !== flow.runId || findings == null) { toast(S.flow.panel.conflict); void store.refresh(); return false; }
    const asked = implementQuestion(`${task.number} ${task.title}`, findings);
    const answer = await options.ask(scheduled === undefined ? asked : { ...asked, text: `${S.flow.cancelStart} ${asked.text}` });
    if (answer === null) return false;
    return write(task.id, async commandId => {
      if (scheduled !== undefined) await cancelStart(scheduled);
      await flowCall('tasks.flow.implement', {
        projectId, commandId, taskId: task.id, version: task.version, runId: flow.runId, column: task.column === 'done' ? 'done' : 'review',
        attemptId: findings.attemptId, option: answer.option ?? null, ...(answer.note === '' ? {} : { note: answer.note }),
      });
    }, true);
  };
  /** Команда `tasks.flow.*` вместо переноса; `null` — это обычный перенос. */
  const teamCommand = (task: FlowTask, to: TaskColumn, requires: readonly string[], note: string | undefined):
    ((command: { projectId: string; commandId: string; taskId: string }) => Promise<unknown>) | null => {
    const call = flowCall;
    const { flow, proposal } = task.execution;
    if (requires.includes('start-proposal') && proposal !== undefined) {
      return command => call('tasks.flow.start', { ...command, version: task.version, proposalVersion: proposal.version });
    }
    if (flow === undefined) return null;
    const seen = { runId: flow.runId, codeSha: flow.branchSha ?? '', criteriaVersion: task.criteriaVersion };
    if (requires.includes('return-note')) {
      const column = flow.state === 'released' ? 'done' as const : 'review' as const;
      return command => call('tasks.flow.return', { ...command, ...seen, version: task.version, column, remark: note ?? '' });
    }
    // Принятый запуск закрыт: дальше карточка переносится как обычная.
    if (flow.state === 'released') return null;
    if (requires.includes('accept')) return command => call('tasks.flow.accept', { ...command, ...seen });
    if (to === 'done' && task.column === 'review' && task.execution.analysis) return command => call('tasks.flow.closeFindings', { ...command, version: task.version, runId: flow.runId });
    return to === 'backlog' || to === 'done' ? command => call('tasks.flow.stop', { ...command, runId: flow.runId, to }) : null;
  };
  const cancelStart = (rowId: string): Promise<unknown> =>
    (bridge.call as unknown as (method: 'board.dispatch.cancel', params: { rowId: string }) => Promise<unknown>)('board.dispatch.cancel', { rowId });
  const picked = (ids: readonly string[]): FlowTask[] => {
    const byId = new Map(store.getState().tasks.map(task => [task.id, task]));
    return ids.flatMap(id => byId.get(id) ?? []);
  };
  return {
    async bulkPatch(ids, patch) {
      while (reorder !== null) await reorder;
      const { projectId } = store.getState();
      const tasks = picked(ids);
      if (projectId === null || tasks.length === 0) return false;
      let ok = false;
      const commandId = crypto.randomUUID();
      await sendBulk({ projectId, commandId, tasks: tasks.map(({ id, version }) => ({ taskId: id, version })), patch }, () => {
        ok = true;
        // Метки у карточек разные: вернуть их руками долго, поэтому правку меток можно отменить.
        if (patch.addLabelIds !== undefined || patch.removeLabelIds !== undefined) {
          toast(S.flow.bulk.relabelled, { action: { label: S.flow.undo, onClick: () => {
            void sendBulk({ projectId, commandId: crypto.randomUUID(), moveCommandId: commandId }, () => {});
          } } });
        }
      });
      return ok;
    },
    async bulkMove(ids, to) {
      while (reorder !== null) await reorder;
      const { projectId } = store.getState();
      const tasks = picked(ids).filter(task => task.column !== to);
      if (projectId === null || tasks.length === 0) return [];
      // Всё, о чём надо спрашивать по задаче, кроме запуска агента, набором не делается.
      const rows = tasks.map(task => ({ task, decision: decideTaskMove(state(task), to) }));
      const single = rows.filter(({ task, decision }) => !decision.allowed || decision.requires.some(item => item !== 'start-rule') || options.scheduled?.(task) !== undefined
        // Анализ закрывает и отдаёт на изменение его команда: у неё свой вопрос.
        || (task.execution.analysis && task.execution.flow !== undefined && (task.execution.flow.state !== 'released' || decision.offers.length > 0)));
      if (single.length > 0) {
        const text = S.flow.bulk.single(single.map(row => row.task.number).join(', '));
        const answer = await options.ask({ title: columnTitle(to), text, note: false, confirm: S.flow.bulk.deselectThese });
        return answer === null ? [] : single.map(row => row.task.id);
      }
      const starts = ({ decision }: typeof rows[number]): boolean => decision.allowed && decision.requires.includes('start-rule');
      const runs = rows.filter(starts).length;
      if (runs > 0 && await options.ask({ title: columnTitle(to), text: S.flow.bulk.runs(runs), note: false }) === null) return [];
      const orderVersion = store.getState().orderVersions[to];
      const previous = tasksByColumn(store.getState().tasks)[to].at(-1)?.id;
      const commandId = crypto.randomUUID();
      await sendBulk({
        projectId, commandId,
        tasks: rows.map(row => {
          const { task } = row;
          const { owner } = task.execution;
          return {
            taskId: task.id, version: task.version, run: owner === null ? null : { id: owner.runId, owner: owner.ref },
            ...(starts(row) ? { requires: ['start-rule'] as ['start-rule'] } : {}),
          };
        }),
        move: { toColumn: to, orderVersion, ...(previous === undefined ? {} : { previousTaskId: previous }) },
      }, () => {
        toast(S.flow.bulk.moved(rows.length, columnTitle(to)), { action: { label: S.flow.undo, onClick: () => {
          void sendBulk({ projectId, commandId: crypto.randomUUID(), moveCommandId: commandId }, () => {});
        } } });
      });
      return [];
    },
    moveState: state,
    names,
    async move(card, to, request = {}) {
      // Уход из колонки с отсчётом до запуска. Запуск в очереди карточку ещё никому не отдал: раз отсчёт отменяют,
      // последствия переноса считаются без него (хост считает так же).
      const scheduled = to === card.column ? undefined : options.scheduled?.(card);
      const task = scheduled !== undefined && card.execution.owner?.ref === null
        ? { ...card, execution: { ...card.execution, owner: null } } : card;
      const facts = state(task);
      const decision = decideTaskMove(facts, to);
      if (!decision.allowed) { toast(moveOption(facts, to).text); return false; }
      if (busy.has(task.id)) return false;
      if (decision.offers.includes('implement')) return implement(task, scheduled);
      // Переносы подряд: следующий берёт версию порядка после того, как прежний перечитан.
      while (reorder !== null) await reorder;
      // Порядок, который видел человек: его версия уйдёт с командой.
      const orderVersion = store.getState().orderVersions[to];
      const column = tasksByColumn(store.getState().tasks)[to];
      const neighbours = moveNeighbours(column, task.id, request.before ?? null);
      const needsNote = decision.requires.includes('return-note') && request.note === undefined;
      let note = request.note;
      // Остановленную команду перенос начал бы заново, без сделанного: об этом спрашивают всегда.
      const over = task.execution.stopped !== undefined && decision.requires.includes('start-proposal');
      const question = over ? { text: S.flow.proposal.startOverAsk, note: false } : moveOption(facts, to, names(task)).question;
      // Без согласия отсчёт не остаётся и не идёт дальше сам.
      if (scheduled !== undefined) {
        const answer = await options.ask({
          title: `${task.number} ${task.title}`, note: needsNote,
          text: question === null ? S.flow.cancelStart : `${S.flow.cancelStart} ${question.text}`,
        });
        if (answer === null) return false;
        if (decision.requires.includes('return-note')) note ??= answer.note;
      } else if (question !== null && (needsNote || over || (request.confirmed !== true && request.note === undefined))) {
        // Возврат без исполнителя разрешён, но человек должен знать, что замечание никто не получит.
        const lost = decision.requires.includes('return-note') && task.execution.owner === null && task.execution.flow === undefined;
        const answer = await options.ask({ title: `${task.number} ${task.title}`, ...question, ...(lost ? { text: `${question.text} ${S.flow.noRecipient}` } : {}) });
        if (answer === null) return false;
        if (decision.requires.includes('return-note')) note = answer.note;
      }
      // Карточку команды двигают её команды (§3): обычный перенос хост отклонит.
      const team = to === task.column ? null : teamCommand(task, to, decision.requires, note);
      let moveCommandId = '';
      const undo = (): void => {
        void write(task.id, (commandId, projectId) => bridge.call('tasks.undoMove', { projectId, commandId, moveCommandId }), true);
      };
      const moved = await write(task.id, async (commandId, projectId) => {
        moveCommandId = commandId;
        if (team !== null) {
          if (scheduled !== undefined) await cancelStart(scheduled);
          await team({ projectId, commandId, taskId: task.id });
          return;
        }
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
          ...(scheduled === undefined ? {} : { cancelStart: scheduled }),
        });
      }, true);
      // Отмены нет у переноса, который уже остановил запуск, забрал задачу или вернул работу, и у команд флоу.
      if (moved && decision.requires.includes('accept')) offerAcceptUndo(undo);
      else if (moved && team === null && !decision.requires.some(item => FINAL.has(item))) {
        toast(task.column === to ? S.flow.orderChanged : S.flow.movedTo(columnTitle(to)), {
          // Отменённый запуск отмена не возвращает.
          ...(scheduled === undefined ? {} : { description: S.flow.startStaysCancelled }), action: { label: S.flow.undo, onClick: undo } });
      }
      return moved;
    },
    setPriority: (task, priority) => write(task.id, (commandId, projectId) =>
      bridge.call('tasks.update', { projectId, commandId, taskId: task.id, version: task.version, patch: { priority } })),
    setDue: (task, dueDate) => write(task.id, (commandId, projectId) =>
      bridge.call('tasks.update', { projectId, commandId, taskId: task.id, version: task.version, patch: { dueDate } })),
    setPlanning: (task, to) => write(task.id, (commandId, projectId) =>
      bridge.call('tasks.update', { projectId, commandId, taskId: task.id, version: task.version, patch: to })),
    async remove(task) {
      if (await options.ask({ title: `${task.number} ${task.title}`, text: S.board.deleteConfirm, note: false }) === null) return false;
      // Ответ без задачи: список перечитывается сам.
      return write(task.id, (commandId, projectId) =>
        bridge.call('tasks.remove', { projectId, commandId, taskId: task.id, version: task.version }), true);
    },
    async create(params) {
      const { projectId } = store.getState();
      if (projectId === null) throw new Error('task list is not read yet');
      try {
        while (reorder !== null) await reorder;
        return await bridge.call('tasks.create', { projectId, ...params });
      } finally {
        void store.refresh();
      }
    },
  };
}
