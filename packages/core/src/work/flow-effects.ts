/**
 * Шаги движка флоу в `task_outbox` и право разбора менять предложение (спецификация движка 2026-12-25, §2, §6; задача
 * 7.2г). Отдельно от команд флоу: обычные команды задач тоже снимают это право. Всё живёт внутри транзакции вызывающего.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { FlowContested } from './flow-store.js';
import { sql } from './sql-statements.js';
import type { TaskCommandTx } from './task-commands.js';
import type { TaskColumn } from './task-model.js';

/** Чего движок ещё не сделал. Ответ и повтор несут ID своего решения или вопроса, поэтому дважды не доставляются. */
export type FlowEffect =
  /** Запустить новую попытку. */
  | { kind: 'launch'; attemptId: string }
  /** Продолжить ту же сессию. */
  | { kind: 'continue' | 'ask-again'; attemptId: string; decisionId: string }
  | { kind: 'answer'; attemptId: string; questionId: string; text: string }
  /** Ход кончился без сдачи: один раз попросить ту же сессию сдать. */
  | { kind: 'remind'; attemptId: string }
  /** Снять копию следующим номером; со спорным из `accepted` человек согласился. */
  | { kind: 'capture'; attemptId: string; number: number; accepted: FlowContested[] }
  /** Остановить процесс попытки, которая больше не нужна. */
  | { kind: 'cancel'; attemptId: string }
  /** Сдвинуть внутреннюю голову: человек продолжает от изменённой ветки. */
  | { kind: 'head'; from: string; to: string }
  /** Остановить флоу и отпустить карточку в `to`. */
  | { kind: 'stop'; to: Extract<TaskColumn, 'backlog' | 'done'> };

/** Адресат шага: запуск, а у разбора — его попытка. По приставке доставка писем отличает шаги от своих строк. */
export const FLOW_TARGET = 'flow:';

/** Записывает шаг; `subject` — ID запуска или попытки разбора, `key` — попытка, действие и его номер. Повтор ключа не нужен. */
export function planFlowEffect(tx: Pick<TaskCommandTx, 'deliver'>, subject: string, key: string, effect: FlowEffect): void {
  tx.deliver({ key: `${FLOW_TARGET}${key}`, target: `${FLOW_TARGET}${subject}`, payload: effect });
}

/** Просит остановить попытку, один раз. */
export function cancelFlowAttempt(db: DatabaseSync, tx: TaskCommandTx, attempt: { id: string; runId: string | null }): void {
  const key = `${attempt.id}:cancel:1`;
  const known = sql(db, 'SELECT 1 FROM task_outbox WHERE project_id = ? AND effect_key = ?').get(tx.project.id, `${FLOW_TARGET}${key}`);
  if (!known) planFlowEffect(tx, attempt.runId ?? attempt.id, key, { kind: 'cancel', attemptId: attempt.id });
}

/**
 * Снимает право разбора и готового предложения: карточку взяли, перенесли, закрыли или человек отказался от команды.
 * Содержание остаётся до следующей передачи команде, поздний ответ разбора его не меняет. Возвращает, было ли что снимать.
 */
export function revokeFlowProposal(db: DatabaseSync, tx: TaskCommandTx, taskId: string): boolean {
  const revoked = sql(db, `UPDATE flow_proposals SET state = 'dismissed', version = version + 1, reason = NULL, action = NULL, updated_at = ?
    WHERE task_id = ? AND state <> 'dismissed'`).run(tx.at, taskId).changes === 1;
  const parsing = sql(db, 'SELECT id FROM task_attempts WHERE task_id = ? AND run_id IS NULL AND ended_at IS NULL').get(taskId);
  if (parsing) cancelFlowAttempt(db, tx, { id: String(parsing['id']), runId: null });
  return revoked;
}
