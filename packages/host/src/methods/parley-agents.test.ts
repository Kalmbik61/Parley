import { writeFileSync } from 'node:fs';
import { chmod, mkdir, readdir, rm, symlink, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activityOf, addBacklogItem, addSession, boardTake, createWork, markBoardReview, openTaskProject, updateMap, AGENT_COLORS, agentColor, agentFileText, AGENT_FILE_STEM, AGENTS_MAX, BOARD_START_DELAY_MS, BOARD_WAIT_MAX_MS, listAgentProposals, markAgentProposal, openMemoryDb, PROVIDERS, proposeAgent, readParleyAgent, workDb } from '@parley/core';
import type { AgentColor, DispatchRow } from '@parley/core';
import type { ProviderEntry } from '@parley/core';
import { FLOW_TASKS_FEATURE, METHODS, parleyAgentsMethodSchemas, refKey } from '@parley/protocol';
import { isRemoteForbidden } from '@parley/protocol/remote';
import type { Params, Result, SessionRef } from '@parley/protocol';
import { removeHome, tempHome } from '../../test/helpers.js';
import { createDispatchStore } from '../board/dispatch-store.js';
import type { AnyHandler, RequestInfo } from '../context.js';
import { agentSeen } from '../agent/record-seen.js';
import { hostText, type HostText } from '../host-text.js';
import { RUN_MINUTES_DEFAULT } from '../parley-agents/run-executor.js';
import type { RunHandle, RunRequest, RunResult } from '../parley-agents/run-executor.js';
import { createAgentRunReady } from '../parley-agents/run-ready.js';
import { AGENT_RUNS_CONCURRENT, createAgentRuns, RUN_MINUTES_MAX, RUN_SPENT_WINDOW_MS } from '../parley-agents/runs.js';
import type { RunInput } from '../parley-agents/runs.js';
import { nextDue, PAUSE_REASONS, RUN_MINUTES_PER_DAY, SCHEDULE_EVERY_MAX, SCHEDULE_EVERY_MIN, SCHEDULE_EXPIRY_DAYS, SCHEDULES_MAX } from '../parley-agents/schedule-rules.js';
import { createScheduleStore } from '../parley-agents/schedules.js';
import { createScheduler } from '../parley-agents/scheduler.js';
import { AGENT_RUN_TASK_MAX, agentRunTaskHasNul, createParleyAgentsHandlers, pauseReasonsMatchProtocol, scheduleNotice, scheduleNoticeText, watchAgentProposals } from './parley-agents.js';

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
async function call<M extends 'agents.list' | 'agents.get' | 'agents.create' | 'agents.save' | 'agents.delete' | 'agents.proposals' | 'agents.acceptProposal' | 'agents.dismissProposal' | 'agents.returnProposal'>(method: M, params: Params<M>): Promise<Result<M>> {
  // Параметры проходят ту же схему, что и на проводе: ошибка параметров бросается до обработчика.
  const parsed = METHODS[method].parse(params) as Params<M>;
  return (handlers[method] as unknown as (p: Params<M>, r: RequestInfo) => Promise<Result<M>>)(parsed, request());
}
const dir = () => path.join(home, 'agents');
const save = (over: Partial<Params<'agents.save'>> = {}): Params<'agents.save'> => ({
  stem: 'reviewer', name: 'Reviewer', description: 'Reviews diffs', tools: ['files'], instructions: 'Read the diff.\n',
  mode: undefined, color: undefined, provider: undefined, replace: false, ...over,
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
    expect(await call('agents.list', {})).toEqual({ dir: dir(), agents: [], invalid: [], modesReady: ['reads', 'session', 'own'] });
  });

  it('list возвращает modesReady из core', async () => {
    await call('agents.save', save());
    const listed = await call('agents.list', {});
    expect(listed.modesReady).toEqual(['reads', 'session', 'own']);
  });

  it('save с mode, color и provider записывает их; list и get возвращают', async () => {
    const stem = 'session-agent';
    const explicitColor = AGENT_COLORS.find((c) => c !== agentColor(stem)) as AgentColor;
    await call('agents.save', save({
      stem, name: 'Session agent', mode: 'session', color: explicitColor, provider: 'qwen',
    }));
    const file = path.join(dir(), `${stem}.md`);
    const content = await readFile(file, 'utf8');
    expect(content).toContain('mode: session');
    expect(content).toContain(`color: ${explicitColor}`);
    expect(content).toContain('provider: "qwen"');
    const listed = (await call('agents.list', {})).agents.find((a) => a.stem === stem);
    expect(listed).toMatchObject({ mode: 'session', color: explicitColor, provider: 'qwen' });
    const got = await call('agents.get', { stem });
    expect(got.agent).toMatchObject({ mode: 'session', color: explicitColor, provider: 'qwen' });
  });

  it('save с цветом, равным детерминированному, не добавляет ключ color', async () => {
    const stem = 'default-color';
    const defaultColor = agentColor(stem);
    await call('agents.save', save({ stem, name: 'Default color', color: defaultColor }));
    const content = await readFile(path.join(dir(), `${stem}.md`), 'utf8');
    expect(content).not.toContain('color:');
    const got = await call('agents.get', { stem });
    expect(got.agent?.color).toBe(defaultColor);
  });

  it('save без mode, color и provider даёт reads, детерминированный цвет и нет ключа provider', async () => {
    await call('agents.save', save({ stem: 'legacy', name: 'Legacy' }));
    const content = await readFile(path.join(dir(), 'legacy.md'), 'utf8');
    expect(content).not.toContain('mode:');
    expect(content).not.toContain('color:');
    expect(content).not.toContain('provider:');
    const got = await call('agents.get', { stem: 'legacy' });
    expect(got.agent).toMatchObject({ mode: 'reads' });
    expect(got.agent?.color).toBeDefined();
    expect(got.agent).not.toHaveProperty('provider');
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

  const create = (over: Partial<Params<'agents.create'>> = {}): Params<'agents.create'> => ({
    name: 'Commit watcher', description: 'Watches commits', tools: ['files'], instructions: 'Watch commits.\n', ...over,
  });

  it('create выводит stem из имени, пишет файл и шлёт agents.changed', async () => {
    expect(await call('agents.create', create())).toEqual({ stem: 'commit-watcher' });
    expect(await readFile(path.join(dir(), 'commit-watcher.md'), 'utf8')).toBe(agentFileText({
      stem: 'commit-watcher', name: 'Commit watcher', description: 'Watches commits', tools: ['files'], instructions: 'Watch commits.\n',
    }));
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith('agents.changed', { what: 'agents' });
  });

  it('create с кириллическим именем транслитерирует stem', async () => {
    expect(await call('agents.create', create({ name: 'Ревьюер кода' }))).toEqual({ stem: 'revyuer-koda' });
    expect(await readdir(dir())).toEqual(['revyuer-koda.md']);
  });

  it('create без description берёт первую строку инструкций, обрезанную до 300', async () => {
    const instructions = 'First meaningful line.\nSecond line.\n';
    expect(await call('agents.create', create({ description: undefined, instructions }))).toEqual({ stem: 'commit-watcher' });
    const got = await call('agents.get', { stem: 'commit-watcher' });
    expect(got.agent?.description).toBe('First meaningful line.');
  });

  it('returnProposal: письмо автору и пометка; новая версия заменяет карточку; закрытой сессии — отказ без пометки', async () => {
    const { work } = await createWork(home, { title: 'Work' });
    await updateMap(home, work.id, (map) => { addSession(map, { provider: 'claude', label: 'Author', task: 'Draft' }); });
    const draft = { stem: 'helper', name: 'Helper', description: 'Helps', tools: ['files' as const], instructions: 'Help.\n', why: 'Seen often', by: { workId: work.id, sessionId: 's-01' } };
    const { id } = await proposeAgent(draft, home) as { status: 'proposed'; id: string };
    await call('agents.returnProposal', { id, projectPath: home, note: '  Narrow it down  ' });
    expect((await call('agents.proposals', {})).proposals).toMatchObject([{ id, returned: { note: 'Narrow it down' } }]);
    expect(await proposeAgent({ ...draft, instructions: 'Help with one thing.\n' }, home)).toEqual({ status: 'replaced', id });
    expect((await call('agents.proposals', {})).proposals).toMatchObject([{ id, version: 2, instructions: 'Help with one thing.\n' }]);
    await updateMap(home, work.id, (map) => { map.sessions[0]!.lifecycle = 'closed'; });
    await expect(call('agents.returnProposal', { id, projectPath: home, note: 'again' })).rejects.toMatchObject({ code: 'bad_request' });
    expect((await call('agents.proposals', {})).proposals[0]).not.toHaveProperty('returned');
  });

  it('повторный Accept после обрыва пишет в тот же файл, а не заводит второго агента', async () => {
    const { id } = await proposeAgent({ stem: 'half', name: 'Half', description: 'd', tools: [], instructions: 'Do.\n', why: 'w', by: null }, home) as { status: 'pending'; id: string };
    // Обрыв: файл записан, предложение не снято.
    await markAgentProposal(id, 'half', home);
    await call('agents.create', create({ name: 'Half', instructions: 'Do.\n' }));
    await call('agents.acceptProposal', { id });
    expect(await readdir(dir())).toEqual(expect.arrayContaining(['half.md']));
    expect((await readdir(dir())).filter((file) => file.endsWith('.md'))).toEqual(['half.md']);
    expect(await listAgentProposals(home)).toEqual([]);
  });

  it('смена одной модели через save у файла, написанного вручную, не меняет хеш расписаний', async () => {
    await mkdir(dir(), { recursive: true });
    await writeFile(path.join(dir(), 'hand.md'), '---\nname: Hand\ndescription: Reads\ntools: []\n---\nRead.\n', 'utf8');
    const hashOf = async () => { const parsed = await readParleyAgent('hand', home); return parsed?.status === 'valid' ? parsed.agent.hash : null; };
    const before = await hashOf();
    await call('agents.save', save({ stem: 'hand', name: 'Hand', description: 'Reads', tools: [], instructions: 'Read.\n', provider: 'claude', model: 'opus', replace: true }));
    expect(await hashOf()).toBe(before);
  });

  it('пустое описание из формы принимают create, save и acceptProposal: берётся первая строка инструкций', async () => {
    const description = async (stem: string) => (await call('agents.get', { stem })).agent?.description;
    await call('agents.create', create({ description: '', instructions: 'Watch the log.\n' }));
    expect(await description('commit-watcher')).toBe('Watch the log.');
    // Очистить описание у сохранённого агента.
    await call('agents.save', save({ description: 'Own words' }));
    await call('agents.save', save({ description: '', replace: true }));
    expect(await description('reviewer')).toBe('Read the diff.');
    const { id } = await proposeAgent({ stem: 'helper', name: 'Helper', description: 'Helps', tools: ['files'], instructions: 'Help.\n', why: 'Seen often', by: { workId: 'w-1', sessionId: 's-1' } }, home);
    await call('agents.acceptProposal', { id, edit: { description: '' } });
    expect(await description('helper')).toBe('Help.');
  });

  it('create сохраняет mode, color и provider', async () => {
    const explicitColor = AGENT_COLORS.find((c) => c !== agentColor('commit-watcher')) as AgentColor;
    await call('agents.create', create({ mode: 'session', color: explicitColor, provider: 'qwen' }));
    const got = await call('agents.get', { stem: 'commit-watcher' });
    expect(got.agent).toMatchObject({ mode: 'session', color: explicitColor, provider: 'qwen' });
    const content = await readFile(path.join(dir(), 'commit-watcher.md'), 'utf8');
    expect(content).toContain('mode: session');
    expect(content).toContain(`color: ${explicitColor}`);
    expect(content).toContain('provider: "qwen"');
  });

  it('create при занятом имени берёт следующий свободный суффикс', async () => {
    await call('agents.save', save({ stem: 'commit-watcher' }));
    broadcast.mockClear();
    expect(await call('agents.create', create())).toEqual({ stem: 'commit-watcher-2' });
    expect(await readdir(dir())).toEqual(['commit-watcher-2.md', 'commit-watcher.md']);
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it('create при исчерпании имён бросает conflict, не пишет файл', async () => {
    for (let i = 1; i <= 99; i += 1) {
      await call('agents.save', save({ stem: `commit-watcher${i === 1 ? '' : `-${i}`}`, name: `Watcher ${i}` }));
    }
    broadcast.mockClear();
    await expect(call('agents.create', create())).rejects.toMatchObject({ code: 'conflict' });
    expect((await readdir(dir())).length).toBe(99);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('save переименовывает агента, не меняя stem', async () => {
    await call('agents.create', create({ name: 'Commit watcher' }));
    broadcast.mockClear();
    expect(await call('agents.save', {
      stem: 'commit-watcher', name: 'Commit Watcher Renamed', description: 'Still watches', tools: ['files'],
      instructions: 'Watch commits.\n', mode: undefined, color: undefined, provider: undefined, replace: true,
    })).toEqual({ status: 'saved', id: 'parley:commit-watcher' });
    const got = await call('agents.get', { stem: 'commit-watcher' });
    expect(got.agent?.name).toBe('Commit Watcher Renamed');
    expect(got.agent?.stem).toBe('commit-watcher');
  });

  it('образец имени в протоколе совпадает с образцом core; телефону agents.* закрыт', () => {
    const accepts = (value: string) => parleyAgentsMethodSchemas['agents.get'].safeParse({ stem: value }).success;
    for (const value of ['a', 'A_b-1', 'x'.repeat(64), 'x'.repeat(65), '', '-a', '_a', 'a.b', 'a/b', 'а']) {
      expect(accepts(value), value).toBe(AGENT_FILE_STEM.test(value));
    }
    for (const name of ['agents.list', 'agents.get', 'agents.create', 'agents.save', 'agents.delete', 'agents.runNow', 'agents.runs', 'agents.activity', 'agents.run', 'agents.cancelRun', 'agents.schedules', 'agents.saveSchedule', 'agents.setSchedule', 'agents.deleteSchedule', 'agents.proposals', 'agents.acceptProposal', 'agents.dismissProposal', 'agents.returnProposal']) expect(isRemoteForbidden(name), name).toBe(true);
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
    const clock = { at: Date.UTC(2026, 11, 10) };
    const runs = createAgentRuns({ db: openMemoryDb(), home, execute, now: () => clock.at });
    const ready = vi.fn<(entry: ProviderEntry) => Promise<string | null>>(async () => over.ready ?? null);
    const providers = vi.fn(async () => ({ claude: PROVIDERS.claude }));
    const projectKnown = vi.fn((projectPath: string) => projectPath === PROJECT);
    const methods = createParleyAgentsHandlers(home, { runs, providers, ready, projectKnown });
    const run = async <M extends RunMethod>(method: M, params: Params<M>): Promise<Result<M>> => {
      const parsed = METHODS[method].parse(params) as Params<M>;
      return (methods[method] as unknown as (p: Params<M>, r: RequestInfo) => Promise<Result<M>>)(parsed, request());
    };
    const runReads = async (params: Params<'agents.runNow'>) => {
      const reply = await run('agents.runNow', params);
      if (reply.kind !== 'run') throw new Error('Expected a reads run');
      return reply;
    };
    return { runs, execute, fakes, ready, providers, projectKnown, methods, run, runReads, clock };
  }
  const result = (end: RunResult['end'], extra: Partial<RunResult> = {}): RunResult =>
    ({ end, agentHash: 'hash', calls: 0, toolRefs: [], usage: null, providerSessionId: null, ...extra });
  const seed = async (stem = 'reviewer', text = agentFileText({ name: 'Reviewer', description: 'Reviews diffs', tools: ['files'], instructions: 'Read the diff.\n' })) => {
    await mkdir(dir(), { recursive: true });
    await writeFile(path.join(dir(), `${stem}.md`), text, 'utf8');
  };
  type SavedRunParams = Extract<Params<'agents.runNow'>, { stem: string }>;
  const now = (over: Partial<SavedRunParams> = {}): SavedRunParams =>
    ({ stem: 'reviewer', projectPath: PROJECT, task: 'Check the diff', provider: 'claude', ...over });
  const draftNow = (name = 'Reviewer') => ({
    draft: { name, tools: ['files' as const], instructions: 'Only look at the README.' },
    projectPath: PROJECT, task: 'Check the diff', provider: 'claude',
  });

  it('модель и режим берутся из файла, с которым сверен `seen`: подмена на время проверки запуска не даёт', async () => {
    const t = setup();
    const file = (model: string) => agentFileText({ name: 'Reviewer', description: 'Reviews diffs', tools: ['files'], instructions: 'Read the diff.\n', provider: 'claude', model });
    const seen = agentSeen(file('confirmed'));
    await seed('reviewer', file('swapped'));
    // Подтверждённый файл возвращается сразу после чтения: последняя сверка подмены уже не увидит.
    t.projectKnown.mockImplementation(() => { writeFileSync(path.join(dir(), 'reviewer.md'), file('confirmed')); return true; });
    await expect(t.run('agents.runNow', now({ seen }))).rejects.toMatchObject({ code: 'conflict' });
    expect(t.runs.list({})).toEqual([]);
    await seed('reviewer', file('confirmed'));
    const { runId } = await t.runReads(now({ seen }));
    expect(t.runs.get(runId)?.model).toBe('confirmed');
  });

  it('неверный черновик отклоняется до проверок цели и записи в очередь', async () => {
    const t = setup();
    const blank = draftNow('   ');
    const duplicate = draftNow();
    duplicate.draft.tools.push('files');
    for (const params of [blank, duplicate]) {
      await expect(t.run('agents.runNow', params)).rejects.toMatchObject({ code: 'bad_request' });
    }
    expect(t.projectKnown).not.toHaveBeenCalled();
    expect(t.runs.list({})).toEqual([]);
    expect(t.execute).not.toHaveBeenCalled();
  });

  it('черновик уходит исполнителю как текст из записи, не меняет каталог и отображается как (draft)', async () => {
    const t = setup();
    await seed();
    const file = path.join(dir(), 'reviewer.md');
    const original = await readFile(file, 'utf8');
    const { runId } = await t.runReads(draftNow());
    expect(t.runs.get(runId)).toMatchObject({ agent: '~draft', trigger: 'manual', scheduleId: null });
    expect(t.fakes[0]?.request).toMatchObject({
      agent: '~draft',
      draftText: agentFileText({ ...draftNow().draft, description: 'Draft run' }),
    });
    expect(await readdir(dir())).toEqual(['reviewer.md']);
    expect(await readFile(file, 'utf8')).toBe(original);
    const { runs } = await t.run('agents.runs', {});
    expect(runs).toEqual([expect.objectContaining({ id: runId, agent: '(draft)' })]);
    expect(runs[0]).not.toHaveProperty('draftText');
    const { run } = await t.run('agents.run', { runId });
    expect(run?.agent).toBe('(draft)');
    expect(run).not.toHaveProperty('draftText');
    const russian = { client: { name: 'desktop' }, host: { locale: () => 'ru' } } as unknown as RequestInfo;
    const list = t.methods['agents.runs'] as unknown as (p: Params<'agents.runs'>, r: RequestInfo) => Promise<Result<'agents.runs'>>;
    expect((await list({}, russian)).runs[0]?.agent).toBe('(черновик)');
  });

  it('один черновик на все имена и проекты: в очереди и при исполнении, но после конца доступен снова', async () => {
    const t = setup();
    t.projectKnown.mockReturnValue(true);
    await seed();
    const manual = await t.runReads(now());
    const first = await t.runReads(draftNow());
    const other = { ...draftNow('Other'), projectPath: '/projects/beta' };
    expect(t.runs.get(first.runId)?.state).toBe('queued');
    await expect(t.run('agents.runNow', other)).rejects.toMatchObject({ code: 'conflict' });
    await expect(t.run('agents.runNow', now())).rejects.toMatchObject({ code: 'conflict' });
    expect(t.runs.list({})).toHaveLength(2);
    expect(t.runs.reservedMinutes()).toBe(2 * RUN_MINUTES_DEFAULT);

    t.fakes[0]!.end(result({ state: 'done', summary: 'manual' }));
    await vi.waitFor(() => expect(t.runs.get(first.runId)?.state).toBe('running'));
    expect(t.runs.get(manual.runId)?.state).toBe('done');
    await expect(t.run('agents.runNow', other)).rejects.toMatchObject({ code: 'conflict' });

    t.clock.at += 2 * 60_000;
    t.fakes[1]!.end(result({ state: 'done', summary: 'draft' }));
    await vi.waitFor(() => expect(t.runs.get(first.runId)?.state).toBe('done'));
    expect(t.runs.spentMinutes(t.clock.at - RUN_SPENT_WINDOW_MS)).toBe(2);
    expect((await t.runReads(other)).runId).not.toBe(first.runId);
  });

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

  it('own и session без согласования формата отклоняются до провайдера и без записи', async () => {
    const t = setup();
    for (const mode of ['session', 'own'] as const) {
      await seed(`agent-${mode}`, agentFileText({ name: 'Future agent', description: 'Future', tools: ['files'], instructions: 'Do it.\n', mode }));
      await expect(t.run('agents.runNow', now({ stem: `agent-${mode}` }))).rejects.toMatchObject({ code: 'bad_request', message: 'Update Parley to run this agent' });
    }
    expect(t.providers).not.toHaveBeenCalled();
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

  it('модель: негодная форма отказывает у двери — до agentRunReady, записи нет; любая годная и без модели — в очереди', async () => {
    const t = setup();
    await seed();
    await seed('other');
    // Значение, которое CLI прочёл бы как флаг, и два слова: отказ по форме, как у `sessions.create`.
    await expect(t.run('agents.runNow', now({ model: '--help' }))).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('"--help"') });
    await expect(t.run('agents.runNow', now({ model: 'sonnet extra' }))).rejects.toMatchObject({ code: 'bad_request' });
    expect(t.ready).not.toHaveBeenCalled();
    expect(t.runs.list({})).toEqual([]);
    expect(t.execute).not.toHaveBeenCalled();
    // Список вендора — подсказка: свой id доходит до записи.
    const listed = await t.runReads(now({ model: 'my-own-model' }));
    expect(t.runs.get(listed.runId)?.model).toBe('my-own-model');
    // Без модели — по умолчанию провайдера: `null`.
    const bare = await t.runReads(now({ stem: 'other' }));
    expect(t.runs.get(bare.runId)?.model).toBeNull();
  });

  it('«Run now» без своей модели берёт модель агента только на его провайдере', async () => {
    const t = setup();
    const text = (model: string) => agentFileText({ name: 'Reviewer', description: 'Reviews diffs', tools: ['files'], instructions: 'Read.\n', provider: 'claude', model });
    await seed('reviewer', text('agent-model'));
    await seed('other', text('agent-model'));
    const inherited = await t.runReads(now());
    expect(t.runs.get(inherited.runId)?.model).toBe('agent-model');
    const chosen = await t.runReads(now({ stem: 'other', model: 'opus' }));
    expect(t.runs.get(chosen.runId)?.model).toBe('opus');
  });

  it('задание: 1–2000 знаков после обрезки, граница в обе стороны; пробелы по краям не пишутся', async () => {
    const t = setup();
    await seed();
    await expect(t.run('agents.runNow', now({ task: '' }))).rejects.toMatchObject({ code: 'bad_request' });
    await expect(t.run('agents.runNow', now({ task: 'x'.repeat(AGENT_RUN_TASK_MAX + 1) }))).rejects.toMatchObject({ code: 'bad_request' });
    expect(t.runs.list({})).toEqual([]);
    const edge = await t.runReads(now({ task: ` ${'x'.repeat(AGENT_RUN_TASK_MAX)} ` }));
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
    const { runId } = await t.runReads(now({ task: '  Check the diff  ', model: 'sonnet' }));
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
    const second = await t.runReads(now({ stem: 'other' }));
    expect(t.runs.get(second.runId)?.model).toBeNull();
  });

  it('второй ручной запуск того же агента — conflict, пока первый в очереди или идёт; после конца снова можно', async () => {
    const t = setup();
    await seed();
    await seed('other');
    const first = await t.runReads(now());
    await expect(t.run('agents.runNow', now())).rejects.toMatchObject({ code: 'conflict', message: 'This agent already has a manual run that is queued or going' });
    // Другой агент не мешает: его запись ждёт в очереди.
    const queued = await t.runReads(now({ stem: 'other' }));
    expect(t.runs.get(queued.runId)?.state).toBe('queued');
    await expect(t.run('agents.runNow', now({ stem: 'other' }))).rejects.toMatchObject({ code: 'conflict' });
    expect(t.runs.list({})).toHaveLength(2);
    t.fakes[0]?.end(result({ state: 'done', summary: 'ok' }));
    await vi.waitFor(() => expect(t.runs.get(first.runId)?.state).toBe('done'));
    const again = await t.runReads(now());
    expect(again.runId).not.toBe(first.runId);
  });

  it('runs не отдаёт toolRefs и лишних полей; run отдаёт toolRefs; обе — только то, что есть в записи', async () => {
    const t = setup();
    await seed();
    const { runId } = await t.runReads(now());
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
    const { runId } = await t.runReads(now());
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
    expect(schema.safeParse(draftNow()).success).toBe(true);
    expect(schema.safeParse({ ...draftNow(), stem: 'reviewer' }).success).toBe(false);
    expect(schema.safeParse({ ...draftNow(), draft: { ...draftNow().draft, mode: 'session' } }).success).toBe(false);
    expect(parleyAgentsMethodSchemas['agents.run'].safeParse({ runId: '' }).success).toBe(false);
    expect(parleyAgentsMethodSchemas['agents.cancelRun'].safeParse({}).success).toBe(false);
  });
});

describe('agents.schedules, agents.saveSchedule, agents.setSchedule, agents.deleteSchedule', () => {
  const PROJECT = '/projects/alpha';
  const T0 = Date.UTC(2026, 11, 7, 10, 0, 0);
  const MINUTE = 60_000;
  const DAY = 24 * 60 * MINUTE;
  const iso = (ms: number): string => new Date(ms).toISOString();
  type ScheduleMethod = 'agents.schedules' | 'agents.scheduleHistory' | 'agents.runs' | 'agents.saveSchedule' | 'agents.setSchedule' | 'agents.deleteSchedule' | 'agents.runNow' | 'agents.runScheduleNow';
  const reviewerText = (instructions = 'Read the diff.\n') => agentFileText({ name: 'Reviewer', description: 'Reviews diffs', tools: ['files'], instructions });

  function setup() {
    const clock = { at: T0 };
    const db = openMemoryDb();
    const fakes: Array<{ request: RunRequest; end(result: RunResult): void }> = [];
    const execute = vi.fn((request: RunRequest): RunHandle => {
      let resolve: (result: RunResult) => void = () => {};
      const done = new Promise<RunResult>((res) => { resolve = res; });
      fakes.push({ request, end: (result) => resolve(result) });
      return { cancel: () => resolve({ end: { state: 'interrupted', summary: 'The run was cancelled.' }, agentHash: 'hash', calls: 0, toolRefs: [], usage: null, providerSessionId: null }), done };
    });
    const runs = createAgentRuns({ db, home, execute, now: () => clock.at });
    const store = createScheduleStore(db, () => clock.at);
    const gate: { notReady: string | null } = { notReady: null };
    const registry: Record<string, ProviderEntry> = { claude: PROVIDERS.claude };
    const ready = vi.fn<(entry: ProviderEntry) => Promise<string | null>>(async () => gate.notReady);
    const versions: Record<string, string> = { claude: '2.1.337', codex: '0.177.1', qwen: '0.29.6', kimi: '2.8.1' };
    const version = vi.fn((command: string) => versions[command] ?? null);
    const readsReady = createAgentRunReady({ ready });
    const scheduledProblem = vi.fn<() => Promise<HostText | null>>(async () => null);
    const providers = vi.fn(async () => registry);
    const rearm = vi.fn();
    const dispatch = createDispatchStore(db, () => clock.at);
    const scheduler = createScheduler({
      store, runs, readAgent: stem => readParleyAgent(stem, home),
      ready: async () => null, family: async () => 'claude', runModel: async (_agent, _provider, choice) => choice,
      cards: { alive: () => false, last: () => undefined, start: vi.fn() },
      limits: { get: () => null }, pressure: { current: () => ({ level: 'normal' }) },
      notify: vi.fn(), changed: vi.fn(), now: () => clock.at,
    });
    const methods = createParleyAgentsHandlers(home, {
      runs, providers, ready: readsReady, projectKnown: (projectPath) => projectPath === PROJECT || projectPath === home, activity: { db, dispatch },
      session: { readiness: async () => ({ ok: true }), scheduledProblem, dispatcher: { checkAgentRun: vi.fn(), checkWaiting: vi.fn(), delegate: vi.fn() } },
      schedules: { store, rearm, runNow: scheduler.runNow, now: () => clock.at },
    });
    const addWork = (id: string, projectPath = PROJECT, status = 'active') => db.prepare(`
      INSERT INTO works (project_path, id, title, status, updated_at, work_json, extra_json) VALUES (?, ?, 'Work', ?, ?, '{}', '{}')
    `).run(projectPath, id, status, iso(clock.at));
    const run = async <M extends ScheduleMethod>(method: M, params: Params<M>): Promise<Result<M>> => {
      const parsed = METHODS[method].parse(params) as Params<M>;
      return (methods[method] as unknown as (p: Params<M>, r: RequestInfo) => Promise<Result<M>>)(parsed, request());
    };
    /** Запись очереди расписания с тем же хешем, что расписание. */
    const submitFor = (scheduleId: string | null, over: Partial<RunInput> = {}) => runs.submit({
      scheduleId, agent: 'reviewer', expectedHash: scheduleId === null ? null : 'hash', projectPath: PROJECT, task: 'Check the diff',
      provider: 'claude', model: null, trigger: scheduleId === null ? 'manual' : 'schedule', maxMinutes: 10, ...over,
    });
    return { clock, db, runs, store, dispatch, addWork, gate, registry, ready, version, providers, rearm, methods, run, fakes, execute, submitFor, scheduledProblem };
  }
  const seed = async (stem = 'reviewer', text = reviewerText()) => {
    await mkdir(dir(), { recursive: true });
    await writeFile(path.join(dir(), `${stem}.md`), text, 'utf8');
  };
  const sched = (over: Partial<Params<'agents.saveSchedule'>> = {}): Params<'agents.saveSchedule'> =>
    ({ id: null, agent: 'reviewer', projectPath: PROJECT, task: 'Check the diff', provider: 'claude', model: null, everyMinutes: 30, ...over });
  const changedBroadcasts = () => broadcast.mock.calls.filter(([event]) => event === 'agents.changed');
  const hashOf = async (stem = 'reviewer'): Promise<string> => {
    const parsed = await readParleyAgent(stem, home);
    if (parsed === null || parsed.status !== 'valid') throw new Error('the agent file must be valid in this test');
    return parsed.agent.hash;
  };

  it('без хранилища расписаний методов расписаний нет, методы запусков остаются', () => {
    const runs = createAgentRuns({ db: openMemoryDb(), home, execute: vi.fn() });
    const methods = createParleyAgentsHandlers(home, { runs, providers: async () => ({}), ready: async () => null, projectKnown: () => true });
    for (const name of ['agents.schedules', 'agents.saveSchedule', 'agents.setSchedule', 'agents.deleteSchedule', 'agents.scheduleHistory', 'agents.runScheduleNow']) expect(methods).not.toHaveProperty(name);
    expect(methods).toHaveProperty('agents.runNow');
    expect(pauseReasonsMatchProtocol).toBe(true);
  });

  it('параметры проходят схему провода: пустой id, чужое состояние и чужой stem не принимаются', () => {
    const save = parleyAgentsMethodSchemas['agents.saveSchedule'];
    expect(save.safeParse(sched()).success).toBe(true);
    expect(save.safeParse(sched({ id: 'abc', model: 'opus' })).success).toBe(true);
    for (const bad of [sched({ id: '' }), sched({ agent: '../x' }), sched({ projectPath: '' }), sched({ provider: '' }), sched({ model: '' }), { ...sched(), everyMinutes: '30' }, { ...sched(), model: undefined }]) {
      expect(save.safeParse(bad).success).toBe(false);
    }
    const set = parleyAgentsMethodSchemas['agents.setSchedule'];
    expect(set.safeParse({ id: 'a', state: 'active' }).success).toBe(true);
    expect(set.safeParse({ id: 'a', state: 'running' }).success).toBe(false);
    expect(set.safeParse({ id: '', state: 'paused' }).success).toBe(false);
    expect(parleyAgentsMethodSchemas['agents.deleteSchedule'].safeParse({ id: '' }).success).toBe(false);
  });

  const offer = (over: Record<string, unknown> = {}) => proposeAgent({
    stem: 'digest', name: 'Digest', description: 'Sums up the day', tools: ['git'], instructions: 'Read the log.\n', why: 'Asked twice',
    by: { workId: 'w-1', sessionId: 's-1' }, provider: 'claude', schedule: { when: { every: 60 }, task: 'Sum up', projectPath: PROJECT, workId: 'w-1' }, ...over,
  }, home) as Promise<{ status: 'proposed'; id: string }>;
  const accept = (t: ReturnType<typeof setup>, params: Params<'agents.acceptProposal'>) =>
    (t.methods['agents.acceptProposal'] as unknown as (p: Params<'agents.acceptProposal'>, r: RequestInfo) => Promise<unknown>)(params, request());

  it('предложение с расписанием: агент и расписание создаются вместе; окну, что расписания не показало, — отказ', async () => {
    const t = setup();
    t.addWork('w-1');
    const { id } = await offer();
    await expect(accept(t, { id })).rejects.toMatchObject({ code: 'bad_request' });
    expect(await readParleyAgent('digest', home)).toBeNull();
    await accept(t, { id, schedule: true });
    expect(await readParleyAgent('digest', home)).toMatchObject({ status: 'valid' });
    expect(t.store.list()).toMatchObject([{ agent: 'digest', workId: 'w-1', task: 'Sum up', state: 'active' }]);
    expect(await listAgentProposals(home)).toEqual([]);
  });

  it('отказ расписания не оставляет ни агента, ни расписания; полный доступ сессионному агенту даёт только человек', async () => {
    const t = setup();
    t.addWork('w-1');
    const { id } = await offer({ mode: 'session' });
    await expect(accept(t, { id, schedule: true })).rejects.toMatchObject({ code: 'bad_request' });
    expect(await readParleyAgent('digest', home)).toBeNull();
    expect(t.store.list()).toEqual([]);
    expect(await listAgentProposals(home)).toHaveLength(1);
    await accept(t, { id, schedule: true, fullAccess: true });
    expect(t.store.list()).toMatchObject([{ agent: 'digest', sessionAccess: 'full' }]);
  });

  it('требует работу для session, own и колонок, сохраняет только работу того же проекта', async () => {
    const t = setup();
    await seed();
    t.addWork('w-1');
    t.addWork('w-2', '/elsewhere');
    for (const mode of ['session', 'own'] as const) {
      const agent = `agent-${mode}`;
      await seed(agent, agentFileText({ name: 'Full agent', description: 'Full agent', tools: [], instructions: 'Do it.', mode }));
      const timing = { agent, everyMinutes: 15, ...(mode === 'session' && { sessionAccess: 'full' as const }) };
      await expect(t.run('agents.saveSchedule', sched(timing))).rejects.toMatchObject({ code: 'bad_request' });
      await expect(t.run('agents.saveSchedule', sched({ ...timing, workId: 'w-2' }))).rejects.toMatchObject({ code: 'not_found' });
      const { id } = await t.run('agents.saveSchedule', sched({ ...timing, workId: 'w-1' }));
      expect(t.store.get(id)).toMatchObject({ workId: 'w-1', startWithoutMe: true });
      for (const everyMinutes of [15, 30, 60]) {
        await t.run('agents.saveSchedule', sched({ ...timing, id, workId: 'w-1', everyMinutes, startWithoutMe: false }));
        await t.run('agents.setSchedule', { id, state: 'paused' });
        t.store.update(id, { startWithoutMe: false });
        await t.run('agents.setSchedule', { id, state: 'active' });
        expect(t.store.get(id)).toMatchObject({ state: 'active', everyMinutes, startWithoutMe: true, nextDueAt: iso(T0 + everyMinutes * MINUTE) });
      }
    }
    await expect(t.run('agents.saveSchedule', sched({ kind: 'column', columnKey: 'review' }))).rejects.toMatchObject({ code: 'bad_request' });
    await expect(t.run('agents.saveSchedule', sched({ kind: 'column', agent: 'agent-session', columnKey: 'review', workId: 'w-2' }))).rejects.toMatchObject({ code: 'not_found' });
    expect((await t.run('agents.schedules', {})).schedules.map(({ workId }) => workId)).toEqual(['w-1', 'w-1']);
  });

  it('сохраняет when, имя, Start without me и 30 дней, при Resume продлевает на тот же срок', async () => {
    const t = setup();
    await seed();
    t.addWork('w-1');
    const when = { at: '09:00', days: [1, 2, 3, 4, 5] };
    const { id } = await t.run('agents.saveSchedule', sched({
      kind: 'timer', when, workId: 'w-1', name: '  Morning check  ', startWithoutMe: true, expiresDays: 30,
    }));
    expect((await t.run('agents.schedules', {})).schedules[0]).toMatchObject({
      id, kind: 'timer', when, workId: 'w-1', name: 'Morning check', startWithoutMe: true, expiresDays: 30, everyMinutes: 1440,
      nextDueAt: nextDue(when, T0), expiresAt: iso(T0 + 30 * DAY),
    });
    t.clock.at += DAY;
    await t.run('agents.setSchedule', { id, state: 'paused' });
    await t.run('agents.setSchedule', { id, state: 'active' });
    expect(t.store.get(id)).toMatchObject({ state: 'active', expiresAt: iso(t.clock.at + 30 * DAY), nextDueAt: nextDue(when, t.clock.at) });
  });

  it('Р12 (11.5): правило In progress принимает агента own, Review — нет; возобновление проверяет то же', async () => {
    const t = setup();
    t.addWork('w-1');
    await seed('fixer', agentFileText({ name: 'Bug fixer', description: 'Fixes', tools: [], instructions: 'Fix it.', mode: 'own' }));
    const rule = (columnKey: 'in-progress' | 'review') => sched({ kind: 'column', agent: 'fixer', columnKey, workId: 'w-1', expiresDays: 30 });
    await expect(t.run('agents.saveSchedule', rule('review'))).rejects.toMatchObject({
      code: 'bad_request', message: 'An agent that works on its own can only take cards entering In progress',
    });
    const { id } = await t.run('agents.saveSchedule', rule('in-progress'));
    expect(t.store.get(id)).toMatchObject({ state: 'active', kind: 'column', columnKey: 'in-progress', agent: 'fixer' });
    await t.run('agents.setSchedule', { id, state: 'paused' });
    expect(await t.run('agents.setSchedule', { id, state: 'active' })).toEqual({ ok: true });
    await t.run('agents.setSchedule', { id, state: 'paused' });
    t.store.update(id, { columnKey: 'review' });
    await expect(t.run('agents.setSchedule', { id, state: 'active' })).rejects.toThrow('only take cards entering In progress');
    expect(t.store.get(id)?.state).toBe('paused');
  });

  it('лимит 20 считается только для таймеров, включая правку колонки в таймер', async () => {
    const t = setup();
    await seed();
    t.addWork('w-1');
    for (let i = 0; i < SCHEDULES_MAX; i += 1) await t.run('agents.saveSchedule', sched());
    const rule = sched({ kind: 'column', columnKey: 'review', workId: 'w-1', expiresDays: 30 });
    await expect(t.run('agents.saveSchedule', rule)).rejects.toThrow('works in a session or on its own');
    await seed('reviewer', agentFileText({ name: 'Reviewer', description: 'Reviews diffs', tools: [], instructions: 'Review.', mode: 'session' }));
    const { id } = await t.run('agents.saveSchedule', rule);
    await expect(t.run('agents.saveSchedule', rule)).rejects.toMatchObject({ code: 'conflict' });
    await expect(t.run('agents.saveSchedule', { ...rule, id })).resolves.toEqual({ id });
    expect(t.store.get(id)).toMatchObject({ state: 'active', kind: 'column', columnKey: 'review', workId: 'w-1', everyMinutes: 0, when: null, expiresAt: '', nextDueAt: '' });
    await t.run('agents.setSchedule', { id, state: 'paused' });
    await t.run('agents.setSchedule', { id, state: 'active' });
    expect(t.store.get(id)).toMatchObject({ state: 'active', expiresAt: '', nextDueAt: '' });
    // Агент теперь session: таймер с частотой и согласием, годными для session, доходит до проверки предела.
    await expect(t.run('agents.saveSchedule', sched({ everyMinutes: 1440, startWithoutMe: true, workId: 'w-1', sessionAccess: 'full' })))
      .rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining(String(SCHEDULES_MAX)) });
    await seed();
    await expect(t.run('agents.saveSchedule', sched({ id }))).rejects.toMatchObject({ code: 'conflict' });
    expect(t.store.get(id)?.kind).toBe('column');
  });

  it('сохранение и возобновление в архиве оставляют расписание на паузе', async () => {
    const t = setup();
    await seed();
    t.addWork('w-1', PROJECT, 'archived');
    const { id } = await t.run('agents.saveSchedule', sched({ workId: 'w-1' }));
    expect(t.store.get(id)).toMatchObject({ workId: 'w-1', state: 'paused', pauseReason: 'workspace-archived' });
    await t.run('agents.setSchedule', { id, state: 'active' });
    expect(t.store.get(id)).toMatchObject({ state: 'paused', pauseReason: 'workspace-archived' });
  });

  it('scheduleHistory возвращает только историю своего расписания, оба вида и новые записи первыми', async () => {
    const t = setup();
    await seed();
    expect(t.methods).toHaveProperty('agents.scheduleHistory');
    const first = (await t.run('agents.saveSchedule', sched())).id;
    const second = (await t.run('agents.saveSchedule', sched())).id;
    const record = (scheduleId: string, trigger: DispatchRow['trigger']) => {
      t.clock.at += MINUTE;
      const row = t.dispatch.insert({
        scheduleId, cardProjectPath: PROJECT, workProjectPath: PROJECT, cardId: 'b-001', workId: 'w-1', trigger,
        target: { kind: 'role', role: 'parley:reviewer' }, provider: 'claude', model: null, worktree: false, prompt: '',
        state: 'waiting', reason: null, detail: '', startAt: iso(t.clock.at), attempts: 0, retries: 0, returnTo: null,
        returnTries: 0, seenResult: null, seenSummaryHash: null, label: null, runRef: null, lastSeenAt: null, ackAt: null, doneAt: null,
      });
      return { dispatch: row.id, run: t.submitFor(scheduleId).id };
    };
    const old = record(first, 'schedule');
    const other = record(second, 'schedule');
    const recent = record(first, 'rule:review');
    const history = await t.run('agents.scheduleHistory', { scheduleId: first });
    expect(history.runs).toEqual((await t.run('agents.runs', { scheduleId: first })).runs);
    expect(history.runs.map(({ id }) => id)).toEqual([recent.run, old.run]);
    expect(history.dispatches.map(({ id, trigger }) => ({ id, trigger }))).toEqual([
      { id: recent.dispatch, trigger: 'rule:review' }, { id: old.dispatch, trigger: 'schedule' },
    ]);
    expect(history.dispatches[0]).not.toHaveProperty('returnTries');
    expect(await t.run('agents.scheduleHistory', { scheduleId: second })).toMatchObject({
      runs: [{ id: other.run }], dispatches: [{ id: other.dispatch }],
    });
    expect(await t.run('agents.scheduleHistory', { scheduleId: first, limit: 1 })).toEqual({
      runs: history.runs.slice(0, 1), dispatches: history.dispatches.slice(0, 1),
    });
    t.dispatch.update(recent.dispatch, { state: 'done' });
    const { schedules } = await t.run('agents.schedules', {});
    expect(schedules.find(row => row.id === first)).toMatchObject({
      lastDispatch: { id: recent.dispatch, state: 'done' }, aliveDispatchId: old.dispatch, lastRun: { id: recent.run },
    });
    expect(schedules.find(row => row.id === second)).toMatchObject({
      lastDispatch: { id: other.dispatch }, aliveDispatchId: other.dispatch,
    });
  });

  it('saveSchedule отказывает теми же проверками и в том же порядке, что agents.runNow; отказ ничего не меняет', async () => {
    // Дефекты в порядке runNow; на ступени i остаются дефекты i…последний, поэтому ответ показывает, какая проверка сработала первой.
    const good = { stem: 'reviewer', projectPath: PROJECT, task: 'Check the diff', provider: 'claude' } as { stem: string; projectPath: string; task: string; provider: string; model?: string };
    const defects: Array<{ name: string; apply(params: typeof good): void; notReady?: boolean }> = [
      { name: 'agent missing', apply: (params) => { params.stem = 'ghost'; } },
      { name: 'agent invalid', apply: (params) => { params.stem = 'broken'; } },
      { name: 'project unknown', apply: (params) => { params.projectPath = '/elsewhere'; } },
      { name: 'provider unknown', apply: (params) => { params.provider = 'nope'; } },
      { name: 'provider inherited property', apply: (params) => { params.provider = 'constructor'; } },
      { name: 'model', apply: (params) => { params.model = '--help'; } },
      { name: 'not ready', apply: () => {}, notReady: true },
      { name: 'task length', apply: (params) => { params.task = '  '; } },
      { name: 'task NUL', apply: (params) => { params.task = 'a\0b'; } },
    ];
    const t = setup();
    await seed();
    await seed('broken', 'no frontmatter');
    const messages = new Set<string>();
    for (let stage = 0; stage < defects.length; stage += 1) {
      const params = { ...good };
      // Дефекты одного поля (stem, provider) заменяют друг друга: применяются с конца, чтобы в параметрах осталась самая ранняя из оставшихся ступеней.
      for (const defect of defects.slice(stage).reverse()) defect.apply(params);
      t.gate.notReady = defects.slice(stage).some((defect) => defect.notReady === true) ? 'Sign in to Claude first' : null;
      const fromRunNow = await t.run('agents.runNow', params).then(() => null, (error: unknown) => error as { code: string; message: string });
      const fromSchedule = await t.run('agents.saveSchedule', sched({ agent: params.stem, projectPath: params.projectPath, task: params.task, provider: params.provider, model: params.model ?? null })).then(() => null, (error: unknown) => error as { code: string; message: string });
      expect(fromRunNow, defects[stage]?.name).not.toBeNull();
      expect(fromSchedule, defects[stage]?.name).toMatchObject({ code: fromRunNow?.code, message: fromRunNow?.message });
      messages.add(fromSchedule?.message ?? '');
    }
    // Каждая ступень отказывает своим текстом: проверки не слиплись.
    expect(messages.size).toBe(defects.length);
    expect(t.store.list()).toEqual([]);
    expect(t.runs.list({})).toEqual([]);
    expect(t.rearm).not.toHaveBeenCalled();
    expect(changedBroadcasts()).toEqual([]);
  });

  it('интервал и число расписаний проверяются после общих проверок, а не до них', async () => {
    const t = setup();
    await seed();
    await expect(t.run('agents.saveSchedule', sched({ task: '  ', everyMinutes: 1 }))).rejects.toMatchObject({ code: 'bad_request', message: 'The task must be 1 to 2000 characters' });
    await expect(t.run('agents.saveSchedule', sched({ id: 'ghost', everyMinutes: 1 }))).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('whole number of minutes') });
    expect(t.store.list()).toEqual([]);
  });

  it('интервал: границы SCHEDULE_EVERY_MIN…SCHEDULE_EVERY_MAX в обе стороны, только целые', async () => {
    const t = setup();
    await seed();
    const message = `The interval must be a whole number of minutes from ${SCHEDULE_EVERY_MIN} to ${SCHEDULE_EVERY_MAX}`;
    for (const everyMinutes of [SCHEDULE_EVERY_MIN - 1, SCHEDULE_EVERY_MAX + 1, 0, -15, 15.5, Number.MAX_SAFE_INTEGER]) {
      await expect(t.run('agents.saveSchedule', sched({ everyMinutes })), String(everyMinutes)).rejects.toMatchObject({ code: 'bad_request', message });
    }
    expect(t.store.list()).toEqual([]);
    expect(t.rearm).not.toHaveBeenCalled();
    const low = await t.run('agents.saveSchedule', sched({ everyMinutes: SCHEDULE_EVERY_MIN }));
    const high = await t.run('agents.saveSchedule', sched({ everyMinutes: SCHEDULE_EVERY_MAX, expiresDays: 30 }));
    expect(t.store.get(low.id)?.everyMinutes).toBe(SCHEDULE_EVERY_MIN);
    expect(t.store.get(high.id)?.everyMinutes).toBe(SCHEDULE_EVERY_MAX);
  });

  it('save и Resume не обещают первый запуск на границе окончания периода', async () => {
    const t = setup();
    await seed();
    const date = new Date(t.clock.at);
    const at = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    const when = { at, days: [date.getDay() || 7] };
    for (const timing of [{ everyMinutes: SCHEDULE_EVERY_MAX }, { when }]) {
      await expect(t.run('agents.saveSchedule', sched(timing))).rejects.toThrow('Choose 30 days');
    }
    const { id } = await t.run('agents.saveSchedule', sched({ when, expiresDays: 30 }));
    await t.run('agents.setSchedule', { id, state: 'paused' });
    t.store.update(id, { expiresDays: 7 });
    const before = t.store.get(id);
    await expect(t.run('agents.setSchedule', { id, state: 'active' })).rejects.toThrow('Choose 30 days');
    expect(t.store.get(id)).toEqual(before);
  });

  it('Run now по id ставит сохранённый Reads в очередь и сохраняет nextDueAt', async () => {
    const t = setup();
    await seed();
    const { id } = await t.run('agents.saveSchedule', sched({ model: 'opus', task: 'Saved task' }));
    const before = t.store.get(id);
    await expect(t.run('agents.runScheduleNow', { id: 'missing' })).rejects.toMatchObject({ code: 'not_found' });
    const result = await t.run('agents.runScheduleNow', { id });
    expect(result).toMatchObject({ kind: 'run', runId: expect.any(String) });
    expect(t.fakes[0]?.request).toMatchObject({ agent: 'reviewer', projectPath: PROJECT, task: 'Saved task', provider: 'claude', model: 'opus' });
    expect(t.runs.list({ scheduleId: id })[0]).toMatchObject({ trigger: 'schedule', scheduleId: id, agentHash: before?.agentHash });
    expect(t.store.get(id)).toEqual(before);
  });

  it('проект с карточками в базе: окно без flowTasksV1 не запускает агента, которому нужна карточка; Reads запускает', async () => {
    const t = setup();
    t.addWork('w-1', home);
    await seed('fixer', agentFileText({ name: 'Fixer', description: 'Fixes', tools: [], instructions: 'Fix.', mode: 'session' }));
    await seed();
    const card = await t.run('agents.saveSchedule', sched({ projectPath: home, agent: 'fixer', workId: 'w-1', sessionAccess: 'full', startWithoutMe: true }));
    const reads = await t.run('agents.saveSchedule', sched({ projectPath: home }));
    const { id: projectId } = await openTaskProject(workDb(), home);
    workDb().prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(projectId);
    const params = { stem: 'fixer', projectPath: home, provider: 'claude', task: 'Fix', workId: 'w-1', accept: ['run', 'card'] } as Params<'agents.runNow'>;
    const moved = { code: 'conflict', data: { code: 'backlog-moved' } };
    await expect(t.run('agents.runNow', params)).rejects.toMatchObject(moved);
    await expect(t.run('agents.runScheduleNow', { id: card.id })).rejects.toMatchObject(moved);
    expect(workDb().prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({ n: 0 });
    expect(await t.run('agents.runScheduleNow', { id: reads.id })).toMatchObject({ kind: 'run' });
    const flow = { ...request(), client: { features: new Set([FLOW_TASKS_FEATURE]) } as unknown as RequestInfo['client'] };
    await expect((t.methods['agents.runNow'] as AnyHandler)(params as never, flow)).rejects.not.toMatchObject(moved);
  });

  it.each([
    ['codex', 'gpt-6-astra'],
    ['qwen', 'qwen3-coder-plus'],
    ['kimi', 'kimi-k2.5'],
  ] as const)('таймер Reads на %s не сверяет версию, сохраняет модель и запускается по id без профиля Session', async (provider, model) => {
    const t = setup();
    await seed();
    const entry = PROVIDERS[provider];
    t.registry[provider] = entry;
    t.scheduledProblem.mockResolvedValue(hostText('scheduledSessionClaudeTrust'));
    const target = sched({ provider, model });
    const { id } = await t.run('agents.saveSchedule', target);
    expect(t.store.get(id)).toMatchObject({ provider, model, state: 'active' });
    await t.run('agents.setSchedule', { id, state: 'paused' });
    await t.run('agents.setSchedule', { id, state: 'active' });
    const before = t.store.get(id);

    const result = await t.run('agents.runScheduleNow', { id });
    expect(result).toMatchObject({ kind: 'run', runId: expect.any(String) });
    expect(t.runs.list({ scheduleId: id })).toMatchObject([{ scheduleId: id, trigger: 'schedule', provider, model }]);
    expect(t.fakes[0]?.request).toMatchObject({ provider, model });
    expect(t.store.get(id)).toEqual(before);
    expect(t.ready).toHaveBeenCalledWith(entry);
    expect(t.scheduledProblem).not.toHaveBeenCalled();
  });

  it('таймер session требует новое согласие и сохраняет провайдера и модель после проверки доверия', async () => {
    const t = setup();
    t.addWork('w-1');
    await seed('reviewer', agentFileText({ name: 'Reviewer', description: 'Reviews', tools: [], instructions: 'Review.', mode: 'session' }));
    t.registry.qwen = PROVIDERS.qwen;
    const target = sched({ workId: 'w-1', provider: 'qwen', model: 'qwen3-coder-plus', startWithoutMe: true });
    const resave = hostText('scheduleResaveRequired').english;
    await expect(t.run('agents.saveSchedule', target)).rejects.toThrow(resave);
    expect(t.store.list()).toEqual([]);
    const issue = hostText('scheduledSessionClaudeTrust');
    t.scheduledProblem.mockResolvedValueOnce(issue);
    await expect(t.run('agents.saveSchedule', sched({ workId: 'w-1', sessionAccess: 'full' }))).rejects.toThrow(issue.english);
    expect(t.scheduledProblem).toHaveBeenCalledWith(PROVIDERS.claude, PROJECT);
    const { id } = await t.run('agents.saveSchedule', { ...target, sessionAccess: 'full' });
    const saved = t.store.get(id);
    expect(saved).toMatchObject({ sessionAccess: 'full', provider: target.provider, model: target.model });
    await expect(t.run('agents.saveSchedule', { ...target, id, task: 'Old form edit' })).rejects.toThrow(resave);
    expect(t.store.get(id)).toEqual(saved);
    await t.run('agents.setSchedule', { id, state: 'paused' });
    expect(t.store.get(id)).toMatchObject({ state: 'paused', sessionAccess: 'full' });
    await t.run('agents.setSchedule', { id, state: 'active' });
    expect(t.store.get(id)).toMatchObject({ state: 'active', sessionAccess: 'full', provider: target.provider, model: target.model });

    await t.run('agents.saveSchedule', sched({ id, kind: 'column', columnKey: 'review', workId: 'w-1' }));
    expect(t.store.get(id)).toMatchObject({ state: 'active', kind: 'column' });
    expect(t.store.get(id)).not.toHaveProperty('sessionAccess');
  });

  it('показывает старый таймер session на паузе до тика и снимает её только после повторного сохранения', async () => {
    const t = setup();
    t.addWork('w-1');
    await seed();
    await seed('other');
    const { id } = await t.run('agents.saveSchedule', sched({ workId: 'w-1', startWithoutMe: true }));
    const other = await t.run('agents.saveSchedule', sched({ agent: 'other', sessionAccess: 'full' }));
    const before = t.store.get(id);
    const sessionText = agentFileText({ name: 'Reviewer', description: 'Reviews', tools: [], instructions: 'Review.', mode: 'session' });
    await seed('reviewer', sessionText);
    const { schedules } = await t.run('agents.schedules', {});
    expect(schedules.find(row => row.id === id)).toMatchObject({ state: 'paused', pauseReason: 'resave-required' });
    expect(t.store.get(id)).toEqual(before);
    expect(schedules.find(row => row.id === other.id)).toMatchObject({ state: 'active', pauseReason: null });
    expect(t.store.get(other.id)).not.toHaveProperty('sessionAccess');
    const message = hostText('scheduleResaveRequired').english;
    await expect(t.run('agents.setSchedule', { id, state: 'active' })).rejects.toThrow(message);
    expect(t.store.get(id)).toEqual(before);
    await expect(t.run('agents.runScheduleNow', { id })).rejects.toThrow(message);
    expect(t.store.get(id)).toMatchObject({ state: 'paused', pauseReason: 'resave-required' });
    expect(t.store.get(id)).not.toHaveProperty('sessionAccess');
    await seed();
    await expect(t.run('agents.setSchedule', { id, state: 'active' })).rejects.toThrow(message);
    await seed('reviewer', sessionText);
    await expect(t.run('agents.saveSchedule', sched({ id, workId: 'w-1', sessionAccess: 'full' }))).resolves.toEqual({ id });
    expect(t.store.get(id)).toMatchObject({ state: 'active', pauseReason: null, sessionAccess: 'full', agentHash: await hashOf() });
  });

  it('показывает паузу старого таймера Session до первого тика, если файл агента за пределом каталога', async () => {
    const t = setup();
    t.addWork('w-1');
    await seed('z-session', agentFileText({ name: 'Reviewer', description: 'Reviews diffs', tools: [], instructions: 'Review.', mode: 'session' }));
    await seed('z-own', agentFileText({ name: 'Builder', description: 'Builds changes', tools: [], instructions: 'Build.', mode: 'own' }));
    await seed('z-reads');
    const target = sched({ agent: 'z-session', workId: 'w-1', sessionAccess: 'full' });
    const { id: legacy } = await t.run('agents.saveSchedule', target);
    t.store.update(legacy, { sessionAccess: null });
    const { id: approved } = await t.run('agents.saveSchedule', target);
    const { id: reads } = await t.run('agents.saveSchedule', sched({ agent: 'z-reads' }));
    const { id: own } = await t.run('agents.saveSchedule', sched({ agent: 'z-own', workId: 'w-1' }));
    for (const stem of ['z-missing', 'z-invalid']) {
      await seed(stem);
      const { id } = await t.run('agents.saveSchedule', sched({ agent: stem }));
      t.store.update(id, { state: 'paused', pauseReason: 'agent-missing' });
    }
    await rm(path.join(dir(), 'z-missing.md'));
    await seed('z-invalid', 'no frontmatter');
    for (let i = 0; i < AGENTS_MAX; i += 1) await seed(`a-${i}`);
    const catalog = await call('agents.list', {});
    expect(catalog.invalid).toContainEqual({ file: '', code: 'discovery-limit' });
    expect(catalog.agents.map(({ stem }) => stem)).not.toContain('z-session');

    const before = t.store.list();
    const { schedules } = await t.run('agents.schedules', {});
    expect(schedules[0]).toMatchObject({ id: legacy, state: 'paused', pauseReason: 'resave-required', agentName: 'Reviewer' });
    expect(schedules.slice(1, 4).map(({ id, state, pauseReason }) => ({ id, state, pauseReason }))).toEqual([
      { id: approved, state: 'active', pauseReason: null },
      { id: reads, state: 'active', pauseReason: null },
      { id: own, state: 'active', pauseReason: null },
    ]);
    expect(schedules.slice(4).map(({ agent, state, pauseReason }) => ({ agent, state, pauseReason }))).toEqual([
      { agent: 'z-missing', state: 'paused', pauseReason: 'agent-missing' },
      { agent: 'z-invalid', state: 'paused', pauseReason: 'agent-missing' },
    ]);
    expect(t.store.list()).toEqual(before);
  });

  it('saveSchedule пишет расписание: хеш файла, активно, первый срок через интервал, срок действия, предел минут; задание без пробелов по краям', async () => {
    const t = setup();
    await seed();
    const { id } = await t.run('agents.saveSchedule', sched({ task: '  Check the diff  ', model: 'opus', everyMinutes: 45 }));
    expect(t.store.list()).toHaveLength(1);
    expect(t.store.get(id)).toEqual({
      id, agent: 'reviewer', agentHash: await hashOf(), projectPath: PROJECT, task: 'Check the diff', provider: 'claude', model: 'opus',
      when: { every: 45 }, name: null, kind: 'timer', columnKey: null, workId: null, expiresDays: 7, startWithoutMe: false,
      everyMinutes: 45, maxMinutes: RUN_MINUTES_DEFAULT, state: 'active', pauseReason: null,
      nextDueAt: nextDue({ every: 45 }, T0), expiresAt: iso(T0 + SCHEDULE_EXPIRY_DAYS * DAY), failures: 0, createdAt: iso(T0), updatedAt: iso(T0),
    });
    // Первый запуск не в момент сохранения: через интервал (П6).
    expect(Date.parse(t.store.get(id)?.nextDueAt ?? '')).toBe(T0 + 45 * MINUTE);
    expect(t.rearm).toHaveBeenCalledTimes(1);
    expect(changedBroadcasts()).toEqual([['agents.changed', { what: 'schedules' }]]);
    // Запись очереди не создаётся: запускает планировщик.
    expect(t.runs.list({})).toEqual([]);
    // Без модели — `null`.
    const bare = await t.run('agents.saveSchedule', sched());
    expect(t.store.get(bare.id)?.model).toBeNull();
  });

  it('правка существующего: тот же id и createdAt, расписание снова активно со счётчиком ноль и новым сроком; неизвестный id — not_found', async () => {
    const t = setup();
    await seed();
    const { id } = await t.run('agents.saveSchedule', sched());
    t.store.update(id, { state: 'paused', pauseReason: 'failures', failures: 3 });
    t.clock.at = T0 + 3 * DAY;
    t.rearm.mockClear();
    broadcast.mockClear();
    const edited = await t.run('agents.saveSchedule', sched({ id, task: 'Another task', everyMinutes: 60 }));
    expect(edited).toEqual({ id });
    expect(t.store.list()).toHaveLength(1);
    expect(t.store.get(id)).toMatchObject({
      id, task: 'Another task', everyMinutes: 60, state: 'active', pauseReason: null, failures: 0, createdAt: iso(T0),
      updatedAt: iso(t.clock.at), nextDueAt: nextDue({ every: 60 }, t.clock.at), expiresAt: iso(t.clock.at + SCHEDULE_EXPIRY_DAYS * DAY),
    });
    expect(t.rearm).toHaveBeenCalledTimes(1);
    expect(changedBroadcasts()).toEqual([['agents.changed', { what: 'schedules' }]]);

    t.rearm.mockClear();
    broadcast.mockClear();
    await expect(t.run('agents.saveSchedule', sched({ id: 'ghost' }))).rejects.toMatchObject({ code: 'not_found', message: 'The schedule does not exist' });
    expect(t.store.list()).toHaveLength(1);
    expect(t.rearm).not.toHaveBeenCalled();
    expect(changedBroadcasts()).toEqual([]);
  });

  it('правка существующего отменяет ждущий запуск этого расписания до записи новых значений и оставляет идущий и чужие; отказанная правка не отменяет ничего', async () => {
    const t = setup();
    await seed();
    await seed('other');
    const first = (await t.run('agents.saveSchedule', sched())).id;
    const second = (await t.run('agents.saveSchedule', sched({ agent: 'other' }))).id;
    // Слот один: идущий — запуск второго расписания; ждут запуск первого (со старым заданием) и ручной.
    const running = t.submitFor(second, { agent: 'other' });
    const queued = t.submitFor(first);
    const manual = t.submitFor(null);
    expect([running.id, queued.id, manual.id].map((runId) => t.runs.get(runId)?.state)).toEqual(['running', 'queued', 'queued']);

    // Отказ (задание пусто): ни расписание, ни очередь не тронуты.
    const before = t.store.get(first);
    await expect(t.run('agents.saveSchedule', sched({ id: first, task: '  ' }))).rejects.toMatchObject({ code: 'bad_request' });
    await expect(t.run('agents.saveSchedule', sched({ id: first, everyMinutes: 1 }))).rejects.toMatchObject({ code: 'bad_request' });
    await expect(t.run('agents.saveSchedule', sched({ id: 'ghost' }))).rejects.toMatchObject({ code: 'not_found' });
    expect(t.runs.get(queued.id)?.state).toBe('queued');
    expect(t.store.get(first)).toEqual(before);

    // Правка идущего расписания: идущий запуск остаётся.
    t.rearm.mockClear();
    broadcast.mockClear();
    const cancelMany = vi.spyOn(t.runs, 'cancelMany');
    const update = vi.spyOn(t.store, 'update');
    await t.run('agents.saveSchedule', sched({ id: second, agent: 'other', task: 'New task' }));
    expect(t.runs.get(running.id)?.state).toBe('running');
    expect(t.store.get(second)?.task).toBe('New task');

    // Правка первого: ждущий запуск отменён, ручной и идущий остаются, отмена раньше записи новых значений.
    cancelMany.mockClear();
    update.mockClear();
    await t.run('agents.saveSchedule', sched({ id: first, task: 'New task' }));
    expect(t.runs.get(queued.id)?.state).toBe('interrupted');
    expect(t.runs.get(manual.id)?.state).toBe('queued');
    expect(t.runs.get(running.id)?.state).toBe('running');
    expect(cancelMany).toHaveBeenCalledTimes(1);
    expect(cancelMany.mock.invocationCallOrder[0]).toBeLessThan(update.mock.invocationCallOrder[0] as number);
    expect(t.store.get(first)?.task).toBe('New task');
    expect(t.rearm).toHaveBeenCalledTimes(2);
    expect(changedBroadcasts()).toHaveLength(2);
  });

  it('21-е расписание отклонено, правка существующего на пределе проходит', async () => {
    const t = setup();
    await seed();
    const ids: string[] = [];
    for (let i = 0; i < SCHEDULES_MAX; i += 1) ids.push((await t.run('agents.saveSchedule', sched({ task: `Task ${i}` }))).id);
    expect(t.store.list()).toHaveLength(SCHEDULES_MAX);
    t.rearm.mockClear();
    broadcast.mockClear();
    await expect(t.run('agents.saveSchedule', sched({ task: 'One more' }))).rejects.toMatchObject({ code: 'conflict', message: `There can be at most ${SCHEDULES_MAX} schedules. Delete one first` });
    expect(t.store.list()).toHaveLength(SCHEDULES_MAX);
    expect(t.rearm).not.toHaveBeenCalled();
    expect(changedBroadcasts()).toEqual([]);
    await expect(t.run('agents.saveSchedule', sched({ id: ids[3] as string, task: 'Edited' }))).resolves.toEqual({ id: ids[3] });
    expect(t.store.get(ids[3] as string)?.task).toBe('Edited');
    expect(t.store.list()).toHaveLength(SCHEDULES_MAX);
    // После удаления одного место появляется.
    await t.run('agents.deleteSchedule', { id: ids[0] as string });
    await expect(t.run('agents.saveSchedule', sched({ task: 'Now fits' }))).resolves.toHaveProperty('id');
  });

  it('пауза по слову человека: состояние paused, причина human, ждущий запуск расписания отменён, идущий и чужие остаются', async () => {
    const t = setup();
    await seed();
    await seed('other');
    const first = (await t.run('agents.saveSchedule', sched())).id;
    const second = (await t.run('agents.saveSchedule', sched({ agent: 'other' }))).id;
    // Слот один (AGENT_RUNS_CONCURRENT): идущий — запуск второго расписания; ждут запуск первого и ручной.
    expect(AGENT_RUNS_CONCURRENT).toBe(1);
    const running = t.submitFor(second, { agent: 'other' });
    const queued = t.submitFor(first);
    const manual = t.submitFor(null);
    expect([running.id, queued.id, manual.id].map((runId) => t.runs.get(runId)?.state)).toEqual(['running', 'queued', 'queued']);
    t.rearm.mockClear();
    broadcast.mockClear();

    expect(await t.run('agents.setSchedule', { id: first, state: 'paused' })).toEqual({ ok: true });
    expect(t.store.get(first)).toMatchObject({ state: 'paused', pauseReason: 'human' });
    expect(t.runs.get(queued.id)?.state).toBe('interrupted');
    expect(t.runs.get(manual.id)?.state).toBe('queued');
    expect(t.runs.get(running.id)?.state).toBe('running');
    expect(t.rearm).toHaveBeenCalledTimes(1);
    expect(changedBroadcasts()).toEqual([['agents.changed', { what: 'schedules' }]]);

    // Идущий запуск при паузе остаётся: его отменяют в списке запусков.
    await t.run('agents.setSchedule', { id: second, state: 'paused' });
    expect(t.store.get(second)).toMatchObject({ state: 'paused', pauseReason: 'human' });
    expect(t.runs.get(running.id)?.state).toBe('running');
    expect(t.rearm).toHaveBeenCalledTimes(2);
    await expect(t.run('agents.setSchedule', { id: 'ghost', state: 'paused' })).rejects.toMatchObject({ code: 'not_found', message: 'The schedule does not exist' });
  });

  it('пауза по слову человека у расписания, которое уже на паузе, оставляет причину и строку как были; rearm и событие — только если что-то записано или отменено', async () => {
    const t = setup();
    await seed();
    const { id } = await t.run('agents.saveSchedule', sched());
    t.store.update(id, { state: 'paused', pauseReason: 'tool-escape' });
    const before = t.store.get(id);
    t.rearm.mockClear();
    broadcast.mockClear();

    // Ждущих запусков нет: ничего не записано и не отменено — ни rearm, ни события.
    expect(await t.run('agents.setSchedule', { id, state: 'paused' })).toEqual({ ok: true });
    expect(t.store.get(id)).toEqual(before);
    expect(t.rearm).not.toHaveBeenCalled();
    expect(changedBroadcasts()).toEqual([]);

    // Ждущий запуск отменяется, причина остаётся `tool-escape`, строка не переписана; отмена — повод для rearm и события.
    const running = t.submitFor(null);
    const queued = t.submitFor(id);
    expect([running.id, queued.id].map((runId) => t.runs.get(runId)?.state)).toEqual(['running', 'queued']);
    expect(await t.run('agents.setSchedule', { id, state: 'paused' })).toEqual({ ok: true });
    expect(t.runs.get(queued.id)?.state).toBe('interrupted');
    expect(t.runs.get(running.id)?.state).toBe('running');
    expect(t.store.get(id)).toEqual(before);
    expect(t.rearm).toHaveBeenCalledTimes(1);
    expect(changedBroadcasts()).toEqual([['agents.changed', { what: 'schedules' }]]);

    // Активное расписание ставится на паузу как раньше: записано, причина human.
    t.rearm.mockClear();
    broadcast.mockClear();
    const other = (await t.run('agents.saveSchedule', sched({ task: 'Other' }))).id;
    await t.run('agents.setSchedule', { id: other, state: 'paused' });
    expect(t.store.get(other)).toMatchObject({ state: 'paused', pauseReason: 'human' });
    expect(t.rearm).toHaveBeenCalledTimes(2);
  });

  it('возобновление проходит те же проверки, что сохранение, по полям расписания: неизвестный проект и негодная модель отказывают; расписание остаётся на паузе как было', async () => {
    const t = setup();
    await seed();
    const { id } = await t.run('agents.saveSchedule', sched());
    t.store.update(id, { state: 'paused', pauseReason: 'failures', failures: 3 });
    const untouched = () => {
      expect(t.store.get(id)).toEqual(before);
      expect(t.rearm).not.toHaveBeenCalled();
      expect(changedBroadcasts()).toEqual([]);
    };
    let before = t.store.get(id);
    t.rearm.mockClear();
    broadcast.mockClear();
    // Готовность спрашивало уже сохранение: считаем вызовы только возобновления.
    t.ready.mockClear();

    // Работу проекта убрали из Parley.
    t.store.update(id, { projectPath: '/gone' });
    before = t.store.get(id);
    await expect(t.run('agents.setSchedule', { id, state: 'active' })).rejects.toMatchObject({ code: 'bad_request', message: 'The project is not known to Parley' });
    expect(t.ready).not.toHaveBeenCalled();
    untouched();

    // Негодная форма модели: отказ той же функции, что у сохранения и «Run now».
    t.store.update(id, { projectPath: PROJECT, model: '--help' });
    before = t.store.get(id);
    await expect(t.run('agents.setSchedule', { id, state: 'active' })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('"--help"') });
    expect(t.ready).not.toHaveBeenCalled();
    untouched();

    // Задание, негодное правилам «Run now» (строку правили вручную): тот же отказ.
    t.store.update(id, { model: null, task: 'x'.repeat(AGENT_RUN_TASK_MAX + 1) });
    before = t.store.get(id);
    await expect(t.run('agents.setSchedule', { id, state: 'active' })).rejects.toMatchObject({ code: 'bad_request', message: `The task must be 1 to ${AGENT_RUN_TASK_MAX} characters` });
    untouched();

    // Всё исправлено: возобновление проходит.
    t.store.update(id, { task: 'Check the diff' });
    await expect(t.run('agents.setSchedule', { id, state: 'active' })).resolves.toEqual({ ok: true });
    expect(t.store.get(id)).toMatchObject({ state: 'active', pauseReason: null, failures: 0 });
  });

  it('deleteSchedule: строка расписания уходит, ждущий запуск отменён, идущий остаётся, записи запусков и расход целы', async () => {
    const t = setup();
    await seed();
    await seed('other');
    const first = (await t.run('agents.saveSchedule', sched())).id;
    const second = (await t.run('agents.saveSchedule', sched({ agent: 'other' }))).id;
    const running = t.submitFor(second, { agent: 'other' });
    const queued = t.submitFor(first);
    const manual = t.submitFor(null);
    t.clock.at += 4 * MINUTE;
    const spentBefore = t.runs.spentMinutes(t.clock.at - RUN_SPENT_WINDOW_MS);
    t.rearm.mockClear();
    broadcast.mockClear();

    expect(await t.run('agents.deleteSchedule', { id: first })).toEqual({ ok: true });
    expect(t.store.get(first)).toBeNull();
    expect(t.store.get(second)).not.toBeNull();
    expect(t.runs.get(queued.id)?.state).toBe('interrupted');
    expect(t.runs.list({ scheduleId: first }).map((entry) => entry.id)).toEqual([queued.id]);
    expect(t.runs.get(manual.id)?.state).toBe('queued');
    expect(t.rearm).toHaveBeenCalledTimes(1);
    expect(changedBroadcasts()).toEqual([['agents.changed', { what: 'schedules' }]]);

    // Идущий запуск удаляемого расписания: остаётся идти, его запись цела, расход не обнулился.
    await t.run('agents.deleteSchedule', { id: second });
    expect(t.store.get(second)).toBeNull();
    expect(t.runs.get(running.id)?.state).toBe('running');
    expect(t.runs.list({ scheduleId: second })).toHaveLength(1);
    expect(t.runs.spentMinutes(t.clock.at - RUN_SPENT_WINDOW_MS)).toBe(spentBefore);

    // Удалённого нет: ответ тот же, ничего не рассылается.
    t.rearm.mockClear();
    broadcast.mockClear();
    expect(await t.run('agents.deleteSchedule', { id: first })).toEqual({ ok: true });
    expect(t.rearm).not.toHaveBeenCalled();
    expect(changedBroadcasts()).toEqual([]);
  });

  it('возобновление session-таймера после agent-changed принимает новый файл после проверки режима, готовности и частоты', async () => {
    const t = setup();
    t.addWork('w-1');
    const sessionText = (instructions: string, mode: 'session' | 'own' = 'session') =>
      agentFileText({ name: 'Releaser', description: 'Releases', tools: [], instructions, mode });
    await seed('releaser', sessionText('Prepare the release.\n'));
    const { id } = await t.run('agents.saveSchedule', sched({ agent: 'releaser', everyMinutes: 1440, startWithoutMe: true, workId: 'w-1', sessionAccess: 'full' }));
    const pause = () => t.store.update(id, { state: 'paused', pauseReason: 'agent-changed' });

    await seed('releaser', sessionText('Prepare the release and the notes.\n'));
    pause();
    expect(await t.run('agents.setSchedule', { id, state: 'active' })).toEqual({ ok: true });
    expect(t.store.get(id)).toMatchObject({ state: 'active', pauseReason: null, agentHash: await hashOf('releaser') });

    // Режим `own` готов (задача 11.5): новый файл агента `own` расписание принимает так же, как `session`.
    await seed('releaser', sessionText('Own it.\n', 'own'));
    pause();
    expect(await t.run('agents.setSchedule', { id, state: 'active' })).toEqual({ ok: true });
    expect(t.store.get(id)).toMatchObject({ state: 'active', pauseReason: null, agentHash: await hashOf('releaser') });
    expect(t.store.get(id)).not.toHaveProperty('sessionAccess');
    pause();

    await seed('releaser', sessionText('Prepare the release again.\n'));
    t.store.update(id, { everyMinutes: 30, when: { every: 30 } });
    await expect(t.run('agents.setSchedule', { id, state: 'active' })).rejects.toThrow(hostText('scheduleResaveRequired').english);
    expect(t.store.get(id)).toMatchObject({ state: 'paused', everyMinutes: 30 });
  });

  it('возобновление перечитывает хеш, обнуляет счётчик, снимает причину, переносит срок и всегда продлевает срок действия: и неистёкший, и истёкший', async () => {
    const t = setup();
    await seed();
    const { id } = await t.run('agents.saveSchedule', sched({ everyMinutes: 20 }));
    const savedHash = t.store.get(id)?.agentHash;
    await seed('reviewer', reviewerText('Read the diff and the tests.\n'));
    const newHash = await hashOf();
    expect(newHash).not.toBe(savedHash);
    t.store.update(id, { state: 'paused', pauseReason: 'agent-changed', failures: 2 });
    t.clock.at = T0 + 2 * DAY;
    t.rearm.mockClear();
    broadcast.mockClear();

    expect(await t.run('agents.setSchedule', { id, state: 'active' })).toEqual({ ok: true });
    expect(t.store.get(id)).toMatchObject({
      state: 'active', pauseReason: null, failures: 0, agentHash: newHash, nextDueAt: nextDue({ every: 20 }, t.clock.at),
      // срок действия ещё не вышел (7 дней от T0), но возобновление всё равно продлевает его от сейчас
      expiresAt: iso(t.clock.at + SCHEDULE_EXPIRY_DAYS * DAY),
    });
    expect(Date.parse(t.store.get(id)?.expiresAt ?? '')).toBeGreaterThan(T0 + SCHEDULE_EXPIRY_DAYS * DAY);
    expect(t.rearm).toHaveBeenCalledTimes(1);
    expect(changedBroadcasts()).toEqual([['agents.changed', { what: 'schedules' }]]);

    // Истёкший срок: новый — от сейчас.
    t.store.update(id, { state: 'paused', pauseReason: 'expired' });
    t.clock.at = T0 + 9 * DAY;
    await t.run('agents.setSchedule', { id, state: 'active' });
    expect(t.store.get(id)).toMatchObject({ state: 'active', pauseReason: null, expiresAt: iso(t.clock.at + SCHEDULE_EXPIRY_DAYS * DAY), nextDueAt: nextDue({ every: 20 }, t.clock.at) });
  });

  it('возобновление отказывает, если файла агента нет, он неверен или провайдер не может запускать агентов: расписание остаётся на паузе как было', async () => {
    const t = setup();
    await seed();
    const { id } = await t.run('agents.saveSchedule', sched());
    t.store.update(id, { state: 'paused', pauseReason: 'failures', failures: 3 });
    const before = t.store.get(id);
    t.rearm.mockClear();
    broadcast.mockClear();
    const expectUntouched = () => {
      expect(t.store.get(id)).toEqual(before);
      expect(t.rearm).not.toHaveBeenCalled();
      expect(changedBroadcasts()).toEqual([]);
    };

    t.gate.notReady = 'Update the Claude CLI to 2.1.337 or newer to run agents without a person.';
    await expect(t.run('agents.setSchedule', { id, state: 'active' })).rejects.toMatchObject({ code: 'bad_request', message: t.gate.notReady });
    expect(t.ready).toHaveBeenCalledWith(PROVIDERS.claude);
    expectUntouched();
    t.gate.notReady = null;

    delete t.registry.claude;
    await expect(t.run('agents.setSchedule', { id, state: 'active' })).rejects.toMatchObject({ code: 'bad_request', message: 'Unknown provider: claude' });
    expectUntouched();
    t.registry.claude = PROVIDERS.claude;

    await seed('reviewer', 'no frontmatter');
    await expect(t.run('agents.setSchedule', { id, state: 'active' })).rejects.toMatchObject({ code: 'bad_request', message: 'The agent file is invalid: missing-frontmatter' });
    expectUntouched();

    await rm(path.join(dir(), 'reviewer.md'));
    await expect(t.run('agents.setSchedule', { id, state: 'active' })).rejects.toMatchObject({ code: 'not_found', message: 'The agent "reviewer" does not exist' });
    expectUntouched();

    await expect(t.run('agents.setSchedule', { id: 'ghost', state: 'active' })).rejects.toMatchObject({ code: 'not_found', message: 'The schedule does not exist' });
  });

  it('возобновление расписания с негодными числами в строке отказывает, ничего не пишет и не будит планировщик; правка (saveSchedule с id) чинит строку', async () => {
    const t = setup();
    await seed();
    const { id } = await t.run('agents.saveSchedule', sched({ everyMinutes: 30 }));
    const column = { every: 'every_minutes', max: 'max_minutes' } as const;
    // Числа вне границ хранилища (`hasUsableNumbers`): интервал за пределами SCHEDULE_EVERY_MIN…MAX, предел запуска вне 1…RUN_MINUTES_MAX, дробные и нечисловые значения.
    const bad: Array<[keyof typeof column, number | string]> = [
      ['every', SCHEDULE_EVERY_MIN - 1], ['every', SCHEDULE_EVERY_MAX + 1], ['every', 20.5], ['every', 'soon'],
      ['max', 0], ['max', RUN_MINUTES_MAX + 1], ['max', 1.5], ['max', 'long'],
    ];
    for (const [field, value] of bad) {
      t.store.update(id, { state: 'paused', pauseReason: 'failures', failures: 3 });
      t.db.prepare(`UPDATE agent_schedules SET ${column[field]} = ? WHERE id = ?`).run(value, id);
      const before = t.store.get(id);
      expect(before?.state, `${field}=${String(value)} читается как пауза`).toBe('paused');
      t.rearm.mockClear();
      broadcast.mockClear();
      await expect(t.run('agents.setSchedule', { id, state: 'active' }), `${field}=${String(value)}`).rejects.toMatchObject({
        code: 'bad_request', message: 'This schedule has values Parley cannot use. Edit and save it.',
      });
      expect(t.store.get(id), `${field}=${String(value)} строка не тронута`).toEqual(before);
      expect(t.rearm).not.toHaveBeenCalled();
      expect(changedBroadcasts()).toEqual([]);
      // Правка с тем же id пишет проверенные числа и возвращает расписание в работу.
      await t.run('agents.saveSchedule', sched({ id, everyMinutes: 30 }));
      expect(t.store.get(id), `${field}=${String(value)} правка чинит`).toMatchObject({ state: 'active', everyMinutes: 30, maxMinutes: RUN_MINUTES_DEFAULT, pauseReason: null });
    }
  });

  it('schedules: имя агента из файла (null без файла), признак «идёт», последний запуск без toolRefs, потраченное и обещанное порознь', async () => {
    const t = setup();
    await seed();
    await seed('other', agentFileText({ name: 'Other agent', description: 'Other', tools: [], instructions: 'Do it.\n' }));
    const first = (await t.run('agents.saveSchedule', sched())).id;
    const second = (await t.run('agents.saveSchedule', sched({ agent: 'other' }))).id;
    const third = (await t.run('agents.saveSchedule', sched({ agent: 'other', task: 'Third' }))).id;
    await rm(path.join(dir(), 'other.md'));

    // Запуск старше окна расхода не входит в расход (началcя за 25 часов до сейчас).
    t.clock.at = T0 - 25 * 60 * MINUTE;
    const old = t.submitFor(first);
    t.clock.at += 3 * MINUTE;
    t.fakes[0]?.end({ end: { state: 'done', summary: 'Old' }, agentHash: 'hash', calls: 0, toolRefs: [], usage: null, providerSessionId: null });
    await vi.waitFor(() => expect(t.runs.get(old.id)?.state).toBe('done'));

    t.clock.at = T0;
    const running = t.submitFor(first, { maxMinutes: 30 });
    const queued = t.submitFor(second, { agent: 'other', maxMinutes: 7 });
    t.clock.at = T0 + 5 * MINUTE;

    const { schedules, budget } = await t.run('agents.schedules', {});
    expect(schedules.map((entry) => entry.id)).toEqual([first, second, third]);
    expect(schedules.map((entry) => entry.agentName)).toEqual(['Reviewer', null, null]);
    expect(schedules.map((entry) => entry.running)).toEqual([true, true, false]);
    expect(schedules.map((entry) => entry.aliveRunId)).toEqual([running.id, queued.id, null]);
    expect(schedules[2]?.lastRun).toBeNull();
    expect(schedules[0]?.lastRun).not.toHaveProperty('toolRefs');
    expect(schedules[0]?.lastRun).toMatchObject({ id: running.id, state: 'running', scheduleId: first });
    expect(schedules[1]?.lastRun).toMatchObject({ id: queued.id, state: 'queued' });
    // Расписание отдаётся целиком, как оно в хранилище.
    expect(schedules[0]).toMatchObject(t.store.get(first) ?? {});
    // Потрачено: идущий до сейчас (5 минут), запуск прошлых суток не входит. Обещано: остаток идущего (30 − 5) и ждущий целиком (7).
    expect(budget).toEqual({ spentMinutes: 5, reservedMinutes: 25 + 7, limitMinutes: RUN_MINUTES_PER_DAY });
    expect(budget.spentMinutes).toBe(t.runs.spentMinutes(t.clock.at - RUN_SPENT_WINDOW_MS));
    expect(budget.reservedMinutes).toBe(t.runs.reservedMinutes());

    // Пропуск — тоже последняя запись расписания.
    t.runs.skip({ scheduleId: third, agent: 'other', expectedHash: 'hash', projectPath: PROJECT, task: 'Third', provider: 'claude', model: null, trigger: 'schedule', maxMinutes: 10 }, 'daily-budget');
    const again = await t.run('agents.schedules', {});
    expect(again.schedules[2]?.lastRun).toMatchObject({ state: 'skipped', reason: 'daily-budget' });
    expect(again.schedules[2]?.running).toBe(false);
    expect(again.schedules[2]?.aliveRunId).toBeNull();

    // Живой запуск не обязательно последняя запись: за ждущим лёг пропуск, `aliveRunId` всё равно называет ждущий.
    t.runs.skip({ scheduleId: second, agent: 'other', expectedHash: 'hash', projectPath: PROJECT, task: 'Second', provider: 'claude', model: null, trigger: 'schedule', maxMinutes: 10 }, 'previous-run-alive');
    const behind = (await t.run('agents.schedules', {})).schedules[1];
    expect(behind?.lastRun).toMatchObject({ state: 'skipped', reason: 'previous-run-alive' });
    expect(behind?.running).toBe(true);
    expect(behind?.aliveRunId).toBe(queued.id);
  });

  it('schedules без расписаний: пустой список и расход ноль', async () => {
    const t = setup();
    expect(await t.run('agents.schedules', {})).toEqual({ schedules: [], budget: { spentMinutes: 0, reservedMinutes: 0, limitMinutes: RUN_MINUTES_PER_DAY } });
  });

  it('уведомление: Schedule for "<имя>" is paused: <причина>. — для каждой причины своё предложение, tool-escape не обвиняет агента', () => {
    const at = new Date(Date.UTC(2026, 11, 7, 10, 0, 0));
    const texts = PAUSE_REASONS.map((reason) => scheduleNoticeText('Build watcher', reason));
    for (const [index, text] of texts.entries()) {
      expect(text, PAUSE_REASONS[index]).toMatch(/^Schedule for "Build watcher" is paused: [^.]+\.$/);
      expect(text).not.toMatch(/[А-Яа-яЁё]/);
    }
    expect(new Set(texts).size).toBe(PAUSE_REASONS.length);
    expect(scheduleNoticeText('Build watcher', 'failures')).toBe('Schedule for "Build watcher" is paused: it failed 3 times with no successful run in between.');
    expect(scheduleNoticeText('Build watcher', 'agent-changed')).toBe('Schedule for "Build watcher" is paused: the agent file changed after the schedule was saved.');
    expect(scheduleNoticeText('Build watcher', 'agent-missing')).toBe('Schedule for "Build watcher" is paused: the agent file is missing or invalid.');
    expect(scheduleNoticeText('Build watcher', 'needs-human')).toBe('Schedule for "Build watcher" is paused: the agent asked for your attention.');
    expect(scheduleNoticeText('Build watcher', 'expired')).toBe('Schedule for "Build watcher" is paused: its schedule period ended and it stops until you resume it.');
    expect(scheduleNoticeText('Build watcher', 'human')).toBe('Schedule for "Build watcher" is paused: it was paused by you.');
    // Тревога потока: что-то вне инструментов агента, а не «агент сделал»; запуск мог остановить и хук, и чужой сервер MCP самого CLI.
    const escape = scheduleNoticeText('Build watcher', 'tool-escape');
    expect(escape).toBe('Schedule for "Build watcher" is paused: something outside the agent\'s tools ran during a run, so schedules on the same CLI are paused.');
    expect(escape).not.toMatch(/agent (ran|tried|broke|escaped|used|violated)/i);
    expect(scheduleNotice('Build watcher', 'failures', at)).toEqual({ kind: 'agent-schedule-paused', ref: null, text: scheduleNoticeText('Build watcher', 'failures'), at: at.toISOString() });
  });
});

describe('agents.proposals, agents.acceptProposal, agents.dismissProposal', () => {
  const propose = async (stem = 'helper'): Promise<string> => {
    const result = await proposeAgent({ stem, name: 'Helper', description: 'Helps', tools: ['files'], instructions: 'Help.\n', why: 'Seen often', by: { workId: 'w-1', sessionId: 's-1' } }, home);
    if (result.status !== 'pending') throw new Error(result.status);
    return result.id;
  };

  it('proposals отдаёт то, что записал proposeAgent', async () => {
    expect(await call('agents.proposals', {})).toEqual({ proposals: [] });
    const id = await propose();
    const { proposals } = await call('agents.proposals', {});
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ id, stem: 'helper', name: 'Helper', description: 'Helps', tools: ['files'], instructions: 'Help.\n', why: 'Seen often', by: { workId: 'w-1', sessionId: 's-1' } });
    expect(typeof proposals[0]?.createdAt).toBe('string');
  });

  it('accept создаёт файл, снимает предложение и шлёт agents.changed один раз', async () => {
    const id = await propose();
    expect(await call('agents.acceptProposal', { id })).toEqual({ status: 'saved', id: 'parley:helper' });
    expect(await readFile(path.join(dir(), 'helper.md'), 'utf8')).toBe(agentFileText({ name: 'Helper', description: 'Helps', tools: ['files'], instructions: 'Help.\n' }));
    expect(await listAgentProposals(home)).toEqual([]);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith('agents.changed', { what: 'agents' });
  });

  it('событие accept приходит, когда предложения в списке уже нет', async () => {
    const id = await propose();
    const seen: number[] = [];
    broadcast.mockImplementation(() => { void listAgentProposals(home).then((rows) => seen.push(rows.length)); });
    await call('agents.acceptProposal', { id });
    await vi.waitFor(() => expect(seen).toEqual([0]));
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it('accept с edit пишет правленые поля, в том числе другое имя файла', async () => {
    const id = await propose();
    expect(await call('agents.acceptProposal', { id, edit: { stem: 'better', name: 'Better', tools: ['files', 'git'] } })).toEqual({ status: 'saved', id: 'parley:better' });
    expect(await readFile(path.join(dir(), 'better.md'), 'utf8')).toBe(agentFileText({ name: 'Better', description: 'Helps', tools: ['files', 'git'], instructions: 'Help.\n' }));
    expect((await readdir(dir())).sort()).toEqual(['better.md', 'proposals.json']);
    expect(await listAgentProposals(home)).toEqual([]);
  });

  it('accept с edit сохраняет mode, color и provider', async () => {
    const id = await propose();
    expect(await call('agents.acceptProposal', {
      id, edit: { mode: 'session', color: 'olive', provider: 'claude' },
    })).toEqual({ status: 'saved', id: 'parley:helper' });
    const got = await call('agents.get', { stem: 'helper' });
    expect(got.agent).toMatchObject({ mode: 'session', color: 'olive', provider: 'claude' });
    const content = await readFile(path.join(dir(), 'helper.md'), 'utf8');
    expect(content).toContain('mode: session');
    expect(content).toContain('color: olive');
    expect(content).toContain('provider: "claude"');
  });

  it('accept без edit создаёт агента reads с автоматическим цветом', async () => {
    const id = await propose('plain');
    expect(await call('agents.acceptProposal', { id })).toEqual({ status: 'saved', id: 'parley:plain' });
    const got = await call('agents.get', { stem: 'plain' });
    expect(got.agent).toMatchObject({ mode: 'reads' });
    expect(got.agent?.color).toBeDefined();
    expect(got.agent).not.toHaveProperty('provider');
  });

  it('занятое имя принимается под следующим свободным суффиксом, предложение снято и событие приходит', async () => {
    const id = await propose();
    await call('agents.save', save({ stem: 'helper' }));
    broadcast.mockClear();
    expect(await call('agents.acceptProposal', { id })).toEqual({ status: 'saved', id: 'parley:helper-2' });
    expect(await readFile(path.join(dir(), 'helper-2.md'), 'utf8')).toBe(agentFileText({ name: 'Helper', description: 'Helps', tools: ['files'], instructions: 'Help.\n' }));
    expect(await listAgentProposals(home)).toEqual([]);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith('agents.changed', { what: 'agents' });
  });

  it('негодная правка — bad_request, ничего не записано и не снято', async () => {
    const id = await propose();
    await expect(call('agents.acceptProposal', { id, edit: { name: 'bad\nname' } })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(call('agents.acceptProposal', { id, edit: { name: '' } })).rejects.toThrow();
    await expect(call('agents.acceptProposal', { id, edit: { stem: '../x' } })).rejects.toThrow();
    expect(await readdir(dir())).toEqual(['proposals.json']);
    expect(await listAgentProposals(home)).toHaveLength(1);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('dismiss снимает предложение без события; неизвестный номер — not_found у обоих методов', async () => {
    const id = await propose();
    expect(await call('agents.dismissProposal', { id })).toEqual({ ok: true });
    expect(await listAgentProposals(home)).toEqual([]);
    expect(broadcast).not.toHaveBeenCalled();
    await expect(call('agents.dismissProposal', { id })).rejects.toMatchObject({ code: 'not_found' });
    await expect(call('agents.acceptProposal', { id: 'ap-99' })).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('agents.activity', () => {
  const now = Date.UTC(2026, 11, 10, 12);
  const at = (offset: number) => new Date(now + offset).toISOString();

  function fixture() {
    const db = openMemoryDb();
    const dispatch = createDispatchStore(db, () => now);
    const blocked = new Set<string>();
    const held = new Set<string>();
    const setup = createParleyAgentsHandlers(home, {
      runs: createAgentRuns({ db, home, execute: () => { throw new Error('Unexpected execution'); } }),
      providers: async () => ({}), ready: async () => null, projectKnown: () => true,
      activity: {
        db, dispatch, now: () => now,
        activityOf: (ref: SessionRef) => blocked.has(refKey(ref)) ? { ...activityOf(), activity: 'blocked' } as const : null,
        heldFor: (ref: SessionRef) => held.has(refKey(ref)),
      },
    });
    const insertRun = db.prepare(`INSERT INTO agent_runs
      (id, schedule_id, agent, agent_hash, project_path, task, provider, trigger, state, reason, max_minutes, created_at, started_at, ended_at)
      VALUES (?, ?, ?, 'hash', ?, ?, 'claude', ?, ?, ?, 5, ?, ?, ?)`);
    const run = (id: string, state: string, offset: number, over: { reason?: string; agent?: string; scheduleId?: string } = {}) => {
      const started = state === 'queued' ? null : at(offset);
      const ended = state === 'queued' || state === 'running' ? null : at(offset + 1);
      insertRun.run(id, over.scheduleId ?? null, over.agent ?? 'reviewer', home, `Check ${id}`,
        over.scheduleId ? 'schedule' : 'manual', state, over.reason ?? null, at(offset - 1), started, ended);
    };
    const card = (over: Partial<Omit<DispatchRow, 'id' | 'createdAt' | 'updatedAt'>> = {}) => dispatch.insert({
      cardProjectPath: home, workProjectPath: home, cardId: 'b-missing', workId: 'w-1', trigger: 'delegate',
      target: { kind: 'role', role: 'parley:reviewer' }, provider: 'claude', model: null, worktree: false, prompt: '',
      state: 'needs-you', reason: null, detail: '', startAt: at(-30), attempts: 1, retries: 0, returnTo: null,
      returnTries: 0, seenResult: null, seenSummaryHash: null, label: null, runRef: null, lastSeenAt: null, ackAt: null, doneAt: null,
      ...over,
    }).id;
    const activity = async (params: Params<'agents.activity'> = {}) =>
      (setup['agents.activity'] as unknown as (p: Params<'agents.activity'>, r: RequestInfo) => Promise<Result<'agents.activity'>>)(
        METHODS['agents.activity'].parse(params), request(),
      );
    return { db, dispatch, run, card, activity, blocked, held };
  }

  it('shows a refused scheduled request in Runs after the schedule is gone', async () => {
    const t = fixture();
    try {
      const detail = hostText('boardScheduledApprovalDenied');
      const id = t.card({
        cardId: 'b-010', state: 'failed', reason: 'asked-approval', detail: detail.english, detailText: detail.stored!,
        trigger: 'schedule', scheduleId: 'removed-timer', doneAt: at(0),
      });
      expect((await t.activity({ state: 'failed' })).items).toEqual([expect.objectContaining({
        id, state: 'failed', source: { kind: 'schedule' }, reason: 'asked-approval', detail: detail.english, endedAt: at(0),
      })]);
    } finally {
      t.db.close();
    }
  });

  it('объединяет два вида записей, нормализует состояния и показывает черновик', async () => {
    const t = fixture();
    const backlog = await addBacklogItem(home, { title: 'Review card' });
    const waitingCard = t.card({ cardId: backlog.id, runRef: 'w-1/s-2', trigger: 'rule:review' });
    const scheduledCard = t.card({ state: 'waiting', attempts: 0, trigger: 'schedule', scheduleId: 'sc-old', startAt: at(60_000),
      detail: 'Legacy detail' });
    const runStates = [
      ['queued', 'queued'], ['running', 'running'], ['needs_human', 'waits'], ['done', 'done'],
      ['nothing', 'nothing'], ['failed', 'failed'], ['interrupted', 'cancelled'],
    ] as const;
    for (const [state] of runStates) t.run(state, state, -50, { reason: 'cancelled' });
    t.run('restart', 'interrupted', -50, { reason: 'host-restart' });
    t.run('draft', 'needs_human', -20, { agent: '~draft' });
    t.run('scheduled', 'done', -10, { scheduleId: 'sc-old' });
    t.run('skip', 'skipped', -5);
    const cardStates = [
      ['waiting', 'queued'], ['starting', 'running'], ['running', 'running'], ['returning', 'running'],
      ['done', 'done'], ['failed', 'failed'], ['cancelled', 'cancelled'], ['expired', 'failed'],
    ] as const;
    const cards = cardStates.map(([state], i) => t.card({
      state, startAt: at(-100 - i), ...(state === 'done' ? { doneAt: at(-80), trigger: 'run' } : {}),
    }));
    t.card({ target: { kind: 'role', role: 'builtin:executor' } });
    t.card({ target: { kind: 'recipe', recipeId: 'parley:reviewer' } });

    const { items } = await t.activity();
    const states = Object.fromEntries(items.map(({ id, state }) => [id, state]));
    expect(states).toEqual({
      ...Object.fromEntries(runStates), draft: 'waits', scheduled: 'done', restart: 'failed', [waitingCard]: 'waits', [scheduledCard]: 'queued',
      ...Object.fromEntries(cards.map((id, i) => [id, cardStates[i]![1]])),
    });
    expect(items.find(item => item.id === waitingCard)).toEqual({
      kind: 'card', id: waitingCard, provider: 'claude', model: null, agent: 'reviewer', title: 'Review card', source: { kind: 'rule', name: 'Review' },
      state: 'waits', startedAt: at(-30), cardId: backlog.id,
    });
    expect(items.find(item => item.id === 'draft')).toEqual({
      kind: 'run', id: 'draft', provider: 'claude', model: null, agent: '(draft)', title: 'Check draft', source: { kind: 'run' }, state: 'waits',
      startedAt: at(-20), endedAt: at(-19),
    });
    expect(items.find(item => item.id === 'scheduled')?.source).toEqual({ kind: 'schedule' });
    expect(items.find(item => item.id === 'queued')).toMatchObject({ startedAt: at(-51), notStarted: true });
    expect(items.find(item => item.id === scheduledCard)).toMatchObject({ startedAt: at(0), source: { kind: 'schedule' } });
    expect(items.find(item => item.id === cards[4])).toMatchObject({
      title: 'b-missing', source: { kind: 'run' }, endedAt: at(-80),
    });
    expect(items.find(item => item.id === cards[0])?.source).toEqual({ kind: 'card' });
    t.db.close();
  });

  it('читает задачу, отчёт и доступ к точной сессии без кэша окна', async () => {
    const t = fixture();
    try {
      const backlog = await addBacklogItem(home, { title: 'Review card', details: 'First line\n\nSecond line' });
      const work = await createWork(home, { title: 'Work' });
      const other = await createWork(home, { title: 'Other work' });
      const workId = work.work.id;
      const saved = await updateMap(home, workId, map => {
        const normal = addSession(map, { provider: 'claude', label: 'Reviewer', task: 'Review' });
        normal.lifecycle = 'active';
        normal.summary = 'Reviewed the change';
        normal.summarySource = 'agent';
        const own = addSession(map, { provider: 'claude', label: 'Own', task: 'Review', origin: 'board' });
        own.lifecycle = 'active';
        own.workspace = { kind: 'clone', path: path.join(home, 'clone'), branch: 'agent/review', sha: 'abc' };
      });
      const [normal, own] = saved.sessions;
      const sameCard = { cardId: backlog.id, workId };
      const ordinary = t.card({
        ...sameCard, runRef: `${workId}/${normal!.id}`, reason: 'reported-failed', detail: 'Check the second section',
      });
      const isolated = t.card({ ...sameCard, runRef: `${workId}/${own!.id}`, state: 'running' });
      const stale = t.card({ ...sameCard, runRef: `${other.work.id}/${normal!.id}` });
      const captured = t.card({ ...sameCard, runRef: `${workId}/${own!.id}`, state: 'capturing' });
      const { items } = await t.activity();

      expect(items.find(item => item.id === ordinary)).toMatchObject({
        task: 'First line\n\nSecond line', summary: 'Reviewed the change', reason: 'reported-failed', detail: 'Check the second section',
        sessionRef: { projectPath: home, workId, sessionId: normal!.id },
      });
      expect(items.find(item => item.id === isolated)).not.toHaveProperty('sessionRef');
      expect(items.find(item => item.id === stale)).not.toHaveProperty('sessionRef');

      await updateMap(home, workId, map => {
        const session = map.sessions.find(entry => entry.id === own!.id)!;
        session.lifecycle = 'closed';
        session.closedAt = at(0);
      });
      const complete = t.card({ ...sameCard, runRef: `${workId}/${own!.id}`, state: 'done', doneAt: at(0) });
      const refreshed = (await t.activity()).items;
      expect(refreshed.find(item => item.id === captured)).not.toHaveProperty('sessionRef');
      expect(refreshed.find(item => item.id === complete)?.sessionRef).toEqual({
        projectPath: home, workId, sessionId: own!.id,
      });
    } finally {
      t.db.close();
    }
  });

  it('определяет очередь машины, согласие и вопрос до фильтров, счётчиков и лимита', async () => {
    const t = fixture();
    try {
      const { work } = await createWork(home, { title: 'Work' });
      const { sessions: [queued, held, blocked, running] } = await updateMap(home, work.id, map => {
        for (const label of ['Queued', 'Held', 'Blocked', 'Running']) addSession(map, { provider: 'claude', label, task: 'Review card' });
        const [queued, held, blocked, running] = map.sessions;
        queued!.lifecycle = 'pending';
        queued!.queued = { class: 'agent', by: 'board', mode: 'launch', at: at(-40), reason: 'machine-limit', live: 2, limit: 2 };
        held!.lifecycle = 'pending';
        blocked!.lifecycle = running!.lifecycle = 'active';
      });
      const ref = (sessionId: string) => refKey({ projectPath: home, workId: work.id, sessionId });
      t.blocked.add(ref(blocked!.id));
      t.held.add(ref(held!.id));
      const row = (sessionId: string, offset: number) => t.card({
        workId: work.id, startAt: at(offset), runRef: `${work.id}/${sessionId}`, state: 'running',
      });
      const queuedId = row(queued!.id, -10);
      const heldId = row(held!.id, -20);
      const blockedId = row(blocked!.id, -30);
      const runningId = row(running!.id, -40);

      const counts = { running: 1, waits: 2, failed: 0 };
      expect(await t.activity({ state: 'running', limit: 1 })).toEqual({
        items: [expect.objectContaining({ id: runningId, state: 'running' })], counters: counts,
        latestByAgent: { reviewer: 'waits' },
      });
      expect((await t.activity({ state: 'waits', limit: 2 })).items.map(item => item.id)).toEqual([heldId, blockedId]);
      expect((await t.activity({ state: 'queued', limit: 1 })).items).toEqual([
        expect.objectContaining({ id: queuedId, state: 'queued', notStarted: true }),
      ]);
      expect((await t.activity({ limit: 1 })).items[0]?.id).toBe(heldId);

      t.blocked.clear();
      expect((await t.activity({ state: 'running', limit: 1 })).items[0]?.id).toBe(blockedId);
    } finally {
      t.db.close();
    }
  });

  it('не показывает отчёт, сессию и время старта прошлой попытки в очереди повтора', async () => {
    const t = fixture();
    try {
      const { work } = await createWork(home, { title: 'Work' });
      const { sessions: [previous] } = await updateMap(home, work.id, map => {
        const session = addSession(map, { provider: 'claude', label: 'Previous attempt', task: 'Review card' });
        session.lifecycle = 'closed';
        session.closedAt = at(-10);
        session.summary = 'Previous report';
      });
      const lastRun = { workId: work.id, runRef: `${work.id}/${previous!.id}` };
      const manual = t.card({ ...lastRun, state: 'failed', doneAt: at(-10) });
      expect((await t.activity({ state: 'failed' })).items).toEqual([expect.objectContaining({
        id: manual, summary: 'Previous report', sessionRef: { projectPath: home, workId: work.id, sessionId: previous!.id },
      })]);
      t.dispatch.update(manual, { state: 'waiting', startAt: at(30_000), doneAt: null });
      const automatic = t.card({ ...lastRun, state: 'waiting', startAt: at(40_000), retries: 1, reason: 'start-failed' });

      const { items } = await t.activity({ state: 'queued' });
      expect(items.map(item => item.id)).toEqual([automatic, manual]);
      for (const item of items) {
        expect(item).toMatchObject({ startedAt: at(0), notStarted: true });
        expect(item).not.toHaveProperty('sessionRef');
        expect(item).not.toHaveProperty('summary');
        expect(item).not.toHaveProperty('endedAt');
      }
    } finally {
      t.db.close();
    }
  });

  it.each([
    ['отмена до конца отсчёта', 'cancelled', 100, 'cancelled', false],
    ['отмена после отсчёта', 'cancelled', BOARD_START_DELAY_MS + 1, 'cancelled', false],
    ['истечение срока ожидания', 'expired', BOARD_WAIT_MAX_MS + 1, 'failed', false],
    ['отмена после отсчёта с открытой сессией', 'cancelled', BOARD_START_DELAY_MS + 1, 'cancelled', true],
  ] as const)('скрывает прежнюю попытку (%s)', async (_label, state, elapsed, projectedState, previousOpen) => {
    const t = fixture();
    try {
      const { work } = await createWork(home, { title: 'Work' });
      const { sessions: [previous] } = await updateMap(home, work.id, map => {
        const session = addSession(map, {
          provider: 'claude', label: 'Previous attempt', task: 'Review card', origin: 'board',
          role: { source: 'parley', name: 'reviewer' },
        }, at(-60_000));
        session.lifecycle = previousOpen ? 'active' : 'closed';
        session.closedAt = previousOpen ? null : at(-10);
        session.summary = 'Previous report';
        session.resultAt = at(-20);
      });
      const id = t.card({ workId: work.id, runRef: `${work.id}/${previous!.id}`, state: 'failed', doneAt: at(-10) });
      t.dispatch.update(id, { state: 'waiting', startAt: at(BOARD_START_DELAY_MS), createdAt: at(0), doneAt: null });
      if (previousOpen) t.dispatch.update(id, { reason: 'previous-run-open' });
      t.dispatch.update(id, { state, doneAt: at(elapsed), reason: state === 'expired' ? 'waited-too-long' : null });

      const { items } = await t.activity();
      expect(items).toEqual([expect.objectContaining({
        id, state: projectedState, startedAt: at(0), notStarted: true, endedAt: at(elapsed),
      })]);
      expect(items[0]).not.toHaveProperty('sessionRef');
      expect(items[0]).not.toHaveProperty('summary');
    } finally {
      t.db.close();
    }
  });

  it('сохраняет ссылку на сессию, созданную до отмены текущего запуска', async () => {
    const t = fixture();
    try {
      const startAt = at(BOARD_START_DELAY_MS);
      const doneAt = at(BOARD_START_DELAY_MS + 1);
      const { work } = await createWork(home, { title: 'Work' });
      const { sessions: [session] } = await updateMap(home, work.id, map => {
        addSession(map, {
          provider: 'claude', label: 'Current attempt', task: 'Review card', origin: 'board',
          role: { source: 'parley', name: 'reviewer' },
        }, startAt);
      });
      const id = t.card({ workId: work.id, runRef: `${work.id}/${session!.id}`, state: 'starting', startAt });
      t.dispatch.update(id, { state: 'cancelled', doneAt });

      const { items } = await t.activity();
      expect(items).toEqual([expect.objectContaining({
        id, state: 'cancelled', startedAt: startAt, endedAt: doneAt,
        sessionRef: { projectPath: home, workId: work.id, sessionId: session!.id },
      })]);
      expect(items[0]).not.toHaveProperty('notStarted');
    } finally {
      t.db.close();
    }
  });

  it.each(['done', 'running'] as const)('выдаёт состояние %s агента за пределами 200 строк Runs', async state => {
    const t = fixture();
    try {
      t.run('old-wait', 'needs_human', -400);
      t.run('latest', state, -300);
      for (let i = 1; i <= 199; i++) {
        t.run(`other-${i}`, state === 'done' ? 'done' : 'needs_human', -i, { agent: `agent-${i}` });
      }

      const result = await t.activity({ limit: 200 });
      expect(result.items).toHaveLength(200);
      expect(result.items.some(item => item.id === 'old-wait')).toBe(true);
      expect(result.items.some(item => item.id === 'latest')).toBe(false);
      expect(result.latestByAgent?.reviewer).toBe(state);
    } finally {
      t.db.close();
    }
  });

  it('показывает снимок сдачи этой карточки и не подменяет его последующим отчётом', async () => {
    const t = fixture();
    try {
      const first = await addBacklogItem(home, { title: 'First card' });
      const legacy = await addBacklogItem(home, { title: 'Legacy card' });
      const second = await addBacklogItem(home, { title: 'Second card' });
      const { work } = await createWork(home, { title: 'Work' });
      const { sessions: [author, reviewer] } = await updateMap(home, work.id, map => {
        addSession(map, { provider: 'claude', label: 'Author', task: 'Prepare cards' });
        addSession(map, { provider: 'claude', label: 'Reviewer', task: 'Review card' });
      });
      const runRef = `${work.id}/${author!.id}`;
      for (const { id } of [first, legacy, second]) await boardTake(home, id, runRef);
      const { reviewAt: firstReview } = await markBoardReview(home, [first.id, legacy.id], [runRef]);
      const { reviewAt: secondReview } = await markBoardReview(home, [second.id], [runRef]);
      await updateMap(home, work.id, map => {
        const [author, reviewer] = map.sessions;
        author!.summary = 'Second report';
        author!.resultAt = secondReview!;
        author!.boardReports = [
          { cardIds: [first.id], reviewAt: firstReview!, summary: 'First report', artifacts: [] },
          { cardIds: [second.id], reviewAt: secondReview!, summary: 'Second report', artifacts: [] },
        ];
        reviewer!.summary = 'Independent review';
        reviewer!.resultAt = secondReview!;
      });
      const firstRun = t.card({ workId: work.id, cardId: first.id, runRef, state: 'done', doneAt: firstReview! });
      const legacyRun = t.card({ workId: work.id, cardId: legacy.id, runRef, state: 'done', doneAt: firstReview! });
      const secondRun = t.card({ workId: work.id, cardId: second.id, runRef, state: 'done', doneAt: secondReview! });
      const review = t.card({
        workId: work.id, cardId: first.id, runRef: `${work.id}/${reviewer!.id}`, trigger: 'rule:review', state: 'done', doneAt: secondReview!,
      });
      const { items } = await t.activity({ state: 'done' });
      expect(items.find(item => item.id === firstRun)?.summary).toBe('First report');
      expect(items.find(item => item.id === secondRun)?.summary).toBe('Second report');
      expect(items.find(item => item.id === legacyRun)).not.toHaveProperty('summary');
      expect(items.find(item => item.id === review)?.summary).toBe('Independent review');
    } finally {
      t.db.close();
    }
  });

  it('фильтрует до лимита и считает последние сутки по обеим историям независимо от выдачи', async () => {
    const t = fixture();
    const day = RUN_SPENT_WINDOW_MS;
    t.run('boundary', 'needs_human', -day);
    t.run('outside', 'running', -day - 1);
    t.run('failed-run', 'failed', -500);
    const failedCard = t.card({ state: 'failed', startAt: at(-400), doneAt: at(-390) });
    t.card({ state: 'failed', startAt: at(-day - 1) });
    t.card({ state: 'running', startAt: at(-300) });
    t.card();
    t.run('queued', 'queued', -day - 2);
    for (let i = 1; i <= 205; i++) t.run(`done-${i}`, 'done', -i);

    const counts = { running: 1, waits: 2, failed: 2 };
    const limited = await t.activity({ limit: 200 });
    expect(limited.items).toHaveLength(200);
    expect(limited.items.slice(0, 5).map(item => item.state)).toEqual(['waits', 'waits', 'running', 'running', 'queued']);
    expect(limited.items[5]?.id).toBe('done-1');
    expect(limited.counters).toEqual(counts);
    const filtered = await t.activity({ state: 'failed', limit: 1 });
    expect(filtered.items).toEqual([expect.objectContaining({ id: failedCard, state: 'failed' })]);
    expect(filtered.counters).toEqual(counts);
    expect((await t.activity({ state: 'waits' })).items.map(item => item.kind)).toEqual(['card', 'run']);
    t.db.close();
  });
});

describe('model в файле агента', () => {
  it('save пишет model, list отдаёт её; смена только модели не меняет хеш, по которому стоят расписания', async () => {
    await call('agents.save', save({ provider: 'claude', model: 'opus' }));
    const first = (await call('agents.list', {})).agents[0]!;
    expect(first.model).toBe('opus');
    await call('agents.save', save({ provider: 'claude', model: 'my-own', replace: true }));
    const second = (await call('agents.list', {})).agents[0]!;
    expect(second).toMatchObject({ model: 'my-own', hash: first.hash });
  });
});

it('watchAgentProposals: предложение из другого процесса доходит без фокуса окна', async () => {
  const changed = vi.fn();
  const stop = watchAgentProposals(home, changed);
  try {
    await proposeAgent({ stem: 'a', name: 'A', description: 'd', tools: [], instructions: 'i', why: 'w', by: null }, home);
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
  } finally {
    stop();
  }
});
