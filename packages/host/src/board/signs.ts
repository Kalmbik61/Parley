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
  dispatcher: Pick<BoardDispatcher, 'sign' | 'need' | 'recheck'>;
  watched(): SessionRef[];
  now?(): number;
}): () => void {
  const now = deps.now ?? Date.now;
  // S6: признак — смена того, что делает САМА сессия. `markSeen` (человек открыл терминал) пишет время взгляда, и
  // пересчёт переводит `unseen` в `idle`: для аренды это одно состояние «ход окончен», и взгляд её не продлевает.
  // Прочие пересчёты (метрики, субагенты) без смены `activity` — тоже не признак.
  const last = new Map<string, string>();
  const failures = new Map<string, string | undefined>();
  return deps.activity.onChange((ref, value) => {
    if (!deps.watched().some((watched) => sameRef(watched, ref))) return;
    const key = `${ref.workId}/${ref.sessionId}`;
    const state = value.activity.activity === 'unseen' ? 'idle' : value.activity.activity;
    const before = last.get(key);
    last.set(key, state);
    if (before === undefined ? state !== 'idle' : before !== state) deps.dispatcher.sign(ref, now());
    // Ход кончился — запуск мог сдать; отказ вендора появился или прошёл: карточка узнаёт сразу.
    const failure = value.activity.failure?.since;
    const refused = failures.get(key) !== failure;
    failures.set(key, failure);
    if (refused || (before === 'working' && state !== 'working')) deps.dispatcher.recheck();
    // Вопрос, одобрение, вход, лимит — в момент события (задача 11.4): запись `own` останавливается до того, как карта
    // узнает о вопросе (через 120 с). Прочим записям `need` ничего не делает.
    const need = value.activity.need;
    if (need != null) void deps.dispatcher.need(ref, need.kind);
  });
}

/** Время последнего письма от сессии (`from` — её id) в базе писем её работы; писем нет — `null`. */
export function lastLetterFrom(ref: SessionRef): number | null {
  const [last] = readLetters(ref.projectPath, ref.workId, { from: ref.sessionId, newestFirst: true, limit: 1 });
  if (last === undefined) return null;
  const at = Date.parse(last.at);
  return Number.isNaN(at) ? null : at;
}
