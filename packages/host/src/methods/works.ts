import type { TaskTransitions } from '../backlog/task-transition.js';
import { hostText } from '../host-text.js';
import {
  createWork,
  createGuestStore,
  findGuestSession,
  isGuestSession,
  deleteWorkFiles,
  isAlive,
  readMap,
  renameWork,
  setWorkCloseFinished,
  setWorkStatus,
  WorkNotFoundError,
  workExists,
} from '@parley/core';
import { COMPACT_WORKS_FEATURE, HOST_ERROR_REASONS, ROOMS_MAIL_FEATURE } from '@parley/protocol';
import type { WorksSnapshot } from '@parley/protocol';
import type { AnyHandler, Handler } from '../context.js';
import { prepareWorksMailStateReply, prepareWorksSyncReply } from '../works/works-sync.js';
import type { Params } from '@parley/protocol';
import { HostError } from '../errors.js';
import type { WorksService } from '../works/works-service.js';
import type { HistoryService } from '../rooms/history-service.js';

/**
 * `works.list` читает снимок сервиса: он один держит слитую по всем проектам картину.
 * Ожидание первого чтения работ — в общих воротах `WORKS_GATED_METHODS` (`methods/index.ts`).
 */
export function worksList(works: WorksService): Handler<'works.list'> {
  const required = (snapshot: WorksSnapshot | null): WorksSnapshot => {
    if (snapshot === null) {
      throw new HostError('internal', hostText('workspaceSnapshotTooLarge'), { reason: HOST_ERROR_REASONS.snapshotTooLarge });
    }
    return snapshot;
  };
  return async (_params, request) => {
    // Мост телефона читает снимок без писем, ужатый до того, что он читает (`remoteSnapshot`); тот же вариант, что в works.changed.
    if (request.client.role === 'remote' && request.client.features.has(ROOMS_MAIL_FEATURE)) return required(works.remoteSnapshot());
    // Окно с `rooms-mail` читает снимок без писем (спека rooms.mail 6.8): письма оно берёт страницами и событиями.
    if (request.client.features.has(ROOMS_MAIL_FEATURE)) return required(works.mailSnapshot());
    // Окно с `compact-works` читает компактный снимок (P35): письма хвостом, длинные тексты сокращены.
    if (request.client.features.has(COMPACT_WORKS_FEATURE)) return required(works.windowSnapshot());
    // Прежнее окно получает прежний полный снимок, пока тот влезает в кадр; иначе — ошибка с просьбой обновить окно,
    // а не строка, на которой декодер окна оборвёт соединение и начнёт переподключаться по кругу.
    const legacy = works.legacySnapshot();
    if (legacy === null) {
      throw new HostError('conflict', hostText('workspaceUpdateRequired'), {
        reason: HOST_ERROR_REASONS.clientUpgradeRequired,
      });
    }
    return legacy;
  };
}

/** Доверенный результат готовится сервером с фактическим RPC id, не клиентским raw JSON. */
export function worksSync(works: WorksService): AnyHandler {
  return async (params, request) => {
    if (works.sync === undefined) throw new HostError('bad_request', 'Works sync is not enabled.');
    return prepareWorksSyncReply(works.sync, request.client, params as Params<'works.sync'>);
  };
}
export function worksMailState(works: WorksService): AnyHandler {
  return async (params, request) => {
    if (works.sync === undefined) throw new HostError('bad_request', 'Works sync is not enabled.');
    return prepareWorksMailStateReply(works.sync, request.client, params as Params<'works.mailState'>);
  };
}

/** Задачи проекта уходят в базу до ответа: первый запуск займёт карточку, и перевод ждал бы его конца. */
export function createWorksCreate(transitions?: Pick<TaskTransitions, 'moveToDb'>): Handler<'works.create'> {
  return async (params) => {
    const map = await createWork(params.projectPath, { title: params.title, goal: params.goal });
    await transitions?.moveToDb([params.projectPath]);
    return { workId: map.work.id };
  };
}

export function createWorksDelete(history?: Pick<HistoryService, 'removeWork'>): Handler<'works.delete'> {
  return async (params) => {
  // Карта читается заново, а не из снимка сервиса: снимок мог отстать от диска
  // на длительность debounce, а конфликт должен решаться по настоящему состоянию.
  const map = await readMap(params.projectPath, params.workId).catch(() => null);
  for (const session of map?.sessions ?? []) {
    const guest = findGuestSession({ ...params, sessionId: session.id });
    if (!guest && !isGuestSession(session)) continue;
    const result = guest ? createGuestStore(guest).state().result : null;
    if (!result || !['published', 'empty', 'in-place'].includes(result.state) || result.cleanup !== 'done') {
      throw new HostError('conflict', 'Finish and preserve the guest result before deleting the workspace');
    }
  }
  const busy = map?.sessions.some(
    (session) => session.lifecycle === 'active' && session.pid !== null && isAlive(session.pid),
  );
  if (busy === true) {
    throw new HostError('conflict', hostText('workspaceHasLiveSession', { workId: params.workId }));
  }
  await deleteWorkFiles(params.projectPath, params.workId).catch(error => {
    if (error instanceof Error && error.message === 'guest-result-pending') throw new HostError('conflict', 'Finish and preserve the guest result before deleting the workspace');
    throw error;
  });
  // Cleanup is a derivative effect: deletion has already committed and cannot be retried as a mutation.
  await history?.removeWork(params.projectPath, params.workId, map?.rooms.map(room => room.id) ?? []).catch(() => undefined);
  return { ok: true };
  };
}

export const worksDelete: Handler<'works.delete'> = createWorksDelete();

/**
 * Работы нет — `not_found`, а не `internal`. Проверка — строка работы в базе, без разбора карты (спека хранилища 6.2), а
 * работу, удалённую уже после неё (`works.delete` другого клиента, пока запись ждала базу), core сообщает
 * `WorkNotFoundError` из самой записи. Карта, которую база хранит, но разобрать нельзя, раньше давала здесь `not_found`; теперь
 * она всплывает как `internal` из последующего чтения или записи.
 */
export function requireWork(projectPath: string, workId: string): void {
  if (!workExists(projectPath, workId)) throw new HostError('not_found', hostText('workspaceDoesNotExist', { workId }));
}

export function notFoundOnGone(error: unknown): never {
  if (error instanceof WorkNotFoundError) throw new HostError('not_found', error.message);
  throw error;
}

export const worksRename: Handler<'works.rename'> = async (params) => {
  // Пустое или длинное название отсекает схема протокола (`bad_request`) —
  // те же правила, что у core, поэтому до `renameWork` оно не доходит.
  requireWork(params.projectPath, params.workId);
  await renameWork(params.projectPath, params.workId, params.title).catch(notFoundOnGone);
  return { ok: true };
};

export const worksSetStatus: Handler<'works.setStatus'> = async (params) => {
  requireWork(params.projectPath, params.workId);
  await setWorkStatus(params.projectPath, params.workId, params.status).catch(notFoundOnGone);
  return { ok: true };
};

export const worksSetCloseFinished: Handler<'works.setCloseFinished'> = async (params) => {
  requireWork(params.projectPath, params.workId);
  await setWorkCloseFinished(params.projectPath, params.workId, params.closeFinished).catch(notFoundOnGone);
  return { ok: true };
};
