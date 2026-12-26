import { loadConfig, workPaths, type CapacityFacts, type FlowToolRequest, type ManageAgentsResult, type McpContext, type ProviderRow, type RoleCatalog, type SessionActivity, type TeamTaskRequest, type TeamTaskResult, type ToolLaunch } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import type { ActivityService } from '../activity/activity-service.js';
import type { WorksService } from '../works/works-service.js';

/**
 * Откуда `wait_for` узнаёт, что его вызов брошен (`McpContext.turnBoundarySince`): провайдер сессии по карте работ и её
 * живая активность. Только сессии Codex получают проверку: Claude Code сам отменяет прерванный вызов, а его
 * `UserPromptSubmit` приходит и при сообщении человека, поставленном в очередь посреди работы, — для живого вызова такая
 * «граница» была бы ложной, и `wait_for` отвечал бы `running`.
 */
export interface TurnBoundarySource {
  /** Провайдер сессии; `undefined` — работы или сессии в карте нет. */
  provider(ref: SessionRef): string | undefined;
  activity(ref: SessionRef): { activity: Pick<SessionActivity, 'turnBoundaryAt'> } | undefined;
}

/** Источник границ хода хоста: провайдер — из карты работы в памяти службы работ, активность — из службы активности. */
export const turnBoundarySource = (
  works: Pick<WorksService, 'entry'>,
  activity: Pick<ActivityService, 'get'>,
): TurnBoundarySource => ({
  provider: (ref) =>
    works.entry(ref.projectPath, ref.workId)?.map.sessions.find((session) => session.id === ref.sessionId)?.provider,
  activity: (ref) => activity.get(ref),
});

/**
 * Сигнал изменения работ для `wait_for` (`mapChanges`): хост будит ожидание по событию службы работ, а не по `fs.watch`.
 * Возвращает подписку в виде, который ждёт `hostToolContext` (`onWorksChange`). Запись одних писем `onChange` не зовёт
 * (спека rooms.mail 6.7), и без `onMail` агент, ждущий письма, не проснулся бы на него; смешанная запись зовёт оба,
 * ожидание же от лишнего пробуждения только перечитывает почту.
 */
export function mapChangeSignal(works: Pick<WorksService, 'onChange' | 'onMail'>): (listener: () => void) => () => void {
  return (listener) => {
    const offChange = works.onChange(() => listener());
    const offMail = works.onMail(() => listener());
    return () => {
      offChange();
      offMail();
    };
  };
}

/**
 * Контекст исполнителя инструментов сессии в процессе хоста (спека хранилища 6.3, 6.9): то, что процесс MCP узнавал из
 * окружения и настроек при старте, хост берёт у токена сессии и из своих служб.
 *
 * Область — проект, работа и сессия — даёт токен (`ref`), а не запрос: `launch` идёт в контекст первым, и даже если в нём
 * окажутся чужие поля, сказанное токеном их перекроет. Поля `agent` нет: канал агента к окну нужен браузерным
 * инструментам и `create_session`, а они остаются у процесса MCP. `channel: false`: звонок через `claude/channel` — дело
 * сервера процесса MCP (в удалённом режиме он его не объявляет), исполнителю в хосте звонить некому.
 *
 * Потолок писем и корень worktree живут в настройках, не в окружении: процесс MCP читал их при старте, исполнитель — при
 * создании, то есть на время жизни своего `launch`.
 *
 * Каталог ролей для `list_roles` хост даёт свой, общий с окном и кэшированный: без него исполнитель при каждом вызове сам
 * читает конфигурацию Codex (`codex app-server`, до 8 с), и вызовы агентов нагружали бы хост (спека хранилища 6.3).
 */
