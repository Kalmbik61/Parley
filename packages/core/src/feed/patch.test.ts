import { describe, expect, it } from 'vitest';
import { FEED_PATCH_LINES } from './types.js';
import { textPairToHunks } from './patch.js';

describe('textPairToHunks', () => {
  it('строки - и + и начала с 1', () => {
    const { hunks, truncated } = textPairToHunks('alpha\nbeta\n', 'alpha\ngamma\n');
    expect(truncated).toBe(false);
    expect(hunks).toEqual([
      { oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' alpha', '-beta', '+gamma'] },
    ]);
  });

  it('пустая пара и одинаковый текст — без хунков', () => {
    expect(textPairToHunks('', '')).toEqual({ hunks: [], truncated: false });
    expect(textPairToHunks('same\n', 'same\n')).toEqual({ hunks: [], truncated: false });
  });

  it('новый файл — начало старого 0, удалённый — начало нового 0', () => {
    expect(textPairToHunks('', 'one\ntwo\n')).toEqual({
      hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, lines: ['+one', '+two'] }],
      truncated: false,
    });
    expect(textPairToHunks('one\n', '').hunks).toEqual([
      { oldStart: 1, oldLines: 1, newStart: 0, newLines: 0, lines: ['-one'] },
    ]);
  });

  it('три строки контекста: далёкие правки — разные хунки', () => {
    const oldLines = Array.from({ length: 15 }, (_, i) => `L${i}`);
    const newLines = [...oldLines];
    newLines[3] = 'A';
    newLines[11] = 'B';
    const { hunks, truncated } = textPairToHunks(oldLines.join('\n'), newLines.join('\n'));
    expect(truncated).toBe(false);
    expect(hunks).toEqual([
      {
        oldStart: 1,
        oldLines: 7,
        newStart: 1,
        newLines: 7,
        lines: [' L0', ' L1', ' L2', '-L3', '+A', ' L4', ' L5', ' L6'],
      },
      {
        oldStart: 9,
        oldLines: 7,
        newStart: 9,
        newLines: 7,
        lines: [' L8', ' L9', ' L10', '-L11', '+B', ' L12', ' L13', ' L14'],
      },
    ]);
  });

  it('сторона длиннее 256 КиБ — без диффа, truncated', () => {
    const big = 'x'.repeat(256 * 1024 + 1);
    expect(textPairToHunks(big, 'y')).toEqual({ hunks: [], truncated: true });
    expect(textPairToHunks('y', big)).toEqual({ hunks: [], truncated: true });
  });

  it('хвост сверх FEED_PATCH_LINES — truncated, пустого хунка нет', () => {
    const count = FEED_PATCH_LINES + 10;
    const oldText = Array.from({ length: count }, (_, i) => `a${i}`).join('\n');
    const newText = Array.from({ length: count }, (_, i) => `b${i}`).join('\n');
    const { hunks, truncated } = textPairToHunks(oldText, newText);
    const lines = hunks.flatMap((hunk) => hunk.lines);
    expect(truncated).toBe(true);
    expect(lines).toHaveLength(FEED_PATCH_LINES);
    expect(hunks.every((hunk) => hunk.lines.length > 0)).toBe(true);
  });
});
