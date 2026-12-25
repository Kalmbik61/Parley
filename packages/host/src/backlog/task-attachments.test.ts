/** Файлы новой задачи: копии, отказ, повтор и обрыв между копированием и записью. База и файлы настоящие, во временном доме. */
import { execFileSync, spawn } from 'node:child_process';
import { appendFile, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addTaskDocument, attachedFiles, closeWorkDb, createTask, openTaskProject, readTaskDetails, readTaskList, withAttachments, workDb } from '@parley/core';
import type { TaskCommand } from '@parley/core';
import type { TaskAttachment } from '@parley/protocol';
import { dropUnfinishedCopies, withTaskDocument, withTaskFiles } from './task-attachments.js';

/** Что делают с исходным файлом, пока его копируют. */
const copying = vi.hoisted(() => ({ meanwhile: null as (() => Promise<void>) | null }));
vi.mock('node:stream/promises', async (load) => {
  const real = await load<typeof import('node:stream/promises')>();
  return { ...real, pipeline: async (...args: [never, never]) => { await real.pipeline(...args); await copying.meanwhile?.(); } };
});

let root = '';
let project = '';
let projectId = '';
const command = (commandId = 'c-1'): TaskCommand => ({ projectId, commandId, actor: 'human', generation: 1 });
/** Как файл видит окно в момент выбора. */
const chosen = async (file: string): Promise<TaskAttachment> => {
  const { size, mtimeMs } = await stat(file);
  return { path: await realpath(file), size, mtimeMs };
};
const source = async (name: string, text = name): Promise<TaskAttachment> => {
  const file = path.join(root, 'in', name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  return chosen(file);
};
const create = (by: TaskCommand, sources: readonly TaskAttachment[]) => withTaskFiles(workDb(), by, sources, async (id, files) =>
  (await createTask(workDb(), by, { title: 'Card', description: withAttachments('Look', files) }, { id, input: { attachments: sources } })).task);
const folders = () => readdir(path.join(root, 'home', 'task-files')).catch(() => []);
const tasks = () => readTaskList(workDb(), projectId).tasks;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-task-files-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  project = path.join(root, 'project');
  await mkdir(project);
  projectId = (await openTaskProject(workDb(), project)).id;
  workDb().prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(projectId);
});
afterEach(async () => {
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('файлы новой задачи', () => {
  it('копии лежат в папке задачи под своими именами и переживают удаление исходных', async () => {
    const sources = [await source('a/shot.png', 'one'), await source('b/Shot.png', 'two'), await source('c/we"ird#\n.txt', 'three'), await source(`d/${'я'.repeat(120)}.md`, 'four')];
    const task = await create(command(), sources);
    const files = attachedFiles(task.description);
    const dir = path.join(root, 'home', 'task-files', task.id);
    expect(files.map((file) => path.relative(dir, file))).toEqual(['shot.png', 'Shot-2.png', 'we_ird__.txt', `${'я'.repeat(98)}.md`]);
    await rm(path.join(root, 'in'), { recursive: true });
    expect(await Promise.all(files.map((file) => readFile(file, 'utf8')))).toEqual(['one', 'two', 'three', 'four']);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(files[0]!)).mode & 0o777).toBe(0o600);
    expect(task.description.startsWith('Look\n\n@"')).toBe(true);
  });

  it('папка, канал, пропавший, слишком большой файл и отказ базы — ни задачи, ни копий', async () => {
    const good = await source('good.txt');
    const at = (name: string) => path.join(root, 'in', name);
    await truncate((await source('big.bin')).path, 100 * 1024 * 1024 + 1);
    await mkdir(at('folder'));
    execFileSync('mkfifo', [at('pipe')]);
    for (const [bad, code] of [[await chosen(at('big.bin')), 'task-file-too-large'], [await chosen(at('folder')), 'task-file-changed'],
      [await chosen(at('pipe')), 'task-file-changed'], [{ ...good, path: at('missing') }, 'task-file-unreadable']] as const) {
      await expect(create(command(), [good, bad]), bad.path).rejects.toMatchObject({ code: 'bad_request', data: { code, file: bad.path } });
    }
    await expect(withTaskFiles(workDb(), command(), [good], async () => { throw new Error('the database is full'); })).rejects.toThrow('the database is full');
    expect(await folders()).toEqual([]);
    expect(tasks()).toEqual([]);
    // Тот же ключ после отказа свободен.
    await create(command(), [good]);
    expect(tasks()).toHaveLength(1);
  });

  it('файл подменили между выбором и созданием — задачи нет, чужое содержимое не скопировано', async () => {
    const secret = await source('outside/secret.txt', 'secret');
    const good = await source('good.txt');
    const spoil: Record<string, (file: string) => Promise<void>> = {
      'другой размер': (file) => appendFile(file, '!'),
      'тот же размер, другое время': (file) => writeFile(file, 'SECRET'),
      'ссылка наружу': async (file) => { await rm(file); await symlink(secret.path, file); },
      'папка стала ссылкой': async (file) => { await rename(path.dirname(file), `${path.dirname(file)}-moved`); await symlink(`${path.dirname(file)}-moved`, path.dirname(file)); },
    };
    for (const [index, [name, change]] of Object.entries(spoil).entries()) {
      const file = await source(`pick-${index}/note.txt`, 'chosen');
      await utimes(file.path, 1_700_000_000, 1_700_000_000);
      const picked = await chosen(file.path);
      await change(file.path);
      await expect(create(command(), [good, picked]), name).rejects.toMatchObject({
        code: 'bad_request', message: 'The file note.txt has changed. Attach it again.', data: { code: 'task-file-changed', file: file.path },
      });
    }
    copying.meanwhile = async () => { await appendFile(good.path, '!'); };
    await expect(create(command(), [good])).rejects.toMatchObject({ data: { code: 'task-file-changed', file: good.path } });
    copying.meanwhile = null;
    expect(await folders()).toEqual([]);
    expect(tasks()).toEqual([]);
    // Жёсткая ссылка на тот же файл — тот же файл.
    await link(good.path, path.join(root, 'in', 'same.txt'));
    await create(command(), [await chosen(path.join(root, 'in', 'same.txt'))]);
    expect(tasks()).toHaveLength(1);
  });

  it('повтор и двойное нажатие дают одну задачу и одну копию; другой набор файлов с тем же ключом — конфликт, копии целы', async () => {
    const file = await source('note.txt', 'first');
    const [one, two] = await Promise.all([create(command(), [file]), create(command(), [file])]);
    expect(two).toEqual(one);
    await rm(file.path);
    expect(await create(command(), [file])).toEqual(one);
    await expect(create(command(), [await source('other.txt')])).rejects.toMatchObject({ code: 'task-conflict' });
    expect(tasks()).toHaveLength(1);
    expect(await folders()).toEqual([one.id]);
    expect(await readFile(attachedFiles(one.description)[0]!, 'utf8')).toBe('first');
  });

  it('задача записана, а сбой случился уже после — её файлы остаются', async () => {
    const [file, by] = [await source('note.txt'), command()];
    await expect(withTaskFiles(workDb(), by, [file], async (id) => {
      await createTask(workDb(), by, { title: 'Card' }, { id });
      throw new Error('the window has gone');
    })).rejects.toThrow('the window has gone');
    expect(await folders()).toEqual([tasks()[0]!.id]);
  });

  it.each(['повтор команды', 'старт хоста'] as const)('SIGKILL между копированием и записью: %s убирает брошенные копии', async (then) => {
    const file = await source('note.txt', 'text');
    const url = (name: string): string => JSON.stringify(new URL(name, import.meta.url).href);
    const child = spawn(process.execPath, ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, '--input-type=module', '-e', `
      import { writeFileSync } from 'node:fs';
      import path from 'node:path';
      import { workDb } from '@parley/core';
      import { withTaskFiles } from ${url('./task-attachments.ts')};
      await withTaskFiles(workDb(), ${JSON.stringify(command())}, ${JSON.stringify([file])}, async (id, files) => {
        writeFileSync(path.join(path.dirname(files[0]), 'half'), '');
        process.kill(process.pid, 'SIGKILL');
        await new Promise(() => {});
      });
    `], { cwd: path.dirname(fileURLToPath(import.meta.url)), env: { ...process.env, PARLEY_HOME: path.join(root, 'home') }, stdio: ['ignore', 'ignore', 'pipe'] });
    let output = '';
    child.stderr.on('data', (chunk) => { output += String(chunk); });
    expect(await new Promise((resolve) => { child.once('close', (_code, signal) => resolve(signal)); }), output).toBe('SIGKILL');
    const [left, mark] = await folders();
    expect(mark).toBe(`${left}.unfinished`);
    expect(await readdir(path.join(root, 'home', 'task-files', left!))).toHaveLength(2);
    expect(tasks()).toEqual([]);
    if (then === 'старт хоста') {
      await dropUnfinishedCopies(workDb());
      expect(await folders()).toEqual([]);
      return;
    }
    const task = await create(command(), [file]);
    expect(await folders()).toEqual([task.id]);
    expect(await readdir(path.join(root, 'home', 'task-files', task.id))).toEqual(['note.txt']);
  }, 30_000);
});

