/**
 * Изоляция сессии в своём worktree из окна: дифф, коммит, слияние и отбрасывание
 * (план, кусок 4.2; спека 8.1–8.3, 10). Сами операции над git — чистые функции
 * core (`worktree.ts`, кусок 4.1); здесь — привязка к сессии по ссылке из
 * протокола и правила отказа, которых у core нет (там нет понятия «сессии»).
 */

import { hostText } from '../host-text.js';
import { stat } from 'node:fs/promises';
import {
  commitProject,
  commitWorktree,
  discardWorktree,
  DirtyWorktreeError,
  GitStateError,
  InvalidRevisionError,
  isGitRepo,
  isGitRoot,
  mergeCheck,
  mergeWorktree,
  NothingToCommitError,
  projectChanges,
  projectVersion,
  readMap,
  sessionTag,
  transitionSession,
  updateMap,
  worktreeDiff,
  worktreeVersion,
  type MergeCheck,
  type MergeResult,
  type ProjectChanges,
  type WorktreeDiff,
  type WorktreeInfo,
  type WorkSession,
} from '@parley/core';
import { HOST_ERROR_REASONS, refKey } from '@parley/protocol';
import type { HostErrorReason, SessionRef } from '@parley/protocol';
import { HostError } from '../errors.js';
import { refuseFlowSession } from '../flow/launch.js';
import type { SessionsService } from '../sessions/sessions-service.js';

export interface WorktreesService {
  /** Флажок «в своём worktree» в диалоге живёт, только пока проект — git-репозиторий. */
  available(projectPath: string): Promise<boolean>;
  /** Папка проекта — сам корень репозитория: автономному режиму нужен корень, а не подкаталог чужого репозитория. */
  gitRoot(projectPath: string): Promise<boolean>;
  /** `patch: false` — без текста патча: окну этапа 8 он не нужен, а строка протокола ограничена 8 МБ. */
  diff(ref: SessionRef, patch?: boolean): Promise<WorktreeDiff>;
  /** Дешёвая версия набора изменений worktree (см. `worktreeVersion` core): окно перечитывает дифф, только если она сменилась. */
  version(ref: SessionRef): Promise<string>;
  commit(ref: SessionRef, message: string): Promise<string>;
  merge(ref: SessionRef): Promise<MergeResult>;
  /** `force` — грязный worktree отбрасывается вместе с незакоммиченным (второе подтверждение окна). */
  discard(ref: SessionRef, force: boolean): Promise<void>;
  /** Конфликты слияния ветки в базу — без касания рабочих копий. */
  mergeCheck(ref: SessionRef): Promise<MergeCheck>;
  /** Изменения папки проекта — только у сессии без своего worktree (спека 11.5). */
  projectChanges(ref: SessionRef, patch?: boolean): Promise<ProjectChanges>;
  /** То же для папки проекта сессии без своего worktree. */
  projectVersion(ref: SessionRef): Promise<string>;
  /** «Закоммитить всё в папке» — по кнопке человека, без каталога состояния (`.parley/`, `.harnas/`). */
  commitProject(ref: SessionRef, message: string): Promise<{ commit: string }>;
}

/**
 * Ошибка git → HostError с причиной в data: окно показывает свой английский текст по ней (8.2a), сообщение
 * хоста — только в консоль. GitStateError: git-missing — internal, not-a-repo и no-commits — bad_request,
 * data: { reason }; NothingToCommitError — conflict; InvalidRevisionError (база или ветка карты — не ревизия) —
 * bad_request без data; прочее — internal без data. Папки worktree нет — bad_request с причиной
 * worktree-missing (requirePresentWorktree; discard её не проверяет — его поведение раунд 8 не менял).
 * Файл `.git` worktree подменён — GitStateError core с причиной worktree-corrupt (bad_request): её
 * отдают и diff, и commit, merge, discard (раунд fix-final-a, C1).
 */
export function gitFailure(error: unknown): HostError {
  if (error instanceof HostError) return error;
  if (error instanceof GitStateError) {
    const code = error.reason === HOST_ERROR_REASONS.gitMissing ? 'internal' : 'bad_request';
    // satisfies — причина core обязана быть в общем списке протокола: новая причина git без него не соберётся.
    return new HostError(code, error.message, { reason: error.reason satisfies HostErrorReason });
  }
  if (error instanceof NothingToCommitError) return new HostError('conflict', hostText('nothingToCommit'));
  if (error instanceof InvalidRevisionError) return new HostError('bad_request', error.message);
  return new HostError('internal', error instanceof Error ? error.message : String(error));
}

