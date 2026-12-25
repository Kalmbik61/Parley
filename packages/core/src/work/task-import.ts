/**
 * Подготовка переноса бэклога в базу (спецификация 2026-12-25, §7.1–§7.2; этап 5, задача 5.3е.2). Файлы проекта только
 * читаются: снимок и подготовленные карточки ложатся в `task_transfers`, где их никто не показывает. Всё, что нельзя
 * прочитать однозначно, останавливает подготовку с причиной. Режим проекта здесь не меняется — это делает переключение (5.3з).
 */
import { createHash, randomUUID } from 'node:crypto';
import { realpath, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { STATE_DIRS } from '../names.js';
import { withBacklogFilesLock } from './backlog-lock.js';
import { allocateMissing, appendSource, assertBacklogReadable, backlogForeignText, localState, parseBacklog, parseItems, validateBacklogInput } from './backlog.js';
import type { BacklogLocalState, BacklogSuggestion, ParsedItem } from './backlog.js';
import { parseTaken } from './board-card.js';
import { ALIVE_STATES } from './board-dispatch.js';
import { boardItems, boardMetaPath } from './board-meta.js';
import type { BoardItem, BoardMeta } from './board-meta.js';
import { workDb } from './db.js';
import { isRoomArchived, isRoomClosed } from './rooms.js';
import { sql } from './sql-statements.js';
import { MISSING_SHARED_VERSION, SharedStateError, readSharedFile, sharedProjectPaths, viewMap, withBacklogChoice, writeLocked } from './store.js';
import type { SharedFileSnapshot, SharedProjectPaths } from './store.js';
import { TASK_SYSTEM } from './task-commands.js';
import { appendTaskEvent, taskProjectPath } from './task-events.js';
import { newTask, type Task, type TaskColumn } from './task-model.js';
import { TASK_POSITION_GAP } from './task-move.js';
import { bumpColumnOrder, deleteTask, knownTaskProject, openTaskProject, readOpenRun, readTaskList, readTaskProject, saveTask } from './task-store.js';

export type TaskTransferProblemCode =
  /** Карточки лежат в нескольких файлах, а выбора человека нет или он не различает их. */
  | 'source-ambiguous'
  | 'source-missing' | 'source-invalid' | 'source-changed'
  | 'card-invalid' | 'date-invalid' | 'number-duplicate' | 'number-overflow'
  /** На номер ссылаются, а карточки нет и удаление ничем не подтверждено. */
  | 'card-missing'
  | 'operation-conflict' | 'owner-unknown' | 'card-busy' | 'verification-failed'
  /** Только обратная выгрузка: колонка без назначения в файле непредставима и ждёт решения человека. */
  | 'column-without-owner' | 'card-unrepresentable';

export interface TaskTransferProblem {
  code: TaskTransferProblemCode;
  number?: string;
  path?: string;
  /** Уточнение для человека: название карточки, код ошибки чтения, владелец. */
  detail?: string;
}

export type TaskImportResult =
  | { state: 'blocked'; problems: TaskTransferProblem[] }
  | {
    state: 'staged'; importId: string; cards: number;
    /** Номера, которые получили строки без них, по порядку файла. */
    assigned: string[];
    /** Когда карточка сменила колонку, журнал не знает. */
    unknownTime: string[];
  }
  /** Проект уже в базе: повтор ничего не готовит. */
  | { state: 'active'; importId: string };

export type TransferRole = 'backlog' | 'preferences' | 'board' | 'suggestions';
export interface TransferFile { role: TransferRole; path: string; before: string | null; after: string | null }

interface PreparedOwner { ref: string; workPath: string; kind: 'session' | 'room'; live: boolean; sentAt: string | null }
interface PreparedCard { task: Task; owner: PreparedOwner | null }
interface PreparedImport {
  taskSeq: number; suggestionSeq: number;
  cards: PreparedCard[];
  suggestions: BacklogSuggestion[];
  /** Номера без карточек: заняты навсегда. */
  gone: string[];
  /** Из них удаление подтвердил человек: журнал о нём не знал. */
  confirmed: string[];
}

class Blocked extends Error {
  constructor(readonly problems: TaskTransferProblem[]) { super('Task transfer blocked'); }
}

const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
const isDay = (value: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const isTime = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const numberOf = (id: string): number => Number(id.slice(2));

/** Строгое чтение: пустой файл, отсутствие и ошибка — разные исходы. */
async function source(file: string): Promise<SharedFileSnapshot> {
  try {
    return await readSharedFile(file);
  } catch (error) {
    if (error instanceof SharedStateError) throw new Blocked([{ code: 'source-invalid', path: file, detail: error.code }]);
    throw error;
  }
}

/** Разбирает файл проекта; ошибка прежнего парсера становится причиной остановки. */
function strict<T>(file: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof SharedStateError || error instanceof SyntaxError) {
      throw new Blocked([{ code: 'source-invalid', path: file, detail: error instanceof SharedStateError ? error.code : 'invalid-json' }]);
    }
    throw error;
  }
}