it('уборка при старте трогает только отмеченное и ничьё', async () => {
  await dropUnfinishedCopies(workDb());
  const home = path.join(root, 'home', 'task-files');
  const task = await create(command(), [await source('note.txt')]);
  const [quoted, foreign, lost] = ['1', '2', '3'].map((digit) => `${digit.repeat(8)}-1111-8111-a111-${digit.repeat(12)}`) as [string, string, string];
  for (const id of [quoted, foreign, lost]) { await mkdir(path.join(home, id)); await writeFile(path.join(home, id, 'a.txt'), id); }
  await mkdir(path.join(home, 'other'));
  // Хост погиб сразу после записи задачи; на папку другой операции ссылается чужое описание; папку `foreign` никто не отмечал.
  for (const id of [task.id, quoted, lost, 'other']) await writeFile(path.join(home, `${id}.unfinished`), '');
  await createTask(workDb(), command('c-2'), { title: 'Quote', description: withAttachments('', [path.join(home, quoted, 'a.txt')]) });
  await dropUnfinishedCopies(workDb());
  expect(new Set(await folders())).toEqual(new Set([task.id, quoted, foreign, 'other', 'other.unfinished']));
  expect(await readFile(attachedFiles(task.description)[0]!, 'utf8')).toBe('note.txt');
  // Идущее сейчас создание уборка ждёт, а не разрушает.
  const slow = withTaskFiles(workDb(), command('c-3'), [await source('slow.txt')], async (id, files) => {
    const cleaning = dropUnfinishedCopies(workDb());
    await new Promise((resolve) => setTimeout(resolve, 50));
    const made = await createTask(workDb(), command('c-3'), { title: 'Slow', description: withAttachments('', files) }, { id });
    return { cleaning, made };
  });
  const { cleaning, made } = await slow;
  await cleaning;
  expect(await readFile(attachedFiles(made.task.description)[0]!, 'utf8')).toBe('slow.txt');
});

