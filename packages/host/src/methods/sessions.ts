/**
 * Методы `sessions.*`: создание, возобновление, остановка, закрытие и удаление
 * сессий, прерванные падением хоста (план, куски 1.7 и 3.4). Сам запуск и правила создания живут в `SessionsService` —
 * здесь только разбор параметров протокола и форма ответа.
 */

import { hostText } from '../host-text.js';
import {
  effortsFor,
  hookedSince,
  isClaudeCode,
  isGuestSession,
  loadProviders,
  readMap,
  renameSession,
  resolveModelEffort,
  RoomRuleError,
  updateMap,
  workExists,
} from '@parley/core';
import type { ActivityService } from '../activity/activity-service.js';
import type { Handler } from '../context.js';
import { HostError } from '../errors.js';
import type { FeedService } from '../feed/feed-service.js';
import { switchEffort } from '../pty/effort-switch.js';
import { switchMode } from '../pty/mode-switch.js';
import type { PtyManager } from '../pty/pty-manager.js';
import { atPrompt, busyError } from '../sessions/sessions-service.js';
import { isGuestSessionRef } from '../agent/own-guard.js';
import { guestUnavailable } from '../guest/session.js';
import type { SessionsService } from '../sessions/sessions-service.js';
import type { SwarmsService } from '../swarms/swarms-service.js';
import type { WakeService } from '../wake/wake-service.js';
import { notFoundOnGone, requireWork } from './works.js';

export interface SessionMethodDeps {
  sessions: SessionsService;
  /**
   * Печать хоста и чтение экрана для `sessions.setMode` и `sessions.setEffort`; черновик хоста `sessions.setEffort`
   * держит, пока ползунок открыт.
   */
  pty: Pick<PtyManager, 'write' | 'on' | 'get' | 'screenText' | 'setHostDraft'>;
  /** Активность сессии: `sessions.setEffort` печатает только агенту у приглашения и после первого хука процесса. */
  activity: Pick<ActivityService, 'get'>;
  /** Будильник: пока он печатает указатель на письма, `sessions.setEffort` не начинает. */
  wake: Pick<WakeService, 'inFlight'>;
  /** Лента узнаёт сверенный режим; без неё метод только отвечает. */
  feed?: Pick<FeedService, 'noteMode'>;
  /** Закрытие королевы роя человеком отменяет рой (спека роя v1, 3); без службы роёв оно роняет его. */
  swarms?: Pick<SwarmsService, 'humanClosed'>;
}

export interface SessionHandlers {
  sessionsCreate: Handler<'sessions.create'>;
  sessionsLaunchPlanStep: Handler<'sessions.launchPlanStep'>;
  sessionsResume: Handler<'sessions.resume'>;
  sessionsStop: Handler<'sessions.stop'>;
  sessionsDelete: Handler<'sessions.delete'>;
  sessionsClose: Handler<'sessions.close'>;
  sessionsRename: Handler<'sessions.rename'>;
  sessionsSetKeepAwake: Handler<'sessions.setKeepAwake'>;
  sessionsInterrupted: Handler<'sessions.interrupted'>;
  sessionsSetMode: Handler<'sessions.setMode'>;
  sessionsSetEffort: Handler<'sessions.setEffort'>;
  sessionsSetModel: Handler<'sessions.setModel'>;
  sessionsSwitchOptions: Handler<'sessions.switchOptions'>;
  sessionsSwitchAgent: Handler<'sessions.switchAgent'>;
  sessionsResumeInterrupted: Handler<'sessions.resumeInterrupted'>;
}

