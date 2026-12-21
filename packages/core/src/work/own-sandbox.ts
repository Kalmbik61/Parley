/**
 * Общая песочница Parley для режима `own` (Р2, Р3, Р6, Р7, Р10 спеки `docs/specs/2026-12-11-own-sandbox-design.md`,
 * задача 12.1 плана этапа 12): профиль macOS `sandbox-exec` и команда запуска CLI под ним.
 *
 * Текст профиля постоянный: все пути и порты уходят в `sandbox-exec` параметрами `-D КЛЮЧ=значение`, каждый — отдельным
 * элементом argv, и в текст профиля не попадают. Поэтому путь с пробелом, кавычкой, `)` или переводом строки сломать
 * профиль не может, а экранировать нечего. От входа текст зависит только числом путей в списках `readAllow` и `readDeny`
 * (имена параметров `READ_ALLOW_<i>`, `READ_DENY_<i>`) и наличием порта своего провайдера.
 *
 * Окружение запуска, прокси, скрипт проб и добивание процессов — не здесь (задачи 12.2–12.4, 12.6).
 */

import { createHash } from 'node:crypto';
import { lstat, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';

export interface OwnSandboxInput {
  /**
   * Гостевой профиль: копия роли только для чтения или для правок, state всегда отдельный. `here` — без копии: `copy` —
   * сама папка сессии (вне `attempt`, обычно попытка лежит в её `.parley`); владелец принял риск правок в ней.
   */
  guest?: { readOnly: boolean; previewPort?: number; previewSocket?: string; openCodePort?: number; here?: boolean };
  /** Копия проекта: запись разрешена. Внутри `attempt`; у гостя `here` — папка сессии. */
  copy: string;
  /** Папка состояния запуска (дом и вход CLI): запись разрешена. Внутри `attempt`, рядом с копией. */
  state: string;
  /** Папка попытки: чтение разрешено, запись — нет; здесь лежат профиль и метка самопроверки. */
  attempt: string;
  /** Метка запуска — несуществующее mach-имя `dev.parley.own.<id>` (Р9): по ней хост узнаёт процессы этого запуска. */
  runService: string;
  /** Порт хоста Parley на `localhost` (канал MCP и хуки). */
  hostPort: number;
  /** Порт CONNECT-прокси хоста на `localhost`. */
  proxyPort: number;
  /** Порт своего адреса провайдера, если он `localhost`/`127.0.0.1` (Р6). */
  providerPort?: number;
  /**
   * Терминал запуска — slave pty, который хост выдал CLI (`/dev/ttysN`): его можно открыть по имени и звать `ioctl`
   * (`stty`, сырой режим), чужие терминалы — нет. Без него унаследованные stdin/stdout читаются и пишутся, но `ioctl`
   * на них — отказ. `OWN_SANDBOX_TTY_FROM_WRAPPER` — имя узнаёт обёртка (`OWN_SANDBOX_TTY_WRAPPER`) уже в pty, до
   * `sandbox-exec`: node-pty сообщает имя slave только после старта процесса (задача 12.4).
   */
  tty?: string;
  /** Белый список чтения внутри закрытых папок (инструменты и каталог CLI, Р7). Несуществующие пропускаются. */
  readAllow: readonly string[];
  /** Явный запретный список чтения (Р7): идёт последним и побеждает белый список. */
  readDeny: readonly string[];
  /**
   * Точные файлы и папки попытки, которые хост подготовил для CLI этой попытки (корни CA, держимый вход, фиксированные
   * настройки адаптера). Гостевой профиль открывает их после запретов PROJECT, PARLEY_STATE и `.parley/works`: иначе в
   * настоящей раскладке копии внутри `project/.parley/works/...` CLI не читает их (EPERM). Только гость; каждый путь —
   * строго внутри `attempt`, вне `copy` и `state`; запретный список побеждает и их.
   */
  guestFiles?: readonly string[];
  /**
   * Проект-источник: закрыт на чтение целиком, и вне дома тоже (вложенные `.env`, код, история). Белый список может открыть
   * его части: в разработке код Parley для сервера MCP лежит в рабочей копии Parley, а она сама бывает проектом.
   */
  project?: string;
  /**
   * Папка состояния Parley проекта (`.parley`): база работ, конфиги MCP других сессий с токенами, журналы, `engine.git`.
   * Закрыта на чтение поверх белого списка; внутри неё открыты обратно только папка попытки и пути белого списка, лежащие
   * в ней (файл настроек и конфиг MCP этой сессии).
   */
  parleyState?: string;
  /**
   * Файл, который обёртка открывает CLI дескриптором `OWN_SANDBOX_INPUT_FD` и сразу удаляет (Claude по подписке, 12.11): вход,
   * которому нельзя быть ни в окружении, ни в аргументах, ни в файле. Лежит в папке попытки, вне `copy` и `state`.
   * Guest допускает ту же обёртку дескриптора без терминала для stream-json CLI.
   */
  inputFile?: string;
  /** Куда будет записан профиль: внутри `attempt`, вне `copy` и `state`. */
  profileFile: string;
  /** Исполняемый файл CLI и его аргументы: передаются позиционно и в строку оболочки не попадают. */
  cli: string;
  args: readonly string[];
  /**
   * Короткий запуск того же CLI перед основным (`OwnCliAdapter.prelude`): слова попадают в строку оболочки, поэтому только
   * строчные латинские буквы и `-`.
   */
  prelude?: readonly string[];
  /** Дом настоящего пользователя; по умолчанию — из каталога пользователей, а не из `HOME` процесса. */
  home?: string;
}

export interface OwnSandbox {
  /** Текст профиля: записать `writeOwnSandboxProfile` в `profileFile`. */
  text: string;
  /** Настоящий путь файла профиля. */
  profileFile: string;
  /**
   * `/usr/bin/sandbox-exec -f <профиль> -D … /bin/sh -c '<самопроверка> && exec "$@"' sh <метка> <проба> <cli> <args…>`;
   * с терминалом из обёртки — `/bin/sh -c '<обёртка>' sh -f <профиль> -D … <то же>`.
   */
  argv: string[];
  /** Настоящие пути папок запуска. */
  copy: string;
  /** Гость без копии: `copy` — папка сессии, попытка внутри её закрытого состояния Parley. */
  here?: boolean;
  state: string;
  attempt: string;
}

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/** Код выхода, которым самопроверка отказывает запуск (EX_CONFIG): CLI при этом не стартует. */
export const OWN_SANDBOX_PREFLIGHT_EXIT = 78;

/** Вход `tty`: имя терминала узнаёт обёртка в pty перед `sandbox-exec` (задача 12.4). */
export const OWN_SANDBOX_TTY_FROM_WRAPPER = 'from-wrapper';

/**
 * Обёртка терминала (задача 12.4): pty хоста запускает её вне песочницы, она узнаёт свой терминал (`tty` по stdin — slave
 * pty) и сразу заменяется на `sandbox-exec` с `-D TTY=<имя>` первым параметром (`sandbox-exec` принимает `-D` и до `-f`,
 * проверено). Имя сверяется с форматом `TTY` из 12.1 (`/dev/ttys` и 1–6 цифр); нет терминала или чужой формат — отказ
 * кодом самопроверки, без песочницы CLI не стартует. Остальные аргументы `sandbox-exec` — позиционно (`"$@"`).
 * Обёртка работает вне песочницы с `cwd` в копии, поэтому ни одной команды по `PATH`: относительная запись `PATH` хоста
 * исполнила бы файл агента из копии без профиля. `tty` и `sleep` — абсолютным путём, остальное — встроенные команды `sh`.
 *
 * `tty` спрашивается до пяти раз (12.9): однажды она не нашла терминал у исправного запуска. Причина не найдена, повтор —
 * страховка; в тексте отказа остаётся её код.
 */
export const OWN_SANDBOX_TTY_WRAPPER = [
  'i=0',
  `until t=$(/usr/bin/tty); do c=$?; i=$((i+1)); if [ $i -ge 5 ]; then echo "parley own sandbox: no terminal (tty exit $c)" >&2; exit ${OWN_SANDBOX_PREFLIGHT_EXIT}; fi; /bin/sleep 0.05; done`,
  'n=${t#/dev/ttys}',
  `case $n in ''|*[!0-9]*) echo 'parley own sandbox: unexpected terminal name' >&2; exit ${OWN_SANDBOX_PREFLIGHT_EXIT};; esac`,
  `if [ "/dev/ttys$n" != "$t" ] || [ \${#n} -gt 6 ]; then echo 'parley own sandbox: unexpected terminal name' >&2; exit ${OWN_SANDBOX_PREFLIGHT_EXIT}; fi`,
  `exec ${SANDBOX_EXEC} -D "TTY=$t" "$@"`,
].join('\n');

/** Дескриптор CLI, из которого он читает `OwnSandboxInput.inputFile`. */
export const OWN_SANDBOX_INPUT_FD = 3;

/**
 * Необязательный шаг перед `OWN_SANDBOX_TTY_WRAPPER` (12.11): файл открыт дескриптором и удалён до `sandbox-exec`. Дескриптор
 * открывает обёртка, а не хост: node-pty закрывает процессу всё, кроме терминала. Команды — абсолютным путём, как в обёртке.
 */
const INPUT_FILE_STEP = [
  'f=$1; shift',
  `if [ ! -f "$f" ] || [ ! -r "$f" ]; then echo 'parley own sandbox: the sign-in file is missing' >&2; exit ${OWN_SANDBOX_PREFLIGHT_EXIT}; fi`,
  `exec ${OWN_SANDBOX_INPUT_FD}<"$f"`,
  `/bin/rm -f "$f" || { echo 'parley own sandbox: the sign-in file was not removed' >&2; exit ${OWN_SANDBOX_PREFLIGHT_EXIT}; }`,
].join('\n');

const RUN_SERVICE_PREFIX = 'dev.parley.own.';
const RUN_SERVICE = /^dev\.parley\.own\.[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const TTY = /^\/dev\/ttys[0-9]{1,6}$/;

/** Метка запуска для `RUN_SERVICE`: только латиница, цифры, `-` и `_`, без точек — имя не выйдет за `dev.parley.own.`. */
export function ownSandboxRunService(id: string): string {
  const name = `${RUN_SERVICE_PREFIX}${id}`;
  if (!RUN_SERVICE.test(name)) throw new Error(`own sandbox: bad run id ${JSON.stringify(id)}`);
  return name;
}

/**
 * Имя файла самопроверки с id запуска: проба в копии с общим именем удалила бы одноимённый файл проекта человека, и
 * удаление ушло бы в ветку.
 */
function markerName(runService: string): string {
  if (!RUN_SERVICE.test(runService)) throw new Error(`own sandbox: bad run service ${JSON.stringify(runService)}`);
  return `.parley-preflight-${runService.slice(RUN_SERVICE_PREFIX.length)}`;
}

/**
 * Файл-метка самопроверки в папке попытки (вне копии и `state`): самопроверка пытается его создать и должна получить
 * отказ. Если после запуска он есть — профиль пустил запись наружу: хост удаляет метку и отказывает запуск.
 */
export const ownSandboxPreflightMarker = (attempt: string, runService: string): string => path.join(attempt, markerName(runService));

/**
 * Самопроверка Р10 в том же экземпляре песочницы, до CLI. Пути приходят позиционно (`$1` — метка в папке попытки, `$2` —
 * проба в копии) и в текст не попадают. Итог решает наличие файлов, а не код записи: перенаправление `2>/dev/null` при
 * отказе в `/dev/null` пропускает саму запись, и проверка по коду прошла бы впустую. Так любой сбой — отказ запуска.
 * Каждая запись — в подоболочке: отказ перенаправления у `:` иначе завершает всю оболочку. Метку в папке попытки
 * самопроверка не удаляет: по ней хост видит слабый профиль; перед запуском её быть не должно.
 */
const PREFLIGHT = [
  'm=$1 c=$2; shift 2',
  '(: >"$m") 2>/dev/null',
  `if [ -e "$m" ]; then echo 'parley own sandbox: preflight failed: a write outside the copy was allowed' >&2; exit ${OWN_SANDBOX_PREFLIGHT_EXIT}; fi`,
  '/bin/rm -f "$c" 2>/dev/null; (: >"$c") 2>/dev/null',
  `if [ ! -f "$c" ] || ! /bin/rm "$c"; then echo 'parley own sandbox: preflight failed: a write into the copy was refused' >&2; exit ${OWN_SANDBOX_PREFLIGHT_EXIT}; fi`,
].join('\n');

function guestPreflight(readOnly: boolean, here: boolean): string {
  return [
    'm=$1 c=$2 s=$3; shift 3',
    '(: >"$m") 2>/dev/null',
    `if [ -e "$m" ]; then echo 'parley guest sandbox: preflight failed: a write outside the copy was allowed' >&2; exit ${OWN_SANDBOX_PREFLIGHT_EXIT}; fi`,
    '(: >"$s") 2>/dev/null',
    `if [ ! -f "$s" ] || ! /bin/rm "$s"; then echo 'parley guest sandbox: preflight failed: a write into state was refused' >&2; exit ${OWN_SANDBOX_PREFLIGHT_EXIT}; fi`,
    ...readOnly ? [
      '(: >"$c") 2>/dev/null',
      `if [ -e "$c" ]; then echo 'parley guest sandbox: preflight failed: a write into the read-only copy was allowed' >&2; exit ${OWN_SANDBOX_PREFLIGHT_EXIT}; fi`,
    // Без копии пробный файл лёг бы в папку владельца, а `/` не даст его создать и без песочницы.
    ] : here ? [] : PREFLIGHT.split('\n').slice(3),
  ].join('\n');
}

const inside = (parent: string, child: string): boolean => {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};
const strictlyInside = (parent: string, child: string): boolean => child !== parent && inside(parent, child);
/** Системные папки: закрытие их предка на чтение не даёт стартовать ни одной программе. */
const SYSTEM_FOLDERS = ['/bin', '/usr', '/System', '/private/etc', '/Library'];

/** Настоящий путь существующей папки запуска; нет — ошибка: запускать не во что. */
async function required(name: string, value: string): Promise<string> {
  try {
    return await realpath(value);
  } catch (error) {
    throw new Error(`own sandbox: ${name} ${JSON.stringify(value)} does not exist`, { cause: error });
  }
}

/** Настоящий путь пути, который может ещё не существовать: настоящий путь ближайшего существующего предка плюс остаток. */
async function loose(value: string): Promise<string> {
  const absolute = path.resolve(value);
  try {
    return await realpath(absolute);
  } catch {
    const parent = path.dirname(absolute);
    return parent === absolute ? absolute : path.join(await loose(parent), path.basename(absolute));
  }
}

/**
 * Настоящий путь, как у `realpath`, по одному компоненту: каждая встреченная ссылка (настоящий путь её узла) уходит в
 * `links`. Цель ссылки разбирается так же, а `..` берётся от уже настоящей папки: `ссылка/..` — родитель цели ссылки,
 * не лексический. Несуществующий остаток добавляется как есть. Ссылок больше, чем раскрывает ядро, — ошибка, а не пропуск.
 */
async function linkedPath(file: string, links: string[]): Promise<string> {
  const rest = (path.isAbsolute(file) ? file : `${process.cwd()}${path.sep}${file}`).split(path.sep).filter(Boolean);
  let current: string = path.sep;
  for (let hops = 0; rest.length > 0;) {
    const part = rest.shift()!;
    if (part === '.') continue;
    if (part === '..') { current = path.dirname(current); continue; }
    const next = path.join(current, part);
    const stat = await lstat(next).catch(() => undefined);
    if (stat === undefined) return path.join(next, ...rest);
    if (!stat.isSymbolicLink()) { current = next; continue; }
    hops += 1;
    if (hops > 32) throw new Error(`own sandbox: too many links on the way to ${JSON.stringify(file)}`);
    links.push(next);
    const target = await readlink(next);
    if (path.isAbsolute(target)) current = path.sep;
    rest.unshift(...target.split(path.sep).filter(Boolean));
  }
  return current;
}

/** Настоящий путь файла профиля: папка — по `realpath`, имя — как есть (ссылку на месте файла не раскрываем). */
async function profilePath(value: string): Promise<string> {
  const absolute = path.resolve(value);
  return path.join(await required('profile folder', path.dirname(absolute)), path.basename(absolute));
}

function port(name: string, value: number): string {
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`own sandbox: bad ${name} ${value}`);
  return String(value);
}

/** Чего в профиле сколько: текст зависит только от этого, не от значений путей и портов. */
interface ProfileShape {
  guest?: { readOnly: boolean; previewPort?: number; previewSocket?: string; openCodePort?: number; here?: boolean };
  allow: number;
  deny: number;
  previewLinks?: number;
  /** Точные файлы и папки попытки для CLI (`GUEST_FILE_<i>`): открываются после запретов проекта и состояния. */
  guestFiles: number;
  /** Гость here: предки запретного списка внутри папки (`HERE_FREEZE_<i>`) — без переименования, иначе запрет по пути отстанет. */
  freeze?: number;
  /** Пути белого списка внутри папки состояния Parley (`READ_INNER_<i>`): открываются обратно после её закрытия. */
  inner: number;
  providerPort: boolean;
  tty: boolean;
  project: boolean;
  parleyState: boolean;
}

/** Файлы входа и ключей по имени в любой папке: без копии гость видит их на месте. */
const HERE_SECRETS = '(deny file-read* (regex #"/[.](env[^/]*|npmrc|netrc|git-credentials)(/|$)"))';

/** Текст профиля. Зависит только от `ProfileShape`, не от значений путей и портов. */
function profileText(shape: ProfileShape): string {
  const { allow: allowCount, deny: denyCount, inner: innerCount, providerPort, tty } = shape;
  const params = (filter: string, prefix: string, count: number): string =>
    Array.from({ length: count }, (_, i) => `\n  (${filter} (param "${prefix}_${i}"))`).join('');
  return `(version 1)
; Parley shared sandbox for own mode (docs/specs/2026-12-11-own-sandbox-design.md, task 12.1). Parameters only via -D.
(deny default)

; --- processes (R2) ---
(allow process-exec)                    ; the CLI and any command of the agent
(allow process-fork)                    ; shells and children
(allow signal (target same-sandbox))    ; own children and Ctrl-C; never processes outside this sandbox
(deny signal (signal-number SIGCONT))   ; the host freezes this run before killing it (R9): nobody inside may wake it up
(allow sysctl-read)                     ; hw.ncpu, kern.osrelease: node does not start without them
; Other processes of the user: their argv and environment hold the tokens of other Parley sessions. Both rules are
; needed: kern.procargs2 of another process is refused only with the process-info rule too, and (target others)
; would leave processes of the same process group open.
(deny process-info* (require-not (target same-sandbox)))   ; proc_pidinfo, proc_pidpath, proc_listpids, lsof
(deny sysctl-read (sysctl-name-prefix "kern.procargs") (sysctl-name-prefix "kern.proc."))   ; argv, env, process table
; Inside this sandbox too: the CLI got its sign-in or key in the starting environment, and a command of the agent would
; read it from there (kern.procargs2). Every process sees only itself.
(deny process-info-pidinfo (require-not (target self)))
${shape.guest === undefined ? `
; --- read (R7): the system yes; home, shared temporary folders, /Users/Shared, /Volumes no ---
(allow file-read*)
(deny file-read*
  (subpath (param "HOME"))              ; settings, logins and data of the human and other programs
  (subpath "/private/tmp")              ; temporary files of other programs and other agents
  (subpath "/private/var/folders")      ; per-user system temporary and cache folders (confstr)
  (subpath "/Users/Shared")
  (subpath "/Volumes")
  (subpath "/private/var/log")          ; machine data and state: logs, system databases, shared temporary files
  (subpath "/private/var/db")
  (subpath "/private/var/tmp")
  (subpath "/Library/Application Support")
  (subpath "/Library/Preferences")      ; also the network and proxy settings that scutil reads without configd
  (subpath "/Library/Keychains")
  (subpath "/opt/homebrew/var")         ; Homebrew service data (databases); its etc stays open: Homebrew node and
  (subpath "/usr/local/var"))           ; git load openssl@3/openssl.cnf and gitconfig from there
(allow file-read*                       ; what the tools need from there: time zone, xcode-select
  (subpath "/private/var/db/timezone")
  (literal "/private/var/db/xcode_select_link")
  (literal "/Library/Preferences/com.apple.dt.Xcode.plist"))   ; xcrun (cc, make, python3): the accepted license
(deny iokit-get-properties)             ; machine identity: serial number and hardware UUID (ioreg)${
  shape.project ? '\n(deny file-read* (subpath (param "PROJECT")))   ; the source project, also outside home; the allow list may reopen parts' : ''
}
(allow file-read-metadata (path-ancestors (param "ATTEMPT")))   ; stat of ancestors: realpath and getcwd of the copy
(allow file-read* (subpath (param "ATTEMPT")))                   ; copy, state, profile and preflight marker${
  allowCount
    ? `\n(allow file-read*                       ; developer tools and the CLI install folder, by subfolder${params('subpath', 'READ_ALLOW', allowCount)})` +
      `\n(allow file-read-metadata               ; stat of their ancestors: the Qwen launcher does cd into ../ of its folder${params('path-ancestors', 'READ_ALLOW', allowCount)})`
    : ''
}
; Parley state: other sessions with their tokens, map, engine.git. Wins over the allow list. By name for any project (one
; outside home is readable otherwise), and the whole folder for this project.
(deny file-read* (regex #"/\\.(parley|harnas)/(works|history|local)(/|$)"))${
  shape.parleyState ? '\n(deny file-read* (subpath (param "PARLEY_STATE")))' : ''
}
(allow file-read* (subpath (param "ATTEMPT")))                   ; the attempt inside it again${
  innerCount ? `\n(allow file-read*                       ; allow-list paths inside it: this session's settings and MCP config${params('subpath', 'READ_INNER', innerCount)})` : ''
}${
  denyCount ? `\n(deny file-read*                        ; explicit deny list: last, so it wins over the allow list${params('subpath', 'READ_DENY', denyCount)})` : ''
}` : `
; --- guest read: only runtime files, the copy, safe state and incoming materials ---
(allow file-read-metadata (literal "/etc"))
(allow file-read*
  (literal "/")                         ; libSystem initialization opens the root directory
  (subpath "/bin") (subpath "/sbin")
  (subpath "/usr/bin") (subpath "/usr/sbin") (subpath "/usr/lib") (subpath "/usr/share")
  (subpath "/System/Library") (subpath "/System/Volumes/Preboot/Cryptexes/OS")
  (subpath "/Library/Apple/System/Library") (subpath "/Library/Developer/CommandLineTools")
  (subpath "/private/var/db/timezone")
  (literal "/private/etc/localtime") (literal "/private/etc/passwd") (literal "/private/etc/group")
  (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf")
  (literal "/private/var/select/sh")
  (literal "/private/var/db/xcode_select_link") (literal "/Library/Preferences/com.apple.dt.Xcode.plist")
  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom")
  (literal "/dev/tty") (subpath "/dev/fd"))
(deny iokit-get-properties)
${allowCount ? `(allow file-read*${params('subpath', 'READ_ALLOW', allowCount)})
(allow file-read-metadata${params('path-ancestors', 'READ_ALLOW', allowCount)})` : ''}
${shape.guest.here ? `(allow file-read* (subpath (param "COPY")))   ; here: the session folder itself; the denies below close Parley state and secrets in it
${HERE_SECRETS}` : ''}
${shape.project ? '(deny file-read* (subpath (param "PROJECT")))' : ''}
${shape.parleyState ? '(deny file-read* (subpath (param "PARLEY_STATE")))' : ''}
(deny file-read* (regex #"/\\.(parley|harnas)/(works|history|local)(/|$)"))
(allow file-read-metadata
  (path-ancestors (param "COPY")) (path-ancestors (param "STATE"))
  (path-ancestors (param "GUEST_INPUT")) (literal (param "PREFLIGHT_MARKER")))
(allow file-read*${shape.guest.here ? '' : ' (subpath (param "COPY"))'} (subpath (param "STATE"))${shape.guest.previewPort === undefined ? ' (subpath (param "GUEST_INPUT"))' : ''})
${shape.guest.previewPort === undefined ? '' : '(deny file-read* (regex #"/[.](env[^/]*|npmrc|netrc|git-credentials)(/|$)"))'}
${shape.guest.previewPort === undefined ? '' : '(allow file-read-metadata (subpath "/opt/homebrew/opt") (subpath "/usr/local/opt"))'}
${shape.previewLinks ? `(allow file-read-data file-read-metadata${params('literal', 'PREVIEW_LINK', shape.previewLinks)})` : ''}
${shape.guest.previewPort === undefined ? '' : `(allow file-read* (literal (param "PREVIEW_PRELOAD")))
(allow file-read-metadata (path-ancestors (param "PREVIEW_SOCKET")))
(allow file-read* file-write* (literal (param "PREVIEW_SOCKET")))` }
${shape.guestFiles ? `(allow file-read*                       ; exact files of this attempt prepared by the host for the CLI: CA roots, the held login, fixed settings; reopened after the project and state denies${params('subpath', 'GUEST_FILE', shape.guestFiles)})` : ''}
${denyCount ? `(deny file-read*${params('subpath', 'READ_DENY', denyCount)})` : ''}
`}

; --- write (R3): only the copy and state ---
${shape.guest?.readOnly === true ? '(allow file-write* (subpath (param "STATE")))' : '(allow file-write* (subpath (param "COPY")) (subpath (param "STATE")))'}${
  shape.guest?.here === true && shape.guest.readOnly !== true ? `
; here: the owner accepted edits in the folder, not in Parley state, this attempt or the secrets
(deny file-write* (regex #"/\\.(parley|harnas)/(works|history|local)(/|$)"))${shape.parleyState ? '\n(deny file-write* (subpath (param "PARLEY_STATE")))' : ''}
; the state roots themselves: no rename away from the name rules and no new .parley beside a legacy .harnas (stateDir would switch)
(deny file-write* (regex #"/\\.([pP][aA][rR][lL][eE][yY]|[hH][aA][rR][nN][aA][sS])$"))   ; any case: APFS finds .PARLEY as .parley${shape.freeze ? `\n(deny file-write*${params('literal', 'HERE_FREEZE', shape.freeze)})` : ''}
${HERE_SECRETS.replace('file-read*', 'file-write*')}${denyCount ? `\n(deny file-write*${params('subpath', 'READ_DENY', denyCount)})` : ''}
(allow file-write* (subpath (param "STATE")))` : ''
}
; Not the roots themselves: a copy renamed away and replaced by a link would make the host capture files from outside.
; A literal deny below the subpath allow wins for the root only (same operation, the last matching rule).
(deny file-write* (literal (param "COPY")) (literal (param "STATE")))
(allow file-write-data (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))   ; shells and node

; --- terminal: only this run's own; no other terminals and no nested pty (no /dev/ptmx, no pseudo-tty) ---
; SBPL has no filter for "a pty of this run": a /dev/ttys* rule would let the agent read what the human types into
; another terminal and write onto its screen. Reading and writing the inherited stdin/stdout need no rule; ioctl on
; them (stty, raw mode) needs TTY. The allow names file-read-data: an operation-specific deny wins over (allow file-read*).
(deny file-read-data (regex #"^/dev/(tty.|pty|ptmx|console|cu\\.)"))${
  tty ? `\n(allow file-read-data file-write-data file-ioctl (literal (param "TTY")))   ; the run's own terminal` : ''
}

; --- mach services: no LaunchServices, Apple Events, launchd jobs or keychain ---
(allow mach-lookup
  (global-name "com.apple.system.opendirectoryd.libinfo")   ; getpwuid: user name and home
  (global-name (param "RUN_SERVICE")))                      ; run label (R9): no such service; the host finds this run's processes by it

${shape.guest?.previewPort === undefined ? `; --- network (R6): only the host channel and the proxy on localhost ---
(allow network-outbound (remote ip (string-append "localhost:" (param "HOST_PORT"))))
(allow network-outbound (remote ip (string-append "localhost:" (param "PROXY_PORT"))))${
  providerPort ? `\n(allow network-outbound (remote ip (string-append "localhost:" (param "PROVIDER_PORT"))))   ; the provider's own address on localhost` : ''
}${shape.guest?.openCodePort === undefined ? '' : `
; Only the verified OpenCode serve listener; no added outbound grant.
(allow network-bind (local ip (string-append "localhost:" (param "OPEN_CODE_PORT"))))
(allow network-inbound (local ip (string-append "localhost:" (param "OPEN_CODE_PORT"))))`}` : `; --- guest preview: the Host owns TCP; the script can serve only this private Unix socket ---
(deny network-bind (local ip "*:*"))
(deny network-inbound (local ip "*:*"))
(deny network-outbound (remote ip "*:*"))
(allow network-bind (local unix-socket (literal (param "PREVIEW_SOCKET"))))
(allow network-inbound (local unix-socket (literal (param "PREVIEW_SOCKET"))))`}
`;
}

/**
 * Версия профиля для отметки хоста «проверено на этой версии macOS» (задача 12.2): отпечаток текста со всеми
 * необязательными правилами. Меняется с любым правилом профиля и не зависит от путей (они уходят только в `-D`).
 */
export const OWN_SANDBOX_PROFILE_VERSION = createHash('sha256')
  .update(profileText({ allow: 1, deny: 1, guestFiles: 0, inner: 1, providerPort: true, tty: true, project: true, parleyState: true }))
  .digest('hex').slice(0, 16);

/**
 * Профиль и команда запуска под ним. Пути — настоящие (`realpath`): профиль сравнивает настоящие пути, а `/tmp` на
 * macOS — это `/private/tmp`. Несуществующие `copy`, `state`, `attempt` — ошибка; несуществующий путь белого списка
 * пропускается; путь запретного списка, которого ещё нет, закрывается по пути от настоящего предка.
 * Ничего не пишет: профиль записывает `writeOwnSandboxProfile`.
 */
export async function ownSandboxProfile(input: OwnSandboxInput): Promise<OwnSandbox> {
  if (input.guest !== undefined && typeof input.guest.readOnly !== 'boolean') throw new Error('own sandbox: guest readOnly must be boolean');
  if (input.guest?.openCodePort !== undefined) {
    const value = input.guest.openCodePort;
    if (!Number.isInteger(value) || value < 1024 || value > 65535 || value === input.hostPort || value === input.proxyPort
      || input.providerPort !== undefined || input.guest.previewPort !== undefined || input.guest.previewSocket !== undefined
      || path.basename(input.cli) !== 'opencode' || input.args[0] !== 'serve'
      || input.args[input.args.indexOf('--hostname') + 1] !== '127.0.0.1'
      || input.args[input.args.indexOf('--port') + 1] !== String(value)) throw new Error('own sandbox: invalid guest openCodePort launch');
  }
  if (input.guest?.previewPort !== undefined) {
    port('previewPort', input.guest.previewPort);
    if (typeof input.guest.previewSocket !== 'string' || Buffer.byteLength(input.guest.previewSocket) > 100) throw new Error('own sandbox: preview needs a short private socket');
    if (input.providerPort !== undefined || input.tty !== undefined || input.inputFile !== undefined) throw new Error('own sandbox: preview cannot have a provider, terminal or sign-in file');
  }
  const attempt = await required('attempt', input.attempt);
  const copy = await required('copy', input.copy);
  const state = await required('state', input.state);
  const here = input.guest?.here === true;
  if (here) {
    if (inside(attempt, copy) || !strictlyInside(attempt, state) || inside(state, copy) || input.guest!.previewPort !== undefined || input.project !== undefined) {
      throw new Error('own sandbox: here needs state inside the attempt, the session folder outside it, no preview and no closed project');
    }
  } else if (!strictlyInside(attempt, copy) || !strictlyInside(attempt, state) || inside(copy, state) || inside(state, copy)) {
    throw new Error('own sandbox: copy and state must be separate folders inside the attempt folder');
  }
  // Без копии попытка лежит в папке сессии: её файлы закрыты не копией, а этим.
  const apart = (file: string): boolean => here || !inside(copy, file);
  const guestInput = input.guest === undefined ? undefined : await loose(path.join(attempt, 'guest-input'));
  if (guestInput !== undefined && (guestInput !== path.join(attempt, 'guest-input') ||
    (here ? [state] : [copy, state]).some(folder => inside(folder, guestInput) || inside(guestInput, folder)))) {
    throw new Error('own sandbox: guest-input must be separate from copy and state, without links');
  }
  const profileFile = await profilePath(input.profileFile);
  if (!strictlyInside(attempt, profileFile) || !apart(profileFile) || inside(state, profileFile)) {
    throw new Error('own sandbox: the profile must lie in the attempt folder, outside the copy and state');
  }
  const marker = markerName(input.runService);
  const wrapper = input.tty === OWN_SANDBOX_TTY_FROM_WRAPPER;
  if (input.tty !== undefined && !wrapper && !TTY.test(input.tty)) throw new Error(`own sandbox: bad tty ${JSON.stringify(input.tty)}`);
  const inputFile = input.inputFile === undefined ? undefined : await required('input file', input.inputFile);
  if (inputFile !== undefined && ((!wrapper && input.guest === undefined) || !strictlyInside(attempt, inputFile) || !apart(inputFile) || inside(state, inputFile))) {
    throw new Error('own sandbox: the input file needs the terminal wrapper and must lie in the attempt folder, outside the copy and state');
  }
  const home = await required('home', input.home ?? userInfo().homedir);

  const readAllow: string[] = [];
  const previewLinks: string[] = [];
  for (const entry of input.readAllow) {
    const real = await realpath(entry).catch(() => undefined);
    if (real !== undefined && !readAllow.includes(real)) readAllow.push(real);
    if (real !== undefined && input.guest?.previewPort !== undefined && (await lstat(entry)).isSymbolicLink()) {
      const link = path.join(await realpath(path.dirname(entry)), path.basename(entry));
      if (!previewLinks.includes(link)) previewLinks.push(link);
    }
  }
  const readDeny: string[] = [];
  for (const entry of input.readDeny) {
    const real = await loose(entry);
    // Запрет предка попытки закрыл бы и копию: CLI не стартует с непонятной причиной.
    if (inside(real, attempt)) throw new Error(`own sandbox: readDeny ${JSON.stringify(entry)} covers the attempt folder`);
    if (!readDeny.includes(real)) readDeny.push(real);
  }
  // Точные файлы попытки для CLI: строго внутри неё, вне копии и state; запретный список побеждает и их. Профилю
  // preview они не передаются: процесс сайта не получает файлов из папки попытки.
  if (input.guestFiles !== undefined && input.guest === undefined) throw new Error('own sandbox: guest files need the guest profile');
  if ((input.guestFiles?.length ?? 0) > 0 && input.guest?.previewPort !== undefined) throw new Error('own sandbox: guest files are not for the preview profile');
  const guestFiles: string[] = [];
  for (const entry of input.guestFiles ?? []) {
    const real = await required('guest file', entry);
    if (!strictlyInside(attempt, real) || !apart(real) || inside(state, real)) {
      throw new Error('own sandbox: guest files must lie in the attempt folder, outside the copy and state');
    }
    if (readDeny.some(denied => inside(denied, real))) throw new Error('own sandbox: guest files must not reopen a denied path');
    if (!guestFiles.includes(real)) guestFiles.push(real);
  }
  // Проект и состояние Parley закрываются целиком, попытка внутри открывается обратно. Папка, в которой лежат системные,
  // закрыла бы саму систему: CLI не стартует с непонятной причиной.
  const closed = async (name: string, value: string | undefined): Promise<string | undefined> => {
    if (value === undefined) return undefined;
    const real = await loose(value);
    if (SYSTEM_FOLDERS.some(folder => inside(real, folder))) throw new Error(`own sandbox: ${name} ${JSON.stringify(value)} covers system folders`);
    return real;
  };
  const project = await closed('project', input.project);
  const parleyState = await closed('parleyState', input.parleyState);
  if (here && (parleyState === undefined || !strictlyInside(parleyState, attempt))) {
    throw new Error('own sandbox: here needs the attempt inside the closed Parley state');
  }
  if (input.guest !== undefined) {
    for (const entry of readAllow) {
      if ([home, attempt, project, parleyState].some(folder => folder !== undefined && inside(entry, folder))) {
        throw new Error('own sandbox: guest readAllow must not cover home, attempt, project or Parley state');
      }
    }
  }
  const inner = parleyState === undefined ? [] : readAllow.filter(entry => strictlyInside(parleyState, entry));
  // Запрет списка — по абсолютному пути: переименованный предок увёл бы закрытое из-под него внутрь открытой папки, а
  // подменённая ссылка на пути (`~/.ssh` → папка синхронизации) — увела бы сам путь от закрытой цели.
  const freeze: string[] = [];
  const hold = (file: string): void => {
    for (let dir = file; strictlyInside(copy, dir); dir = path.dirname(dir)) if (!freeze.includes(dir)) freeze.push(dir);
  };
  for (const entry of here && input.guest?.readOnly !== true ? input.readDeny : []) {
    const links: string[] = [];
    // Цель закрыта самим READ_DENY; заморожены все ссылки на пути к ней и их предки в папке.
    const target = await linkedPath(entry, links);
    const real = await realpath(entry).catch(() => undefined);
    if (real !== undefined && real !== target) throw new Error(`own sandbox: ${JSON.stringify(entry)} resolves to ${JSON.stringify(real)}, not ${JSON.stringify(target)}`);
    hold(path.dirname(target));
    for (const link of links) hold(link);
  }

  const defines: Array<[string, string]> = [
    ['HOME', home],
    ['ATTEMPT', attempt],
    ['COPY', copy],
    ['STATE', state],
    ...(input.guest === undefined ? [] : [
      ['GUEST_INPUT', guestInput!] as [string, string],
      ['PREFLIGHT_MARKER', path.join(attempt, marker)] as [string, string],
    ]),
    ['RUN_SERVICE', input.runService],
    ['HOST_PORT', port('hostPort', input.hostPort)],
    ['PROXY_PORT', port('proxyPort', input.proxyPort)],
    ...(input.guest?.openCodePort === undefined ? [] : [['OPEN_CODE_PORT', port('openCodePort', input.guest.openCodePort)] as [string, string]]),
    ...(input.guest?.previewPort === undefined ? [] : [
      ['PREVIEW_PORT', port('previewPort', input.guest.previewPort)] as [string, string],
      ['PREVIEW_SOCKET', await profilePath(input.guest.previewSocket!)] as [string, string],
      ['PREVIEW_PRELOAD', path.join(attempt, 'guest-preview-preload.cjs')] as [string, string],
    ]),
    ...(input.providerPort === undefined ? [] : [['PROVIDER_PORT', port('providerPort', input.providerPort)] as [string, string]]),
    ...(input.tty === undefined || wrapper ? [] : [['TTY', input.tty] as [string, string]]),
    ...readAllow.map((value, i): [string, string] => [`READ_ALLOW_${i}`, value]),
    ...previewLinks.map((value, i): [string, string] => [`PREVIEW_LINK_${i}`, value]),
    ...readDeny.map((value, i): [string, string] => [`READ_DENY_${i}`, value]),
    ...(input.guest === undefined ? [] : guestFiles.map((value, i): [string, string] => [`GUEST_FILE_${i}`, value])),
    ...(project === undefined ? [] : [['PROJECT', project] as [string, string]]),
    ...(parleyState === undefined ? [] : [['PARLEY_STATE', parleyState] as [string, string]]),
    ...inner.map((value, i): [string, string] => [`READ_INNER_${i}`, value]),
    ...freeze.map((value, i): [string, string] => [`HERE_FREEZE_${i}`, value]),
  ];
  const words = input.prelude ?? [];
  if (!words.every(word => /^[a-z-]+$/.test(word))) throw new Error('own sandbox: bad prelude');
  const prelude = words.length === 0 ? '' : ` && "$1" ${words.join(' ')}`;
  const sandboxArgs = [
    '-f', profileFile,
    ...defines.flatMap(([key, value]) => ['-D', `${key}=${value}`]),
    '/bin/sh', '-c', `${input.guest === undefined ? PREFLIGHT : guestPreflight(input.guest.readOnly, here)}${prelude} && exec "$@"`, 'sh',
    path.join(attempt, marker), path.join(copy, marker),
    ...(input.guest === undefined ? [] : [path.join(state, marker)]),
    input.cli, ...input.args,
  ];
  const argv = !wrapper ? inputFile === undefined ? [SANDBOX_EXEC, ...sandboxArgs]
    : ['/bin/sh', '-c', `${INPUT_FILE_STEP}\nexec ${SANDBOX_EXEC} "$@"`, 'sh', inputFile, ...sandboxArgs]
    : inputFile === undefined ? ['/bin/sh', '-c', OWN_SANDBOX_TTY_WRAPPER, 'sh', ...sandboxArgs]
      : ['/bin/sh', '-c', `${INPUT_FILE_STEP}\n${OWN_SANDBOX_TTY_WRAPPER}`, 'sh', inputFile, ...sandboxArgs];
  const text = profileText({
    ...(input.guest === undefined ? {} : { guest: input.guest }),
    allow: readAllow.length, deny: readDeny.length, guestFiles: guestFiles.length, freeze: freeze.length, inner: inner.length, providerPort: input.providerPort !== undefined,
    previewLinks: previewLinks.length,
    tty: input.tty !== undefined, project: project !== undefined, parleyState: parleyState !== undefined,
  });
  return { text, profileFile, argv, copy, state, attempt, ...(here ? { here } : {}) };
}

/**
 * Записать профиль в `profileFile` (папка попытки, вне копии и `state`). Ссылку или файл на этом месте сначала
 * удаляет (саму ссылку, не цель), затем создаёт новый файл (`wx`): запись не уйдёт по подложенной ссылке.
 */
export async function writeOwnSandboxProfile(sandbox: OwnSandbox): Promise<void> {
  const real = await profilePath(sandbox.profileFile);
  if (real !== sandbox.profileFile || (sandbox.here !== true && inside(sandbox.copy, real)) || inside(sandbox.state, real)) {
    throw new Error('own sandbox: the profile path moved inside the copy or state');
  }
  await rm(real, { force: true });
  await writeFile(real, sandbox.text, { flag: 'wx', mode: 0o600 });
}