/** `board.json` без снисхождения `readBoardMeta`, которое превращает повреждённый файл в пустой. */
export function parseBoardStrict(text: string, missing: boolean): BoardMeta {
  if (missing) return { version: 1, items: {} };
  const data: unknown = JSON.parse(text);
  if (!isObject(data) || data['version'] !== 1 || !isObject(data['items'])) throw new SyntaxError('board.json');
  for (const [id, row] of Object.entries(data['items'])) {
    if (!/^b-\d{3,}$/.test(id) || !isObject(row) ||
        (['created', 'sent', 'review'] as const).some((name) => row[name] !== undefined && !isTime(row[name]))) throw new SyntaxError('board.json');
  }
  return data as unknown as BoardMeta;
}

function checkPreferences(text: string, missing: boolean): void {
  if (missing) return;
  const data: unknown = JSON.parse(text);
  if (!isObject(data) || data['version'] !== 1 || !['ask', 'problems', 'everything', undefined].includes(data['backlogRule'] as string | undefined) ||
      !['state', 'todos', undefined].includes(data['backlogFile'] as string | undefined)) throw new SyntaxError('preferences.json');
}

/** Прочие места, где у проекта мог лежать бэклог, с их карточками. Нечитаемый файл считается занятым: `cards` — null. */
async function otherBacklogs(paths: SharedProjectPaths): Promise<{ path: string; todos: boolean; cards: ParsedItem[] | null }[]> {
  const root = paths.context.projectPath;
  const files = [
    ...STATE_DIRS.map((dir) => ({ path: path.join(root, dir, 'backlog.md'), todos: false })),
    ...(await readdir(root)).filter((name) => /^todos?\.md$/i.test(name)).map((name) => ({ path: path.join(root, name), todos: true })),
  ];
  const real = (file: string): Promise<string> => realpath(file).catch(() => file);
  const seen = new Set([await real(paths.backlog)]);
  const found = [];
  for (const file of files) {
    const id = await real(file.path);
    if (seen.has(id)) continue;
    seen.add(id);
    let cards: ParsedItem[] | null = null;
    try { cards = parseItems((await readSharedFile(file.path)).text); } catch { /* не прочитан */ }
    if (cards === null || cards.length > 0) found.push({ ...file, cards });
  }
  return found;
}

/** Последнее назначение карточки, снятое или открытое. */
export interface LastRun { id: string; owner: string | null; workPath: string | null; round: number; generation: number; createdAt: string; open: boolean }
export function readLastRun(db: DatabaseSync, taskId: string): LastRun | null {
  const row = sql(db, 'SELECT * FROM task_runs WHERE task_id = ? ORDER BY generation DESC LIMIT 1').get(taskId);
  const text = (value: unknown): string | null => (value === null ? null : String(value));
  return row ? { id: String(row['id']), owner: text(row['owner']), workPath: text(row['work_project_path']), round: Number(row['round']),
    generation: Number(row['generation']), createdAt: String(row['created_at']), open: row['released_at'] === null } : null;
}

/** Чья это ссылка `taken`; null — работы, сессии или комнаты нет либо она не единственная. */
async function resolveOwner(db: DatabaseSync, sharedPath: string, ref: string): Promise<Omit<PreparedOwner, 'sentAt'> | null> {
  const taken = parseTaken(ref);
  if (!taken) return null;
  const owners: Omit<PreparedOwner, 'sentAt'>[] = [];
  for (const row of sql(db, 'SELECT project_path FROM works WHERE id = ?').all(taken.workId)) {
    const workPath = String(row['project_path']);
    const shared = await taskProjectPath(workPath).catch((error: unknown) => {
      if (error instanceof SharedStateError) return knownTaskProject(db, workPath)?.path;
      throw error;
    });
    if (shared !== sharedPath) continue;
    viewMap(workPath, taken.workId, (map) => {
      const active = map.work.status === 'active';
      const session = map.sessions.find((item) => item.id === taken.targetId);
      const room = map.rooms.find((item) => item.id === taken.targetId);
      if (session) owners.push({ ref, workPath, kind: 'session', live: active && session.lifecycle !== 'closed' });
      if (room) owners.push({ ref, workPath, kind: 'room', live: active && !isRoomClosed(map, room) && !isRoomArchived(room) });
    });
  }
  return owners.length === 1 ? owners[0]! : null;
}

