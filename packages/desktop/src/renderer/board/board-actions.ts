/**
 * Действия над карточкой бэклога: номер, правило колонки, перенос из «Входящих». Снимки из ответов кладутся в стор.
 */
import { toast } from 'sonner';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import type { BoardCard } from './board-model.js';
import { useBoardStore } from './board-store.js';
import type { BoardBridge } from './board-store.js';

/** Версия свежего снимка проекта карточки: стор обновляется ответами и `backlog.changed`. */
function freshVersion(card: BoardCard): string {
  return useBoardStore.getState().slots.get(card.project.projectPath)?.snapshot?.version ?? card.project.snapshot.version;
}

/** Номер карточки; руками вписанной в файл без номера — сначала получает его через `prepareTake`. */
export async function ensureId(bridge: BoardBridge, card: BoardCard): Promise<{ id: string; version: string }> {
  const version = freshVersion(card);
  if (card.item.id !== undefined && card.item.id !== null) return { id: card.item.id, version };
  const result = await bridge.call('backlog.prepareTake', { projectPath: card.project.projectPath, index: card.index, version });
  useBoardStore.getState().apply(result.snapshot);
  return { id: result.id, version: result.snapshot.version };
}

/** Запускает правило колонки; конфликт версии — тост `changed` и перечитывание проекта, остальное — тост `failed`. */
export async function startColumnRule(bridge: BoardBridge, card: BoardCard, projectPath = card.project.projectPath): Promise<void> {
  try {
    const { id } = await ensureId(bridge, card);
    await bridge.call('board.dispatch.startRule', { projectPath, cardId: id });
  } catch (error) {
    if (decodeIpcError(error).code === 'conflict') {
      toast(S.board.changed);
      void useBoardStore.getState().refresh(bridge, card.project.projectPath);
    } else {
      toast(S.board.failed);
    }
  }
}

/**
 * Переносит карточку «Входящих» в проект цели и отдаёт её номер там. Отправить такую карточку можно только из Flow,
 * то есть из базы: переносит `tasks.transfer`, а `backlog.transfer` переведённый проект отвергает.
 */
export async function transferCard(bridge: BoardBridge, card: BoardCard, toProjectPath: string): Promise<{ id: string; version: string }> {
  const fromPath = card.project.projectPath;
  let page = await bridge.call('tasks.list', { projectPath: fromPath });
  let task = page.tasks.find(row => row.number === card.item.id);
  while (task === undefined && page.nextCursor !== null) {
    page = await bridge.call('tasks.list', { projectPath: fromPath, cursor: page.nextCursor });
    task = page.tasks.find(row => row.number === card.item.id);
  }
  if (task === undefined) throw new Error('task not found');
  const { projectId: toProjectId } = await bridge.call('tasks.list', { projectPath: toProjectPath });
  const moved = await bridge.call('tasks.transfer',
    { projectId: page.projectId, commandId: crypto.randomUUID(), taskId: task.id, version: task.version, toProjectId });
  const snapshot = await bridge.call('backlog.get', { projectPath: toProjectPath });
  useBoardStore.getState().apply(snapshot);
  await useBoardStore.getState().refresh(bridge, fromPath);
  return { id: moved.task.number, version: snapshot.version };
}