export function createSessionHandlers(deps: SessionMethodDeps): SessionHandlers {
  return {
    sessionsCreate: async (params) => {
      // `exactOptionalPropertyTypes`: zod даёт `worktree?: boolean | undefined`,
      // а `CreateSessionInput.worktree?: boolean` явного `undefined` ключом не
      // принимает — той же дорогой, что `LaunchOptions.prompt` в `launch.ts`.
      const { worktree, model, effort, role, agent, lean, kimiPermissionMode, ...rest } = params;
      const created = await deps.sessions.create({
        ...rest,
        ...(role === undefined ? {} : { role }),
        ...(agent === undefined ? {} : { agent }),
        ...(worktree === undefined ? {} : { worktree }),
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
        ...(lean === undefined ? {} : { lean }),
        ...(kimiPermissionMode === undefined ? {} : { kimiPermissionMode }),
      });
      // `held` (запуск Codex ждёт согласия на папку) в ответ окна не идёт: `ref` остаётся чистым указателем.
      return { ref: { projectPath: created.projectPath, workId: created.workId, sessionId: created.sessionId } };
    },

    // Отдельный метод, а не поле `sessions.create`: старый хост поле молча отбросил бы и создал лишнюю сессию.
    sessionsLaunchPlanStep: async ({ ref, step, provider, model, effort, worktree, task }) => {
      requireWork(ref.projectPath, ref.workId);
      const created = await deps.sessions.create({
        projectPath: ref.projectPath, workId: ref.workId, provider, label: '', task, parent: null,
        planStep: { owner: ref.sessionId, step },
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
        ...(worktree === undefined ? {} : { worktree }),
      });
      return { ref: { projectPath: created.projectPath, workId: created.workId, sessionId: created.sessionId } };
    },

    sessionsResume: async (params) => {
      await deps.sessions.launch(params.ref, 'resume');
      return { ok: true };
    },

    sessionsStop: async (params) => {
      await deps.sessions.stop(params.ref, 'human');
      return { ok: true };
    },

    sessionsDelete: async (params) => {
      await deps.sessions.delete(params.ref, params.force);
      return { ok: true };
    },

    sessionsClose: async (params) => {
      // До закрытия: сверка роёв может прийти раньше, чем метод вернётся.
      deps.swarms?.humanClosed(params.ref);
      await deps.sessions.close(params.ref, 'human');
      return { ok: true };
    },

    // Rename из меню строки сессии: чистая запись в карту, процесс не трогаем. Правила — в core (`renameSession`),
    // их отказ (нет сессии, пустое имя) — `bad_request`, как у `rooms.rename`. Не событие работы: `updatedAt` стоит
    // на месте, иначе карточка всплыла бы в начало своего ранга. Закрытую сессию тоже можно переименовать.
    sessionsRename: async ({ ref, label }) => {
      if (!workExists(ref.projectPath, ref.workId)) {
        throw new HostError('bad_request', hostText('workspaceDoesNotExist', { workId: ref.workId }));
      }
      await updateMap(
        ref.projectPath,
        ref.workId,
        (map) => {
          try {
            renameSession(map, ref.sessionId, label);
          } catch (error) {
            throw error instanceof RoomRuleError ? new HostError('bad_request', error.message) : error;
          }
        },
        { touch: false },
      );
      return { ok: true };
    },

    // «Keep awake» из меню строки сессии: чистая запись в карту, процесс не трогаем. Флаг ставит только человек. Нет ключа —
    // то же, что `false`, поэтому при снятии ключ удаляется, а не получает `false` или `null`. Закрытость проверяется в той
    // же записи, что и флаг: закрытие не проскочит между проверкой и записью. Как и rename, не событие работы: `updatedAt`
    // стоит на месте.
    sessionsSetKeepAwake: async ({ ref, keepAwake }) => {
      requireWork(ref.projectPath, ref.workId);
      await updateMap(
        ref.projectPath,
        ref.workId,
        (map) => {
          const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
          if (session === undefined) {
            throw new HostError('not_found', `session ${ref.sessionId} is not in the map of workspace ${ref.workId}`);
          }
          if (session.lifecycle === 'closed') throw new HostError('conflict', `session ${ref.sessionId} is closed`);
          if (keepAwake) session.keepAwake = true;
          else delete session.keepAwake;
        },
        { touch: false },
      ).catch(notFoundOnGone);
      return { keepAwake };
    },

    sessionsInterrupted: async () => ({ refs: deps.sessions.interrupted() }),

    // Нажатия Shift+Tab — печать хоста по явному действию человека; ответов хукам тут нет.
    sessionsSetMode: async (params) => {
      if (await isGuestSessionRef(params.ref)) throw guestUnavailable('The guest agent permission mode cannot change');
      if (deps.sessions.kimiBlocksChat?.(params.ref)) throw new HostError('conflict', 'Kimi Chat is read-only while Terminal has control');
      const result = await switchMode({ pty: deps.pty }, params.ref, params.mode);
      if (result.mode !== null) deps.feed?.noteMode(params.ref, result.mode);
      return result;
    },

    // Ползунок `/effort` и `s` — печать хоста по явному выбору человека в меню чата (спека нормалайзера, 5.7).
    // Уровни — у модели из карты (или «по умолчанию»), их же предлагает меню; карта меняется, только когда
    // подвал подтвердил уровень. «По умолчанию» в идущей сессии не ставится: `/effort auto` стёр бы уровень,
    // сохранённый человеком. Одна смена на сессию за раз — общий замок с `sessions.setModel`.
    sessionsSetEffort: async ({ ref, effort }) =>
      deps.sessions.exclusive(ref, async () => {
        const handle = deps.pty.get(ref);
        if (handle === undefined) throw new HostError('not_found', hostText('noLivePty', { sessionId: ref.sessionId }));
        const session = (await readMap(ref.projectPath, ref.workId)).sessions.find(
          (candidate) => candidate.id === ref.sessionId,
        );
        if (session === undefined) {
          throw new HostError('not_found', hostText('sessionNotInWorkspace', { sessionId: ref.sessionId, workId: ref.workId }));
        }
        if (isGuestSession(session)) throw guestUnavailable('The guest agent effort cannot change');
        const entry = (await loadProviders())[session.provider];
        if (entry === undefined || !isClaudeCode(entry)) {
          throw new HostError('bad_request', hostText('effortChangeClaudeOnly'));
        }
        // `null` — явный «Default»: уровни те же, что у модели по умолчанию.
        const model = session.model ?? undefined;
        const resolved = resolveModelEffort(entry, { ...(model === undefined ? {} : { model }), effort });
        if ('error' in resolved) throw new HostError('bad_request', resolved.error);
        const levels = effortsFor(entry, model);
        if (levels === null) throw new HostError('bad_request', hostText('providerNoEffort', { id: entry.id }));

        // Дальше — только то, что видно на экране и в журнале; при любом отказе в PTY не уходит ни одной клавиши.
        const live = deps.activity.get(ref);
        if (!atPrompt(live)) throw busyError('Wait until the agent is idle');
        // Ни одного хука с запуска процесса — хост не знает, что на экране: на вопросе доверия к папке Enter выбрал
        // бы ответ за человека (так же страхуется `pty.send`).
        if (!hookedSince(live?.activity, handle.startedAt)) {
          throw busyError('The agent has not reported ready since it started; check the terminal');
        }
        // `/effort` и Enter дописались бы к неотправленному тексту и ушли бы агенту вместе с ним.
        if (handle.hasDraft()) throw busyError('The input field has unsent text; send or clear it first');
        if (deps.wake.inFlight(ref)) throw busyError('A message pointer is being typed; try again in a moment');
        // Черновик хоста на время смены: будильник поверх него не печатает и не вклинится в клавиши ползунка.
        deps.pty.setHostDraft(ref, true);
        try {
          const result = await switchEffort(ref, effort, levels.map((level) => level.id), { pty: deps.pty });
          if (result.verified) await deps.sessions.setChoice(ref, { effort });
          return result;
        } finally {
          deps.pty.setHostDraft(ref, false);
        }
      }),

    // Модель — перезапуском через resume с новым `--model` (спека нормалайзера, 5.8): правила и порядок — в сервисе.
    sessionsSetModel: async ({ ref, model }) => deps.sessions.setModel(ref, model),

    // Замена агента на месте (спека 2026-10-30, 5.2–5.3): правила, порядок и восстановление — в сервисе.
    sessionsSwitchOptions: async ({ ref }) => deps.sessions.switchOptions(ref),
    sessionsSwitchAgent: async ({ ref, requestId, provider, model, effort, carry, force, roleChange }) =>
      deps.sessions.switchAgent(ref, {
        requestId,
        provider,
        carry,
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
        ...(force === undefined ? {} : { force }),
        ...(roleChange === undefined ? {} : { roleChange }),
      }),

    sessionsResumeInterrupted: async (params) => {
      await deps.sessions.resumeInterrupted(params.refs);
      return { ok: true };
    },
  };
}