/** Порядок карточек колонки на прежней доске (`board-model.ts` окна): новые сверху, без даты — внизу по порядку файла. */
function byBoard(a: BoardItem, b: BoardItem): number {
  const later = (left = '', right = ''): number => (left === right ? 0 : left < right ? 1 : -1);
  return (a.state === 'done' ? later(a.done, b.done) : 0) || later(a.created, b.created);
}

/** Проверяет то, что прежний парсер прощает: повторные пометки, пустые и слишком длинные поля, несуществующие даты. */
function checkCard(item: ParsedItem, problems: TaskTransferProblem[]): void {
  const at = { number: item.id!, detail: item.title.slice(0, 200) };
  const repeated = ['taken: ', 'done: ', 'by: '].some((key) => item.tokens.filter((token) => token.startsWith(key)).length > 1);
  if (repeated) problems.push({ code: 'card-invalid', ...at });
  else {
    try { validateBacklogInput({ title: item.title, details: item.details }); } catch { problems.push({ code: 'card-invalid', ...at }); }
  }
  if (item.checked && item.done !== undefined && !isDay(item.done)) problems.push({ code: 'date-invalid', ...at });
}

/** Номера, которые в строках карточек встретились дважды: прежний парсер на них только отказывает. */
function repeatedNumbers(text: string): string[] {
  const numbers = [...text.matchAll(/^- \[[ x]\][^\r\n]*?<!-- (b-\d{3,})[^\r\n]*-->[ \t]*$/gm)].map((match) => match[1]!);
  return [...new Set(numbers.filter((number, index) => numbers.indexOf(number) !== index))];
}

interface Snapshot { paths: SharedProjectPaths; files: Record<TransferRole, SharedFileSnapshot & { path: string }> }

async function readSnapshot(locked: SharedProjectPaths): Promise<Snapshot> {
  const paths = await withBacklogChoice(locked);
  const read = async (file: string) => ({ path: file, ...await source(file) });
  return { paths, files: {
    backlog: await read(paths.backlog), preferences: await read(paths.preferences),
    board: await read(boardMetaPath(paths)), suggestions: await read(paths.suggestions),
  } };
}

/** Прежние номера проекта в базе и подтверждено ли удаление каждого журналом или переносом. */
function knownNumbers(db: DatabaseSync, projectId: string): Map<string, { taskId: string; removed: boolean }> {
  const rows = sql(db, `SELECT number, task_id, moved_to, (SELECT kind FROM task_events e WHERE e.project_id = n.project_id AND e.task_id = n.task_id
    AND e.kind NOT IN ('attempt-started', 'attempt-ended') ORDER BY seq DESC LIMIT 1) AS last FROM task_numbers n WHERE project_id = ?`).all(projectId);
  return new Map(rows.map((row) => [String(row['number']), { taskId: String(row['task_id']), removed: row['moved_to'] !== null || row['last'] === 'removed' }]));
}

/**
 * Доводит начатые прежним кодом операции до конца на копии текста: `reserved` засчитывается по готовой строке или
 * дописывается с тем же номером, принятое предложение получает свою карточку. Возвращает текст, где номер есть у каждой строки.
 */
function settle(snapshot: Snapshot, state: BacklogLocalState): string {
  const { backlog } = snapshot.files;
  const original = parseItems(backlog.text);
  const numbered = allocateMissing(backlog.text, state);
  const same = parseItems(numbered).every((item, index) => {
    const was = original[index];
    return was && item.id !== null && (was.id ?? item.id) === item.id && item.title === was.title && item.details === was.details &&
      item.checked === was.checked && item.section === was.section;
  });
  if (!same || backlogForeignText(numbered) !== backlogForeignText(backlog.text)) throw new Blocked([{ code: 'verification-failed', path: backlog.path }]);

  let text = numbered;
  for (const operation of state.operations.filter((row) => row.status === 'reserved')) {
    const { backlogId, input, beforeVersion } = operation;
    const card = original.find((item) => item.id === backlogId);
    const done = card && card.title === input.title.trim() && card.details === (input.details ?? '') && card.by === input.by;
    if (!done && (card || text !== numbered || beforeVersion !== backlog.version)) {
      throw new Blocked([{ code: 'operation-conflict', number: backlogId, detail: input.title }]);
    }
    if (!done) text = appendSource(text, backlogId, input);
    operation.status = 'applied';
  }
  for (const row of state.suggestions) {
    const operation = state.operations.find((item) => item.id === `suggestion:${row.id}`);
    if (row.status === 'pending' && operation) Object.assign(row, { status: 'accepted', backlogId: operation.backlogId });
  }
  return text;
}

