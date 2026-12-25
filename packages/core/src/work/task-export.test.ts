/** Возврат проекта из базы к файлам (этап 5, 5.3ж): синтетические проекты во временной папке, каждый со своей базой. */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listBacklogSuggestions, suggestBacklog } from './backlog-suggestions.js';
import { addBacklogItem, readBacklogLocal, updateBacklogItem } from './backlog.js';
import { boardMove, boardTake, readBoardItems } from './board.js';
import { WORK_DB_FILE, closeWorkDb, workDb } from './db.js';
import { dismissFlowProposal, recordFlowAttempt, requestFlow } from './flow-commands.js';
import { readFlowProposal } from './flow-store.js';
import { addSession, transitionSession } from './map.js';
import { createWork, sharedProjectPaths, updateMap, writeLocked } from './store.js';
import { acceptTaskSuggestion, createTask, orderTask, releaseTask, removeTask, takeTask, updateTask, type TaskCommand } from './task-commands.js';
import { readTaskBacklog } from './task-backlog-view.js';
import { appendTaskEvent } from './task-events.js';
import { cancelTaskExport, prepareTaskExport, runTaskExport, taskStoreMarker, type TaskExportOptions, type TaskExportStep } from './task-export.js';
import { applyTaskImport, prepareTaskImport } from './task-import.js';
import { knownTaskProject, readOpenRun, readTaskByNumber, readTaskList, type TaskProject } from './task-store.js';

const { DatabaseSync: Database } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

let root = '';
let project = '';
let workId = '';
let key = 0;

const file = (name: string): string => path.join(project, '.parley', name);
const FILES = ['backlog.md', 'board.json', 'backlog-suggestions.json', 'preferences.json'];
const read = (name: string): Promise<string | null> => readFile(file(name), 'utf8').catch(() => null);
const contents = (): Promise<(string | null)[]> => Promise.all(FILES.map(read));
const T = (day: number): string => `2026-11-0${day}T10:00:00.123Z`;

const SOURCE = () => [
  '\uFEFF# Backlog', 'Intro *text*.  ', '',
  '- [ ]  First <!-- b-001 · by: s-07 · note: keep -->', '  Line one', '', '```', '- [ ] Not a card <!-- b-001 -->', '```',
  `- [ ] Taken <!-- b-002 · taken: ${workId}/s-01 -->`, '## Later',
  `- [ ] Reviewed <!-- b-010 · taken: ${workId}/s-02 -->`, '  ', '  after a blank line',
  `- [x] Closed <!-- b-004 · taken: w-9999/s-1 · done: 2026-11-03 -->`, '| a | table |', '- [ ] Newer <!-- b-006 -->', 'Tail without newline',
].join('\r\n');