/** Вызов core с ошибкой git, переведённой в код протокола. */
async function viaGit<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    throw gitFailure(error);
  }
}

async function requireSession(ref: SessionRef): Promise<WorkSession> {
  const map = await readMap(ref.projectPath, ref.workId);
  const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
  if (session === undefined) throw new HostError('not_found', hostText('sessionNotInMap', { sessionId: ref.sessionId }));
  return session;
}

/** Сессия и её worktree по ссылке — общий отказ для всех методов ниже. */
async function requireWorktree(
  ref: SessionRef,
): Promise<{ label: string; worktree: WorktreeInfo }> {
  const session = await requireSession(ref);
  if (session.worktree === null) {
    throw new HostError('bad_request', hostText('sessionNoWorktree', { sessionId: ref.sessionId }));
  }
  return { label: session.label, worktree: session.worktree };
}

/**
 * Worktree, который должен быть на диске, — его папки нет: отброшен (окном, агентом) или
 * удалён руками. Хост оставляет запись `worktree` в карте закрытой сессии, и без этой проверки
 * git отказал бы `internal` без причины — окно не отличило бы это от сбоя и показывало бы ошибку
 * вместо «worktree отброшен» (раунд исправлений 8, пункт 1). Причина — по пути, не по тексту git.
 * Заявка, ещё не созданная (`createdAt: null`), — не «отсутствует».
 * Копия, убранная самим хостом (`removedAt`), — не ошибка: папки нет намеренно, ветка осталась, и
 * core отдаёт дифф, слияние и сброс по одной ветке; отказывает только `commit` (ему нужна папка).
 */
async function requirePresentWorktree(
  ref: SessionRef,
): Promise<{ label: string; worktree: WorktreeInfo }> {
  const found = await requireWorktree(ref);
  const removed = found.worktree.removedAt != null && found.worktree.removedAt !== '';
  if (found.worktree.createdAt !== null && !removed) {
    // «Нет папки» — только ENOENT/ENOTDIR или не каталог: временный отказ (EACCES, EMFILE, сетевой
    // том) идёт прежним путём ошибки хоста, иначе живой worktree на время выглядел бы отброшенным.
    const present = await stat(found.worktree.path).then(
      (info) => info.isDirectory(),
      (error: unknown) => {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return false;
        throw error;
      },
    );
    if (!present) {
      throw new HostError('bad_request', hostText('worktreeMissing', { sessionId: ref.sessionId, path: found.worktree.path }), {
        reason: HOST_ERROR_REASONS.worktreeMissing,
      });
    }
  }
  return found;
}

/** `changes.*` — только у сессии, что работает прямо в папке проекта: у своей копии свой дифф. */
async function requireNoWorktree(ref: SessionRef): Promise<void> {
  const session = await requireSession(ref);
  if (session.worktree !== null) {
    throw new HostError('bad_request', hostText('sessionOwnWorktree', { sessionId: ref.sessionId }));
  }
}

