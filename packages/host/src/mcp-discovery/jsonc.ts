/**
 * Разбор JSON с комментариями для читателей конфигов провайдеров (план 2026-12-04, этап 3).
 * Qwen Code читает свои `settings.json` как `JSON.parse(stripJsonComments(stripUtf8Bom(content)))`
 * (qwen 0.27.2), OpenCode — JSONC. Здесь тот же разбор без новой зависимости: BOM, `//` и `/* *\/`
 * вне строк, висячая запятая перед `}` или `]`. Порядок важен: запятые снимаются после комментариев,
 * иначе `{"a":1,/* x *\/}` её не увидит.
 */

/** BOM в начале файла: `JSON.parse` на нём падает, хотя Qwen его срезает. */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Сообщение незакрытого блочного комментария: читатели отличают свою ошибку от ошибки `JSON.parse`. */
export const UNTERMINATED_BLOCK_COMMENT = 'Unterminated block comment';

/**
 * Снимает `//` и `/* *\/` вне строк. Перенос строки после однострочного комментария остаётся, чтобы
 * номера строк в сообщении `JSON.parse` не уезжали; незакрытый блочный комментарий — ошибка.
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
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) throw new SyntaxError(UNTERMINATED_BLOCK_COMMENT);
      i = end + 1;
      // Комментарий в строке кода не должен склеить токены: `1/* x */2` остаётся двумя числами.
      out += ' ';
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
    if (text[j] === '}' || text[j] === ']') continue;
    out += ch;
  }
  return out;
}

/**
 * Разбирает JSONC в значение. Бросает то, что не разобралось, — читатель превращает это в
 * диагностику с путём файла.
 */
export function parseJsonc(text: string): unknown {
  return JSON.parse(stripTrailingCommas(stripJsonComments(stripBom(text))));
}