/** Последний перевод проекта в этом состоянии. */
export function lastTransfer(db: DatabaseSync, projectId: string, kind: 'import' | 'export', state: string): { id: string; generation: number; digest: string; data: unknown } | null {
  const row = sql(db, 'SELECT * FROM task_transfers WHERE project_id = ? AND kind = ? AND state = ? ORDER BY generation DESC, rowid DESC LIMIT 1').get(projectId, kind, state);
  return row ? { id: String(row['id']), generation: Number(row['generation']), digest: String(row['digest']), data: JSON.parse(String(row['data_json'])) } : null;
}

const textOf = (bytes: unknown): string | null => (bytes === null ? null : Buffer.from(bytes as Uint8Array).toString('utf8'));
export function transferFiles(db: DatabaseSync, transferId: string): Record<TransferRole, TransferFile> {
  const rows = sql(db, 'SELECT * FROM task_transfer_files WHERE transfer_id = ?').all(transferId).map((row): [string, TransferFile] => [String(row['role']), {
    role: row['role'] as TransferRole, path: String(row['path']), before: textOf(row['before_bytes']), after: textOf(row['after_bytes']),
  }]);
  return Object.fromEntries(rows) as Record<TransferRole, TransferFile>;
}

/** Сохраняет подготовленный перевод вместо прежнего неначатого. */
export function saveTransfer(db: DatabaseSync, row: { id: string; projectId: string; kind: 'import' | 'export'; state: string; generation: number; digest: string; data: unknown },
  files: readonly TransferFile[]): void {
  sql(db, 'DELETE FROM task_transfers WHERE project_id = ? AND kind = ? AND state = ?').run(row.projectId, row.kind, row.state);
  sql(db, 'INSERT INTO task_transfers (id, project_id, kind, state, generation, digest, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(row.id, row.projectId, row.kind, row.state, row.generation, row.digest, JSON.stringify(row.data), new Date().toISOString());
  const bytes = (text: string | null): Buffer | null => (text === null ? null : Buffer.from(text, 'utf8'));
  for (const file of files) {
    sql(db, 'INSERT INTO task_transfer_files (transfer_id, role, path, before_bytes, after_bytes) VALUES (?, ?, ?, ?, ?)')
      .run(row.id, file.role, file.path, bytes(file.before), bytes(file.after));
  }
}

const fileText = (file: SharedFileSnapshot): string | null => (file.version === MISSING_SHARED_VERSION ? null : file.text);
const digestOf = (files: Snapshot['files']): string =>
  hash(JSON.stringify(Object.values(files).map((file) => [file.path, file.version === MISSING_SHARED_VERSION ? null : hash(file.text)])));

/** Тот же ли сейчас набор файлов, с которого сделан снимок. Вызывающий держит замок проекта. */
export async function importSourcesUnchanged(locked: SharedProjectPaths, digest: string): Promise<boolean> {
  return digestOf((await readSnapshot(locked)).files) === digest;
}

export interface TaskImportOptions {
  /** Номера, про которые человек подтвердил: карточки удалены. */
  confirmedRemoved?: readonly string[];
}

/**
 * Снимает снимок бэклога под замком проекта, сверяет его и готовит скрытое поколение карточек. Повтор с теми же файлами
 * сохраняет ID и номера, выданные строкам без них.
 */
export async function prepareTaskImport(projectPath: string, options: TaskImportOptions = {}): Promise<TaskImportResult> {
  const db = workDb();
  const project = await openTaskProject(db, projectPath);
  if (project.mode === 'db') return { state: 'active', importId: lastTransfer(db, project.id, 'import', 'active')!.id };
  const locked = await sharedProjectPaths(projectPath);
  try {
    return await withBacklogFilesLock(locked, project.generation, () => stage(db, project, locked, new Set(options.confirmedRemoved)));
  } catch (error) {
    if (error instanceof Blocked) return { state: 'blocked', problems: error.problems };
    throw error;
  }
}

async function stage(db: DatabaseSync, project: { id: string; path: string; generation: number }, locked: SharedProjectPaths,
  confirmed: ReadonlySet<string>): Promise<TaskImportResult> {
  const snapshot = await readSnapshot(locked);
  const { paths, files } = snapshot;
  const missing = (role: TransferRole): boolean => files[role].version === MISSING_SHARED_VERSION;

  strict(files.preferences.path, () => checkPreferences(files.preferences.text, missing('preferences')));
  const meta = strict(files.board.path, () => parseBoardStrict(files.board.text, missing('board')));
  const state = strict(files.suggestions.path, () => localState(files.suggestions.text, missing('suggestions')));
  strict(files.backlog.path, () => {
    try {
      assertBacklogReadable(files.backlog.text);
    } catch (error) {
      const repeated = error instanceof SharedStateError && error.code === 'backlog-invalid' ? repeatedNumbers(files.backlog.text) : [];
      if (repeated.length === 0) throw error;
      throw new Blocked(repeated.map((number) => ({ code: 'number-duplicate', number, path: files.backlog.path })));
    }
    // Прежний парсер узнаёт только начало конфликта Git.
    if (/^(?:\uFEFF)?>{7}(?:[ \t]|\r?$)/m.test(files.backlog.text)) throw new SharedStateError('backlog-merge-conflict');
  });

  const others = await otherBacklogs(paths);
  const chosenTodos = paths.backlogChoice === 'todos';
  const rivals = others.filter((file) => paths.backlogChoice === null || file.todos === chosenTodos);
  if (rivals.length > 0) throw new Blocked([paths.backlog, ...rivals.map((file) => file.path)].map((file) => ({ code: 'source-ambiguous', path: file })));

  // Счётчик — не ниже любого номера, который проект когда-либо выдал или упомянул.
  const known = knownNumbers(db, project.id);
  const mentioned = new Map<string, string | undefined>([...known.keys()].map((number) => [number, undefined]));
  for (const id of Object.keys(meta.items)) mentioned.set(id, undefined);
  for (const row of state.suggestions) if (row.backlogId !== undefined) mentioned.set(row.backlogId, row.title);
  for (const row of state.operations) mentioned.set(row.backlogId, row.input.title);
  const elsewhere = new Map(others.flatMap((file) => (file.cards ?? []).flatMap((card) => (card.id === null ? [] : [[card.id, file.path] as const]))));
  if (missing('backlog') && mentioned.size > 0) throw new Blocked([{ code: 'source-missing', path: files.backlog.path }]);

  const counters = sql(db, 'SELECT task_seq, suggestion_seq FROM task_projects WHERE id = ?').get(project.id)!;
  const fileNumbers = parseItems(files.backlog.text).flatMap((item) => (item.id === null ? [] : [item.id]));
  const unnamed = parseItems(files.backlog.text).length - fileNumbers.length;
  state.backlogSeq = Math.max(state.backlogSeq, Number(counters['task_seq']), ...[...mentioned.keys(), ...elsewhere.keys(), ...fileNumbers].map(numberOf));
  if (!Number.isSafeInteger(state.backlogSeq + unnamed + 1)) throw new Blocked([{ code: 'number-overflow', path: files.backlog.path }]);

  // Испорченная пометка номера: прежний парсер принял бы её за часть названия, а строка получила бы второй номер.
  const damaged = parseItems(files.backlog.text).filter((item) => item.id === null && /<!--\s*b-/.test(item.title));
  if (damaged.length > 0) throw new Blocked(damaged.map((item) => ({ code: 'card-invalid', path: files.backlog.path, detail: item.title.slice(0, 200) })));
  const text = settle(snapshot, state);
  const parsed = parseItems(text);
  const items = boardItems({ source: text, version: '', items: parseBacklog(text) }, meta);

  const problems: TaskTransferProblem[] = [];
  for (const item of parsed) checkCard(item, problems);
  const present = new Set(parsed.map((item) => item.id!));
  const gone = [...mentioned.keys()].filter((number) => !present.has(number));
  const unproven = gone.filter((number) => !known.get(number)?.removed);
  for (const number of unproven.filter((id) => !confirmed.has(id))) {
    const file = elsewhere.get(number);
    const title = mentioned.get(number);
    problems.push({ code: 'card-missing', number, ...(file === undefined ? {} : { path: file }), ...(title === undefined ? {} : { detail: title }) });
  }
  // Диспетчер ещё ведёт карточку: её владельцем станет не тот, кто записан в файле.
  for (const row of sql(db, `SELECT DISTINCT card_id FROM board_dispatch WHERE card_project_path = ? AND state IN (${[...ALIVE_STATES].map(() => '?').join(', ')})`)
    .all(project.path, ...ALIVE_STATES)) problems.push({ code: 'card-busy', number: String(row['card_id']) });

  const digest = digestOf(files);
  const before = lastTransfer(db, project.id, 'import', 'staged');
  const reuse = new Map(before?.digest === digest ? (before.data as PreparedImport).cards.map(({ task }) => [task.number, task.id]) : []);
  const previous = new Map(readTaskList(db, project.id).tasks.map((task) => [task.number, task]));
  const at = new Date().toISOString();
  const cards: PreparedCard[] = [];
  for (const item of items) {
    const owner = item.taken === undefined ? null : await resolveOwner(db, project.path, item.taken);
    // У закрытой карточки ссылка — только память о прошлом: строка файла хранит её и без владельца.
    if (item.taken !== undefined && !owner && !item.checked) problems.push({ code: 'owner-unknown', number: item.id!, detail: item.taken });
    const id = known.get(item.id!)?.taskId ?? reuse.get(item.id!) ?? randomUUID();
    cards.push({
      task: taskOf(item, { id, projectId: project.id, at, previous: previous.get(item.id!) }),
      owner: owner && { ...owner, sentAt: item.sent ?? null },
    });
  }
  if (problems.length > 0) throw new Blocked(problems);
  arrange(cards, items, previous);

  const prepared: PreparedImport = {
    taskSeq: state.backlogSeq, suggestionSeq: Math.max(state.suggestionSeq, Number(counters['suggestion_seq'])),
    cards, suggestions: state.suggestions, gone, confirmed: unproven,
  };
  if (!await importSourcesUnchanged(locked, digest)) throw new Blocked([{ code: 'source-changed', path: files.backlog.path }]);

  const importId = randomUUID();
  const transfer: TransferFile[] = (Object.keys(files) as TransferRole[]).map((role) => {
    const content = fileText(files[role]);
    return { role, path: files[role].path, before: content,
      after: role === 'backlog' && (content !== null || text !== '') ? text : role === 'suggestions' ? `${JSON.stringify(state, null, 2)}\n` : content };
  });
  let unknownTime: string[] = [];
  await writeLocked(db, () => {
    if (readTaskProject(db, project.id).generation !== project.generation) throw new SharedStateError('backlog-moved');
    saveTransfer(db, { id: importId, projectId: project.id, kind: 'import', state: 'staged', generation: project.generation, digest, data: prepared }, transfer);
    // Проба: карточки читаются из таблиц и сверяются с файлами, затем таблицы возвращаются как были.
    db.exec('SAVEPOINT rehearsal');
    unknownTime = applyTaskImport(db, importId);
    const mismatched = compareImport(db, project.id, items, prepared);
    db.exec('ROLLBACK TO rehearsal; RELEASE rehearsal');
    if (mismatched.length > 0) throw new Blocked(mismatched);
  });
  const was = new Set(fileNumbers);
  const reserved = new Set(state.operations.map((row) => row.backlogId));
  return { state: 'staged', importId, cards: cards.length, unknownTime,
    assigned: parsed.flatMap((item) => (was.has(item.id!) || reserved.has(item.id!) ? [] : [item.id!])) };
}

/** Карточка из строки файла. Прежняя, из прошлого пребывания в базе, сохраняет поля, которых в файле нет. */
function taskOf(item: BoardItem, { id, projectId, at, previous }: { id: string; projectId: string; at: string; previous: Task | undefined }): Task {
  const task: Task = {
    ...(previous ?? newTask({ id, projectId, number: item.id!, title: item.title, position: 0, now: at })),
    title: item.title, description: item.details, section: item.section, author: item.by ?? null, column: item.state,
    createdAt: item.created ?? previous?.createdAt ?? null,
    // Файл хранит только день закрытия, и галочка не доказывает приёмку.
    closed: item.state !== 'done' || item.done === undefined ? null
      : previous?.closed?.at.slice(0, 10) === item.done ? previous.closed : { at: item.done, kind: 'manual' },
  };
  if (previous) {
    const same = (Object.keys(task) as (keyof Task)[]).every((name) => JSON.stringify(task[name]) === JSON.stringify(previous[name]));
    return same ? previous : { ...task, version: previous.version + 1, updatedAt: at };
  }
  return { ...task, lastWorkAt: item.taken === undefined ? null : item.review ?? item.sent ?? null,
    updatedAt: (item.state === 'review' ? item.review : item.sent) ?? item.created ?? at };
}

/** Места в колонках: прежние карточки сохраняют порядок, пришедшие встают над ними в порядке прежней доски. */
function arrange(cards: PreparedCard[], items: readonly BoardItem[], previous: ReadonlyMap<string, Task>): void {
  const rows = cards.map((card, index) => ({ task: card.task, item: items[index]!, was: previous.get(card.task.number) }));
  for (const column of new Set(rows.map((row) => row.task.column))) {
    const here = rows.filter((row) => row.task.column === column);
    const stayed = here.filter((row) => row.was?.column === column).sort((a, b) => a.was!.position - b.was!.position);
    const came = here.filter((row) => row.was?.column !== column).sort((a, b) => byBoard(a.item, b.item));
    if (came.length === 0) continue;
    [...came, ...stayed].forEach((row, index) => { row.task.position = (index + 1) * TASK_POSITION_GAP; });
  }
}

const columnOf = (db: DatabaseSync, task: Task): TaskColumn | null => {
  const row = sql(db, `SELECT kind, to_column FROM task_events WHERE project_id = ? AND task_id = ? AND (to_column IS NOT NULL OR kind = 'removed')
    ORDER BY seq DESC LIMIT 1`).get(task.projectId, task.id);
  return row && row['kind'] !== 'removed' ? row['to_column'] as TaskColumn : null;
};

/**
 * Раскладывает подготовленные карточки по таблицам в открытой транзакции вызывающего и возвращает номера, чью смену колонки
 * журнал не застал. Режим и поколение проекта не трогает: их меняет переключение той же транзакцией.
 */
export function applyTaskImport(db: DatabaseSync, importId: string): string[] {
  if (!db.isTransaction) throw new Error('applyTaskImport needs an open transaction');
  const row = sql(db, "SELECT * FROM task_transfers WHERE id = ? AND kind = 'import' AND state = 'staged'").get(importId);
  if (!row) throw new Error('The task import is not staged');
  const projectId = String(row['project_id']);
  const project = readTaskProject(db, projectId);
  if (project.mode !== 'files' || project.generation !== Number(row['generation'])) throw new Error('The task import belongs to another generation');
  const prepared = JSON.parse(String(row['data_json'])) as PreparedImport;
  const at = new Date().toISOString();
  let commandIndex = 0;
  const event = (input: Omit<Parameters<typeof appendTaskEvent>[1], 'projectId' | 'commandId' | 'commandIndex' | 'actor' | 'at'>): number =>
    appendTaskEvent(db, { ...input, projectId, commandId: importId, commandIndex: commandIndex++, actor: TASK_SYSTEM, at });

  const bind = (number: string, taskId: string): string => {
    sql(db, 'INSERT INTO task_numbers (project_id, number, task_id) VALUES (?, ?, ?) ON CONFLICT (project_id, number) DO NOTHING').run(projectId, number, taskId);
    return String(sql(db, 'SELECT task_id FROM task_numbers WHERE project_id = ? AND number = ?').get(projectId, number)!['task_id']);
  };
  for (const number of prepared.gone) {
    const taskId = bind(number, randomUUID());
    if (prepared.confirmed.includes(number)) event({ kind: 'removed', taskId, data: { number, import: importId, gap: 'time-unknown' } });
  }
  sql(db, 'UPDATE task_projects SET task_seq = ?, suggestion_seq = ? WHERE id = ?').run(prepared.taskSeq, prepared.suggestionSeq, projectId);

  const present = new Set(prepared.cards.map(({ task }) => task.id));
  for (const task of readTaskList(db, projectId).tasks) {
    if (present.has(task.id)) continue;
    sql(db, 'UPDATE task_runs SET released_at = ? WHERE task_id = ? AND released_at IS NULL').run(at, task.id);
    deleteTask(db, task);
  }
  const unknownTime: string[] = [];
  for (const { task, owner } of prepared.cards) {
    if (bind(task.number, task.id) !== task.id) throw new Error(`The number ${task.number} was bound after the import was staged`);
    sql(db, 'UPDATE task_numbers SET moved_to = NULL WHERE task_id = ?').run(task.id);
    saveTask(db, task);
    const run = applyOwner(db, task, owner, at);
    const from = columnOf(db, task);
    const gap = from !== task.column;
    if (gap) unknownTime.push(task.number);
    if (gap || run) event({
      kind: gap ? 'column' : 'updated', taskId: task.id, ...(run ? { runId: run.id, round: run.round } : {}),
      ...(gap ? { ...(from === null ? {} : { fromColumn: from }), toColumn: task.column } : {}),
      data: { import: importId, ...(gap ? { gap: 'time-unknown' } : {}), ...(owner ? { taken: owner.ref } : {}) },
    });
  }
  for (const column of ['backlog', 'in-progress', 'review', 'done'] as const) bumpColumnOrder(db, projectId, column);

  sql(db, 'DELETE FROM task_suggestions WHERE project_id = ?').run(projectId);
  for (const item of prepared.suggestions) {
    sql(db, `INSERT INTO task_suggestions (project_id, id, kind, title, details, why, work_id, session_id, created_at, status, task_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(projectId, item.id, item.kind, item.title, item.details, item.why, item.workId, item.sessionId,
      item.createdAt, item.status, item.backlogId === undefined ? null : bind(item.backlogId, randomUUID()));
  }
  sql(db, "UPDATE task_transfers SET state = 'active', finished_at = ? WHERE id = ?").run(at, importId);
  return unknownTime;
}

/** Назначение из файла: живому владельцу — открытый резерв, закрывшемуся — снятый. Прежнее своё сохраняется. */
function applyOwner(db: DatabaseSync, task: Task, owner: PreparedOwner | null, at: string): { id: string; round: number } | null {
  const live = owner?.live === true && task.column !== 'done';
  const last = readLastRun(db, task.id);
  // То же назначение: прежний адресат и время отправки.
  const same = last !== null && last.owner === owner?.ref && last.workPath === owner.workPath && (owner.sentAt === null || last.createdAt === owner.sentAt);
  if (last?.open && !(same && live)) sql(db, 'UPDATE task_runs SET released_at = ? WHERE id = ?').run(at, last.id);
  if (same && (last.open || !live)) return last;
  if (!owner) return null;
  const run = { id: randomUUID(), round: last?.round ?? 1 };
  sql(db, `INSERT INTO task_runs (id, project_id, task_id, kind, initiator, work_project_path, owner, round, generation, state, created_at, released_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'working', ?, ?)`).run(run.id, task.projectId, task.id, owner.kind, TASK_SYSTEM, owner.workPath, owner.ref,
    run.round, (last?.generation ?? 0) + 1, owner.sentAt ?? at, live ? null : at);
  return run;
}

/** Каждая карточка таблиц против файлов: состав, номер, тексты, колонка, порядок, даты, владелец; затем предложения и счётчики. */
function compareImport(db: DatabaseSync, projectId: string, items: readonly BoardItem[], prepared: PreparedImport): TaskTransferProblem[] {
  const { tasks } = readTaskList(db, projectId);
  const stored = new Map(tasks.map((task) => [task.number, task]));
  const wrong = items.filter((item) => {
    const task = stored.get(item.id!);
    const run = task && readLastRun(db, task.id);
    return !task || task.title !== item.title || task.description !== item.details || task.section !== item.section || task.column !== item.state ||
      (task.author ?? undefined) !== item.by || (item.created !== undefined && task.createdAt !== item.created) ||
      (item.checked ? task.closed?.at.slice(0, 10) !== item.done : task.closed !== null) ||
      (!item.checked && item.taken !== undefined && (run?.owner !== item.taken || (item.sent !== undefined && run.createdAt !== item.sent))) ||
      (!item.checked && item.taken === undefined && readOpenRun(db, task.id) !== null);
  }).map((item): TaskTransferProblem => ({ code: 'verification-failed', number: item.id! }));
  const order = new Map(prepared.cards.map(({ task }) => [task.id, task.position]));
  const counters = sql(db, 'SELECT task_seq, suggestion_seq FROM task_projects WHERE id = ?').get(projectId)!;
  const suggestions = Number(sql(db, 'SELECT COUNT(*) AS count FROM task_suggestions WHERE project_id = ?').get(projectId)!['count']);
  if (tasks.length !== items.length || tasks.some((task) => task.position !== order.get(task.id)) || suggestions !== prepared.suggestions.length ||
      counters['task_seq'] !== prepared.taskSeq || counters['suggestion_seq'] !== prepared.suggestionSeq) wrong.push({ code: 'verification-failed' });
  return wrong;
}