export function createWorktreesService(
  sessions: Pick<SessionsService, 'stop' | 'checkWorktreeGit' | 'afterSweep'>,
): WorktreesService {
  // Один запуск git на ref и `patch`: параллельные вызовы (панель и вкладка диффа не делят `useChanges`) получают один Promise.
  // Запись живёт, пока запрос в полёте; отказ не запоминается; вызов после конца запроса стартует новый.
  const inFlight = new Map<string, Promise<unknown>>();
  const shared = <T>(kind: string, ref: SessionRef, patch: boolean | undefined, start: () => Promise<T>): Promise<T> => {
    const key = `${kind}\u0000${refKey(ref)}\u0000${patch === undefined ? '' : String(patch)}`;
    const running = inFlight.get(key);
    if (running !== undefined) return running as Promise<T>;
    const promise = start().finally(() => {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    });
    inFlight.set(key, promise);
    return promise;
  };
  // Запись, идущая во время коммита, слияния или сброса, не должна достаться вызову после них: он стартует свою.
  const forget = (ref: SessionRef): void => {
    const marker = `\u0000${refKey(ref)}\u0000`;
    for (const key of [...inFlight.keys()]) if (key.includes(marker)) inFlight.delete(key);
  };

  return {
    available: (projectPath) => isGitRepo(projectPath),
    gitRoot: (projectPath) => isGitRoot(projectPath),

    diff(ref, patch) {
      return shared('diff', ref, patch, async () => {
        const { worktree } = await requirePresentWorktree(ref);
        return viaGit(() => worktreeDiff(ref.projectPath, worktree, patch === undefined ? {} : { patch }));
      });
    },

    async version(ref) {
      const { worktree } = await requirePresentWorktree(ref);
      return worktreeVersion(ref.projectPath, worktree);
    },

    async commit(ref, message) {
      refuseFlowSession(await requireSession(ref));
      const { worktree } = await requirePresentWorktree(ref);
      if (worktree.removedAt != null && worktree.removedAt !== '') {
        throw new HostError('bad_request', `worktree of session ${ref.sessionId} was removed: ${worktree.path}`, {
          reason: HOST_ERROR_REASONS.worktreeMissing,
        });
      }
      // Только worktree-corrupt — с причиной; прочий сбой коммита идёт как раньше.
      try {
        return await commitWorktree(ref.projectPath, worktree, message);
      } catch (error) {
        if (error instanceof GitStateError) throw gitFailure(error);
        throw error;
      } finally {
        forget(ref);
      }
    },

    async merge(ref) {
      // Работа этапа попадает в проект веткой после приёмки, а не слиянием копии посреди флоу.
      refuseFlowSession(await requireSession(ref));
      const { label, worktree } = await requirePresentWorktree(ref);
      const message = `parley: merge ${sessionTag(ref.sessionId)} (${label}) from ${worktree.branch}`;
      try {
        return await mergeWorktree(ref.projectPath, worktree, message);
      } catch (error) {
        // Отказ по ревизии и подменённый .git — bad_request; прочий сбой merge идёт как раньше
        // (internal с логом сервера).
        if (error instanceof InvalidRevisionError || error instanceof GitStateError) throw gitFailure(error);
        throw error;
      } finally {
        forget(ref);
      }
    },

    async discard(ref, force) {
      refuseFlowSession(await requireSession(ref));
      // Идущая уборка копии кончается раньше: сброс не должен убирать папку вместе с ней.
      await sessions.afterSweep(ref);
      // Запись читаем после ожидания: уборка успела проставить removedAt.
      const { worktree } = await requireWorktree(ref);
      // Сначала процесс: работающий агент с открытой рабочей копией под ногами
      // пережил бы удаление своего же каталога (спека 8.3).
      await sessions.stop(ref);
      if (worktree.createdAt !== null) {
        try {
          await discardWorktree(ref.projectPath, worktree, { force });
        } catch (error) {
          if (error instanceof DirtyWorktreeError) throw new HostError('conflict', error.message);
          if (error instanceof InvalidRevisionError || error instanceof GitStateError) throw gitFailure(error);
          throw error;
        } finally {
          forget(ref);
        }
      }
      await updateMap(ref.projectPath, ref.workId, (map) => {
        const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
        if (session !== undefined && session.lifecycle !== 'closed') {
          transitionSession(map, ref.sessionId, 'closed');
        }
      });
      if (worktree.createdAt !== null) await sessions.checkWorktreeGit(ref);
    },

    async mergeCheck(ref) {
      const { worktree } = await requirePresentWorktree(ref);
      return viaGit(() => mergeCheck(ref.projectPath, worktree));
    },

    projectChanges(ref, patch) {
      return shared('project', ref, patch, async () => {
        await requireNoWorktree(ref);
        return viaGit(() => projectChanges(ref.projectPath, patch === undefined ? {} : { patch }));
      });
    },

    async projectVersion(ref) {
      await requireNoWorktree(ref);
      return projectVersion(ref.projectPath);
    },

    async commitProject(ref, message) {
      await requireNoWorktree(ref);
      try {
        return await viaGit(() => commitProject(ref.projectPath, message));
      } finally {
        forget(ref);
      }
    },
  };
}
