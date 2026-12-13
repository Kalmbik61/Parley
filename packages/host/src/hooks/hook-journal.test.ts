import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { workPaths } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createHookJournal, HOOK_JOURNAL_FILE_MAX, HOOK_JOURNAL_LINE_MAX, journalLine } from './hook-journal.js';
import { createHookServer, type HookRequest } from './hook-server.js';

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

async function project(): Promise<{ ref: SessionRef; file: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'hook-journal-'));
  dirs.push(dir);
  const ref = { projectPath: dir, workId: 'w-0001', sessionId: 's-01' };
  const events = workPaths(dir, 'w-0001').events;
  await mkdir(events, { recursive: true });
  return { ref, file: path.join(events, 's-01.jsonl') };
}
const lines = async (file: string) => (await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);

describe('журнал из HTTP-хуков общей песочницы (Р8, задача 12.4)', () => {
  it('пишет события журнала строкой JSON по порядку прихода; события только ленты — нет', async () => {
    const { ref, file } = await project();
    const journal = createHookJournal();
    const sent = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Notification', 'PermissionRequest', 'MessageDisplay', 'Stop', 'StopFailure', 'SessionEnd'];
    await Promise.all(sent.map((name, i) => journal.append(ref, { hook_event_name: name, n: i, notification_type: 'agent_needs_input' })));
    expect((await lines(file)).map(line => line['hook_event_name'])).toEqual(
      ['SessionStart', 'UserPromptSubmit', 'Notification', 'PermissionRequest', 'Stop', 'StopFailure', 'SessionEnd']);
    expect((await lines(file)).map(line => line['n'])).toEqual([0, 1, 3, 4, 6, 7, 8]);
  });

  it('нет каталога журнала — не создаёт его и не падает (сбой уходит в onError)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'hook-journal-'));
    dirs.push(dir);
    const errors: unknown[] = [];
    const journal = createHookJournal((_ref, error) => errors.push(error));
    await journal.append({ projectPath: dir, workId: 'w-0001', sessionId: 's-01' }, { hook_event_name: 'Stop' });
    expect(errors).toHaveLength(1);
    await expect(readFile(workPaths(dir, 'w-0001').events)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it(`предел строки ${HOOK_JOURNAL_LINE_MAX} байт: длинные поля обрезаются, нужные свёртке остаются`, async () => {
    const { ref, file } = await project();
    const journal = createHookJournal();
    const big = 'x'.repeat(15 * 1024 * 1024);
    await journal.append(ref, { hook_event_name: 'Stop', session_id: 'p-1', last_assistant_message: big, pad: big });
    await journal.append(ref, {
      hook_event_name: 'Notification', notification_type: 'agent_needs_input', message: 'Need input',
      many: Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, 'y'.repeat(4000)])), tool_input: { command: 'ls', extra: big },
    });
    const text = await readFile(file, 'utf8');
    const rows = text.split('\n').filter(Boolean);
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(Buffer.byteLength(row) + 1).toBeLessThanOrEqual(HOOK_JOURNAL_LINE_MAX);
    const [stop, note] = rows.map(row => JSON.parse(row) as Record<string, unknown>);
    expect(stop).toMatchObject({ hook_event_name: 'Stop', session_id: 'p-1' });
    expect(String(stop!['last_assistant_message'])).toMatch(/…\[truncated by Parley\]$/);
    expect(note).toMatchObject({ hook_event_name: 'Notification', notification_type: 'agent_needs_input', message: 'Need input', tool_input: { command: 'ls' } });
    // Символы, которые в JSON занимают шесть байт, и лишние поля раньше нужных: предел в байтах держится, нужное остаётся.
    for (const char of ['\u0001', '\u20ac', '"']) {
      const line = journalLine({
        ...Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`${char.repeat(200)}${i}`, char.repeat(5000)])),
        hook_event_name: 'Notification', notification_type: 'agent_needs_input', message: 'Need input', tool_input: { command: char.repeat(5000) },
      });
      expect(Buffer.byteLength(line, 'utf8'), JSON.stringify(char)).toBeLessThanOrEqual(HOOK_JOURNAL_LINE_MAX);
      expect(JSON.parse(line)).toMatchObject({ hook_event_name: 'Notification', notification_type: 'agent_needs_input', message: 'Need input', tool_input: { command: expect.stringMatching(/truncated/) } });
    }
    // Малое тело — как есть, байт в байт.
    expect(journalLine({ hook_event_name: 'Stop', a: 1 })).toBe('{"hook_event_name":"Stop","a":1}\n');
  });

  it(`предел файла сессии (${HOOK_JOURNAL_FILE_MAX} байт по умолчанию): дальше строки не пишутся, хост предупреждён один раз`, async () => {
    const { ref, file } = await project();
    // Журнал уже почти полон: в нём строки прежних событий.
    await writeFile(file, `${'{"hook_event_name":"Stop"}\n'.repeat(30)}`);
    const before = (await stat(file)).size;
    const limits: number[] = [];
    const journal = createHookJournal(() => {}, { fileMax: before + 100, onLimit: (_ref, size) => limits.push(size) });
    await journal.append(ref, { hook_event_name: 'Stop', n: 1 });
    await journal.append(ref, { hook_event_name: 'Stop', n: 2, pad: 'z'.repeat(80) });
    await journal.append(ref, { hook_event_name: 'Stop', n: 3 });
    const rows = (await readFile(file, 'utf8')).split('\n').filter(Boolean);
    expect(rows.slice(30).map(row => (JSON.parse(row) as { n: number }).n)).toEqual([1]);
    expect((await stat(file)).size).toBeLessThanOrEqual(before + 100);
    expect(limits).toEqual([before + '{"hook_event_name":"Stop","n":1}\n'.length]);
    expect(HOOK_JOURNAL_FILE_MAX).toBe(16 * 1024 * 1024);
  });

  it('приёмник хуков отмечает запрос запуска с журналом; без отметки — нет', async () => {
    const seen: HookRequest[] = [];
    const server = createHookServer({ log: { info: () => {}, warn: () => {}, error: () => {} } as never, onHook: (request) => { seen.push(request); request.respond({}); } });
    const url = await server.listen();
    try {
      const shared = { projectPath: '/p', workId: 'w-0001', sessionId: 's-01' };
      const plain = { projectPath: '/p', workId: 'w-0001', sessionId: 's-02' };
      const tokens = [server.register(shared, null, 'claude', undefined, { journal: true }), server.register(plain, null, 'claude')];
      for (const [i, token] of tokens.entries()) {
        const response = await fetch(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'x-parley-session': i === 0 ? 's-01' : 's-02', 'content-type': 'application/json' },
          body: JSON.stringify({ hook_event_name: 'Stop', session_id: `p-${i}` }),
        });
        expect(response.status).toBe(200);
      }
      expect(seen.map(request => request.journal)).toEqual([true, undefined]);
    } finally {
      await server.close();
    }
  });
});
