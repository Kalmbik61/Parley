import { describe, expect, it } from 'vitest';
import { NO_SELECTION, keepVisible, selectTask } from './selection.js';

const order = ['a', 'b', 'c', 'd', 'e'];

describe('selection', () => {
  it('по одной, диапазон в видимом порядке в обе стороны, повторный щелчок снимает', () => {
    let selection = selectTask(NO_SELECTION, order, 'b', false);
    selection = selectTask(selection, order, 'd', true);
    expect(selection.ids).toEqual(['b', 'c', 'd']);
    expect(selectTask(selection, order, 'a', true).ids).toEqual(['b', 'c', 'd', 'a']);
    expect(selectTask(selection, order, 'c', false).ids).toEqual(['b', 'd']);
  });

  it('диапазон без отметки — просто одна задача', () => {
    expect(selectTask(NO_SELECTION, order, 'c', true).ids).toEqual(['c']);
  });

  it('скрытые фильтром уходят из выбора', () => {
    const selection = { ids: ['a', 'c'], anchor: 'a' };
    expect(keepVisible(selection, order)).toBe(selection);
    expect(keepVisible(selection, ['b', 'c']).ids).toEqual(['c']);
    expect(keepVisible(selection, []).anchor).toBeNull();
  });
});
