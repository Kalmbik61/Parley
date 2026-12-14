import { expect, type Locator } from '@playwright/test';

/** Для патча прокручиваем к добавленной строке и проверяем её границы, включая внутреннюю прокрутку <pre>. */
export async function expectReviewInView(locator: Locator, line?: string): Promise<void> {
  if (line !== undefined) await expect(locator).toContainText(line);

  await expect.poll(() => locator.evaluate((element, line) => {
    // При дробном масштабе Electron границы прокрутки могут отличаться на долю CSS-пикселя.
    const tolerance = 1;
    const document = element.ownerDocument;
    let range: Range | null = null;
    if (line !== undefined) {
      const node = element.firstChild;
      const offset = node?.textContent?.indexOf(line) ?? -1;
      if (node === null || offset < 0) return 'patch line missing';
      range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + line.length);
    }

    let rect = (range ?? element).getBoundingClientRect();
    for (let frame = range === null ? element.parentElement : element; frame !== null; frame = frame.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(frame);
      const clipsX = overflowX !== 'visible';
      const clipsY = overflowY !== 'visible';
      if (!clipsX && !clipsY) continue;

      const bounds = frame.getBoundingClientRect();
      const left = bounds.left + frame.clientLeft;
      const top = bounds.top + frame.clientTop;
      const right = left + frame.clientWidth;
      const bottom = top + frame.clientHeight;
      if (range !== null) {
        frame.scrollBy({
          left: clipsX ? (rect.left + rect.right - left - right) / 2 : 0,
          top: clipsY ? (rect.top + rect.bottom - top - bottom) / 2 : 0,
          behavior: 'instant',
        });
        rect = range.getBoundingClientRect();
      }
      if (clipsX && (rect.left < left - tolerance || rect.right > right + tolerance)) return `clipped horizontally by ${frame.tagName}`;
      if (clipsY && (rect.top < top - tolerance || rect.bottom > bottom + tolerance)) return `clipped vertically by ${frame.tagName}`;
    }

    const viewport = document.documentElement;
    if (rect.width <= 0 || rect.height <= 0) return 'empty rectangle';
    if (rect.left < -tolerance || rect.top < -tolerance
      || rect.right > viewport.clientWidth + tolerance || rect.bottom > viewport.clientHeight + tolerance) return 'clipped by the viewport';
    return 'visible';
  }, line), { message: `Expected ${line ?? locator} to fit in the visible area` }).toBe('visible');
}
