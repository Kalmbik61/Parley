import { chmod, mkdir, readdir, symlink, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentFileText, AGENT_FILE_STEM } from '@parley/core';
import { METHODS, parleyAgentsMethodSchemas } from '@parley/protocol';
import { isRemoteForbidden } from '@parley/protocol/remote';
import type { Params, Result } from '@parley/protocol';
import { removeHome, tempHome } from '../../test/helpers.js';
import type { RequestInfo } from '../context.js';
import { createParleyAgentsHandlers } from './parley-agents.js';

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
    for (const name of ['agents.list', 'agents.get', 'agents.save', 'agents.delete']) expect(isRemoteForbidden(name), name).toBe(true);
  });
});
