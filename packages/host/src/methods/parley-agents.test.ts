import { chmod, mkdir, readdir, symlink, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentFileText, AGENT_FILE_STEM, openMemoryDb, PROVIDERS } from '@parley/core';
import type { ProviderEntry } from '@parley/core';
import { METHODS, parleyAgentsMethodSchemas } from '@parley/protocol';
import { isRemoteForbidden } from '@parley/protocol/remote';
import type { Params, Result } from '@parley/protocol';
import { removeHome, tempHome } from '../../test/helpers.js';
import type { RequestInfo } from '../context.js';
import { RUN_MINUTES_DEFAULT } from '../parley-agents/run-executor.js';
import type { RunHandle, RunRequest, RunResult } from '../parley-agents/run-executor.js';
import { createAgentRuns } from '../parley-agents/runs.js';
import { AGENT_RUN_TASK_MAX, agentRunTaskHasNul, createParleyAgentsHandlers } from './parley-agents.js';

let home: string;
let broadcast: ReturnType<typeof vi.fn>;
let handlers: ReturnType<typeof createParleyAgentsHandlers>;

beforeEach(async () => {
  home = await tempHome();
  broadcast = vi.fn();
  handlers = createParleyAgentsHandlers(home);
});
afterEach(async () => { await removeHome(home); });

const request = (): RequestInfo => ({ client: {} as RequestInfo['client'], host: { broadcast } as unknown as RequestInfo['host'] });
async function call<M extends 'agents.list' | 'agents.get' | 'agents.save' | 'agents.delete'>(method: M, params: Params<M>): Promise<Result<M>> {
  // Параметры проходят ту же схему, что и на проводе: ошибка параметров бросается до обработчика.
  const parsed = METHODS[method].parse(params) as Params<M>;
  return (handlers[method] as unknown as (p: Params<M>, r: RequestInfo) => Promise<Result<M>>)(parsed, request());
}
const dir = () => path.join(home, 'agents');
const save = (over: Partial<Params<'agents.save'>> = {}): Params<'agents.save'> => ({
  stem: 'reviewer', name: 'Reviewer', description: 'Reviews diffs', tools: ['files'], instructions: 'Read the diff.\n', replace: false, ...over,
});

