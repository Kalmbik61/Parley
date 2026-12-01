/**
 * T7 плана 2026-11-30 (§2.1): чистая модель множественного выбора сайдбара —
 * переключение, диапазоны, pruning и состав набора (`sidebar/selection.ts`).
 */

import { describe, expect, it } from 'vitest';
import {
  emptySelection,
  selectExtend,
  selectPrune,
  selectRange,
  selectReset,
  selectSingle,
  selectToggle,
  selectionCounts,
  selectionId,
  selectionKindOf,
  type SelectionItem,
} from './selection.js';

const item = (workKey: string, kind: 'session' | 'room', id: string): SelectionItem => ({ workKey, kind, id });
const A = '/p a';
const B = '/p b';
// Один видимый порядок на все случаи: карточка a — s-01, s-02, комната r-01, участники r-01.
const ORDER: SelectionItem[] = [
  item(A, 'session', 's-01'),
  item(A, 'session', 's-02'),
  item(A, 'room', 'r-01'),
  item(A, 'session', 's-03'),
  item(A, 'session', 's-04'),
  item(B, 'session', 's-01'),
];

const ids = (state: { ids: readonly string[] }): string[] => [...state.ids];

describe('selection — ключи и состав', () => {
  it('ключ — workKey + kind + id, вид разбирается обратно', () => {
    const id = selectionId(item(A, 'room', 'r-01'));
    expect(id).toBe(`${A}\u001Froom\u001Fr-01`);
    expect(selectionKindOf(id)).toBe('room');
    expect(selectionKindOf(selectionId(item(A, 'session', 's-01')))).toBe('session');
    expect(selectionKindOf('сломанный-ключ')).toBeNull();
  });

  it('считает сессии и комнаты смешанного набора по отдельности', () => {
    expect(
      selectionCounts([
        selectionId(item(A, 'session', 's-01')),
        selectionId(item(A, 'session', 's-02')),
        selectionId(item(A, 'room', 'r-01')),
      ]),
    ).toEqual({ sessions: 2, rooms: 1 });
    expect(selectionCounts([])).toEqual({ sessions: 0, rooms: 0 });
  });
});

describe('selection — обычный клик и сброс', () => {
  it('обычный клик очищает набор и запоминает anchor', () => {
    const state = selectSingle(item(A, 'session', 's-01'));
    expect(state).toEqual({ workKey: A, anchor: selectionId(item(A, 'session', 's-01')), ids: [] });
  });

  it('клик по карточке работы: набор и anchor пусты', () => {
    expect(selectReset()).toEqual(emptySelection());
  });
});

describe('selection — Ctrl/Cmd toggle (без открытия)', () => {
  it('добавляет и убирает строку, anchor следует за кликом', () => {
    let state = emptySelection();
    state = selectToggle(state, item(A, 'session', 's-01'));
    expect(ids(state)).toEqual([selectionId(item(A, 'session', 's-01'))]);
    state = selectToggle(state, item(A, 'room', 'r-01'));
    expect(ids(state)).toHaveLength(2);
    state = selectToggle(state, item(A, 'session', 's-01'));
    expect(ids(state)).toEqual([selectionId(item(A, 'room', 'r-01'))]);
    expect(state.anchor).toBe(selectionId(item(A, 'session', 's-01')));
  });

  it('выбор комнаты участников не включает: только сама строка комнаты', () => {
    const state = selectToggle(emptySelection(), item(A, 'room', 'r-01'));
    expect(ids(state)).toEqual([selectionId(item(A, 'room', 'r-01'))]);
  });

  it('строка другой работы сбрасывает прежний набор и начинает новый', () => {
    let state = selectToggle(emptySelection(), item(A, 'session', 's-01'));
    state = selectToggle(state, item(B, 'session', 's-01'));
    expect(state.workKey).toBe(B);
    expect(ids(state)).toEqual([selectionId(item(B, 'session', 's-01'))]);
  });
});

