import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SuggestionKind } from './backlog.js';
import { closeWorkDb, workDb } from './db.js';
import type { BacklogRule } from './project-preferences.js';
import { suggestTask } from './task-agent-commands.js';
import { readTaskBacklog } from './task-backlog-view.js';
import { TASK_HUMAN, acceptTaskSuggestion, createTask } from './task-commands.js';
import { openTaskProject } from './task-store.js';

let root = '';
let projectId = '';
let generation = 0;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-agent-commands-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  await mkdir(path.join(root, 'project'));
  projectId = (await openTaskProject(workDb(), path.join(root, 'project'))).id;
  workDb().prepare("UPDATE task_projects SET mode = 'db', generation = generation + 1 WHERE id = ?").run(projectId);
  generation = 1;
});
afterEach(async () => { closeWorkDb(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

let key = 0;
const suggest = (kind: SuggestionKind, title: string, rule: BacklogRule = 'problems', commandId = `c-${++key}`, actor = 'w-1/s-02') =>
  suggestTask(workDb(), { projectId, commandId, actor, generation }, { kind, title, details: 'Line\r\nnext', why: 'Seen', workId: 'w-1', sessionId: 's-02' }, rule);
const human = () => ({ projectId, commandId: `h-${++key}`, actor: TASK_HUMAN, generation });

it.each([['ask', 'bug', 'pending'], ['ask', 'idea', 'pending'], ['problems', 'bug', 'added'], ['problems', 'debt', 'added'], ['problems', 'idea', 'pending'],
  ['everything', 'idea', 'added']] as const)('правило %s, вид %s: %s, автор и текст сохранены, агент не запущен', async (rule, kind, status) => {
  expect(await suggest(kind, ' Title ', rule)).toMatchObject({ status, id: status === 'added' ? 'b-001' : 'sg-01', repeated: false });
  const { items, suggestions } = readTaskBacklog(workDb(), projectId);
  if (status === 'added') expect([items, suggestions]).toMatchObject([[{ title: 'Title', details: 'Line\nnext', by: 's-02', state: 'backlog' }], []]);
  else expect([items, suggestions]).toMatchObject([[], [{ title: 'Title', details: 'Line\nnext', why: 'Seen', workId: 'w-1', sessionId: 's-02', kind }]]);
  expect(workDb().prepare('SELECT COUNT(*) AS n FROM task_runs').get()).toEqual({ n: 0 });
});

it('открытая карточка и ждущее предложение с тем же названием — дубль, закрытая — нет; номера не повторяются', async () => {
  const { task } = await createTask(workDb(), human(), { title: 'Known' });
  expect(await suggest('bug', 'KNOWN ')).toMatchObject({ status: 'duplicate', id: 'b-001' });
  expect(await suggest('idea', 'Later')).toMatchObject({ status: 'pending', id: 'sg-01' });
  expect(await suggest('bug', 'later')).toMatchObject({ status: 'duplicate', id: 'sg-01' });
  workDb().prepare("UPDATE tasks SET board_column = 'done' WHERE id = ?").run(task.id);
  expect(await suggest('bug', 'Known')).toMatchObject({ status: 'added', id: 'b-002' });
  expect(await acceptTaskSuggestion(workDb(), human(), 'sg-01')).toMatchObject({ status: 'added', number: 'b-003' });
});

it('повтор ключа возвращает прежний ответ и после смены правила; другой ввод, чужой автор и старое поколение отклонены', async () => {
  const first = await suggest('idea', 'Once', 'ask', 'same');
  expect(await suggest('idea', 'Once', 'everything', 'same')).toEqual({ ...first, repeated: true });
  await expect(suggest('idea', 'Other', 'ask', 'same')).rejects.toMatchObject({ code: 'task-conflict' });
  await expect(suggest('bug', 'Spoofed', 'ask', 'c-x', 'w-1/s-03')).rejects.toMatchObject({ code: 'task-forbidden' });
  generation = 0;
  await expect(suggest('bug', 'Old generation')).rejects.toMatchObject({ code: 'task-conflict' });
  expect(readTaskBacklog(workDb(), projectId)).toMatchObject({ items: [], suggestions: [{ id: 'sg-01' }] });
});
