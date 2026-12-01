import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { CLI_INSTALL_TOOLS, type CliInstallTool } from '../cli-tools.js';
import { ENV_PREFIX, LEGACY_ENV_PREFIX } from '../names.js';

/**
 * Бинаря нет в PATH. Отдельный класс, чтобы UI мог показать внятный экран вместо
 * стектрейса: без `claude` правая панель работать не может в принципе.
 */
export class BinaryNotFoundError extends Error {
  constructor(readonly binary: string, readonly overrideName?: string) {
    super(
      overrideName === undefined
        ? `Binary "${binary}" was not found in PATH.\n` +
          `Parley runs only the official, unmodified ${binary} — ` +
          `install it and make sure it is available in PATH.`
        : overrideMessage(overrideName, binary),
    );
    this.name = 'BinaryNotFoundError';
  }
}

export function overrideMessage(variable: string, value: string): string {
  return `Parley uses ${variable}=${JSON.stringify(value)} instead of the default PATH lookup. ` +
    `Unset ${variable} or point it at an executable file.`;
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ищет исполняемый файл в PATH и возвращает абсолютный путь.
 *
 * Спавним ТОЛЬКО то, что стоит у пользователя в системе (specs/pty.md, юридическая
 * граница проекта): никаких скачиваний, обёрток и подмен.
 */
export async function findBinary(
  binary: string,
  env: NodeJS.ProcessEnv = process.env,
  overrideName?: string,
): Promise<string> {
  // Явный путь — проверяем как есть, PATH не при делах.
  if (binary.includes(path.sep)) {
    const resolved = path.resolve(binary);
    if (await isExecutableFile(resolved)) return resolved;
    throw new BinaryNotFoundError(binary, overrideName);
  }

  for (const dir of (env['PATH'] ?? '').split(path.delimiter)) {
    if (dir === '') continue;
    const candidate = path.join(dir, binary);
    if (await isExecutableFile(candidate)) return candidate;
  }

  throw new BinaryNotFoundError(binary, overrideName);
}

/** Ключ переменной-оверрайда без префикса: `claude` → `CLAUDE_BIN`. */
const overrideKey = (command: string): string => `${command.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_BIN`;

/** Переменная-оверрайд пути к бинарю: `claude` → `PARLEY_CLAUDE_BIN`; прежнее имя `HARNAS_CLAUDE_BIN` читается тоже. */
export function overrideVariable(command: string): string {
  return `${ENV_PREFIX}${overrideKey(command)}`;
}

export function binaryOverride(command: string, env: NodeJS.ProcessEnv): { name: string; value: string } | undefined {
  const key = overrideKey(command);
  for (const prefix of [ENV_PREFIX, LEGACY_ENV_PREFIX]) {
    const name = prefix + key;
    const value = env[name];
    if (value !== undefined) return { name, value };
  }
  return undefined;
}

/**
 * Значение оверрайда бинаря из окружения; `undefined` — подмены нет. Сначала `PARLEY_<КОМАНДА>_BIN`, потом
 * прежнее `HARNAS_<КОМАНДА>_BIN`. Пустая строка — заданное значение («бинаря нет»: так тест отключает
 * провайдера), а не отсутствие подмены.
 */
export function overrideValue(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return binaryOverride(command, env)?.value;
}

/**
 * Путь к бинарю раннера. Запускается ровно то, что стоит у пользователя в PATH;
 * переменная-оверрайд нужна нестандартным установкам и тестам, где вместо
 * настоящего агента подставляется stub.
 */
export async function findRunnerBinary(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  return (await resolveRunnerBinary(command, env)).path;
}

/** Откуда взят бинарь раннера: подмена `PARLEY_<КОМАНДА>_BIN`, PATH или точный ожидаемый путь из таблицы CLI. */
export type RunnerBinarySource = 'override' | 'path' | 'expected';

export interface RunnerBinary {
  path: string;
  source: RunnerBinarySource;
}

/**
 * Точный ожидаемый бинарь CLI из таблицы (`~/.local/bin/<команда>`, спека 2026-11-11, §4.2 п. 6) или `null`: команда
 * не из таблицы или `HOME` не задан абсолютным путём. Это один файл этой команды, а не папка в PATH: другие
 * исполняемые файлы рядом на поиск не влияют.
 */
export function expectedRunnerBinary(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!Object.hasOwn(CLI_INSTALL_TOOLS, command)) return null;
  const grokWindows = command === 'grok' && process.platform === 'win32';
  const home = grokWindows ? env['USERPROFILE'] ?? env['HOME'] : env['HOME'];
  if (home === undefined || home === '' || !path.isAbsolute(home)) return null;
  const expected = CLI_INSTALL_TOOLS[command as CliInstallTool].expectedBinary;
  return path.join(home, grokWindows ? `${expected}.exe` : expected);
}

/**
 * Бинарь раннера и откуда он взят. Подмена важнее всего и без запасного пути; затем PATH; затем точный ожидаемый
 * бинарь этой команды (установщик кладёт его туда, а PATH хоста снят при старте приложения и не меняется).
 */
export async function resolveRunnerBinary(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RunnerBinary> {
  const override = binaryOverride(command, env);
  if (override !== undefined) return { path: await findBinary(override.value, env, override.name), source: 'override' };
  try {
    return { path: await findBinary(command, env), source: 'path' };
  } catch (error) {
    if (!(error instanceof BinaryNotFoundError)) throw error;
    const expected = expectedRunnerBinary(command, env);
    if (expected !== null && (await isExecutableFile(expected))) return { path: expected, source: 'expected' };
    throw error;
  }
}
