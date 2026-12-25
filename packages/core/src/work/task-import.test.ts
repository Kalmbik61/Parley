/** Подготовка переноса бэклога (этап 5, 5.3е.2): синтетические проекты во временной папке, каждый со своей базой. */
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { suggestBacklog } from './backlog-suggestions.js';
import { addBacklogItem, readBacklogLocal, removeBacklogItem } from './backlog.js';
import { boardMove, boardTake, readBoardItems } from './board.js';
import { closeWorkDb, workDb } from './db.js';
import { addSession, transitionSession } from './map.js';
import { addRoom } from './rooms.js';
import { createWork, sharedProjectPaths, updateMap, writeLocked } from './store.js';
import { knownTaskProject, openTaskProject, readOpenRun, readTaskByNumber, readTaskList } from './task-store.js';
import { applyTaskImport, prepareTaskImport, type TaskImportOptions } from './task-import.js';
import { readLastRun, type TaskTransferProblem } from './task-transfers.js';

let root = '';
let project = '';
let workId = '';

const file = (name: string): string => path.join(project, '.parley', name);
const put = async (name: string, content: unknown): Promise<void> => {
  await mkdir(path.dirname(file(name)), { recursive: true });
  await writeFile(file(name), typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
};
const local = (extra: object = {}) => ({ version: 1, backlogSeq: 0, suggestionSeq: 0, suggestions: [], operations: [], ...extra });
/** Все файлы проекта байт в байт. */
async function bytes(): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(project, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name !== '.gitignore') files[path.join(entry.parentPath, entry.name)] = await readFile(path.join(entry.parentPath, entry.name), 'base64');
  }
  return files;
}
const tables = (): unknown => ['task_numbers', 'tasks', 'task_columns', 'task_suggestions', 'task_events', 'task_runs']
  .map((table) => workDb().prepare(`SELECT * FROM ${table}`).all());

