/**
 * Куски 7.3b (тест 10) и 7.5 (тест 8): CSP окна (`index.html`) — строка спеки 15.2 целиком, вместе с
 * `blob:` в `img-src` для картинок превью. Любое ослабление CSP сначала меняет спеку и `SPEC_CSP`.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** Строка CSP из раздела 15.2 спеки окна, дословно. */
const SPEC_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; worker-src 'self'; font-src 'self'; connect-src 'self'";

const read = (relative: string): string => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

/** Директивы по имени: порядок и лишние пробелы не важны. */
function directives(csp: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of csp.split(';')) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name !== undefined && name !== '') result[name] = values.join(' ');
  }
  return result;
}

describe('CSP окна (7.3b тест 10, 7.5 тест 8)', () => {
  it('index.html — строка спеки 15.2 целиком', () => {
    const html = read('./index.html');
    const meta = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html);
    expect(meta).not.toBeNull();
    const expected = directives(SPEC_CSP);
    expect(directives(meta?.[1] ?? '')).toEqual(expected);
    // И как строка, в том же порядке: сверка глазами со спекой — один к одному.
    const squeeze = (text: string): string => text.replace(/\s+/g, ' ').trim();
    expect(squeeze(meta?.[1] ?? '')).toBe(squeeze(SPEC_CSP));
    expect(expected['worker-src']).toBe("'self'");
    expect(expected['img-src']).toBe("'self' data: blob:");
    // Без WebAssembly: pdf.js идёт с `useWasm: false` (`PdfPreview.tsx`).
    expect(expected['script-src']).toBe("'self'");
  });

  it('island.html — та же политика, что index.html', () => {
    const policy = (file: string): string | undefined => /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(read(file))?.[1];
    expect(policy('./island.html')).toBeDefined();
    expect(directives(policy('./island.html') ?? '')).toEqual(directives(policy('./index.html') ?? ''));
  });
});
