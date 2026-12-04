import { describe, expect, it } from 'vitest';
import { jsoncErrorPosition, parseJsonc, stripJsonComments, stripTrailingCommas } from './jsonc.js';
import type { JsoncPosition } from './jsonc.js';

describe('parseJsonc', () => {
  it('обычный JSON проходит как есть', () => {
    expect(parseJsonc('{"a":[1,"two"],"b":null}')).toEqual({ a: [1, 'two'], b: null });
  });

  it('снимает BOM, который JSON.parse не переносит', () => {
    expect(parseJsonc('\uFEFF{"a":1}')).toEqual({ a: 1 });
  });

  it('однострочные комментарии: до конца строки, перенос остаётся', () => {
    expect(
      parseJsonc('// шапка\n{\n"a": 1, // после значения\n// между полями\n"b": 2\n}'),
    ).toEqual({ a: 1, b: 2 });
  });

  it('блочные комментарии: в строке кода и через несколько строк', () => {
    expect(parseJsonc('{"a": /* х */ 1, "b": /* две\nстроки */ 2}')).toEqual({ a: 1, b: 2 });
    // Комментарий не склеивает соседние токены: пробел на его месте сохраняет разделитель.
    expect(stripJsonComments('[1,/* x */2]')).toBe('[1,       2]');
  });

  it('решётки и слэши внутри строк комментариями не считаются', () => {
    expect(parseJsonc('{"url":"https://example.com/a//b","note":"/* не комментарий */"}')).toEqual({
      url: 'https://example.com/a//b',
      note: '/* не комментарий */',
    });
    // Экранированная кавычка не закрывает строку, и `//` за ней остаётся в значении.
    expect(parseJsonc('{"note":"say \\"hi\\" // не комментарий","path":"C:\\\\a\\\\b"}')).toEqual({
      note: 'say "hi" // не комментарий',
      path: 'C:\\a\\b',
    });
  });

  it('висячая запятая снимается перед } и ], в том числе после комментария', () => {
    expect(parseJsonc('{"a":1,}')).toEqual({ a: 1 });
    expect(parseJsonc('{"a":[1,2,],}')).toEqual({ a: [1, 2] });
    expect(parseJsonc('{"a":1,/* х */}')).toEqual({ a: 1 });
    expect(parseJsonc('{"a":1,\n}')).toEqual({ a: 1 });
  });

  it('запятая внутри строки остаётся', () => {
    expect(parseJsonc('{"a":"1,}"}')).toEqual({ a: '1,}' });
  });

  it('незакрытый блочный комментарий и битый JSON — ошибка разбора', () => {
    expect(() => parseJsonc('{"a": /* 1}')).toThrow(SyntaxError);
    expect(() => parseJsonc('{"a": }')).toThrow(SyntaxError);
    expect(() => parseJsonc('не JSON')).toThrow(SyntaxError);
  });

  it('stripJsonComments сохраняет номера строк, а stripTrailingCommas — содержимое строк', () => {
    expect(stripJsonComments('{\n// х\n"a":1\n}').split('\n')).toHaveLength(4);
    expect(stripTrailingCommas('"a, }"')).toBe('"a, }"');
  });
});

describe('jsoncErrorPosition', () => {
  /** Позиция ошибки разбора в исходном тексте; фикстура обязана быть битой. */
  const positionOf = (text: string): JsoncPosition | null => {
    let error: unknown;
    try {
      parseJsonc(text);
    } catch (caught) {
      error = caught;
    }
    if (error === undefined) throw new Error('фикстура разобралась, хотя не должна');
    return jsoncErrorPosition(text, error);
  };

  it('снятие комментариев не сдвигает строку и столбец ошибки', () => {
    // Забытая запятая между полями на 6-й строке; выше — строчный и многострочный блоки.
    const text = '{\n  // шапка\n  /* блок\n     на две строки */\n  "mcp": { "a": 1 }\n  "b": 2\n}';
    expect(positionOf(text)).toEqual({ line: 6, column: 3 });
    // Снятые символы занимают место: длина результата равна длине файла, потому и столбцы верны.
    expect(stripJsonComments(text)).toHaveLength(text.length);
  });

  it('висячая запятая и BOM не сдвигают позицию', () => {
    expect(positionOf('{\n  "mcp": { "a": 1, },\n  "x": { "y": 1 }\n  "z": 3\n}')).toEqual({
      line: 4,
      column: 3,
    });
    expect(positionOf('\uFEFF{\n  // шапка\n  "mcp": { "a": 1 }\n  "b": 2\n}')).toEqual({
      line: 4,
      column: 3,
    });
  });

  it('V8 без места ошибки — null: фрагмент файла в диагностику не попадает', () => {
    // «Unexpected end of JSON input» позицию не называет.
    expect(positionOf('{"a": [')).toBeNull();
    expect(jsoncErrorPosition('{}', new TypeError('нет позиции'))).toBeNull();
    expect(jsoncErrorPosition('{}', undefined)).toBeNull();
  });
});
