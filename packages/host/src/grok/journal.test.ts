import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { grokJournal } from '../../test/grok-journals.js';
import { createGrokJournal, findGrokConversation, type GrokJournalBatch } from './journal.js';

const sessionId = '00000000-0000-4000-8000-000000000011';
const cwd = '/synthetic/project (one)!';
let home: string;

beforeEach(async () => { home = await mkdtemp(path.join(tmpdir(), 'parley-grok-journal-')); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

const dirOf = (name: string) => path.join(home, 'sessions', name, sessionId);
const line = (text: string, method = 'session/update', id = sessionId) => JSON.stringify({
  timestamp: 1_893_456_000, timestamp_us: 1_893_456_000_000_000, method,
  params: { sessionId: id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    _meta: { eventId: `${id}-${text}` } },
}) + '\n';
const texts = (batch: GrokJournalBatch) => batch.updates.map(({ frame }) => (frame.update.content as { text: string }).text);
async function batchOf(journal: ReturnType<typeof createGrokJournal>): Promise<GrokJournalBatch> {
  const result = await journal.read();
  if (typeof result === 'string') throw new Error(result);
  return result;
}

describe('findGrokConversation', () => {
  it('finds the directory by the encoded cwd', async () => {
    await mkdir(dirOf(encodeURIComponent(cwd)), { recursive: true });
    expect(await findGrokConversation({ home, cwd, sessionId })).toBe(dirOf(encodeURIComponent(cwd)));
  });

  it('scans for a directory name that Grok encoded differently, and never takes another cwd', async () => {
    await mkdir(dirOf(encodeURIComponent('/synthetic/other')), { recursive: true });
    await mkdir(path.join(home, 'sessions', '%E0%A4%A', sessionId), { recursive: true });
    expect(await findGrokConversation({ home, cwd, sessionId })).toBeUndefined();
    const strict = encodeURIComponent(cwd).replace(/[()!]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    expect(strict).not.toBe(encodeURIComponent(cwd));
    await mkdir(dirOf(strict), { recursive: true });
    expect(await findGrokConversation({ home, cwd, sessionId })).toBe(dirOf(strict));
  });

  it('answers nothing for a missing home and for an id that is not one directory name', async () => {
    expect(await findGrokConversation({ home: path.join(home, 'absent'), cwd, sessionId })).toBeUndefined();
    await mkdir(dirOf(encodeURIComponent(cwd)), { recursive: true });
    expect(await findGrokConversation({ home, cwd, sessionId: `../${encodeURIComponent(cwd)}/${sessionId}` })).toBeUndefined();
  });
});

describe('createGrokJournal', () => {
  const dir = () => dirOf(encodeURIComponent(cwd));
  const updates = () => path.join(dir(), 'updates.jsonl');
  const events = () => path.join(dir(), 'events.jsonl');

  it('waits for the directory and the files, then reads appends and keeps an unfinished line', async () => {
    const journal = createGrokJournal({ home, cwd, sessionId });
    expect(await journal.read()).toBe('missing');
    await mkdir(dir(), { recursive: true });
    expect(await journal.read()).toBe('missing');
    const second = Buffer.from(line('Привет', '_x.ai/session/update'));
    const cut = second.indexOf('Привет') + 3; // the middle of a two-byte character
    await writeFile(updates(), Buffer.concat([Buffer.from(line('one')), second.subarray(0, cut)]));
    expect(texts(await batchOf(journal))).toEqual(['one']);
    expect((await batchOf(journal)).updates).toEqual([]);
    await appendFile(updates(), second.subarray(cut));
    await writeFile(events(), '{"ts":"2030-01-01T00:00:00.000Z","type":"turn_started","turn_number":0}\n');
    const batch = await batchOf(journal);
    expect(texts(batch)).toEqual(['Привет']);
    expect(batch.updates[0]).toMatchObject({ at: '2030-01-01T00:00:00.000Z',
      frame: { sessionId, phase: 'history', meta: { eventId: `${sessionId}-Привет` } } });
    expect(batch.events).toEqual([expect.objectContaining({ type: 'turn_started', turn_number: 0 })]);
  });

  // Grok 1.0.97 writes `updates.jsonl` with the first turn only (live check, finding 1).
  it('connects with events.jsonl alone and reads updates.jsonl from its first line once it appears', async () => {
    const journal = createGrokJournal({ home, cwd, sessionId });
    await mkdir(dir(), { recursive: true });
    expect(await journal.read()).toBe('missing');
    await writeFile(events(), '{"ts":"2030-01-01T00:00:00.000Z","type":"mcp_server_connected","server_name":"parley"}\n');
    const first = await batchOf(journal);
    expect(first.updates).toEqual([]);
    expect(first.events).toEqual([expect.objectContaining({ type: 'mcp_server_connected' })]);
    expect(await batchOf(journal)).toEqual({ updates: [], events: [] });
    await writeFile(updates(), line('one') + line('two'));
    expect(texts(await batchOf(journal))).toEqual(['one', 'two']);
    await appendFile(updates(), line('three'));
    expect(texts(await batchOf(journal))).toEqual(['three']);
  });

  it('connects with updates.jsonl alone', async () => {
    await mkdir(dir(), { recursive: true });
    await writeFile(updates(), line('only'));
    expect(texts(await batchOf(createGrokJournal({ home, cwd, sessionId })))).toEqual(['only']);
  });

  it('skips broken lines, other methods and other conversations', async () => {
    await mkdir(dir(), { recursive: true });
    await writeFile(updates(), 'not json\n{}\n' + line('foreign', 'session/update', 'another') +
      line('request', 'session/request_permission') + line('kept'));
    await writeFile(events(), 'broken\n{"no":"type"}\n{"type":"turn_ended","outcome":"completed"}\n');
    const batch = await batchOf(createGrokJournal({ home, cwd, sessionId }));
    expect(texts(batch)).toEqual(['kept']);
    expect(batch.events).toEqual([{ type: 'turn_ended', outcome: 'completed' }]);
  });

  it('reports a shortened file, so that a new reading starts from zero', async () => {
    await mkdir(dir(), { recursive: true });
    await writeFile(updates(), line('first') + line('second'));
    const journal = createGrokJournal({ home, cwd, sessionId });
    expect(texts(await batchOf(journal))).toEqual(['first', 'second']);
    await writeFile(updates(), line('new'));
    expect(await journal.read()).toBe('truncated');
    expect(texts(await batchOf(createGrokJournal({ home, cwd, sessionId })))).toEqual(['new']);
  });

  it('bounds the first load to a tail and drops its partial first line', async () => {
    await mkdir(dir(), { recursive: true });
    await writeFile(updates(), line('old') + line('last'));
    const seedMaxBytes = Buffer.byteLength(line('last')) + 10;
    expect(texts(await batchOf(createGrokJournal({ home, cwd, sessionId }, { seedMaxBytes })))).toEqual(['last']);
  });

  it('reads a journal of two turns whole', async () => {
    const id = '00000000-0000-4000-8000-000000000002';
    const rows = grokJournal('two-turns', id);
    const target = path.join(home, 'sessions', encodeURIComponent(cwd), id);
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, 'updates.jsonl'), rows.updates.map(row => row + '\n').join(''));
    await writeFile(path.join(target, 'events.jsonl'), rows.events.map(row => row + '\n').join(''));
    const batch = await batchOf(createGrokJournal({ home, cwd, sessionId: id }));
    expect(batch.updates).toHaveLength(rows.updates.length);
    expect(batch.events).toHaveLength(rows.events.length);
    expect(batch.updates.filter(({ frame }) => frame.update.sessionUpdate === 'turn_completed')).toHaveLength(2);
    expect(batch.events.filter(event => event.type === 'turn_ended')).toHaveLength(2);
  });
});