describe('selection — Shift range (без открытия)', () => {
  it('диапазон от anchor до строки в видимом порядке, включая концы и смешанные строки', () => {
    let state = selectSingle(item(A, 'session', 's-01'));
    state = selectRange(state, item(A, 'session', 's-04'), ORDER);
    expect(ids(state)).toEqual([
      selectionId(item(A, 'session', 's-01')),
      selectionId(item(A, 'session', 's-02')),
      selectionId(item(A, 'room', 'r-01')),
      selectionId(item(A, 'session', 's-03')),
      selectionId(item(A, 'session', 's-04')),
    ]);
  });

  it('диапазон вверх от строки ниже anchor тоже включает обе границы', () => {
    let state = selectSingle(item(A, 'session', 's-04'));
    state = selectRange(state, item(A, 'session', 's-02'), ORDER);
    expect(ids(state)).toEqual([
      selectionId(item(A, 'session', 's-02')),
      selectionId(item(A, 'room', 'r-01')),
      selectionId(item(A, 'session', 's-03')),
      selectionId(item(A, 'session', 's-04')),
    ]);
  });

  it('без anchor диапазон начинается с кликнутой строки', () => {
    const state = selectRange(emptySelection(), item(A, 'session', 's-02'), ORDER);
    expect(ids(state)).toEqual([selectionId(item(A, 'session', 's-02'))]);
  });

  it('заменяет прежний набор, а не дополняет его', () => {
    let state = selectToggle(selectToggle(emptySelection(), item(A, 'session', 's-04')), item(A, 'session', 's-02'));
    state = selectRange(state, item(A, 'room', 'r-01'), ORDER);
    expect(ids(state)).toEqual([
      selectionId(item(A, 'session', 's-02')),
      selectionId(item(A, 'room', 'r-01')),
    ]);
  });

  it('строка другой работы — набор из одной строки', () => {
    let state = selectToggle(emptySelection(), item(A, 'session', 's-01'));
    state = selectRange(state, item(B, 'session', 's-01'), ORDER);
    expect(state.workKey).toBe(B);
    expect(ids(state)).toEqual([selectionId(item(B, 'session', 's-01'))]);
  });
});

describe('selection — Shift+↑/↓ от keyboard cursor', () => {
  it('расширяет от cursor с прежним anchor', () => {
    let state = selectSingle(item(A, 'session', 's-01'));
    state = selectRange(state, item(A, 'session', 's-02'), ORDER);
    // Курсор ушёл на s-03: набор — диапазон anchor…s-03.
    state = selectExtend(state, item(A, 'session', 's-02'), item(A, 'session', 's-03'), ORDER);
    expect(ids(state)).toEqual([
      selectionId(item(A, 'session', 's-01')),
      selectionId(item(A, 'session', 's-02')),
      selectionId(item(A, 'room', 'r-01')),
      selectionId(item(A, 'session', 's-03')),
    ]);
  });

  it('без anchor якорем становится прежняя позиция курсора', () => {
    const state = selectExtend(emptySelection(), item(A, 'session', 's-02'), item(A, 'session', 's-03'), ORDER);
    expect(ids(state)).toEqual([
      selectionId(item(A, 'session', 's-02')),
      selectionId(item(A, 'room', 'r-01')),
      selectionId(item(A, 'session', 's-03')),
    ]);
  });

  it('переход курсора на карточку (`to === null`) набор не меняет', () => {
    const state = selectToggle(emptySelection(), item(A, 'session', 's-01'));
    expect(selectExtend(state, item(A, 'session', 's-01'), null, ORDER)).toBe(state);
  });

  it('расширение в другую работу начинает набор заново', () => {
    const state = selectToggle(emptySelection(), item(A, 'session', 's-01'));
    const next = selectExtend(state, item(B, 'session', 's-01'), item(B, 'session', 's-01'), ORDER);
    expect(next.workKey).toBe(B);
    expect(ids(next)).toEqual([selectionId(item(B, 'session', 's-01'))]);
  });
});

describe('selection — pruning и виртуальный unmount', () => {
  it('строка, скрытая сворачиванием или удалённая из карты, из набора уходит, остальные остаются', () => {
    let state = selectRange(selectSingle(item(A, 'session', 's-01')), item(A, 'session', 's-04'), ORDER);
    // Комната свёрнулась: участники s-03 и s-04 скрыты — уходят из набора.
    const withoutMembers = ORDER.filter((entry) => entry.id !== 's-03' && entry.id !== 's-04');
    state = selectPrune(state, withoutMembers);
    expect(ids(state)).toEqual([
      selectionId(item(A, 'session', 's-01')),
      selectionId(item(A, 'session', 's-02')),
      selectionId(item(A, 'room', 'r-01')),
    ]);
  });

  it('пустой набор обнуляет работу; anchor без видимой строки теряется', () => {
    let state = selectSingle(item(A, 'session', 's-01'));
    state = selectPrune(state, []);
    expect(state).toEqual(emptySelection());
  });

  it('порядок без изменений (виртуальный unmount строк не трогает) — набор тот же', () => {
    const state = selectRange(selectSingle(item(A, 'session', 's-01')), item(A, 'session', 's-04'), ORDER);
    expect(selectPrune(state, ORDER)).toBe(state);
  });
});