async function seed(): Promise<void> {
  workId = (await createWork(project, { title: 'Work' })).work.id;
  await updateMap(project, workId, (map) => {
    for (const label of ['Live', 'Closed', 'Second']) addSession(map, { provider: 'claude', label, task: '' });
    transitionSession(map, 's-02', 'closed');
  });
  await mkdir(path.join(project, '.parley'), { recursive: true });
  await writeFile(file('backlog.md'), SOURCE());
  // Своё форматирование и посторонние поля файлов человека.
  await writeFile(file('board.json'), JSON.stringify({ version: 1, extra: true, items: {
    'b-001': { created: T(1), color: 'red' }, 'b-002': { created: T(1), sent: T(2) }, 'b-010': { created: T(1), sent: T(2), review: T(3) } } }));
  await writeFile(file('preferences.json'), '{"version":1,"backlogRule":"ask","backlogFile":"state","other":[1]}');
  await writeFile(file('backlog-suggestions.json'), JSON.stringify({ version: 1, backlogSeq: 10, suggestionSeq: 1, operations: [], suggestions: [
    { id: 'sg-01', kind: 'idea', title: 'Idea', details: 'Text', why: 'Why', workId, sessionId: 's-01', createdAt: T(1), status: 'pending' }] }));
}
/** Перевод в базу так, как его закончит переключение (5.3з): карточки, режим, поколение и маркер. */
async function convert(confirmedRemoved: string[] = []): Promise<void> {
  const result = await prepareTaskImport(project, { confirmedRemoved });
  if (result.state !== 'staged') throw new Error(JSON.stringify(result));
  await writeFile(file('backlog-suggestions.json'), taskStoreMarker(await read('backlog-suggestions.json')));
  await writeLocked(workDb(), () => {
    applyTaskImport(workDb(), result.importId);
    workDb().prepare("UPDATE task_projects SET mode = 'db', generation = generation + 1 WHERE path = ?").run(project);
  });
}
const db = (): TaskProject => knownTaskProject(workDb(), project)!;
const task = (number: string) => readTaskByNumber(workDb(), db().id, number)!;
const command = (): TaskCommand => ({ projectId: db().id, commandId: `c-${++key}`, actor: 'human', generation: db().generation });
const see = (number: string) => ({ taskId: task(number).id, version: task(number).version });
/** Ручной ход человека, которого в командах ещё нет (5.3г.4). */
const moveByHand = (number: string, column: string): void => {
  const { id, projectId, column: from } = task(number);
  workDb().exec('BEGIN');
  workDb().prepare('UPDATE tasks SET board_column = ?, version = version + 1 WHERE id = ?').run(column, id);
  appendTaskEvent(workDb(), { projectId, commandId: `h-${++key}`, commandIndex: 0, actor: 'human', kind: 'column', taskId: id, fromColumn: from, toColumn: column as never });
  workDb().exec('COMMIT');
};
async function exported(options: TaskExportOptions = {}) {
  const plan = await prepareTaskExport(project, options);
  if (plan.state !== 'prepared') throw new Error(JSON.stringify(plan));
  expect(await runTaskExport(plan.exportId)).toEqual({ state: 'done', exportId: plan.exportId });
  return plan;
}
const cards = async () => new Map((await readBoardItems(project)).items.map((item) => [item.id!, item]));

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-task-export-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  project = path.join(root, 'project');
  await mkdir(project);
  expect((await sharedProjectPaths(project)).context.projectPath).toBe(project);
  await seed();
});
afterEach(async () => {
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('выгрузка', () => {
  it('без правок возвращает те же байты всех файлов', async () => {
    const before = await contents();
    await convert();
    expect(await contents()).not.toEqual(before);
    const plan = await exported();
    expect(plan).toMatchObject({ losses: [], changed: [file('backlog-suggestions.json')] });
    expect(await contents()).toEqual(before);
    expect(db()).toMatchObject({ mode: 'files', generation: 2 });
    expect(await prepareTaskExport(project)).toEqual({ state: 'files' });
  });

  it('отсутствовавшие файлы не появляются', async () => {
    await rm(path.join(project, '.parley'), { recursive: true });
    await convert();
    expect(await read('backlog-suggestions.json')).toContain('"version": 2');
    await exported();
    expect(await contents()).toEqual([null, null, null, null]);
  });

  it('новые, изменённые, удалённые, взятые и закрытые карточки; посторонний текст байт в байт', async () => {
    await convert();
    await createTask(workDb(), command(), { title: 'Created', description: 'Two\nlines', section: 'Later' });
    await createTask(workDb(), command(), { title: 'Elsewhere', section: 'Brand new' });
    await updateTask(workDb(), command(), see('b-001'), { title: 'First again', description: 'Rewritten' });
    await updateTask(workDb(), command(), see('b-006'), { priority: 'high' });
    await removeTask(workDb(), command(), see('b-004'));
    await takeTask(workDb(), command(), task('b-006').id, { projectPath: project, workId, sessionId: 's-03' });
    const accepted = await acceptTaskSuggestion(workDb(), command(), 'sg-01');
    moveByHand('b-010', 'done');
    workDb().prepare("UPDATE tasks SET closed_at = '2026-12-01T09:00:00.000Z', closed_kind = 'accepted' WHERE id = ?").run(task('b-010').id);
    const stored = readTaskList(workDb(), db().id).tasks;
    const run = readOpenRun(workDb(), task('b-006').id)!;

    const plan = await exported();
    expect(plan.losses).toEqual([{ number: 'b-006', fields: ['priority'] }, { number: 'b-010', fields: ['closed'] }]);
    const s1 = `${workId}/s-01`;
    expect(await read('backlog.md')).toBe([
      // Принятое предложение раздела не имеет: его место выше первого заголовка.
      '\uFEFF- [ ] Idea <!-- b-013 · by: s-01 -->', '  Text', '# Backlog', 'Intro *text*.  ', '',
      '- [ ] First again <!-- b-001 · by: s-07 · note: keep -->', '  Rewritten', '', '```', '- [ ] Not a card <!-- b-001 -->', '```',
      `- [ ] Taken <!-- b-002 · taken: ${s1} -->`, '## Later',
      `- [x] Reviewed <!-- b-010 · taken: ${workId}/s-02 · done: 2026-12-01 -->`, '  ', '  after a blank line',
      '| a | table |', `- [ ] Newer <!-- b-006 · taken: ${workId}/s-03 -->`, 'Tail without newline',
      '- [ ] Created <!-- b-011 -->', '  Two', '  lines', '', '## Brand new', '- [ ] Elsewhere <!-- b-012 -->', '',
    ].join('\r\n'));
    // Каждая карточка базы и только они.
    const read1 = await cards();
    expect(read1.size).toBe(stored.length);
    for (const row of stored) {
      expect(read1.get(row.number)).toMatchObject({ title: row.title, details: row.description, state: row.column, ...(row.createdAt === null ? {} : { created: row.createdAt }) });
    }
    expect(read1.get('b-006')).toMatchObject({ sent: run.createdAt });
    expect(read1.get('b-010')).toMatchObject({ sent: T(2), review: T(3), done: '2026-12-01' });
    expect(JSON.parse((await read('board.json'))!)).toMatchObject({ version: 1, extra: true, items: { 'b-001': { created: T(1), color: 'red' } } });
    const { state } = await readBacklogLocal(await sharedProjectPaths(project));
    expect(state).toMatchObject({ version: 1, backlogSeq: 13, suggestionSeq: 1, suggestions: [{ id: 'sg-01', status: 'accepted', backlogId: 'b-013' }] });
    expect(accepted).toMatchObject({ number: 'b-013' });
    // Прежний код продолжает с тех же номеров.
    expect((await addBacklogItem(project, { title: 'After' })).id).toBe('b-014');
  });

  it('взятая и возвращённая карточка, повторное взятие тем же исполнителем', async () => {
    await convert();
    await releaseTask(workDb(), command(), readOpenRun(workDb(), task('b-002').id)!);
    await takeTask(workDb(), command(), task('b-001').id, { projectPath: project, workId, sessionId: 's-01' });
    await exported();
    const after = await cards();
    expect(after.get('b-002')).toMatchObject({ state: 'backlog', created: T(1) });
    expect(after.get('b-002')).not.toHaveProperty('taken');
    expect(after.get('b-002')).not.toHaveProperty('sent');
    expect(after.get('b-001')).toMatchObject({ state: 'in-progress', taken: `${workId}/s-01` });
  });

  it('колонка без исполнителя ждёт решения человека, прежний владелец не выдумывается', async () => {
    await convert();
    await releaseTask(workDb(), command(), readOpenRun(workDb(), task('b-002').id)!);
    moveByHand('b-002', 'in-progress');
    moveByHand('b-006', 'review');
    const before = await contents();
    expect(await prepareTaskExport(project)).toEqual({ state: 'blocked', problems: [
      { code: 'column-without-owner', number: 'b-002', detail: 'Taken' }, { code: 'column-without-owner', number: 'b-006', detail: 'Newer' }] });
    expect(await contents()).toEqual(before);
    expect((await exported({ ownerless: 'backlog' })).losses).toEqual([{ number: 'b-002', fields: ['column'] }, { number: 'b-006', fields: ['column'] }]);
    expect([...(await cards()).values()].filter((item) => item.state === 'backlog').map((item) => item.id)).toEqual(['b-001', 'b-002', 'b-006']);
  });

  it('непредставимое название, место в очереди и живая запись диспетчера останавливают', async () => {
    await convert();
    await updateTask(workDb(), command(), see('b-001'), { title: 'Odd <!-- b-099 --> tail <!-- b-098 -->' });
    workDb().prepare('UPDATE task_runs SET owner = NULL WHERE task_id = ?').run(task('b-002').id);
    workDb().prepare(`INSERT INTO board_dispatch (id, card_project_path, work_project_path, card_id, work_id, trigger, target_json, provider, worktree, state, start_at, created_at, updated_at)
      VALUES ('bd1', ?, ?, 'b-006', ?, 'manual', '{}', 'claude', 0, 'waiting', '', '', '')`).run(project, project, workId);
    const plan = await prepareTaskExport(project, { ownerless: 'backlog' });
    if (plan.state !== 'blocked') throw new Error(plan.state);
    expect(plan.problems.map((row) => `${row.code} ${row.number}`)).toEqual(expect.arrayContaining(['card-busy b-006', 'card-busy b-002', 'card-unrepresentable b-001']));
    expect(db().mode).toBe('db');
  });

  it('карточка идущего флоу и разбора останавливает возврат к файлам, пока флоу не кончился', async () => {
    await seed();
    await convert();
    const start = { attemptId: 'a-1', agent: 'lead', agentHash: null, provider: 'any', model: null, brief: 'Do it' };
    await requestFlow(workDb(), command(), see('b-001'), start, 'sha-0');
    expect(await prepareTaskExport(project)).toMatchObject({ state: 'blocked', problems: [{ code: 'card-busy', number: 'b-001' }] });
    const { taskId, version } = readFlowProposal(workDb(), task('b-001').id)!;
    await dismissFlowProposal(workDb(), command(), { taskId, version });
    // Процесс разбора ещё может быть жив: карточка свободна после доказанной отмены.
    expect(await prepareTaskExport(project)).toMatchObject({ state: 'blocked' });
    await recordFlowAttempt(workDb(), { ...command(), actor: 'system' }, 'a-1', 'cancel');
    expect(await prepareTaskExport(project)).toMatchObject({ state: 'prepared' });
  });
});

describe('исполнитель после снятия', () => {
  const release = (number: string) => releaseTask(workDb(), command(), readOpenRun(workDb(), task(number).id)!);
  it('позднее событие прежнего назначения не возвращает снятого исполнителя', async () => {
    await convert();
    const run = readOpenRun(workDb(), task('b-002').id)!;
    await release('b-002');
    moveByHand('b-002', 'in-progress');
    await writeLocked(workDb(), () => appendTaskEvent(workDb(), { projectId: db().id, commandId: 'late', commandIndex: 0, actor: 'system',
      kind: 'attempt-ended', taskId: task('b-002').id, runId: run.id, attemptId: 'a-1', data: { session: run.owner!, workPath: project } }));
    expect(await prepareTaskExport(project)).toMatchObject({ state: 'blocked', problems: [{ code: 'column-without-owner', number: 'b-002' }] });
    expect(readTaskBacklog(workDb(), db().id).items.find((item) => item.id === 'b-002')).not.toHaveProperty('taken');
  });
  it('закрытая в файле карточка, открытая и закрытая заново, прежней ссылки не получает; нетронутая хранит', async () => {
    await convert();
    moveByHand('b-004', 'backlog');
    moveByHand('b-004', 'done');
    await exported();
    expect((await cards()).get('b-004')).not.toHaveProperty('taken');
    await convert();
    await exported();
    expect((await cards()).get('b-010')).toMatchObject({ state: 'review', taken: `${workId}/s-02` });
  });
  it('ссылка закрытой в файле карточки остаётся, пока её не открывали', async () => {
    await convert();
    await updateTask(workDb(), command(), see('b-004'), { title: 'Closed, renamed' });
    await exported();
    expect((await cards()).get('b-004')).toMatchObject({ title: 'Closed, renamed', taken: 'w-9999/s-1' });
  });
});

it('карточка без раздела остаётся без раздела после выгрузки и обратного переноса', async () => {
  await convert();
  await createTask(workDb(), command(), { title: 'No section', description: 'Text' });
  await updateTask(workDb(), command(), see('b-006'), { section: null });
  await updateTask(workDb(), command(), see('b-001'), { section: 'Later' });
  const sections = () => Object.fromEntries(readTaskList(workDb(), db().id).tasks.map((row) => [row.number, row.section]));
  const before = sections();
  expect(before).toMatchObject({ 'b-011': null, 'b-006': null, 'b-001': 'Later' });
  expect((await exported()).losses).toEqual([]);
  expect(await read('backlog.md')).toMatch(/^\uFEFF- \[ \] Newer/);
  await convert();
  expect(sections()).toEqual(before);
});

it('правка из другого процесса, принятая между отрисовкой и замком записи, не теряется', async () => {
  await convert();
  // Второй процесс держит замок записи с незафиксированной правкой, пока выгрузка готовится.
  const child = spawn(process.execPath, ['-e', `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    db.prepare("UPDATE tasks SET title = 'From another process', version = version + 1 WHERE number = 'b-006'").run();
    process.stdout.write('ready\\n');
    setTimeout(()=>{db.exec('COMMIT');db.close();},300);`, path.join(root, 'home', WORK_DB_FILE)], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  await new Promise<void>((resolve, reject) => { child.once('error', reject); child.stdout.once('data', () => resolve()); });
  await exported();
  await exited;
  expect((await cards()).get('b-006')).toMatchObject({ title: 'From another process' });
});

describe('правка файла мимо Parley', () => {
  // Точки, где файлы уже заменены, а запись ещё не разрешена.
  it.each(['backlog', 'verified', 'beforeCommit'] as TaskExportStep[])('редактор сохранил старый текст после «%s»: проект остаётся в базе, прежняя версия названа', async (step) => {
    await convert();
    await createTask(workDb(), command(), { title: 'Created' });
    const old = (await read('backlog.md'))!;
    const plan = await prepareTaskExport(project) as { exportId: string };
    const edited = `${old}\r\nMy line`;
    const result = await runTaskExport(plan.exportId, { onStep: async (name) => { if (name === step) await writeFile(file('backlog.md'), edited); } });
    expect(result).toMatchObject({ state: 'blocked', problems: [{ code: 'source-changed', path: file('backlog.md') }] });
    expect(db().mode).toBe('db');
    expect(await read('backlog.md')).toBe(edited);
    const { saved } = (result as { problems: { saved: string }[] }).problems[0]!;
    expect(await readFile(saved, 'utf8')).toBe(old);
    expect((await stat(saved)).mode & 0o777).toBe(0o600);
    // Текст до замены Parley знает: повтор доводит выгрузку до конца.
    await writeFile(file('backlog.md'), old);
    expect(await runTaskExport(plan.exportId)).toMatchObject({ state: 'done' });
    expect((await cards()).get('b-011')).toMatchObject({ title: 'Created' });
  });
  it.each(['copied', 'backlog', 'beforeCommit'] as TaskExportStep[])('выбор другого файла бэклога после «%s» не даёт разрешить запись', async (step) => {
    await convert();
    const before = await contents();
    const { exportId } = await prepareTaskExport(project) as { exportId: string };
    const result = await runTaskExport(exportId, { onStep: async (name) => {
      if (name === step) await writeFile(file('preferences.json'), '{"version":1,"backlogFile":"todos"}');
    } });
    expect(result).toEqual({ state: 'blocked', problems: [{ code: 'source-changed', path: file('preferences.json') }] });
    expect(db().mode).toBe('db');
    expect(await runTaskExport(exportId)).toEqual(result);
    await writeFile(file('preferences.json'), before[3]!);
    expect(await runTaskExport(exportId)).toEqual({ state: 'done', exportId });
    expect((await cards()).size).toBe(5);
  });
  it.each(['backlog.md', 'board.json', 'backlog-suggestions.json'])('%s: показана и не затёрта, пока человек не разрешит', async (name) => {
    await convert();
    const edited = `${await read(name)}\n`;
    await writeFile(file(name), edited);
    const plan = await prepareTaskExport(project);
    expect(plan).toMatchObject({ state: 'blocked', problems: [{ code: 'source-changed', path: file(name) }] });
    expect(await read(name)).toBe(edited);
    const { detail } = (plan as { problems: { detail: string }[] }).problems[0]!;
    const { exportId } = await exported({ replace: { [file(name)]: detail } });
    // Обе версии целы: правка человека осталась в журнале.
    expect(Buffer.from(workDb().prepare('SELECT before_bytes FROM task_transfer_files WHERE transfer_id = ? AND path = ?').get(exportId, file(name))!['before_bytes'] as Uint8Array).toString()).toBe(edited);
  });
  it('разрешение не распространяется на следующую правку', async () => {
    await convert();
    await writeFile(file('backlog.md'), 'One');
    const plan = await prepareTaskExport(project) as { problems: { detail: string }[] };
    await writeFile(file('backlog.md'), 'Two');
    expect(await prepareTaskExport(project, { replace: { [file('backlog.md')]: plan.problems[0]!.detail } })).toMatchObject({ state: 'blocked' });
  });
  it('настройки, уводящие бэклог в другой файл', async () => {
    await convert();
    await writeFile(file('preferences.json'), '{"version":1,"backlogFile":"todos"}');
    expect(await prepareTaskExport(project)).toEqual({ state: 'blocked', problems: [{ code: 'source-changed', path: file('preferences.json') }] });
  });
});

describe('обрыв', () => {
  const STEPS: TaskExportStep[] = ['copied', 'backlog', 'board', 'suggestions', 'verified', 'beforeCommit', 'committed'];
  /** Проект с правками в базе и выгрузка, оборванная после названного шага. */
  async function interrupted(step: TaskExportStep) {
    await convert();
    await createTask(workDb(), command(), { title: 'Created' });
    await acceptTaskSuggestion(workDb(), command(), 'sg-01');
    await updateTask(workDb(), command(), see('b-002'), { title: 'Taken again' });
    const before = await contents();
    const plan = await prepareTaskExport(project);
    if (plan.state !== 'prepared') throw new Error(JSON.stringify(plan));
    await expect(runTaskExport(plan.exportId, { onStep: (name) => { if (name === step) throw new Error('crash'); } })).rejects.toThrow('crash');
    // Новый процесс: база открывается заново.
    closeWorkDb();
    return { exportId: plan.exportId, before };
  }

  it.each(STEPS)('после «%s»: частичный набор закрыт, повтор доводит до конца', async (step) => {
    const { exportId } = await interrupted(step);
    if (step !== 'committed') {
      expect(db().mode).toBe('db');
      await expect(addBacklogItem(project, { title: 'Late' })).rejects.toMatchObject({ code: 'backlog-moved' });
      expect(await prepareTaskExport(project)).toMatchObject(step === 'copied' ? { state: 'prepared' } : { state: 'running', exportId });
    }
    const plan = await prepareTaskExport(project);
    const id = plan.state === 'prepared' || plan.state === 'running' ? plan.exportId : exportId;
    expect(await runTaskExport(id)).toEqual({ state: 'done', exportId: id });
    expect(db()).toMatchObject({ mode: 'files', generation: 2 });
    const after = await contents();
    expect([...(await cards()).values()].map((item) => [item.id, item.title])).toEqual([
      ['b-011', 'Created'], ['b-012', 'Idea'], ['b-001', 'First'], ['b-002', 'Taken again'], ['b-010', 'Reviewed'], ['b-004', 'Closed'], ['b-006', 'Newer']]);
    // Законченная выгрузка не выполняется второй раз.
    await addBacklogItem(project, { title: 'After' });
    expect(await runTaskExport(id)).toEqual({ state: 'done', exportId: id });
    expect(await contents()).not.toEqual(after);
    expect((await cards()).get('b-013')).toMatchObject({ title: 'After' });
  });

  it.each(STEPS.filter((step) => step !== 'committed'))('после «%s»: отмена возвращает прежние байты', async (step) => {
    const { exportId, before } = await interrupted(step);
    expect(await cancelTaskExport(exportId)).toEqual({ state: 'cancelled', exportId });
    expect(await contents()).toEqual(before);
    expect(db()).toMatchObject({ mode: 'db', generation: 1 });
    expect((await exported()).state).toBe('prepared');
  });

  it('база изменилась после подготовки или посреди замены: файлы прежние, правка цела', async () => {
    const { exportId, before } = await interrupted('board');
    await createTask(workDb(), command(), { title: 'Meanwhile' });
    expect(await runTaskExport(exportId)).toEqual({ state: 'cancelled', exportId });
    expect(await contents()).toEqual(before);
    const plan = await prepareTaskExport(project) as { exportId: string };
    let created = false;
    expect(await runTaskExport(plan.exportId, { onStep: async (name) => {
      if (name === 'beforeCommit' && !created) { created = true; await createTask(workDb(), command(), { title: 'At the last moment' }); }
    } })).toEqual({ state: 'cancelled', exportId: plan.exportId });
    expect(await contents()).toEqual(before);
    await exported();
    expect([...(await cards()).values()].map((item) => item.title)).toEqual(expect.arrayContaining(['Meanwhile', 'At the last moment']));
  });

  it('чужая правка посреди замены: ничего не затёрто, после её переноса в сторону выгрузка заканчивается', async () => {
    const { exportId } = await interrupted('backlog');
    await writeFile(file('board.json'), 'mine');
    const partial = await contents();
    for (const run of [runTaskExport, cancelTaskExport]) {
      expect(await run(exportId)).toMatchObject({ state: 'blocked', problems: [{ code: 'source-changed', path: file('board.json') }] });
      expect(await contents()).toEqual(partial);
    }
    expect(db().mode).toBe('db');
    await rm(file('board.json'));
    expect(await runTaskExport(exportId)).toEqual({ state: 'done', exportId });
    expect((await cards()).get('b-010')).toMatchObject({ state: 'review', review: T(3) });
  });
});

it('копия базы согласована с WAL, закрыта от других и хранит то, чего нет в файлах', async () => {
  await convert();
  await updateTask(workDb(), command(), see('b-001'), { priority: 'urgent' });
  const { exportId } = await exported();
  const copy = path.join(root, 'home', 'task-transfers', `${exportId}.db`);
  expect((await stat(copy)).mode & 0o777).toBe(0o600);
  const saved = new Database(copy, { readOnly: true });
  try {
    expect(saved.prepare("SELECT priority FROM tasks WHERE number = 'b-001'").get()).toEqual({ priority: 'urgent' });
    expect(saved.prepare('SELECT mode FROM task_projects WHERE path = ?').get(project)).toEqual({ mode: 'db' });
  } finally { saved.close(); }
});

it('копий остаётся по одной успешной на проект и все неоконченные; чужие целы', async () => {
  const copies = async () => (await readdir(path.join(root, 'home', 'task-transfers'))).filter((name) => name.endsWith('.db')).sort();
  await convert();
  const first = await exported();
  await convert();
  const cancelled = await prepareTaskExport(project) as { exportId: string };
  const crash = (id: string) => expect(runTaskExport(id, { onStep: (name) => { if (name === 'backlog') throw new Error('crash'); } })).rejects.toThrow('crash');
  await crash(cancelled.exportId);
  expect(await copies()).toEqual([`${first.exportId}.db`, `${cancelled.exportId}.db`].sort());
  await cancelTaskExport(cancelled.exportId);
  expect(await copies()).toEqual([`${first.exportId}.db`]);

  const unfinished = await prepareTaskExport(project) as { exportId: string };
  await crash(unfinished.exportId);
  project = path.join(root, 'second');
  await mkdir(project);
  await seed();
  await convert();
  const other = await exported();
  expect(await copies()).toEqual([first, unfinished, other].map((row) => `${row.exportId}.db`).sort());
  project = path.join(root, 'project');
  await runTaskExport(unfinished.exportId);
  expect(await copies()).toEqual([unfinished, other].map((row) => `${row.exportId}.db`).sort());
  // Прежние файлы уходят вместе с копией базы.
  expect((await readdir(path.join(root, 'home', 'task-transfers'))).filter((name) => name.startsWith(first.exportId) || name.startsWith(cancelled.exportId))).toEqual([]);
});

it('соседний проект не затронут', async () => {
  await convert();
  const first = project;
  project = path.join(root, 'second');
  await mkdir(project);
  await seed();
  await convert();
  await createTask(workDb(), command(), { title: 'Stays' });
  const before = [await contents(), readTaskList(workDb(), db().id)];
  project = first;
  await exported();
  project = path.join(root, 'second');
  expect([await contents(), readTaskList(workDb(), db().id)]).toEqual(before);
});

it('повторный перевод сохраняет правки обоих периодов, ID и поля, которых нет в файле', async () => {
  await convert();
  await createTask(workDb(), command(), { title: 'From the database', priority: 'high' });
  await updateTask(workDb(), command(), see('b-001'), { dueDate: '2027-01-15', priority: 'low' });
  await orderTask(workDb(), command(), see('b-001'), { orderVersion: readTaskList(workDb(), db().id).orderVersions.backlog, nextTaskId: task('b-011').id });
  const ids = new Map(readTaskList(workDb(), db().id).tasks.map((row) => [row.number, row.id]));
  const order = readTaskList(workDb(), db().id).tasks.filter((row) => row.column === 'backlog').map((row) => row.number);
  expect(order).toEqual(['b-001', 'b-011', 'b-006']);
  await exported();

  await updateBacklogItem(project, 'b-011', { title: 'Edited in files' });
  await addBacklogItem(project, { title: 'From files' });
  await boardTake(project, 'b-006', `${workId}/s-03`);
  await boardMove(project, 'b-002', 'review');
  await suggestBacklog(project, { kind: 'idea', title: 'Another', why: 'Why', workId, sessionId: 's-01' });
  await convert();

  const { tasks } = readTaskList(workDb(), db().id);
  for (const [number, id] of ids) expect(task(number).id).toBe(id);
  expect(tasks).toHaveLength(ids.size + 1);
  expect(task('b-001')).toMatchObject({ dueDate: '2027-01-15', priority: 'low' });
  expect(task('b-011')).toMatchObject({ title: 'Edited in files', priority: 'high' });
  expect(task('b-012')).toMatchObject({ title: 'From files' });
  expect(tasks.filter((row) => row.column === 'backlog').map((row) => row.number)).toEqual(['b-012', 'b-001', 'b-011']);
  expect(task('b-002').column).toBe('review');
  expect(readOpenRun(workDb(), task('b-006').id)).toMatchObject({ owner: `${workId}/s-03` });
  // У каждой карточки не больше одного открытого назначения, и журнал сходится с колонками.
  expect(workDb().prepare('SELECT COUNT(*) AS count FROM task_runs WHERE released_at IS NULL').get()).toEqual({ count: 2 });
  await exported();
  expect((await listBacklogSuggestions(project)).map((row) => row.id)).toEqual(['sg-01', 'sg-02']);
  expect((await cards()).get('b-012')).toMatchObject({ title: 'From files', state: 'backlog' });
});

describe('цели и циклы', () => {
  const plan = (state: string): void => {
    workDb().prepare(`INSERT INTO goals (id, project_id, name, result, start_date, due_date, version, created_at, updated_at)
      VALUES ('g', ?, 'G', 'R', '2026-12-01', '2026-12-31', 1, '', '')`).run(db().id);
    workDb().prepare(`INSERT INTO cycles (id, project_id, name, purpose, start_date, end_date, state, version, created_at, updated_at)
      VALUES ('cy', ?, 'C', '', '2026-12-21', '2026-12-27', ?, 1, '', '')`).run(db().id, state);
  };
  const cycleEvents = () => workDb().prepare("SELECT kind, task_id, cycle_id, json_extract(data_json, '$.gap') AS gap FROM task_events WHERE kind IN ('cycle-left', 'removed') ORDER BY seq").all();
  const reopen = async (numbers: string[]) => writeFile(file('backlog.md'), numbers.reduce((text, number) =>
    text.replace(new RegExp(`- \\[x\\]( .*<!-- ${number}).*? -->`), '- [ ]$1 -->'), (await read('backlog.md'))!));

  it('выгрузка и обратная загрузка сохраняют цель и цикл', async () => {
    await convert();
    plan('active');
    await updateTask(workDb(), command(), see('b-001'), { goalId: 'g', cycleId: 'cy' });
    const before = task('b-001');
    await exported();
    await convert();
    expect(task('b-001')).toEqual(before);
  });

  it.each([['active', 'cy'], ['closed', null]] as const)('карточку открыли в файле: цикл %s — остаётся %s', async (state, cycleId) => {
    await convert();
    plan(state);
    workDb().prepare("UPDATE tasks SET cycle_id = 'cy', cycle_entered_at = 'e' WHERE number IN ('b-004', 'b-006')").run();
    const { id } = task('b-004');
    await exported();
    await reopen(['b-004']);
    await convert();
    expect(task('b-004')).toMatchObject({ column: 'backlog', cycleId });
    expect(task('b-006').cycleId).toBe('cy');
    expect(cycleEvents()).toEqual(cycleId === null ? [{ kind: 'cycle-left', task_id: id, cycle_id: 'cy', gap: 'time-unknown' }] : []);
  });

  it('карточка пропала из файла: в цикле её больше нет, журнал помечает неизвестное время', async () => {
    await convert();
    plan('active');
    await updateTask(workDb(), command(), see('b-006'), { cycleId: 'cy' });
    const { id } = task('b-006');
    await exported();
    await writeFile(file('backlog.md'), (await read('backlog.md'))!.replace(/- \[ \] Newer.*\r?\n/, ''));
    await convert(['b-006']);
    expect(workDb().prepare("SELECT number FROM tasks WHERE cycle_id = 'cy'").all()).toEqual([]);
    expect(cycleEvents()).toEqual([{ kind: 'removed', task_id: id, cycle_id: null, gap: 'time-unknown' }]);
  });

  it('у карточки в работе без известного времени отсчёт простоя идёт от загрузки', async () => {
    await writeFile(file('board.json'), JSON.stringify({ version: 1, items: { 'b-010': { sent: T(2), review: T(3) } } }));
    const from = new Date().toISOString();
    await convert();
    expect(task('b-002')).toMatchObject({ column: 'in-progress' });
    expect(task('b-002').lastWorkAt! >= from).toBe(true);
    expect(task('b-010')).toMatchObject({ column: 'review', lastWorkAt: T(3) });
    expect(task('b-001').lastWorkAt).toBeNull();
  });
});
