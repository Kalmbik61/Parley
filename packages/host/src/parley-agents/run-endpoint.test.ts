import { once } from 'node:events';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_RUN_TOOL_NAMES, openMemoryDb } from '@parley/core';
import { silentLog } from '../../test/feed-fakes.js';
import { AGENT_RUN_BODY_LIMIT, AGENT_RUN_PATH, createRunEndpoint, type RunToolReply } from './run-endpoint.js';
import { RUN_TOOL_CALLS_MAX, createRunTokens, type RunAdmission } from './run-tokens.js';
import { createRunJournal } from './runs.js';

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  servers = [];
});

const FILE_TOOLS = ['read_file', 'list_files', 'search_files', 'finish'];
const admission = (runId: string, tools: string[] = FILE_TOOLS): RunAdmission => ({ runId, agent: 'reviewer', projectPath: '/work/app', tools });

/** Исполнитель по умолчанию — `200 {text:'ok'}`. */
const okTool = () => vi.fn(async (): Promise<RunToolReply> => ({ status: 200, body: { text: 'ok' } }));

/** Сервер с маршрутами приёмника — как их подключает сервер хуков: только точный путь, остальное — 404. */
async function boot(tool = okTool(), real?: ReturnType<typeof createRunJournal>) {
  const log = silentLog();
  const tokens = createRunTokens();
  const journal = { beginTool: vi.fn(() => 1), endTool: vi.fn() };
  const endpoint = createRunEndpoint({ log, tokens, tool, journal: real ?? journal });
  const routes = endpoint.routes();
  const server = createServer((req, res) => {
    const route = routes[(req.url ?? '').split('?')[0] ?? ''];
    if (route === undefined) {
      res.writeHead(404).end();
      return;
    }
    route(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (name: string, token: string | null, body: string = '{"a":1}'): Promise<Response> =>
    fetch(`${origin}${AGENT_RUN_PATH}/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
      body,
    });
  return { endpoint, tokens, tool, log, post, origin, journal };
}

const finishBody = JSON.stringify({ outcome: 'done', summary: 'All good.' });

describe('запрос, переживший запуск: настоящий журнал, фильтр запуска уже снят', () => {
  const SECRET = 'sign-in-value-0123456789abcdef';
  /** Журнал с фильтром запуска и его конец, как у исполнителя: токен отозван, фильтр снят. */
  async function setup(tool = okTool()) {
    const db = openMemoryDb();
    // Записи запуска в тесте нет — шаг ссылался бы в пустоту.
    db.exec('PRAGMA foreign_keys = OFF');
    const journal = createRunJournal(db, () => {}, () => {});
    const unredact = journal.redact('run-a', text => text.split(SECRET).join('[redacted]'));
    const booted = await boot(tool, journal);
    const token = booted.tokens.issue(admission('run-a'));
    const endRun = (): void => { booted.tokens.revoke('run-a'); unredact(); };
    return { ...booted, steps: () => journal.listSteps('run-a'), token, endRun, stop: () => journal.stop() };
  }

  it('тело finish пришло после конца запуска — отказ 401, шага нет', async () => {
    const { origin, token, steps, endRun, tokens, stop } = await setup();
    const body = JSON.stringify({ outcome: 'done', summary: `Late ${SECRET}` });
    const arrived = once(servers.at(-1)!, 'request');
    const req = httpRequest(`${origin}${AGENT_RUN_PATH}/finish`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-length': String(Buffer.byteLength(body)) },
    });
    const answered = once(req, 'response');
    req.write(body.slice(0, 10));
    await arrived;
    endRun();
    req.end(body.slice(10));
    const [res] = await answered;
    expect((res as { statusCode: number }).statusCode).toBe(401);
    expect(steps()).toEqual([]);
    expect(tokens.peek('run-a').finish).toBeNull();
    stop();
  });

  it('инструмент ответил после конца запуска — исход и длительность есть, текста ответа нет', async () => {
    let answer: (reply: RunToolReply) => void = () => {};
    let called: () => void = () => {};
    const running = new Promise<void>(resolve => { called = resolve; });
    const tool = okTool();
    tool.mockImplementationOnce(() => { called(); return new Promise<RunToolReply>(resolve => { answer = resolve; }); });
    const { post, token, steps, endRun, stop } = await setup(tool);
    const response = post('read_file', token, '{"path":"a"}');
    await running;
    endRun();
    answer({ status: 200, body: { text: `file with ${SECRET}` } });
    expect((await response).status).toBe(200);
    expect(steps()).toMatchObject([{ tool: 'read_file', ok: true, output: '', durationMs: expect.any(Number) }]);
    stop();
  });
});

describe('приёмник инструментов запуска агента (план агентов, 2.3)', () => {
  it('маршрут на list и на каждый инструмент запуска, и только на них', async () => {
    const { endpoint, tokens, post } = await boot();
    expect(Object.keys(endpoint.routes()).sort()).toEqual(['list', ...AGENT_RUN_TOOL_NAMES].map((name) => `${AGENT_RUN_PATH}/${name}`).sort());
    const token = tokens.issue(admission('run-a'));
    expect((await post('git_push', token)).status).toBe(404);
  });

  it('1. токена нет, он чужой или отозван — 401 без тела, исполнитель не вызван', async () => {
    const { tokens, tool, post, journal } = await boot();
    const token = tokens.issue(admission('run-a'));
    for (const name of ['list', 'read_file', 'finish']) {
      const none = await post(name, null);
      expect(none.status).toBe(401);
      expect(await none.text()).toBe('');
      expect((await post(name, 'run_nope')).status).toBe(401);
    }
    tokens.revoke('run-a');
    expect((await post('read_file', token)).status).toBe(401);
    expect((await post('list', token)).status).toBe(401);
    expect(tool).not.toHaveBeenCalled();
    expect(journal.beginTool).not.toHaveBeenCalled();
    expect(journal.endTool).not.toHaveBeenCalled();
  });

  it('2. list отдаёт ровно список допуска и не читает тело запроса', async () => {
    const { tokens, post } = await boot();
    const token = tokens.issue(admission('run-a', ['read_file', 'finish']));
    const lying = await post('list', token, JSON.stringify({ tools: ['read_file', 'git_show', 'finish'] }));
    expect(lying.status).toBe(200);
    expect(await lying.json()).toEqual({ tools: ['read_file', 'finish'] });
    const garbage = await post('list', token, 'not json');
    expect(garbage.status).toBe(200);
    expect(await garbage.json()).toEqual({ tools: ['read_file', 'finish'] });
  });

  it('токен другого запуска не видит инструменты первого', async () => {
    const { tokens, post } = await boot();
    const a = tokens.issue(admission('run-a', ['read_file', 'finish']));
    const b = tokens.issue(admission('run-b', ['git_log', 'finish']));
    expect(await (await post('list', a)).json()).toEqual({ tools: ['read_file', 'finish'] });
    expect(await (await post('list', b)).json()).toEqual({ tools: ['git_log', 'finish'] });
    expect((await post('git_log', a)).status).toBe(403);
    expect((await post('read_file', b)).status).toBe(403);
  });

  it('3. инструмента нет в допуске — 403 без тела, исполнитель не вызван, вызов не записан', async () => {
    const { tokens, tool, post, journal } = await boot();
    const token = tokens.issue(admission('run-a', ['read_file', 'finish']));
    const refused = await post('git_show', token);
    expect(refused.status).toBe(403);
    expect(await refused.text()).toBe('');
    expect(tool).not.toHaveBeenCalled();
    expect(tokens.peek('run-a').calls).toBe(0);
    expect(journal.beginTool).not.toHaveBeenCalled();
    expect(journal.endTool).not.toHaveBeenCalled();
  });

  it('допущенный инструмент доходит до исполнителя с аргументами и записью допуска; исход пишет хост', async () => {
    const tool = okTool();
    tool.mockResolvedValueOnce({ status: 200, body: { text: 'file body' } }).mockResolvedValueOnce({ status: 404, body: { error: 'no such file' } });
    const { tokens, post } = await boot(tool);
    const token = tokens.issue(admission('run-a'));
    const ok = await post('read_file', token, '{"path":"a.ts"}');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ text: 'file body' });
    expect(tool).toHaveBeenCalledWith('read_file', { path: 'a.ts' }, admission('run-a'));
    const missing = await post('read_file', token, '{"path":"b.ts"}');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'no such file' });
    expect(tokens.peek('run-a').toolRefs.map(({ tool: name, ok: good }) => [name, good])).toEqual([['read_file', true], ['read_file', false]]);
  });

  it('исключение исполнителя — 500 с общим текстом без текста исключения; вызов записан как неудачный', async () => {
    const tool = okTool();
    tool.mockRejectedValueOnce(new Error('secret path /Users/x'));
    const { tokens, post } = await boot(tool);
    const token = tokens.issue(admission('run-a'));
    const response = await post('read_file', token);
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain('/Users/x');
    expect(JSON.parse(text)).toEqual({ error: 'The tool failed.' });
    expect(tokens.peek('run-a').toolRefs.map((ref) => ref.ok)).toEqual([false]);
  });

  it('пишет вход до исполнения и выход после получения ответа', async () => {
    let release!: (reply: RunToolReply) => void;
    const tool = vi.fn(() => new Promise<RunToolReply>(resolve => { release = resolve; }));
    const { tokens, post, journal } = await boot(tool);
    const pending = post('read_file', tokens.issue(admission('run-a')), '{"path":"file"}');
    await vi.waitFor(() => expect(tool).toHaveBeenCalledTimes(1));
    expect(journal.beginTool).toHaveBeenCalledWith('run-a', 'read_file', { path: 'file' });
    expect(journal.beginTool.mock.invocationCallOrder[0]!).toBeLessThan(tool.mock.invocationCallOrder[0]!);
    expect(journal.endTool).not.toHaveBeenCalled();
    release({ status: 404, body: { error: 'missing' } });
    expect((await pending).status).toBe(404);
    expect(journal.endTool).toHaveBeenCalledWith('run-a', 1, false, 'missing');
  });

  it('4. итог уже записан — 409 с текстом, исполнитель не вызван, и finish второй раз тоже 409', async () => {
    const { tokens, tool, post } = await boot();
    const token = tokens.issue(admission('run-a'));
    expect((await post('finish', token, finishBody)).status).toBe(200);
    const late = await post('read_file', token);
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({ error: 'The run has already finished.' });
    const again = await post('finish', token, JSON.stringify({ outcome: 'nothing', summary: 'again' }));
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'The run has already finished.' });
    expect(tool).not.toHaveBeenCalled();
    expect(tokens.peek('run-a').finish).toEqual({ outcome: 'done', summary: 'All good.' });
  });

  it('5. после RUN_TOOL_CALLS_MAX вызовов — 429 с текстом и без исполнения; finish разрешён', async () => {
    const { tokens, tool, post, journal } = await boot();
    const token = tokens.issue(admission('run-a'));
    // Счёт ведёт reserve (до исполнения), поэтому предел набирается им, а не recordTool.
    for (let i = 0; i < RUN_TOOL_CALLS_MAX; i += 1) tokens.reserve('run-a');
    const over = await post('read_file', token, 'invalid json');
    expect(over.status).toBe(429);
    expect(await over.json()).toEqual({ error: 'Tool call limit reached. Call finish now.' });
    expect(tool).not.toHaveBeenCalled();
    expect(journal.beginTool.mock.calls).toEqual([['run-a', 'read_file', undefined]]);
    expect(journal.endTool.mock.calls).toEqual([['run-a', 1, false, 'limit']]);
    // Отказы по пределу подряд — тот же 429, но новых шагов журнала нет.
    for (let i = 0; i < 3; i += 1) expect((await post('read_file', token, '{}')).status).toBe(429);
    expect(journal.beginTool).toHaveBeenCalledTimes(1);
    expect(journal.endTool).toHaveBeenCalledTimes(1);
    const finish = await post('finish', token, finishBody);
    expect(finish.status).toBe(200);
    expect(await finish.json()).toEqual({ text: 'Recorded. End your turn now.' });
    expect(tokens.peek('run-a').calls).toBe(RUN_TOOL_CALLS_MAX);
  });

  it('5. параллельные вызовы на границе предела: исполняется ровно один, остальные получают 429', async () => {
    let release: (reply: RunToolReply) => void = () => undefined;
    const gate = new Promise<RunToolReply>((resolve) => { release = resolve; });
    const tool = vi.fn((): Promise<RunToolReply> => gate);
    const { tokens, log, post } = await boot(tool);
    const token = tokens.issue(admission('run-a'));
    for (let i = 0; i < RUN_TOOL_CALLS_MAX - 1; i += 1) tokens.reserve('run-a');
    const responses = Array.from({ length: 5 }, () => post('read_file', token));
    // Пока исполнитель держит единственный вызов, четыре отказа уже в журнале: счёт растёт до исполнения, а не после ответа.
    await vi.waitFor(() => expect(log.warn.mock.calls.filter(([, data]) => (data as { status: number }).status === 429)).toHaveLength(4));
    release({ status: 200, body: { text: 'ok' } });
    const statuses = (await Promise.all(responses)).map((response) => response.status).sort();
    expect(statuses).toEqual([200, 429, 429, 429, 429]);
    expect(tool).toHaveBeenCalledTimes(1);
    expect(tokens.peek('run-a').calls).toBe(RUN_TOOL_CALLS_MAX);
  });

  it('6. тело больше 1 МиБ — 413 без тела и без исполнения (по заголовку и по потоку); не объект JSON — 400', async () => {
    const { tokens, tool, post, origin } = await boot();
    const token = tokens.issue(admission('run-a'));
    const big = JSON.stringify({ path: 'x'.repeat(AGENT_RUN_BODY_LIMIT + 10) });
    // Заголовок Content-Length больше предела и тело без заголовка (chunked): предел держит счётчик потока.
    expect(await postRaw(`${origin}${AGENT_RUN_PATH}/read_file`, token, big, false)).toBe(413);
    expect(await postRaw(`${origin}${AGENT_RUN_PATH}/read_file`, token, big, true)).toBe(413);
    for (const body of ['[1]', '"text"', '7', 'null', '{broken']) {
      const bad = await post('read_file', token, body);
      expect(bad.status).toBe(400);
      expect(await bad.text()).toBe('');
    }
    expect(tool).not.toHaveBeenCalled();
    expect(tokens.peek('run-a').calls).toBe(0);
  });

  it('отказанное тело (400) вызов не тратит: счётчик не меняется, следующий верный вызов — первый', async () => {
    const { tokens, tool, post } = await boot();
    const token = tokens.issue(admission('run-a'));
    expect((await post('read_file', token, '[1]')).status).toBe(400);
    expect((await post('read_file', token, 'not json')).status).toBe(400);
    expect(tokens.peek('run-a').calls).toBe(0);
    expect(tool).not.toHaveBeenCalled();
    expect((await post('read_file', token, '{"path":"a"}')).status).toBe(200);
    expect(tokens.peek('run-a').calls).toBe(1);
  });

  it('пустое тело — пустые аргументы', async () => {
    const { tokens, tool, post } = await boot();
    const token = tokens.issue(admission('run-a'));
    expect((await post('list_files', token, '')).status).toBe(200);
    expect(tool).toHaveBeenCalledWith('list_files', {}, admission('run-a'));
  });

  it('7. finish пишет итог на маршруте и не уходит исполнителю; чужие значения — 400 без записи', async () => {
    const { tokens, tool, post } = await boot();
    const token = tokens.issue(admission('run-a'));
    for (const body of [
      JSON.stringify({ outcome: 'bogus', summary: 's' }),
      JSON.stringify({ outcome: 'done' }),
      JSON.stringify({ summary: 's' }),
      JSON.stringify({ outcome: 'done', summary: 5 }),
      JSON.stringify({ outcome: 'done', summary: 'x'.repeat(2001) }),
    ]) {
      const bad = await post('finish', token, body);
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({ error: expect.stringContaining('outcome') });
    }
    expect(tokens.peek('run-a').finish).toBeNull();
    const good = await post('finish', token, JSON.stringify({ outcome: 'needs_human', summary: 'x'.repeat(2000) }));
    expect(good.status).toBe(200);
    expect(await good.json()).toEqual({ text: 'Recorded. End your turn now.' });
    expect(tokens.peek('run-a').finish).toEqual({ outcome: 'needs_human', summary: 'x'.repeat(2000) });
    expect(tool).not.toHaveBeenCalled();
  });

  it('finish без допуска — 403; список допуска решает, а не имя «finish»', async () => {
    const { tokens, post } = await boot();
    const token = tokens.issue(admission('run-a', ['read_file']));
    expect((await post('finish', token, finishBody)).status).toBe(403);
    expect(tokens.peek('run-a').finish).toBeNull();
  });

  it('токен отозван, пока инструмент исполнялся: ответ уходит, запись не появляется', async () => {
    let release: (reply: RunToolReply) => void = () => undefined;
    const tool = vi.fn((): Promise<RunToolReply> => new Promise((resolve) => { release = resolve; }));
    const { tokens, post } = await boot(tool);
    const token = tokens.issue(admission('run-a'));
    const pending = post('read_file', token);
    await vi.waitFor(() => expect(tool).toHaveBeenCalled());
    tokens.revoke('run-a');
    release({ status: 200, body: { text: 'late' } });
    expect((await pending).status).toBe(200);
    // Вызов зарезервирован до отзыва (calls 1); исход после отзыва не пишется.
    expect(tokens.peek('run-a')).toEqual({ calls: 1, toolRefs: [], finish: null });
  });

  it('журнал: одна строка на вызов — запуск, инструмент и статус; токена и аргументов нет', async () => {
    const { tokens, log, post } = await boot();
    const token = tokens.issue(admission('run-a'));
    await post('read_file', token, '{"path":"SECRET-ARG.ts"}');
    await post('git_show', token);
    await post('read_file', 'run_wrong-token-value');
    await post('finish', token, JSON.stringify({ outcome: 'done', summary: 'SECRET-SUMMARY' }));
    const lines = JSON.stringify([...log.info.mock.calls, ...log.warn.mock.calls]);
    expect(log.info.mock.calls).toEqual([
      [expect.any(String), { runId: 'run-a', tool: 'read_file', status: 200 }],
      [expect.any(String), { runId: 'run-a', tool: 'finish', status: 200 }],
    ]);
    expect(lines).not.toContain(token);
    expect(lines).not.toContain('run_wrong-token-value');
    expect(lines).not.toContain('SECRET-ARG');
    expect(lines).not.toContain('SECRET-SUMMARY');
    expect(log.warn.mock.calls.map(([, data]) => (data as { status: number }).status)).toEqual([403, 401]);
  });
});

/**
 * Сырой POST: `chunked` — без Content-Length. Закрытое сервером соединение тоже отказ (образец — тест 413 в
 * `assistant/assistant-endpoint.test.ts`): сервер не дочитывает тело и рвёт сокет.
 */
function postRaw(url: string, token: string, body: string, chunked: boolean): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE' || error.code === 'ECONNRESET') resolve(413);
      else reject(error);
    });
    if (chunked) {
      req.write(body.slice(0, body.length / 2));
      req.end(body.slice(body.length / 2));
    } else {
      req.end(body);
    }
  });
}
