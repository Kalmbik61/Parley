/** Что методам окна (7.3е) нужно от движка флоу (`engine.ts`, 7.3г). Записи делают команды ядра, движок их доводит. */
import type { FlowChoice, FlowLaunch, FlowPermissionMode, FlowStage, FlowStagePlan } from '@parley/core';
import type { TaskFlowCopyRemoval } from '@parley/protocol';
import type { HostText } from '../host-text.js';

/** Хвост слов вендора у разбора без срока; панель отрезает его и говорит об этом на языке окна. */
export const RESET_UNKNOWN = 'The reset time is unknown.';

/** Причины остановки, названные самим Parley: панель не выдаёт их за ответ провайдера. */
export const PROCESS_STOPPED = 'the process has stopped';
export const STOPPED_BY_PERSON = 'stopped by the person';
/** Сообщение напечатали, а начал ли агент ход по нему, неизвестно. Второй раз Parley его сам не отправляет. */
export const DELIVERY_UNKNOWN = 'the process has stopped and the last message may not have reached the agent';

export interface FlowCandidate { id: string; name: string; provider: string; model: string | null; permissionMode: FlowPermissionMode }

export interface FlowEngine {
  /** После каждой удачной записи. Возвращается сразу, ошибок не отдаёт: движок сам перечитает базу и шаги. */
  wake(projectPath: string): void;
  /**
   * Готовность агента, текст задания и HEAD проекта для разбора; `agent: null` — выбирает движок. Не готов — `HostError` с причиной.
   * `ask` — условия и пожелания из новой задачи; `chosen` — разбор готовит изменение по выводам анализа.
   */
  planParse(projectPath: string, taskId: string, agent: string | null, ask: { criteria: readonly string[]; wishes: string; chosen?: FlowChoice | undefined }): Promise<{ launch: FlowLaunch; baseSha: string }>;
  /**
   * До Start: HEAD, число незакоммиченных файлов и что мешает этапам (git, вход, лимит, доверие, режим). Без git и без
   * коммита — тоже ответ, с причиной у `stage: null`.
   */
  startCheck(projectPath: string, stages: readonly FlowStagePlan[]): Promise<{ headSha: string; uncommitted: number; problems: { stage: FlowStage | null; text: HostText | string }[] }>;
  /** Кого человек может поставить на этап. */
  candidates(projectPath: string): Promise<FlowCandidate[]>;
  /** Закрывает группу процессов попытки, ждёт выхода и записывает исход. Не подтверждён — `HostError`, состояние прежнее. */
  stopProcess(projectPath: string, attemptId: string): Promise<void>;
  /**
   * Убирает копию законченной попытки, которую оставили. Файлы вне результата каждый раз смотрит сам: `seen` — отпечаток списка,
   * с которым согласился человек. Не совпал — копия на месте, в ответе новый список.
   */
  removeCopy(projectPath: string, attemptId: string, seen: string | null): Promise<TaskFlowCopyRemoval>;
  /** Коммит выданной ветки сейчас; null — ветки нет. */
  branchHead(projectPath: string, branch: string): Promise<string | null>;
}