export async function hostToolContext(
  ref: SessionRef,
  launch: ToolLaunch,
  deps: {
    /** Строки провайдеров с входом аккаунтов и лимитами, как их видит окно; хост ещё стартует или сбой — исключение. */
    providerRows(): Promise<ProviderRow[]>;
    /** Подписка на изменение работ хоста: она будит `wait_for` вместо `fs.watch`. Возвращает отписку. */
    onWorksChange(listener: () => void): () => void;
    /** Каталог ролей для `list_roles` (кэш хоста, тот же, что у `roles.list`); нет — исполнитель читает каталог сам. */
    roleCatalog?: (cwd: string) => Promise<RoleCatalog>;
    /** Сессии отдан чужой текст (`McpContext.lettersDelivered`). */
    lettersDelivered?: (ref: SessionRef, request?: { text: string; at: string }) => void;
    /** Канал попыток внутри хоста: область задаёт токен, а не аргументы инструмента. */
    attempts?: (ref: SessionRef, request: unknown, signal?: AbortSignal) => Promise<unknown>;
    /** Агенты, расписания и провайдеры человека (`manage-agents.ts`); область так же даёт токен. */
    manage?: (ref: SessionRef, request: unknown) => Promise<ManageAgentsResult>;
    /** Сдача и вопрос этапа флоу: чья попытка, решает токен сессии. */
    flow?: (ref: SessionRef, request: FlowToolRequest) => Promise<unknown>;
    /** Задача команде (`flow/team-task.ts`); кто просит, решает токен. */
    teamTask?: (ref: SessionRef, request: TeamTaskRequest, callId: string) => Promise<TeamTaskResult>;
    /** Границы хода для брошенного `wait_for` (только Codex, см. `TurnBoundarySource`); нет — вызов всегда живой. */
    turnBoundary?: TurnBoundarySource;
    /** Числа машины и активность сессии для `get_capacity`; `null` — хост не смог ответить. Нет — поля `capacity` нет. */
    capacity?: (ref: SessionRef) => Promise<CapacityFacts | null>;
    /** Есть ли у сессии зарегистрированный канал агента (регистрация хоста, не запрос): от этого зависят имена инструментов канала в пакете. */
    agentChannel?: (ref: SessionRef) => boolean;
  },
): Promise<McpContext> {
  const { config } = await loadConfig();
  return {
    ...launch,
    ...(deps.agentChannel?.(ref) === true ? { hasAgentChannel: true } : {}),
    projectPath: ref.projectPath,
    workId: ref.workId,
    workDir: workPaths(ref.projectPath, ref.workId).dir,
    sessionId: ref.sessionId,
    channel: false,
    messageRate: config.messageRate,
    resumeRate: config.resumeRate,
    worktreeRoot: config.worktreeRoot,
    // Исключение — «строки неизвестны»: `get_map {field: "providers"}` отдаст локальный реестр с пометкой, а не откажет целиком.
    providerRows: async () => {
      try {
        return await deps.providerRows();
      } catch {
        return null;
      }
    },
    mapChanges: deps.onWorksChange,
    ...(deps.roleCatalog === undefined ? {} : { roleCatalog: deps.roleCatalog }),
    ...(deps.capacity === undefined ? {} : { capacity: () => deps.capacity!(ref) }),
    ...(deps.lettersDelivered === undefined ? {} : { lettersDelivered: (request) => deps.lettersDelivered!(ref, request) }),
    ...(deps.attempts === undefined ? {} : { attempts: (request, signal) => deps.attempts!(ref, request, signal) }),
    ...(deps.manage === undefined ? {} : { manage: (request) => deps.manage!(ref, request) }),
    ...(deps.flow === undefined ? {} : { flow: (request) => deps.flow!(ref, request) }),
    ...(deps.teamTask === undefined ? {} : { teamTask: (request, callId) => deps.teamTask!(ref, request, callId) }),
    // Граница хода новее начала вызова — вызов брошен (`wait_for`). Провайдер решает, есть ли проверка вообще; активность
    // читается в момент вопроса, а не при создании контекста.
    ...(deps.turnBoundary === undefined || deps.turnBoundary.provider(ref) !== 'codex'
      ? {}
      : {
          turnBoundarySince: (sinceMs) => {
            const at = deps.turnBoundary!.activity(ref)?.activity.turnBoundaryAt;
            return at != null && Date.parse(at) > sinceMs;
          },
        }),
  };
}
