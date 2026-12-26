import { describe, expect, it } from 'vitest';
import { laidOut } from './laid-out.js';

describe('замер виртуального списка', () => {
  const entry = (height: number) => ({ borderBoxSize: [{ blockSize: height, inlineSize: 0 }] }) as unknown as ResizeObserverEntry;
  const instance = { options: {} } as Parameters<ReturnType<typeof laidOut>>[2];

  it('нулевую высоту не принимает за замер', () => {
    expect(laidOut(104)({} as Element, entry(0), instance)).toBe(104);
    expect(laidOut(104)({} as Element, entry(72), instance)).toBe(72);
  });
});
