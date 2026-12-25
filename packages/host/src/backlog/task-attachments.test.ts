/** Файлы новой задачи: копии, отказ, повтор и обрыв между копированием и записью. База и файлы настоящие, во временном доме. */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachedFiles, closeWorkDb, createTask, openTaskProject, readTaskList, withAttachments, workDb } from '@parley/core';
import type { TaskCommand } from '@parley/core';
import { withTaskFiles } from './task-attachments.js';

let root = '';
let project = '';
let projectId = '';
const command = (commandId = 'c-1'): TaskCommand => ({ projectId, commandId, actor: 'human', generation: 1 });
const source = async (name: string, text = name): Promise<string> => {
  const file = path.join(root, 'in', name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  return file;
};
const create = (by: TaskCommand, sources: readonly string[]) => withTaskFiles(workDb(), by, sources, async (id, files) =>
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

  it('папка, пропавший, слишком большой файл и отказ базы — ни задачи, ни копий', async () => {
    const good = await source('good.txt');
    const big = await source('big.bin');
    await truncate(big, 100 * 1024 * 1024 + 1);
    await mkdir(path.join(root, 'in', 'folder'));
    await symlink('/dev/zero', path.join(root, 'in', 'endless'));
    for (const bad of [big, ...['folder', 'missing', 'endless'].map((name) => path.join(root, 'in', name))]) {
      await expect(create(command(), [good, bad]), bad).rejects.toMatchObject({ code: 'bad_request' });
    }
    await expect(withTaskFiles(workDb(), command(), [good], async () => { throw new Error('the database is full'); })).rejects.toThrow('the database is full');
    expect(await folders()).toEqual([]);
    expect(tasks()).toEqual([]);
    // Тот же ключ после отказа свободен.
    await create(command(), [good]);
    expect(tasks()).toHaveLength(1);
  });

  it('повтор и двойное нажатие дают одну задачу и одну копию; другой набор файлов с тем же ключом — конфликт, копии целы', async () => {
    const file = await source('note.txt', 'first');
    const [one, two] = await Promise.all([create(command(), [file]), create(command(), [file])]);
    expect(two).toEqual(one);
    await rm(file);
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

  it('SIGKILL между копированием и записью: повтор команды начинает с чистой папки', async () => {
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
    const [left] = await folders();
    expect(await readdir(path.join(root, 'home', 'task-files', left!))).toHaveLength(2);
    expect(tasks()).toEqual([]);
    const task = await create(command(), [file]);
    expect(await folders()).toEqual([task.id]);
    expect(await readdir(path.join(root, 'home', 'task-files', task.id))).toEqual(['note.txt']);
  }, 30_000);
});

it('вложением считается только файл в папке задач', () => {
  const inside = path.join(root, 'home', 'task-files', 't-1', 'a b.txt');
  expect(attachedFiles(`@"${inside}" @"/etc/passwd" @"${root}/home/task-files/../parley.db" @"${inside}"`)).toEqual([inside]);
  expect(withAttachments('', [inside])).toBe(`@"${inside}"`);
});
