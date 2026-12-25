/**
 * Запрос агента этапа к человеку и подтверждение ответа (спецификация движка 2026-12-25, §9). Источник один для всех
 * вендоров — `need` службы активности: у него есть вид, начало и текст. Сессию запрос не закрывает.
 */
import type { SessionNeed, WorkSession } from '@parley/core';
import { refKey, type SessionRef } from '@parley/protocol';
import type { ActivityService } from '../activity/activity-service.js';

/** `id` один на весь эпизод; тот же `id` с другим текстом — агент уточнил запрос. */
export interface FlowRequest { id: string; kind: 'approval' | 'question'; text: string | null }

export interface FlowRequestsDeps {
  activity: Pick<ActivityService, 'onChange'>;
  session(ref: SessionRef): WorkSession | undefined;
  /** Процесс сессии жив: без него пропавший запрос — не ответ, а конец процесса. */
  alive(ref: SessionRef): boolean;
  asked(ref: SessionRef, attemptId: string, request: FlowRequest): void;
  answered(ref: SessionRef, attemptId: string, requestId: string): void;
}

const requestOf = (need: SessionNeed | null): FlowRequest | null =>
  need?.kind === 'approval' || need?.kind === 'question' ? { id: `${need.kind}:${need.since}`, kind: need.kind, text: need.detail } : null;

/** Возвращает отписку. */
export function watchFlowRequests({ activity, session, alive, asked, answered }: FlowRequestsDeps): () => void {
  const open = new Map<string, FlowRequest>();
  return activity.onChange((ref, { activity: { need } }) => {
    const attemptId = session(ref)?.flowAttempt;
    if (attemptId === undefined) return;
    const key = refKey(ref);
    const [before, now] = [open.get(key), requestOf(need)];
    if (before !== undefined && before.id !== now?.id) {
      open.delete(key);
      if (alive(ref)) answered(ref, attemptId, before.id);
    }
    if (now === null || (before?.id === now.id && before.text === now.text)) return;
    open.set(key, now);
    asked(ref, attemptId, now);
  });
}