it('вложением считается только файл в папке задач', () => {
  const inside = path.join(root, 'home', 'task-files', 't-1', 'a b.txt');
  expect(attachedFiles(`@"${inside}" @"/etc/passwd" @"${root}/home/task-files/../parley.db" @"${inside}"`)).toEqual([inside]);
  expect(withAttachments('', [inside])).toBe(`@"${inside}"`);
});

it('документ после обрыва: повтор команды убирает оба своих остатка, чужие файлы папки прежние', async () => {
  const task = await create(command(), [await source('kept.txt')]);
  const dir = path.join(root, 'home', 'task-files', task.id);
  const by = command('c-2');
  const { path: from } = await source('note.txt', 'whole');
  let half: string[] = [];
  copying.meanwhile = async () => { half = (await readdir(dir)).filter((name) => name !== 'kept.txt'); };
  let file = '';
  await expect(withTaskDocument(workDb(), by, task.id, from, async (copy) => { file = copy; throw new Error('the database is full'); })).rejects.toThrow('the database is full');
  copying.meanwhile = () => appendFile(from, ' and more');
  await expect(withTaskDocument(workDb(), by, task.id, from, async () => { throw new Error('not reached'); })).rejects.toMatchObject({ data: { code: 'task-file-changed' } });
  copying.meanwhile = null;
  await writeFile(from, 'whole');
  expect([half.length, await readdir(dir)]).toEqual([1, ['kept.txt']]);
  // Хост погиб: недописанная копия и готовая, но не записанная в базу.
  await writeFile(path.join(dir, half[0]!), 'ha');
  await writeFile(file, 'old');
  await withTaskDocument(workDb(), by, task.id, from, (copy) => addTaskDocument(workDb(), by, { taskId: task.id, version: task.version }, { kind: 'attachment', source: copy }));
  expect(readTaskDetails(workDb(), task.id).documents.map((item) => item.path)).toEqual([file]);
  expect([await readFile(file, 'utf8'), (await readdir(dir)).sort()]).toEqual(['whole', [path.basename(file), 'kept.txt'].sort()]);
});
