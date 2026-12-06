/**
 * Нормализованная личность сервера (план 2026-12-04, §4.1): `fingerprint()` — sha256 от канонической
 * формы транспорта. Для stdio — абсолютный путь команды с раскрытым `~` и `args` как есть; для HTTP
 * и SSE — `url` без query и фрагмента, хост в нижнем регистре. Один сервер, записанный по-разному,
 * даёт один отпечаток: по нему ищутся дубликаты при переносе и при запуске сессии (§4.8).
 */

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import type { McpTransport } from './types.js';

/** Домашний каталог для раскрытия `~`; подменяется тестом. */
export interface FingerprintOptions {
  userHome?: string;
}

/** `~/…` и одиночное `~` — домашний каталог; остальное без изменений. */
function expandHome(command: string, userHome: string): string {
  if (command === '~') return userHome;
  if (command.startsWith('~/') || (path.sep === '\\' && command.startsWith('~\\')))
    return path.join(userHome, command.slice(2));
  return command;
}

/**
 * Каноническая форма stdio: путь к команде — абсолютный после раскрытия `~` (имена из PATH,
 * без разделителя, остаются как есть), аргументы — как есть, порядок значим.
 */
function normalizeStdio(command: string, args: string[], userHome: string): string {
  const expanded = expandHome(command, userHome);
  const absolute = expanded.includes('/') || expanded.includes(path.sep) ? path.resolve(expanded) : expanded;
  return [`stdio`, absolute, ...args].join('\0');
}

/**
 * Каноническая форма HTTP и SSE: `url` без query и фрагмента, схема и хост в нижнем регистре
 * (это делает `URL`), путь — как есть. Не разобравшийся `url` (шаблон `${VAR}`) участвует целиком.
 * Транспорт не входит: `http` и `sse` по одному адресу — один и тот же сервер.
 */
function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const port = parsed.port === '' ? '' : `:${parsed.port}`;
    return `${parsed.protocol}//${parsed.hostname}${port}${parsed.pathname}`;
  } catch {
    return url;
  }
}

/** Отпечаток транспорта: `command` и `args` для stdio, нормализованный `url` для HTTP и SSE. */
export function fingerprint(transport: McpTransport, options: FingerprintOptions = {}): string {
  const userHome = options.userHome ?? homedir();
  const canonical =
    transport.kind === 'stdio'
      ? normalizeStdio(transport.command, transport.args, userHome)
      : normalizeUrl(transport.url);
  return createHash('sha256').update(canonical).digest('hex');
}