async function staged(options: TaskImportOptions = {}) {
  const before = [await bytes(), tables()];
  const result = await prepareTaskImport(project, options);
  expect([await bytes(), tables()]).toEqual(before);
  if (result.state !== 'staged') throw new Error(JSON.stringify(result));
  return result;
}
/** Подготовка остановилась: файлы и таблицы прежние, снимка нет. */
async function blocked(options: TaskImportOptions = {}): Promise<TaskTransferProblem[]> {
  const before = [await bytes(), tables()];
  const result = await prepareTaskImport(project, options);
  expect([await bytes(), tables()]).toEqual(before);
  expect(knownTaskProject(workDb(), project)?.mode).toBe('files');
  if (result.state !== 'blocked') throw new Error(JSON.stringify(result));
  return result.problems;
}
const codes = async (options: TaskImportOptions = {}) => (await blocked(options)).map((row) => (row.number === undefined ? row.code : `${row.code} ${row.number}`));
/** Раскладывает подготовленное так, как это сделает переключение (5.3з). */
async function load(options: TaskImportOptions = {}) {
  const result = await staged(options);
  const { id } = await openTaskProject(workDb(), project);
  await writeLocked(workDb(), () => {
    applyTaskImport(workDb(), result.importId);
    workDb().prepare("UPDATE task_projects SET mode = 'db', generation = generation + 1 WHERE id = ?").run(id);
  });
  return { ...result, projectId: id };
}
const task = (number: string) => readTaskByNumber(workDb(), knownTaskProject(workDb(), project)!.id, number)!;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-task-import-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  project = path.join(root, 'project');
  await mkdir(project);
  // Общий путь проекта ведёт внутрь временной папки, а не в репозиторий.
  expect((await sharedProjectPaths(project)).context.projectPath).toBe(project);
  workId = (await createWork(project, { title: 'Work' })).work.id;
  await updateMap(project, workId, (map) => {
    for (const label of ['Live', 'Closed']) addSession(map, { provider: 'claude', label, task: '' });
    transitionSession(map, 's-02', 'closed');
  });
});
afterEach(async () => {
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const T = (day: number): string => `2026-11-0${day}T10:00:00.123Z`;

describe('верная подготовка', () => {
  it('каждая карточка: номер, тексты, раздел, колонка, порядок, даты, автор и владелец', async () => {
    const source = [
      '\uFEFF# Backlog', 'Intro *text*.', '',
      '- [ ] First <!-- b-001 · by: s-07 · note: keep -->', '  Line one', '', '```', '- [ ] Not a card <!-- b-001 -->', '```',
      `- [ ] Taken <!-- b-002 · taken: ${workId}/s-01 -->`, '## Later',
      `- [ ] Reviewed <!-- b-010 · taken: ${workId}/s-02 -->`, '  ', '  after a blank line',
      '- [x] Closed <!-- b-004 · done: 2026-11-03 -->', '- [x] Closed long ago <!-- b-005 -->', '| a | table |', '- [ ] Newer <!-- b-006 -->', 'Tail without newline',
    ].join('\r\n');
    await put('backlog.md', source);
    await put('board.json', { version: 1, items: {
      'b-001': { created: T(1) }, 'b-002': { created: T(1), sent: T(2) }, 'b-010': { created: T(1), sent: T(2), review: T(3) }, 'b-006': { created: T(4) },
    } });
    const expected = (await readBoardItems(project)).items;

    const result = await load();
    expect(result).toMatchObject({ cards: 6, assigned: [], unknownTime: ['b-001', 'b-002', 'b-010', 'b-004', 'b-005', 'b-006'] });
    const { tasks } = readTaskList(workDb(), result.projectId);
    expect(tasks).toHaveLength(expected.length);
    for (const item of expected) {
      expect(task(item.id!)).toMatchObject({
        number: item.id, title: item.title, description: item.details, section: item.section, column: item.state, author: item.by ?? null,
        createdAt: item.created ?? null, closed: item.done === undefined ? null : { at: item.done, kind: 'manual' }, version: 1,
      });
    }
    expect(tasks.filter((row) => row.column === 'backlog').map((row) => row.number)).toEqual(['b-006', 'b-001']);
    expect(tasks.filter((row) => row.column === 'done').map((row) => row.number)).toEqual(['b-004', 'b-005']);
    expect(readOpenRun(workDb(), task('b-002').id)).toMatchObject({ owner: `${workId}/s-01`, workProjectPath: project, createdAt: T(2), kind: 'session' });
    // Сессия закрыта: карточка остаётся в своей колонке, назначение снято, но не забыто.
    expect(readOpenRun(workDb(), task('b-010').id)).toBeNull();
    expect(readLastRun(workDb(), task('b-010').id)).toMatchObject({ owner: `${workId}/s-02`, createdAt: T(2), open: false });
    expect(task('b-010').updatedAt).toBe(T(3));
    // Снимок хранит исходные байты и отсутствие файла.
    const rows = workDb().prepare('SELECT role, before_bytes FROM task_transfer_files WHERE transfer_id = ? ORDER BY role').all(result.importId);
    expect(rows.map((row) => [row['role'], row['before_bytes'] === null ? null : Buffer.from(row['before_bytes'] as Uint8Array).toString('utf8')])).toEqual([
      ['backlog', source], ['board', await readFile(file('board.json'), 'utf8')], ['preferences', null], ['suggestions', null]]);
    expect(await prepareTaskImport(project)).toEqual({ state: 'active', importId: result.importId });
  });

  it('две одинаковые строки без номера — две задачи; повтор того же снимка сохраняет ID и номера', async () => {
    await put('backlog.md', '- [ ] Same\n- [ ] Same\n- [ ] Named <!-- b-007 -->\n');
    const ids = (importId: string) => (JSON.parse(String(workDb().prepare('SELECT data_json FROM task_transfers WHERE id = ?').get(importId)!['data_json'])) as
      { cards: { task: { id: string; number: string; title: string } }[] }).cards.map(({ task: { id, number, title } }) => [id, number, title]);
    const first = await staged();
    const cards = ids(first.importId);
    const second = await staged();
    expect(first.assigned).toEqual(['b-008', 'b-009']);
    expect(cards.map(([, number, title]) => [number, title])).toEqual([['b-008', 'Same'], ['b-009', 'Same'], ['b-007', 'Named']]);
    expect(new Set(cards.map(([id]) => id)).size).toBe(3);
    expect(ids(second.importId)).toEqual(cards);
    // Прежняя неначатая подготовка не копится.
    expect(workDb().prepare('SELECT COUNT(*) AS count FROM task_transfers').get()).toEqual({ count: 1 });
  });

  it('работа прежнего кода переносится целиком: журнал сходится с карточками, пропуск помечен без выдуманной даты', async () => {
    for (const title of ['One', 'Two', 'Three']) await addBacklogItem(project, { title, details: 'Text' }, { actor: 'human' });
    await boardTake(project, 'b-002', `${workId}/s-01`);
    await boardMove(project, 'b-002', 'review');
    await removeBacklogItem(project, 'b-003');
    await suggestBacklog(project, { kind: 'bug', title: 'Accepted', why: 'Why', workId, sessionId: 's-01' });
    await suggestBacklog(project, { kind: 'idea', title: 'Waiting', why: 'Why', workId, sessionId: 's-01' });
    const seen = (await readBoardItems(project)).items;
    const events = workDb().prepare('SELECT * FROM task_events ORDER BY seq').all();
    // Галочка мимо Parley.
    await writeFile(file('backlog.md'), (await readFile(file('backlog.md'), 'utf8')).replace('- [ ] One', '- [x] One'));

    const { projectId, unknownTime } = await load();
    expect(unknownTime).toEqual(['b-001']);
    expect(readTaskList(workDb(), projectId).tasks.map((row) => row.number).sort()).toEqual(['b-001', 'b-002', 'b-004']);
    expect(task('b-002')).toMatchObject({ column: 'review', createdAt: seen[1]!.created, updatedAt: seen[1]!.review });
    // Прежние события на месте, ID задач те же.
    expect(workDb().prepare('SELECT * FROM task_events ORDER BY seq').all().slice(0, events.length)).toEqual(events);
    expect(workDb().prepare("SELECT kind, from_column, to_column, json_extract(data_json, '$.gap') AS gap FROM task_events WHERE task_id = ? ORDER BY seq").all(task('b-001').id)).toEqual([
      { kind: 'created', from_column: null, to_column: 'backlog', gap: null }, { kind: 'column', from_column: 'backlog', to_column: 'done', gap: 'time-unknown' }]);
    expect(workDb().prepare('SELECT id, title, status, session_id FROM task_suggestions ORDER BY id').all()).toEqual([
      { id: 'sg-01', title: 'Accepted', status: 'accepted', session_id: 's-01' }, { id: 'sg-02', title: 'Waiting', status: 'pending', session_id: 's-01' }]);
    expect(workDb().prepare('SELECT s.task_id FROM task_suggestions s WHERE id = ?').get('sg-01')).toEqual({ task_id: task('b-004').id });
    expect(workDb().prepare('SELECT task_seq, suggestion_seq FROM task_projects WHERE id = ?').get(projectId)).toEqual({ task_seq: 4, suggestion_seq: 2 });
  });

  it('прежний каталог .harnas и TODO.md в своём написании читаются по выбору человека', async () => {
    await mkdir(path.join(root, 'legacy', '.harnas'), { recursive: true });
    project = path.join(root, 'legacy');
    await writeFile(path.join(project, '.harnas', 'backlog.md'), '- [ ] Old <!-- b-003 -->\n');
    expect((await staged()).cards).toBe(1);
    await writeFile(path.join(project, '.harnas', 'preferences.json'), '{"version":1,"backlogFile":"todos"}');
    await writeFile(path.join(project, 'Todo.md'), '- [ ] Mine\n- [ ] Yours\n');
    // Номер из оставленного файла занят: новые начинаются после него.
    expect(await staged()).toMatchObject({ cards: 2, assigned: ['b-004', 'b-005'] });
  });

  it('карточка комнаты: живой — открытое назначение, архивной — снятое', async () => {
    await updateMap(project, workId, (map) => {
      for (const id of ['r-01', 'r-02']) addRoom(map, { title: id, members: ['s-01'], creator: 's-01' });
      map.rooms[1]!.archivedAt = T(1);
    });
    await put('backlog.md', `- [ ] A <!-- b-001 · taken: ${workId}/r-01 -->\n- [ ] B <!-- b-002 · taken: ${workId}/r-02 -->\n`);
    await load();
    expect(readOpenRun(workDb(), task('b-001').id)).toMatchObject({ kind: 'room', owner: `${workId}/r-01` });
    expect([task('b-002').column, readOpenRun(workDb(), task('b-002').id)]).toEqual(['in-progress', null]);
  });

  it('пустой проект готовится без карточек и файл не создаёт', async () => {
    expect(await staged()).toMatchObject({ cards: 0, assigned: [] });
  });

  it('счётчик — максимум из файлов, ссылок и базы', async () => {
    await put('backlog.md', '- [ ] New\n');
    await put('board.json', { version: 1, items: { 'b-040': { created: T(1) } } });
    await put('backlog-suggestions.json', local({ backlogSeq: 12 }));
    expect(await codes()).toEqual(['card-missing b-040']);
    const { projectId } = await load({ confirmedRemoved: ['b-040'] });
    expect(readTaskList(workDb(), projectId).tasks.map((row) => row.number)).toEqual(['b-041']);
    // Подтверждение человека записано: второй раз спрашивать не о чем.
    expect(workDb().prepare("SELECT kind, json_extract(data_json, '$.number') AS number FROM task_events WHERE kind = 'removed'").all()).toEqual([{ kind: 'removed', number: 'b-040' }]);
  });
});

describe('незавершённое добавление', () => {
  const reserved = (extra: object = {}) => local({ backlogSeq: 5, operations: [
    { id: 'op', backlogId: 'b-005', input: { title: 'Added', details: 'Text', by: 's-01' }, beforeVersion: 'missing', status: 'reserved', ...extra }] });
  const versionOf = async (): Promise<string> => (await import('./store.js')).readSharedFile(file('backlog.md')).then((row) => row.version);

  it('строка уже записана: карточка одна', async () => {
    await put('backlog.md', '- [ ] Added <!-- b-005 · by: s-01 -->\n  Text\n');
    await put('backlog-suggestions.json', reserved());
    expect(await staged()).toMatchObject({ cards: 1, assigned: [] });
  });
  it('строки нет, файл прежний: карточка готовится с тем же номером', async () => {
    await put('backlog.md', '- [ ] Old <!-- b-001 -->\n');
    await put('backlog-suggestions.json', reserved({ beforeVersion: await versionOf() }));
    const { projectId } = await load();
    expect(readTaskList(workDb(), projectId).tasks.map((row) => [row.number, row.title, row.description, row.author]).sort())
      .toEqual([['b-001', 'Old', '', null], ['b-005', 'Added', 'Text', 's-01']]);
  });
  it('файл успел измениться или строка другая — остановка', async () => {
    await put('backlog.md', '- [ ] Old <!-- b-001 -->\n');
    await put('backlog-suggestions.json', reserved({ beforeVersion: 'other' }));
    expect(await codes()).toEqual(['operation-conflict b-005']);
    await put('backlog.md', '- [ ] Edited <!-- b-005 -->\n');
    expect(await codes()).toEqual(['operation-conflict b-005']);
  });
  it('applied без карточки: удаление подтверждает журнал или человек, задача не воссоздаётся', async () => {
    await put('backlog.md', '- [ ] Old <!-- b-001 -->\n');
    await put('backlog-suggestions.json', reserved({ status: 'applied' }));
    expect(await blocked()).toEqual([{ code: 'card-missing', number: 'b-005', detail: 'Added' }]);
    expect(await staged({ confirmedRemoved: ['b-005'] })).toMatchObject({ cards: 1 });
    // То же с записанным удалением — без вопроса.
    await addBacklogItem(project, { title: 'Temporary' });
    await removeBacklogItem(project, 'b-006');
    expect(await staged({ confirmedRemoved: ['b-005'] })).toMatchObject({ cards: 1 });
    expect((await readBacklogLocal(await sharedProjectPaths(project))).state.operations).toHaveLength(2);
  });
});

describe('неоднозначность останавливает подготовку', () => {
  it('карточки в нескольких файлах без выбора человека', async () => {
    await put('backlog.md', '- [ ] Here <!-- b-001 -->\n');
    await writeFile(path.join(project, 'TODOS.md'), '- [ ] There\n');
    expect((await blocked()).map((row) => [row.code, row.path])).toEqual([['source-ambiguous', file('backlog.md')], ['source-ambiguous', path.join(project, 'TODOS.md')]]);
    await put('preferences.json', { version: 1, backlogFile: 'state' });
    expect(await staged()).toMatchObject({ cards: 1 });
    await mkdir(path.join(project, '.harnas'));
    await writeFile(path.join(project, '.harnas', 'backlog.md'), '- [ ] Older\n');
    expect(await codes()).toEqual(['source-ambiguous', 'source-ambiguous']);
  });
  it('TODO.md и TODOS.md вместе: выбор «todos» их не различает', async () => {
    await put('preferences.json', { version: 1, backlogFile: 'todos' });
    await writeFile(path.join(project, 'TODOS.md'), '- [ ] A\n');
    await writeFile(path.join(project, 'TODO.md'), 'Only notes\n');
    expect(await staged()).toMatchObject({ cards: 1 });
    await writeFile(path.join(project, 'TODO.md'), '- [ ] B\n');
    expect(await codes()).toEqual(['source-ambiguous', 'source-ambiguous']);
  });
  it('файла нет, а ссылки на карточки есть', async () => {
    await put('board.json', { version: 1, items: { 'b-001': { created: T(1) } } });
    expect(await codes({ confirmedRemoved: ['b-001'] })).toEqual(['source-missing']);
  });
  it.each([
    ['дубль номера', '- [ ] A <!-- b-001 -->\n- [ ] B <!-- b-001 -->\n', ['number-duplicate b-001']],
    ['начало конфликта Git', '<<<<<<< HEAD\n- [ ] A\n', ['source-invalid']],
    ['остаток конфликта Git', '- [ ] A\n>>>>>>> topic\n', ['source-invalid']],
    ['незакрытый блок кода прячет карточки', '- [ ] A <!-- b-001 -->\n```\n- [ ] B\n', ['source-invalid']],
    ['испорченная пометка номера', '- [ ] A <!-- b-01 -->\n', ['card-invalid']],
    ['оборванная пометка', '- [ ] A <!-- b-001\n', ['card-invalid']],
    ['карточка без названия', '- [ ]  <!-- b-001 -->\n', ['card-invalid b-001']],
    ['два владельца в одной строке', '- [ ] A <!-- b-001 · taken: w-1/s-1 · taken: w-1/s-2 -->\n', ['card-invalid b-001', 'owner-unknown b-001']],
    ['несуществующая дата', '- [x] A <!-- b-001 · done: 2026-02-31 -->\n', ['date-invalid b-001']],
    ['владелец, которого нет', '- [ ] A <!-- b-001 · taken: w-9999/s-01 -->\n', ['owner-unknown b-001']],
    ['непонятный владелец', '- [ ] A <!-- b-001 · taken: someone -->\n', ['owner-unknown b-001']],
    ['номер за пределом счётчика', `- [ ] A <!-- b-${Number.MAX_SAFE_INTEGER} -->\n`, ['number-overflow']],
  ])('%s', async (_name, source, expected) => {
    await put('backlog.md', source);
    expect(await codes()).toEqual(expected);
  });
  it.each([
    ['board.json', '{'], ['board.json', { version: 2, items: {} }], ['board.json', { version: 1, items: { 'b-001': { created: 'yesterday' } } }],
    ['board.json', { version: 1, items: { other: {} } }], ['preferences.json', '['], ['preferences.json', { version: 1, backlogFile: 'elsewhere' }],
    ['backlog-suggestions.json', '{'], ['backlog-suggestions.json', local({ version: 2 })], ['backlog-suggestions.json', local({ backlogSeq: -1 })],
  ])('повреждённый %s: %j', async (name, content) => {
    await put('backlog.md', '- [ ] A <!-- b-001 -->\n');
    await put(name, content);
    expect((await blocked()).map((row) => [row.code, row.path])).toEqual([['source-invalid', file(name)]]);
  });
  it('файл с испорченной кодировкой', async () => {
    await put('backlog.md', '');
    await writeFile(file('backlog.md'), Buffer.from([0x2d, 0x20, 0xff, 0xfe]));
    expect(await blocked()).toEqual([{ code: 'source-invalid', path: file('backlog.md'), detail: 'shared-file-unreadable' }]);
  });
  it('метаданные и принятое предложение без карточки', async () => {
    await put('backlog.md', '- [ ] A <!-- b-001 -->\n');
    await put('board.json', { version: 1, items: { 'b-002': { created: T(1) } } });
    await put('backlog-suggestions.json', local({ backlogSeq: 3, suggestionSeq: 1, suggestions: [{ id: 'sg-01', kind: 'bug', title: 'Lost', details: '', why: 'Why',
      workId, sessionId: 's-01', createdAt: T(1), status: 'accepted', backlogId: 'b-003' }] }));
    expect(await codes()).toEqual(['card-missing b-002', 'card-missing b-003']);
  });
  it('карточку ещё ведёт диспетчер', async () => {
    await put('backlog.md', '- [ ] A <!-- b-001 -->\n');
    workDb().prepare(`INSERT INTO board_dispatch (id, card_project_path, work_project_path, card_id, work_id, trigger, target_json, provider, worktree, state, start_at, created_at, updated_at)
      VALUES ('bd1', ?, ?, 'b-001', ?, 'manual', '{}', 'claude', 0, 'waiting', '', '', '')`).run(project, project, workId);
    expect(await codes()).toEqual(['card-busy b-001']);
  });
  it('журнал знает карточку, которой нет в файле', async () => {
    await addBacklogItem(project, { title: 'One' });
    await addBacklogItem(project, { title: 'Two' });
    // Откат файла в Git: строки нет, хотя её не удаляли.
    await writeFile(file('backlog.md'), (await readFile(file('backlog.md'), 'utf8')).replace(/- \[ \] Two.*\n/, ''));
    expect(await codes()).toEqual(['card-missing b-002']);
  });
});

it('старая подготовка не применяется к другому поколению', async () => {
  await put('backlog.md', '- [ ] A <!-- b-001 -->\n');
  const { importId } = await staged();
  workDb().exec('UPDATE task_projects SET generation = generation + 1');
  await expect(writeLocked(workDb(), () => applyTaskImport(workDb(), importId))).rejects.toThrow('another generation');
  expect(workDb().prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 0 });
});
