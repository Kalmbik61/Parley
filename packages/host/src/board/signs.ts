/**
 * Признаки жизни запуска доски (спека, Р13; план, задача 1.7): смена активности ИМЕННО этой сессии и её письма.
 * Запись карты работы признаком не считается: в занятой работе карту пишут постоянно, и аренда не истекла бы никогда.
 * Отчёт (`result`, `summary`) тик сравнивает с прошлым сам (`observe.ts`).
 */
import { readLetters } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import type { ActivityService } from '../activity/activity-service.js';
import type { BoardDispatcher } from './dispatcher.js';

const sameRef = (a: SessionRef, b: SessionRef): boolean =>
  a.sessionId === b.sessionId && a.workId === b.workId && a.projectPath === b.projectPath;

/** Смена активности отслеживаемой сессии зовёт `sign`; чужая — нет. Возвращает отписку. */
export function wireSigns(deps: {
  activity: Pick<ActivityService, 'onChange'>;
  dispatcher: Pick<BoardDispatcher, 'sign'>;
  watched(): SessionRef[];
  now?(): number;
}): () => void {
  const now = deps.now ?? Date.now;
  return deps.activity.onChange((ref) => {
    if (deps.watched().some((watched) => sameRef(watched, ref))) deps.dispatcher.sign(ref, now());
  });
}

/** Время последнего письма от сессии (`from` — её id) в базе писем её работы; писем нет — `null`. */
export function lastLetterFrom(ref: SessionRef): number | null {
  const [last] = readLetters(ref.projectPath, ref.workId, { from: ref.sessionId, newestFirst: true, limit: 1 });
  if (last === undefined) return null;
  const at = Date.parse(last.at);
  return Number.isNaN(at) ? null : at;
}
