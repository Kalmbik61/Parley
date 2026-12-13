/**
 * Файлы и скриншоты в терминал (кусок 5.4, спека 8.5): путь уходит агенту текстом, в кавычках
 * shell — дом или имя с пробелом, `'` или `$` вложение не ломают.
 */

/** 'a b' → 'a b' в кавычках; ' внутри → '\'' (закрыть, экранированная кавычка, открыть). */
export function shellQuote(path: string): string {
  return `'${path.replaceAll("'", "'\\''")}'`;
}

/** Через пробел, пробел в конце: человек дописывает промпт сразу после пути. */
export function pathsToInput(paths: string[]): string {
  return `${paths.map(shellQuote).join(' ')} `;
}

/** В буфере вставки картинка и нет текста: clipboardData.items с image/* и без text/plain. */
export function pasteHasOnlyImage(data: DataTransfer): boolean {
  const items = Array.from(data.items);
  if (items.some((item) => item.type === 'text/plain')) return false;
  return items.some((item) => item.kind === 'file' && item.type.startsWith('image/'));
}

/** Перетаскивают файлы: dataTransfer.types содержит 'Files'. */
export function dragHasFiles(data: DataTransfer): boolean {
  return Array.from(data.types).includes('Files');
}

// ESC и управляющие байты в регулярках — ровно то, что вырезается из вставки.
/* eslint-disable no-control-regex */
const PASTE_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// C0 кроме \t, \n, \r (их xterm обработает сам) и DEL; остатки ESC — тоже здесь.
const PASTE_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
/* eslint-enable no-control-regex */

/**
 * Текст вставки без управляющих байтов (кусок 5.1, раунд исправлений 2). Хост
 * разбирает вставку по маркерам ESC[200~/ESC[201~ и не может отличить маркер от
 * таких же байтов в содержимом (скопированный сырой лог терминала): поддельный
 * конец вставки сделал бы её хвост «вводом человека», и его \r снял бы черновик.
 * CSI вырезается целиком, чтобы от маркера не оставался мусор «[201~».
 */
export function sanitizePaste(text: string): string {
  return text.replace(PASTE_CSI, '').replace(PASTE_CONTROL, '');
}
