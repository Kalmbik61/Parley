import { describe, expect, it } from 'vitest';
import { dropBefore } from './drop-index.js';

const rows = [{ id: 'b', top: 100, height: 100 }, { id: 'c', top: 208, height: 100 }];
const order = ['a', 'b', 'c', 'd'];

describe('dropBefore', () => {
  it('выше середины карточки — перед ней, ниже всех нарисованных — перед следующей по порядку', () => {
    expect(dropBefore(120, rows, order)).toBe('b');
    expect(dropBefore(160, rows, order)).toBe('c');
    expect(dropBefore(290, rows, order)).toBe('d');
    expect(dropBefore(290, rows, ['b', 'c'])).toBeNull();
  });

  it('пустая колонка — в конец', () => {
    expect(dropBefore(10, [], [])).toBeNull();
  });
});
