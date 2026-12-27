/**
 * Сессия режима `own` (Р10 спеки agents v2, задача 11.2 плана): агент Parley работает в отдельной копии проекта, которую
 * назначил диспетчер доски. Здесь — признак такой сессии и запреты записи вне копии для файла настроек Claude.
 */

import type { Dirent } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

import type { WorkSession } from './types.js';

/**
 * Сессия `own`: копию (`workspace` вида `clone`) ей назначила доска. Движок автономной комнаты ставит `origin: 'engine'`,
 * а сессии доски без режима `own` копии не получают (`sessions-service.ts`, проверка `workspace`).
 */
export function isOwnSession(session: Pick<WorkSession, 'origin' | 'workspace'>): boolean {
  return session.origin === 'board' && session.workspace?.kind === 'clone';
}

/**
 * Сессия снятого режима Autonomous: рабочую папку ей назначал движок. Поднимать такую нельзя, только закрыть. У старых
 * записей нет `origin`, поэтому признак — папка, которую дали не доска и не гостевой запуск. Гостя узнаём по полям, а не
 * через `isGuestSession`: `guest-session.ts` импортирует реестр провайдеров, и импорт замкнулся бы в круг.
 */
export function isEngineSession(session: Pick<WorkSession, 'origin' | 'workspace' | 'guest' | 'guestLaunch'>): boolean {
  return session.workspace != null && !isOwnSession(session) && session.guest === undefined && session.guestLaunch === undefined;
}

/**
 * Инструменты Parley для сессий `own`: сдать итог, прочесть почту, дождаться.
 * Исполнитель MCP и маршруты `/agent/*` проверяют запись сессии; профиль запуска `own` сужает объявляемый список.
 */
export const OWN_SESSION_TOOLS: readonly string[] = ['report', 'check_inbox', 'wait_for'];

export const ownToolAllowed = (name: string): boolean => OWN_SESSION_TOOLS.includes(name);

/** Отказ в инструменте вне узкого профиля — его видит агент. */
export const OWN_TOOL_REFUSED = 'This session may only use report, check_inbox and wait_for.';

/**
 * Системная вставка сессии `own` вместо общей (`systemGuidance`, задача 11.4 плана agents v2): общая велит звать
 * `get_map`, `send_message`, `create_session` и прочее, в чём сессии `own` отказано. Здесь — только её инструменты,
 * работа в копии и итог.
 */
export const OWN_GUIDANCE = [
  'You are inside Parley and work on your own in a separate copy of the project; nobody watches your terminal.',
  'Work only in this copy, your current folder; use .parley-tmp inside it as your only temporary directory. Do not commit, do not touch git, do not write outside the copy.',
  'Your Parley tools are report, check_inbox and wait_for; every other Parley tool is refused.',
  'Never ask the human and never wait for an approval: any question stops the run. Decide within the task yourself, or call report with status failed and the reason.',
  'When the work is done, call report with status done: Parley then collects the changes of this copy into a branch for review. Then end the turn.',
].join('\n');

/** Правила брифа сессии `own` вместо общих (`brief.ts`, `RULES`): без `get_map`, `send_message` и `read_guide`. */
export const OWN_BRIEF_RULES =
  'Work only in this copy. Your Parley tools are `report`, `check_inbox` and `wait_for`; others are refused. Do not ask the human: any question stops the run. When the work is done, call `report` with status done; Parley collects the changes of the copy into a branch.';

/** Каталоги, которые запрещены всегда: `/tmp` и его настоящий путь на macOS. */
const FIXED_DENY = ['/tmp', '/private/tmp'];
/**
 * Входы цепочки, которые не запрещаются: `/dev` — запрет `Edit` сужает и запись песочницы Bash, а без `/dev/null` и
 * `/dev/tty` не работает половина команд. Инструменту `Edit` там писать нечего.
 */
const CHAIN_KEEP = new Set(['/dev']);

/** Знаки шаблона путей правила (gitignore): в пути они буквальные. */
const escapeGlob = (value: string): string => value.replace(/[\\*?[\]{}]/g, '\\$&');
/** `Edit(//абсолютный/путь/**)` — правило по абсолютному пути (`//` в начале); по документации CLI оно же действует на `Write` и `NotebookEdit`. */
const treeRule = (absolute: string): string => `Edit(/${escapeGlob(absolute)}/**)`;
const fileRule = (absolute: string): string => `Edit(/${escapeGlob(absolute)})`;

/**
 * Правила `permissions.deny` сессии `own`. Копия лежит внутри проекта (`<проект>/.parley/works/<работа>/agent-copies/…`),
 * поэтому запрет всего проекта закрыл бы и её, а отрицаний у правил нет. Вместо него — каждый вход каждой папки по
 * настоящему пути (`realpath`) от `/` до копии, кроме следующего звена: папка — `…/**`, прочее — сам путь, ссылка — оба.
 * Так закрыты `$HOME` (и `~/.parley`), проект, его `.git`, соседние работы и `engine.git` рядом с попыткой. Плюс `/tmp` и
 * `/private/tmp`. Что появится после запуска, закрывает `blockWritesOutsideWorkingDirectories` и песочница Bash.
 * Копии нет — отказ: запускать нечего.
 */
export async function ownDenyRules(copyPath: string): Promise<string[]> {
  const copy = await realpath(copyPath);
  const rules = new Set<string>(FIXED_DENY.map(treeRule));
  let dir = path.parse(copy).root;
  for (const next of path.relative(dir, copy).split(path.sep).filter(Boolean)) {
    let entries: Dirent[];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { entries = []; }
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.name === next || CHAIN_KEEP.has(absolute)) continue;
      if (entry.isDirectory()) rules.add(treeRule(absolute));
      else if (entry.isSymbolicLink()) { rules.add(fileRule(absolute)); rules.add(treeRule(absolute)); }
      else rules.add(fileRule(absolute));
    }
    dir = path.join(dir, next);
  }
  return [...rules];
}
