/** Чем кончился запуск CLI под общей песочницей помимо вопросов (задачи 12.7–12.9). */
export type OwnRunFault =
  /** Сервер не принял вход: CLI пытался обновить его, а копия обновиться не может. */
  | { kind: 'sign-in' }
  /** CLI вышел сам с ошибкой: код и строка ошибки из его вывода. */
  | { kind: 'exited'; code: number; line: string | null }
  /** CLI жив, а первый ход так и не начался: ждёт на экране, которого хост не знает, или сервер, который не отвечает. */
  | { kind: 'stalled' }
  /** Сервер MCP Parley у CLI не поднялся: сдать работу агенту нечем. Строка — от CLI; пустая — CLI ничего не сказал. */
  | { kind: 'tools'; line: string }
  /** Служба отказала по лимиту: у Kimi это видно только в журнале, у Qwen — в выводе, и его строка идёт на карточку. */
  | { kind: 'limit'; line?: string }
  /** CLI вышел без ошибки, а агент не позвал `report`: у запуска один ход, напомнить ему нельзя. */
  | { kind: 'unreported' };

/** Сколько ждать первый ход CLI: старт с сервером Parley укладывается в секунды, обязательный сервер ждут 15 с. */
export const OWN_FIRST_TURN_MS = 2 * 60_000;

/** Сколько вывода CLI хост помнит ради строки ошибки. */
export const OWN_OUTPUT_TAIL = 8 * 1024;
const LINE_MAX = 320;

/** Одна строка текста CLI для карточки: без управляющих знаков и не длиннее предела. */
// eslint-disable-next-line no-control-regex -- управляющие знаки и убираются
export const cliLine = (text: string): string => text.split('\n')[0]!.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, LINE_MAX);

/** Строки хвоста вывода терминала без управляющих последовательностей. Сдвиги курсора и смена экрана — граница строки, цвет — нет. */
export function cliLines(tail: string): string[] {
  /* eslint-disable no-control-regex -- управляющие коды терминала и есть то, что убирается */
  const plain = tail
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*m/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '\n')
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '');
  /* eslint-enable no-control-regex */
  return plain.split('\n').map((part) => part.trim());
}

/** Последняя строка ошибки (`Error: …`, `Login failed: …`, исключение Node) из хвоста вывода терминала; нет — `null`. */
export function cliErrorLine(tail: string): string | null {
  const lines = cliLines(tail);
  // Своя строка ошибки CLI, а без неё — необработанное исключение Node (`StorageError$1: …`): так выходит Kimi.
  const line = lines.findLast((part) => /^(?:error|login failed):/i.test(part)) ?? lines.findLast((part) => /^\w*Error[\w$]*: /.test(part));
  if (line === undefined) return null;
  // Codex вкладывает причину в несколько обёрток «не удалось начать сеанс: …», а на карточке видно только начало строки.
  return (/required MCP servers failed to initialize: .*/.exec(line)?.[0] ?? line.replace(/^\w*error[\w$]*:\s*/i, '')).slice(0, LINE_MAX);
}
