import { describe, expect, it } from 'vitest';
import type { TaskColumn } from './task-model.js';
import { decideTaskMove, placeTask, type TaskMoveState } from './task-move.js';

const columns: TaskColumn[] = ['backlog', 'in-progress', 'review', 'done'];
const directions = columns.flatMap(from => columns.filter(to => to !== from).map(to => [from, to] as const));

const state = (from: TaskColumn, extra: Partial<TaskMoveState> = {}): TaskMoveState =>
  ({ from, owner: null, submitted: false, unaccepted: false, analysis: false, proposal: null, rule: false, ...extra });
const moved = (requires: string[] = [], closeAs: string | null = null, offers: string[] = []) =>
  ({ allowed: true, requires, closeAs, offers });
const solo = { exclusive: true };

describe('decideTaskMove', () => {
  it('карточка без работы агентов переносится во все 12 направлений; Done закрывает человек', () => {
    expect(directions).toHaveLength(12);
    for (const [from, to] of directions) {
      expect(decideTaskMove(state(from), to), `${from} → ${to}`).toEqual(moved([], to === 'done' ? 'manual' : null));
    }
  });

  it('повтор в той же колонке ничего не требует, даже во время разбора', () => {
    for (const column of columns) expect(decideTaskMove(state(column, { proposal: 'parsing' }), column)).toEqual(moved());
  });

  it('пока Оркестратор читает запрос, перенос закрыт с причиной', () => {
    expect(decideTaskMove(state('backlog', { proposal: 'parsing' }), 'in-progress')).toEqual({ allowed: false, reason: 'parsing' });
  });

  it('из Backlog в работу запускает только готовое предложение или правило', () => {
    expect(decideTaskMove(state('backlog', { proposal: 'ready', rule: true }), 'in-progress')).toEqual(moved(['start-proposal']));
    expect(decideTaskMove(state('backlog', { rule: true }), 'in-progress')).toEqual(moved(['start-rule']));
    expect(decideTaskMove(state('done', { rule: true }), 'in-progress')).toEqual(moved());
  });

  it('исполнение уходит в Review только сдачей', () => {
    for (const from of ['backlog', 'in-progress', 'done'] as const) {
      expect(decideTaskMove(state(from, { owner: solo }), 'review')).toEqual({ allowed: false, reason: 'submit-required' });
    }
  });

  it('после работы агентов ручного Review нет и без владельца', () => {
    const refused = { allowed: false, reason: 'submit-required' };
    expect(decideTaskMove(state('done', { submitted: true }), 'review')).toEqual(refused);
    expect(decideTaskMove(state('in-progress', { unaccepted: true }), 'review')).toEqual(refused);
  });

  it('уход из работы с назначением — после подтверждения: свой запуск останавливают, у общей сессии забирают', () => {
    const working = state('in-progress', { owner: solo, unaccepted: true });
    expect(decideTaskMove(working, 'backlog')).toEqual(moved(['confirm', 'stop-run']));
    expect(decideTaskMove(working, 'done')).toEqual(moved(['confirm', 'stop-run'], 'unaccepted'));
    expect(decideTaskMove({ ...working, owner: { exclusive: false } }, 'done')).toEqual(moved(['confirm', 'withdraw'], 'unaccepted'));
  });

  it('Review → Done принимает сдачу; Review → Backlog снимает с приёмки после подтверждения', () => {
    const review = state('review', { owner: solo, submitted: true, unaccepted: true });
    expect(decideTaskMove(review, 'done')).toEqual(moved(['accept'], 'accepted'));
    expect(decideTaskMove(review, 'backlog')).toEqual(moved(['confirm', 'stop-run']));
    expect(decideTaskMove({ ...review, owner: null }, 'backlog')).toEqual(moved(['confirm']));
    expect(decideTaskMove({ ...review, owner: null }, 'done')).toEqual(moved(['accept'], 'accepted'));
  });

  it('Return требует замечания; без сдачи остановленную работу лишь предлагают продолжить', () => {
    const review = state('review', { owner: solo, submitted: true, unaccepted: true });
    expect(decideTaskMove(review, 'in-progress')).toEqual(moved(['return-note']));
    expect(decideTaskMove(state('done', { submitted: true }), 'in-progress')).toEqual(moved(['return-note']));
    expect(decideTaskMove(state('done', { unaccepted: true }), 'in-progress')).toEqual(moved([], null, ['continue']));
  });

  it('принятую задачу открывают без запуска, а повторное ручное закрытие — «закрыта вами»', () => {
    const accepted = { submitted: true };
    expect(decideTaskMove(state('done', accepted), 'backlog')).toEqual(moved());
    expect(decideTaskMove(state('backlog', accepted), 'done')).toEqual(moved([], 'manual'));
    expect(decideTaskMove(state('review', accepted), 'done')).toEqual(moved([], 'manual'));
  });

  it('анализ закрывается без Accept, а в работу предлагает Implement', () => {
    const read = state('review', { analysis: true, submitted: true, unaccepted: true });
    expect(decideTaskMove(read, 'done')).toEqual(moved([], 'analysis'));
    expect(decideTaskMove(read, 'in-progress')).toEqual(moved([], null, ['implement']));
    expect(decideTaskMove({ ...read, from: 'done' }, 'in-progress')).toEqual(moved([], null, ['implement']));
  });
});

describe('placeTask', () => {
  const column = [{ id: 'a', position: 1024 }, { id: 'b', position: 2048 }];
  const at = (position: number) => ({ position, renumbered: [] });

  it('ставит в пустую колонку, в начало, в середину и в конец', () => {
    expect(placeTask([], 't')).toEqual(at(1024));
    expect(placeTask(column, 't', undefined, 'a')).toEqual(at(0));
    expect(placeTask(column, 't', 'a', 'b')).toEqual(at(1536));
    expect(placeTask(column, 't', 'b')).toEqual(at(3072));
  });

  it('не двигает карточку, которая уже стоит на месте, и переставляет внутри колонки', () => {
    expect(placeTask(column, 'a', undefined, 'b')).toEqual(at(1024));
    expect(placeTask(column, 'b', 'a')).toEqual(at(2048));
    expect(placeTask(column, 'b', undefined, 'a')).toEqual(at(0));
  });

  it('когда промежуток кончился, перенумеровывает колонку с сохранением порядка', () => {
    const tight = [{ id: 'b', position: 2 }, { id: 'a', position: 1 }, { id: 'c', position: 3 }];
    expect(placeTask(tight, 't', 'a', 'b')).toEqual({
      position: 2048,
      renumbered: [{ id: 'a', position: 1024 }, { id: 'b', position: 3072 }, { id: 'c', position: 4096 }],
    });
  });

  it('отклоняет устаревших, чужих и непрошедших соседей', () => {
    expect(placeTask(column, 't')).toBeNull();
    expect(placeTask(column, 't', 'z')).toBeNull();
    expect(placeTask(column, 't', undefined, 'z')).toBeNull();
    expect(placeTask(column, 't', 'a')).toBeNull();
    expect(placeTask(column, 't', 'b', 'a')).toBeNull();
    expect(placeTask(column, 'a', 'a')).toBeNull();
    expect(placeTask([], 't', 'a')).toBeNull();
  });
});
