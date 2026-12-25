import path from 'node:path';
import {
  SharedStateError, TASK_SYSTEM, TaskStoreError, boardMove, boardTake, dbTaskProject, isRoomArchived, isRoomClosed, openTaskProject, readBacklog,
  readBoardItems, readMap, readTaskBacklog, readTaskByNumber, sharedProjectPaths, takeTask, workDb, workVersion,
} from '@parley/core';
import type { BoardItem, SharedDiagnostic, TaskProject } from '@parley/core';
import { hostText } from '../host-text.js';
import { HostError } from '../errors.js';

/** The live session or room a board card is taken into, with the path and id of its work. */
export type TakeTarget = { projectPath: string; workId: string } & ({ sessionId: string } | { roomId: string });

export type TakeCardInput = {
  /** Path of the card's project. */
  projectPath: string;
  /** Card id; `index` (with `version`) is the window's older way to name the card. */
  id?: string | undefined;
  index?: number | undefined;
  version?: string | undefined;
  target: TakeTarget;
  /** Резерв диспетчера, под который создана цель: карточку в очереди берёт только он (проект в базе). */
  queuedRunId?: string | undefined;
  /**
   * Ключ намерения взять карточку, один на все доставки (проект в базе требует его): повтор после потерянного ответа не
   * занимает карточку, которую с тех пор вернули.
   */
  commandId?: string | undefined;
  /** Кто берёт карточку — для журнала задач. */
  actor?: string | undefined;
};

export async function knownMap(projectPath: string, workId: string) {
  // Карта — строки базы (спека хранилища 6.9): известна та работа, что лежит под этим проектом и загружается.
  // Версия — до карты: запись между ними даст запоздавший `revision`, а не устаревшую карту под свежим. Путь проекта в
  // `revision` не входит: он уже есть в `author.projectPath`, а длина строки в протоколе ограничена.
  const version = workVersion(projectPath, workId);
  const map = await readMap(projectPath, workId);
  if (version === undefined || map.work.id !== workId || map.sessions.length > 100_000) throw new SharedStateError('shared-state-unsafe');
  return { map, project: projectPath, revision: `${workId}:${version}` };
}

/** Карточки проекта по его общей папке: из базы, если проект переведён, иначе из файла. */
export async function readProjectCards(projectPath: string): Promise<BoardItem[]> {
  const inDb = dbTaskProject(workDb(), projectPath);
  return inDb ? readTaskBacklog(workDb(), inDb.id).items : (await readBoardItems(projectPath)).items;
}

/** Проект хранит карточки в базе: занята карточка или нет, решает только открытый резерв. */
async function takeStoredCard(project: TaskProject, input: TakeCardInput): Promise<void> {
  // Место в списке и версия относятся к снимку файла, который после перехода карточками не владеет.
  if (input.id === undefined || input.version !== undefined) throw new SharedStateError('backlog-conflict');
  if (input.commandId === undefined) throw new HostError('bad_request', 'A card in the database is taken with a command id.');
  const task = readTaskByNumber(workDb(), project.id, input.id);
  if (!task) throw new HostError('not_found', hostText('backlogItemGone'));
  try {
    const command = { projectId: project.id, commandId: input.commandId, actor: input.actor ?? TASK_SYSTEM, generation: project.generation };
    await takeTask(workDb(), command, task.id, input.target, input.queuedRunId);
  } catch (error) {
    if (error instanceof TaskStoreError && error.code === 'task-not-found') throw new HostError('not_found', hostText('backlogItemGone'));
    // Диспетчер и окно узнают потерянную карточку по прежнему коду; у занятой `owner` — кто её держит, `null` — очередь.
    if (error instanceof TaskStoreError && error.code === 'task-conflict') {
      if (error.owner === undefined) throw new SharedStateError('backlog-conflict');
      throw new HostError('conflict', hostText('boardCardBusy'), { code: 'backlog-conflict', owner: error.owner });
    }
    throw error;
  }
}

/** Takes a board card into a live target; the same checks serve the window method and the host. */
export async function takeCard(input: TakeCardInput): Promise<SharedDiagnostic[]> {
  const { target } = input;
  if (!path.isAbsolute(target.projectPath) || target.projectPath.includes('\0')) throw new HostError('bad_request', hostText('absoluteProjectPath'));
  const [source, targetPaths] = await Promise.all([sharedProjectPaths(input.projectPath), sharedProjectPaths(target.projectPath)]);
  if (source.context.projectPath !== targetPaths.context.projectPath) throw new HostError('bad_request', hostText('targetOtherProject'));
  const map = (await knownMap(target.projectPath, target.workId).catch(() => null))?.map;
  if (!map || map.work.status !== 'active') throw new HostError('not_found', hostText('activeTargetWorkspace'));
  let taken: string;
  if ('roomId' in target) {
    const roomId = target.roomId;
    const room = map.rooms.find(row => row.id === roomId);
    // Архивная комната не цель для действий (архив комнат, 5.3): писать в неё нельзя, пока человек не вернёт её.
    if (!room || isRoomClosed(map, room) || isRoomArchived(room))
      throw new HostError('not_found', hostText('liveTargetRoom'));
    taken = `${target.workId}/${target.roomId}`;
  } else {
    const sessionId = target.sessionId;
    const session = map.sessions.find(row => row.id === sessionId);
    if (!session || session.lifecycle === 'closed') throw new HostError('not_found', hostText('liveTargetSession'));
    taken = `${target.workId}/${target.sessionId}`;
  }
  const project = await openTaskProject(workDb(), input.projectPath);
  if (project.mode === 'db') {
    await takeStoredCard(project, input);
    return [];
  }
  const document = await readBacklog(input.projectPath);
  if (input.index !== undefined && document.version !== input.version) throw new SharedStateError('backlog-conflict');
  const item = input.id === undefined ? document.items[input.index!] : document.items.find(row => row.id === input.id);
  if (!item) throw new HostError('not_found', hostText('backlogItemGone'));
  if (item.checked || (item.taken !== undefined && item.taken !== taken)) throw new SharedStateError('backlog-conflict');
  // A lost successful response may be retried for the same existing target without recreating a room.
  if (item.taken === taken) return [];
  return (await boardTake(input.projectPath, input.id ?? input.index!, taken, {
    ...(input.actor === undefined ? {} : { actor: input.actor }), ...(input.version === undefined ? {} : { expectedVersion: input.version }) })).diagnostics;
}

/**
 * Возврат карточки, взятой запуском доски (спека диспетчера, Р12): одна проверка-и-перенос. Карточки нет, она закрыта
 * или взята не `taken` — `true`, ничего не сделано (возвращать нечего, чужую не трогаем). Иначе — в Backlog с той версией
 * документа, что только что прочитана: если между чтением и записью карточку переотправили, `boardMove` бросает
 * конфликт, и возврат повторит следующий тик. Ошибка ввода-вывода тоже бросается. Карточку в базе возвращает только запись,
 * которая её взяла и помнит своё назначение (`DispatchStore.returnTask`): по одному владельцу прежнее взятие не отличить
 * от нового.
 */
export async function returnTakenCard(input: { projectPath: string; id: string; taken: string }): Promise<boolean> {
  const project = await openTaskProject(workDb(), input.projectPath);
  if (project.mode === 'db') throw new SharedStateError('backlog-conflict');
  const document = await readBacklog(input.projectPath);
  const item = document.items.find(row => row.id === input.id);
  if (!item || item.checked || item.taken !== input.taken) return true;
  await boardMove(input.projectPath, input.id, 'backlog', { actor: 'system', expectedVersion: document.version });
  return true;
}
