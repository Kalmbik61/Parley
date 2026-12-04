/**
 * Разбор JSON с комментариями для читателей конфигов провайдеров (план 2026-12-04, этап 3).
 * Qwen Code читает свои `settings.json` как `JSON.parse(stripJsonComments(stripUtf8Bom(content)))`
 * (qwen 0.27.2), OpenCode — JSONC. Здесь тот же разбор без новой зависимости: BOM, `//` и `/* *\/`
 * вне строк, висячая запятая перед `}` или `]`. Порядок важен: запятые снимаются после комментариев,
 * иначе `{"a":1,/* x *\/}` её не увидит.
 *
 * Снятые символы заменяются пробелами, а не выкидываются: длина текста и номера строк остаются как
 * в файле. Поэтому `line` и `column` из сообщения `JSON.parse` — позиция в исходном файле, и
 * читатель называет её человеку, не показывая содержимое: рядом с местом ошибки лежат значения
 * `env` и `headers`.
 */

/** BOM в начале файла: `JSON.parse` на нём падает, хотя Qwen его срезает. Пробел держит позицию. */
function blankBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? ' ' + text.slice(1) : text;
}

/** Сообщение незакрытого блочного комментария: читатели отличают свою ошибку от ошибки `JSON.parse`. */
export const UNTERMINATED_BLOCK_COMMENT = 'Unterminated block comment';

/**
 * Снимает `//` и `/* *\/` вне строк: каждый снятый символ становится пробелом, а переносы строк
 * остаются на своих местах, поэтому номера строк результата совпадают с файлом. Незакрытый блочный
 * комментарий — ошибка.
 */
export function stripJsonComments(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (ch === '\\') {
        out += ch + (text[i + 1] ?? '');
        i++;
      } else {
        if (ch === '"') inString = false;
        out += ch;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      let end = i;
      while (end < text.length && text[end] !== '\n') end++;
      out += ' '.repeat(end - i);
      // `i = end - 1`: сам перенос строки печатает следующий виток цикла, а не придуманный здесь.
      i = end - 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) throw new SyntaxError(UNTERMINATED_BLOCK_COMMENT);
      // Пробел вместо каждого символа, переносы внутри комментария сохраняются: `1/* x */2` остаётся
      // двумя числами, а строки не съезжают.
      const block = text.slice(i, end + 2);
      out += block.replace(/[^\n]/g, ' ');
      i += block.length - 1;
      continue;
    }
    out += ch;
  }
  return out;
}

/** Снимает висячие запятые: `,` вне строки, после которого до `}` или `]` только пробелы. */
export function stripTrailingCommas(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (ch === '\\') {
        out += ch + (text[i + 1] ?? '');
        i++;
      } else {
        if (ch === '"') inString = false;
        out += ch;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch !== ',') {
      out += ch;
      continue;
    }
    let j = i + 1;
    while (j < text.length && /\s/.test(text[j]!)) j++;
    // Место запятой занимает пробел: дальше по файлу столбцы не съезжают.
    if (text[j] === '}' || text[j] === ']') {
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Разбирает JSONC в значение. Бросает то, что не разобралось, — читатель превращает это в
 * диагностику с путём файла. Строка и столбец в сообщении `JSON.parse` указывают на файл: разбор
 * сохраняет длины и переносы.
 */
export function parseJsonc(text: string): unknown {
  return JSON.parse(stripTrailingCommas(stripJsonComments(blankBom(text))));
}

/** Место в файле, где разбор споткнулся: строка и столбец оба с 1. */
export interface JsoncPosition {
  line: number;
  column: number;
}

/** Строка и столбец (с 1) по индексу символа; индекс за концом текста — позиция за последним символом. */
function lineColumn(text: string, index: number): JsoncPosition {
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === '\n') {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: index - lineStart + 1 };
}

/**
 * Позиция ошибки разбора в исходном тексте — или `null`, если V8 места не назвал (например
 * «Unexpected end of JSON input»). Наружу уходит только она: `error.message` цитировать нельзя, V8
 * вставляет в него окрестности ошибки, а рядом лежат значения `env` и `headers`.
 */
export function jsoncErrorPosition(text: string, error: unknown): JsoncPosition | null {
  const message = error instanceof Error ? error.message : '';
  const atPosition = /position (\d+)/.exec(message);
  if (atPosition !== null) return lineColumn(text, Number(atPosition[1]));
  const atLine = /line (\d+) column (\d+)/.exec(message);
  return atLine === null ? null : { line: Number(atLine[1]), column: Number(atLine[2]) };
}