describe('agents.* хоста', () => {
  it('save создаёт файл 0600 в папке 0700 с текстом agentFileText', async () => {
    const result = await call('agents.save', save());
    expect(result).toEqual({ status: 'saved', id: 'parley:reviewer' });
    const file = path.join(dir(), 'reviewer.md');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(dir())).mode & 0o777).toBe(0o700);
    expect(await readFile(file, 'utf8')).toBe(agentFileText({ name: 'Reviewer', description: 'Reviews diffs', tools: ['files'], instructions: 'Read the diff.\n' }));
    // Временных файлов в папке не осталось.
    expect(await readdir(dir())).toEqual(['reviewer.md']);
  });

  it('повторный save без replace даёт exists и не трогает файл; с replace файл заменён', async () => {
    await call('agents.save', save());
    const file = path.join(dir(), 'reviewer.md');
    const before = await readFile(file, 'utf8');
    broadcast.mockClear();
    expect(await call('agents.save', save({ name: 'Other' }))).toEqual({ status: 'exists' });
    expect(await readFile(file, 'utf8')).toBe(before);
    expect(broadcast).not.toHaveBeenCalled();
    expect(await readdir(dir())).toEqual(['reviewer.md']);
    expect(await call('agents.save', save({ name: 'Other', replace: true }))).toEqual({ status: 'saved', id: 'parley:reviewer' });
    expect(await readFile(file, 'utf8')).toContain('name: "Other"');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(dir())).toEqual(['reviewer.md']);
  });

  it('неверные поля — ошибка параметров, файла нет', async () => {
    const bad: Array<Partial<Params<'agents.save'>>> = [
      { stem: '../x' }, { stem: '' }, { name: '' }, { name: 'x'.repeat(81) }, { description: 'y'.repeat(301) },
      { tools: ['bash' as 'files'] }, { instructions: '' }, { replace: undefined as unknown as boolean },
    ];
    for (const over of bad) await expect(call('agents.save', save(over)), JSON.stringify(over)).rejects.toThrow();
    await expect(readdir(dir())).rejects.toMatchObject({ code: 'ENOENT' });
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('текст, который каталог отверг бы (управляющий символ, пробельные инструкции), не записывается', async () => {
    await expect(call('agents.save', save({ name: 'bad\nname' }))).rejects.toMatchObject({ code: 'bad_request' });
    await expect(call('agents.save', save({ instructions: '   \n' }))).rejects.toMatchObject({ code: 'bad_request' });
    await expect(readdir(dir())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('delete отсутствующего — ok без события; после save и delete уходит agents.changed', async () => {
    expect(await call('agents.delete', { stem: 'ghost' })).toEqual({ ok: true });
    expect(broadcast).not.toHaveBeenCalled();
    await call('agents.save', save());
    expect(broadcast).toHaveBeenLastCalledWith('agents.changed', { what: 'agents' });
    broadcast.mockClear();
    expect(await call('agents.delete', { stem: 'reviewer' })).toEqual({ ok: true });
    expect(broadcast).toHaveBeenCalledWith('agents.changed', { what: 'agents' });
    expect(await readdir(dir())).toEqual([]);
  });

  it('list возвращает агентов и неверные файлы с кодами; get читает полный текст или null', async () => {
    await call('agents.save', save());
    await writeFile(path.join(dir(), 'broken.md'), 'no frontmatter', 'utf8');
    const listed = await call('agents.list', {});
    expect(listed.dir).toBe(dir());
    expect(listed.invalid).toEqual([{ file: 'broken.md', code: 'missing-frontmatter' }]);
    expect(listed.agents).toHaveLength(1);
    expect(listed.agents[0]).toMatchObject({ stem: 'reviewer', id: 'parley:reviewer', name: 'Reviewer', description: 'Reviews diffs', tools: ['files'] });
    expect(listed.agents[0]?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(listed.agents[0]).not.toHaveProperty('instructions');
    const got = await call('agents.get', { stem: 'reviewer' });
    expect(got.agent).toMatchObject({ stem: 'reviewer', instructions: 'Read the diff.\n', hash: listed.agents[0]?.hash });
    expect(await call('agents.get', { stem: 'ghost' })).toEqual({ agent: null });
    expect(await call('agents.get', { stem: 'broken' })).toEqual({ agent: null });
  });

  it('list без папки — пусто', async () => {
    expect(await call('agents.list', {})).toEqual({ dir: dir(), agents: [], invalid: [] });
  });

  it('два save подряд не теряют запись', async () => {
    await Promise.all([call('agents.save', save({ stem: 'a1' })), call('agents.save', save({ stem: 'a2' })), call('agents.save', save({ stem: 'a1', name: 'Twin' }))]);
    const names = (await readdir(dir())).sort();
    expect(names).toEqual(['a1.md', 'a2.md']);
    // Третий save на занятое имя без replace уступил первому.
    expect(await readFile(path.join(dir(), 'a1.md'), 'utf8')).toContain('name: "Reviewer"');
  });

  it('папка agents — ссылка: save отказывает, цель пуста и режим цели не тронут', async () => {
    const target = path.join(home, 'elsewhere');
    await mkdir(target, { mode: 0o755 });
    await chmod(target, 0o755);
    await symlink(target, dir());
    await expect(call('agents.save', save())).rejects.toMatchObject({ code: 'bad_request' });
    expect(await readdir(target)).toEqual([]);
    expect((await stat(target)).mode & 0o777).toBe(0o755);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('delete не трогает папку с именем файла агента', async () => {
    await mkdir(path.join(dir(), 'folder.md'), { recursive: true });
    await expect(call('agents.delete', { stem: 'folder' })).rejects.toMatchObject({ code: 'bad_request' });
    expect((await stat(path.join(dir(), 'folder.md'))).isDirectory()).toBe(true);
  });

  it('образец имени в протоколе совпадает с образцом core; телефону agents.* закрыт', () => {
    const accepts = (value: string) => parleyAgentsMethodSchemas['agents.get'].safeParse({ stem: value }).success;
    for (const value of ['a', 'A_b-1', 'x'.repeat(64), 'x'.repeat(65), '', '-a', '_a', 'a.b', 'a/b', 'а']) {
      expect(accepts(value), value).toBe(AGENT_FILE_STEM.test(value));
    }
    for (const name of ['agents.list', 'agents.get', 'agents.save', 'agents.delete', 'agents.runNow', 'agents.runs', 'agents.run', 'agents.cancelRun']) expect(isRemoteForbidden(name), name).toBe(true);
  });
});

describe('agents.runNow, agents.runs, agents.run, agents.cancelRun', () => {
  const PROJECT = '/projects/alpha';
  type RunMethod = 'agents.runNow' | 'agents.runs' | 'agents.run' | 'agents.cancelRun';

  function setup(over: { ready?: string | null } = {}) {
    const fakes: Array<{ request: RunRequest; end(result: RunResult): void }> = [];
    const execute = vi.fn((request: RunRequest): RunHandle => {
      let resolve: (result: RunResult) => void = () => {};
      const done = new Promise<RunResult>((res) => { resolve = res; });
      fakes.push({ request, end: (result) => resolve(result) });
      return { cancel: () => resolve(result({ state: 'interrupted', summary: 'The run was cancelled.' })), done };
    });
    const runs = createAgentRuns({ db: openMemoryDb(), home, execute });
    const ready = vi.fn<(entry: ProviderEntry) => Promise<string | null>>(async () => over.ready ?? null);
    const providers = vi.fn(async () => ({ claude: PROVIDERS.claude }));
    const projectKnown = vi.fn((projectPath: string) => projectPath === PROJECT);
    const methods = createParleyAgentsHandlers(home, { runs, providers, ready, projectKnown });
    const run = async <M extends RunMethod>(method: M, params: Params<M>): Promise<Result<M>> => {
      const parsed = METHODS[method].parse(params) as Params<M>;
      return (methods[method] as unknown as (p: Params<M>, r: RequestInfo) => Promise<Result<M>>)(parsed, request());
    };
    return { runs, execute, fakes, ready, providers, projectKnown, run };
  }
  const result = (end: RunResult['end'], extra: Partial<RunResult> = {}): RunResult =>
    ({ end, agentHash: 'hash', calls: 0, toolRefs: [], usage: null, providerSessionId: null, ...extra });
  const seed = async (stem = 'reviewer', text = agentFileText({ name: 'Reviewer', description: 'Reviews diffs', tools: ['files'], instructions: 'Read the diff.\n' })) => {
    await mkdir(dir(), { recursive: true });
    await writeFile(path.join(dir(), `${stem}.md`), text, 'utf8');
  };
  const now = (over: Partial<Params<'agents.runNow'>> = {}): Params<'agents.runNow'> =>
    ({ stem: 'reviewer', projectPath: PROJECT, task: 'Check the diff', provider: 'claude', ...over });

  it('без зависимостей запусков методов запусков нет', () => {
    for (const name of ['agents.runNow', 'agents.runs', 'agents.run', 'agents.cancelRun']) expect(handlers).not.toHaveProperty(name);
  });

  it('отказы идут в договорном порядке, у каждого свой код и текст, очередь остаётся пустой', async () => {
    const t = setup();
    // Всё неверно сразу: первым отвечает агент.
    const bad = now({ stem: 'ghost', projectPath: '/elsewhere', provider: 'nope', task: '  ' });
    await expect(t.run('agents.runNow', bad)).rejects.toMatchObject({ code: 'not_found', message: 'The agent "ghost" does not exist' });
    await seed('broken', 'no frontmatter');
    await expect(t.run('agents.runNow', { ...bad, stem: 'broken' })).rejects.toMatchObject({ code: 'bad_request', message: 'The agent file is invalid: missing-frontmatter' });
    await seed();
    await expect(t.run('agents.runNow', { ...bad, stem: 'reviewer' })).rejects.toMatchObject({ code: 'bad_request', message: 'The project is not known to Parley' });
    expect(t.providers).not.toHaveBeenCalled();
    await expect(t.run('agents.runNow', { ...bad, stem: 'reviewer', projectPath: PROJECT })).rejects.toMatchObject({ code: 'bad_request', message: 'Unknown provider: nope' });
    expect(t.ready).not.toHaveBeenCalled();
    await expect(t.run('agents.runNow', now({ task: '  ' }))).rejects.toMatchObject({ code: 'bad_request', message: 'The task must be 1 to 2000 characters' });
    expect(t.ready).toHaveBeenCalledTimes(1);
    expect(t.runs.list({})).toEqual([]);
    expect(t.execute).not.toHaveBeenCalled();
  });

  it('провайдер не готов: ответ несёт причину agentRunReady, записи нет', async () => {
    const t = setup({ ready: 'Update the Claude CLI to 2.1.337 or newer to run agents without a person.' });
    await seed();
    await expect(t.run('agents.runNow', now())).rejects.toMatchObject({ code: 'bad_request', message: 'Update the Claude CLI to 2.1.337 or newer to run agents without a person.' });
    expect(t.ready).toHaveBeenCalledWith(PROVIDERS.claude);
    expect(t.runs.list({})).toEqual([]);
  });

  it('модель: чужая отказывает у двери — до agentRunReady, записи нет; из списка провайдера и без модели — в очереди', async () => {
    const t = setup();
    await seed();
    await seed('other');
    // Слово не из списка провайдера: ответ называет модель и провайдера.
    await expect(t.run('agents.runNow', now({ model: 'gpt-5' }))).rejects.toMatchObject({ code: 'bad_request', message: expect.stringMatching(/^model gpt-5 is not in the list of provider claude; allowed: .*sonnet/) });
    // Значение, которое CLI прочёл бы как флаг, и два слова: отказ той же функции, что у `sessions.create`.
    await expect(t.run('agents.runNow', now({ model: '--help' }))).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('"--help"') });
    await expect(t.run('agents.runNow', now({ model: 'sonnet extra' }))).rejects.toMatchObject({ code: 'bad_request' });
    expect(t.ready).not.toHaveBeenCalled();
    expect(t.runs.list({})).toEqual([]);
    expect(t.execute).not.toHaveBeenCalled();
    // Модель из списка `providers.list` (то же `selectableModels`): в записи именно она.
    const listed = await t.run('agents.runNow', now({ model: 'opus' }));
    expect(t.runs.get(listed.runId)?.model).toBe('opus');
    // Без модели — по умолчанию провайдера: `null`.
    const bare = await t.run('agents.runNow', now({ stem: 'other' }));
    expect(t.runs.get(bare.runId)?.model).toBeNull();
  });

  it('задание: 1–2000 знаков после обрезки, граница в обе стороны; пробелы по краям не пишутся', async () => {
    const t = setup();
    await seed();
    await expect(t.run('agents.runNow', now({ task: '' }))).rejects.toMatchObject({ code: 'bad_request' });
    await expect(t.run('agents.runNow', now({ task: 'x'.repeat(AGENT_RUN_TASK_MAX + 1) }))).rejects.toMatchObject({ code: 'bad_request' });
    expect(t.runs.list({})).toEqual([]);
    const edge = await t.run('agents.runNow', now({ task: ` ${'x'.repeat(AGENT_RUN_TASK_MAX)} ` }));
    expect(t.runs.get(edge.runId)?.task).toBe('x'.repeat(AGENT_RUN_TASK_MAX));
  });

  it('задание со знаком NUL — bad_request, в очередь ничего не попадает; без NUL внутри текста запуск принят', async () => {
    const t = setup();
    await seed();
    expect(agentRunTaskHasNul('a\0b')).toBe(true);
    expect(agentRunTaskHasNul('a b')).toBe(false);
    for (const task of ['a\0b', '\0', `${'x'.repeat(10)}\0`]) {
      await expect(t.run('agents.runNow', now({ task }))).rejects.toMatchObject({ code: 'bad_request', message: 'The task must not contain a NUL character' });
    }
    expect(t.runs.list({})).toEqual([]);
    expect(t.execute).not.toHaveBeenCalled();
    await expect(t.run('agents.runNow', now())).resolves.toHaveProperty('runId');
  });

  it('runNow возвращает id записи в очереди: ручной запуск, хеш не сверяется, предел минут по умолчанию', async () => {
    const t = setup();
    await seed();
    const submit = vi.spyOn(t.runs, 'submit');
    const { runId } = await t.run('agents.runNow', now({ task: '  Check the diff  ', model: 'sonnet' }));
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({
      scheduleId: null, agent: 'reviewer', expectedHash: null, projectPath: PROJECT, task: 'Check the diff',
      provider: 'claude', model: 'sonnet', trigger: 'manual', maxMinutes: RUN_MINUTES_DEFAULT,
    });
    expect(t.runs.get(runId)).toMatchObject({ id: runId, trigger: 'manual', scheduleId: null, agent: 'reviewer', model: 'sonnet', maxMinutes: RUN_MINUTES_DEFAULT });
    // Процесс стартует очередь, а не метод; хеш в запрос исполнителю идёт как «не сверять».
    expect(t.execute).toHaveBeenCalledTimes(1);
    expect(t.fakes[0]?.request).toMatchObject({ runId, expectedHash: null, maxMinutes: RUN_MINUTES_DEFAULT });
    // Без модели в записи `null`.
    await seed('other');
    const second = await t.run('agents.runNow', now({ stem: 'other' }));
    expect(t.runs.get(second.runId)?.model).toBeNull();
  });

  it('второй ручной запуск того же агента — conflict, пока первый в очереди или идёт; после конца снова можно', async () => {
    const t = setup();
    await seed();
    await seed('other');
    const first = await t.run('agents.runNow', now());
    await expect(t.run('agents.runNow', now())).rejects.toMatchObject({ code: 'conflict', message: 'This agent already has a manual run that is queued or going' });
    // Другой агент не мешает: его запись ждёт в очереди.
    const queued = await t.run('agents.runNow', now({ stem: 'other' }));
    expect(t.runs.get(queued.runId)?.state).toBe('queued');
    await expect(t.run('agents.runNow', now({ stem: 'other' }))).rejects.toMatchObject({ code: 'conflict' });
    expect(t.runs.list({})).toHaveLength(2);
    t.fakes[0]?.end(result({ state: 'done', summary: 'ok' }));
    await vi.waitFor(() => expect(t.runs.get(first.runId)?.state).toBe('done'));
    const again = await t.run('agents.runNow', now());
    expect(again.runId).not.toBe(first.runId);
  });

  it('runs не отдаёт toolRefs и лишних полей; run отдаёт toolRefs; обе — только то, что есть в записи', async () => {
    const t = setup();
    await seed();
    const { runId } = await t.run('agents.runNow', now());
    t.fakes[0]?.end(result({ state: 'done', summary: 'All good' }, {
      calls: 2, toolRefs: [{ tool: 'read_file', ok: true, at: 5 }, { tool: 'finish', ok: true, at: 9 }],
      usage: { inputTokens: 10, outputTokens: 20, costUsd: 0.5 },
    }));
    await vi.waitFor(() => expect(t.runs.get(runId)?.state).toBe('done'));
    const row = t.runs.get(runId)!;

    const { runs } = await t.run('agents.runs', {});
    expect(runs).toHaveLength(1);
    expect(runs[0]).not.toHaveProperty('toolRefs');
    expect(runs[0]).toEqual({ ...row, toolRefs: undefined });
    expect(runs[0]).toMatchObject({ state: 'done', summary: 'All good', toolCalls: 2, usage: { inputTokens: 10, outputTokens: 20, costUsd: 0.5 } });

    const { run } = await t.run('agents.run', { runId });
    expect(run).toEqual(row);
    expect(run?.toolRefs).toEqual([{ tool: 'read_file', ok: true, at: 5 }, { tool: 'finish', ok: true, at: 9 }]);
    expect(await t.run('agents.run', { runId: 'ghost' })).toEqual({ run: null });
  });

  it('runs: фильтр по расписанию и предел передаются очереди', async () => {
    const t = setup();
    const list = vi.spyOn(t.runs, 'list');
    await t.run('agents.runs', {});
    await t.run('agents.runs', { scheduleId: 'sch-1', limit: 5 });
    expect(list.mock.calls).toEqual([[{}], [{ scheduleId: 'sch-1', limit: 5 }]]);
    await expect(t.run('agents.runs', { limit: 0 })).rejects.toThrow();
    await expect(t.run('agents.runs', { limit: 201 })).rejects.toThrow();
  });

  it('cancelRun отдаёт то, что вернула очередь: идущий — true и interrupted, чужой id и уже конченный — false', async () => {
    const t = setup();
    await seed();
    const { runId } = await t.run('agents.runNow', now());
    expect(await t.run('agents.cancelRun', { runId })).toEqual({ ok: true });
    await vi.waitFor(() => expect(t.runs.get(runId)?.state).toBe('interrupted'));
    expect(await t.run('agents.cancelRun', { runId })).toEqual({ ok: false });
    expect(await t.run('agents.cancelRun', { runId: 'ghost' })).toEqual({ ok: false });
  });

  it('параметры проходят схему провода: пустые строки и чужие поля не принимаются', () => {
    const schema = parleyAgentsMethodSchemas['agents.runNow'];
    expect(schema.safeParse(now()).success).toBe(true);
    expect(schema.safeParse(now({ stem: '../x' })).success).toBe(false);
    expect(schema.safeParse(now({ projectPath: '' })).success).toBe(false);
    expect(schema.safeParse(now({ provider: '' })).success).toBe(false);
    expect(schema.safeParse(now({ model: '' })).success).toBe(false);
    expect(parleyAgentsMethodSchemas['agents.run'].safeParse({ runId: '' }).success).toBe(false);
    expect(parleyAgentsMethodSchemas['agents.cancelRun'].safeParse({}).success).toBe(false);
  });
});
