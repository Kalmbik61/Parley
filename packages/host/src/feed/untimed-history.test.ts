/**
 * Записи журнала и replay без своего времени: лента не ставит им время чтения. Время берётся у предыдущего элемента
 * того же журнала, а без него — время создания сессии. По `at` гость общей ссылки видит только то, что после её
 * включения, поэтому «сейчас» на старой записи открыло бы ему прошлое.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { emptyFeedState, kimiArchiveDirectory, workPaths, type FeedItem } from '@parley/core';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { fakeFeedDeps, REF } from '../../test/feed-fakes.js';
import type { GrokSessionUpdate } from '../grok/transport.js';
import { workspaceKey } from '../kimi/date-provenance.js';
import { createFeedService, type FeedService } from './feed-service.js';
import { foldGrokJournal, newGrokJournalFold } from './grok-feed.js';

const CREATED = '2026-01-01T00:00:00.000Z';
const WRITTEN = '2026-01-02T00:00:00.000Z';
const NOW = '2026-03-01T00:00:00.000Z';
const uuid = '00000000-0000-4000-8000-000000000009';
const source = 'session_' + uuid;

let root: string;
let services: FeedService[];
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 'parley-untimed-')); services = []; });
afterEach(async () => {
  for (const service of services) await service.stop();
  await rm(root, { recursive: true, force: true });
});

function start(provider: string, extra: Record<string, unknown> = {}) {
  const ref = { ...REF, projectPath: root };
  const fake = fakeFeedDeps([{ ref, provider, providerSessionId: provider === 'kimi' ? source : uuid }]);
  fake.setProcess(null);
  const entry = fake.deps.works.entry;
  fake.deps.works.entry = (...args) => {
    const work = entry(...args);
    const session = work?.map.sessions[0];
    if (session !== undefined) Object.assign(session, { history: [{ event: 'pending', at: CREATED }] }, extra);
    return work;
  };
  const feed = createFeedService(fake.deps, { now: () => Date.parse(NOW), imagesDir: path.join(root, 'images') });
  services.push(feed);
  return { feed, ref };
}

const times = (items: readonly FeedItem[]) => items.map((item) => [item.kind, item.at]);

it('gives an untimed Kimi journal event the time of the event before it, and only a live one the current time', async () => {
  const { feed, ref } = start('kimi');
  feed.kimiNativeEvent(ref, source, { kind: 'prompt', id: 'msg_a', text: 'first', at: 0 }, true);
  feed.kimiNativeEvent(ref, source, { kind: 'text', id: 't1', text: 'reply', at: Date.parse(WRITTEN) }, true);
  // The host's own note carries the current time; it is not a row of the journal.
  feed.kimiNativeEvent(ref, source, { kind: 'unsupported', at: Date.parse(NOW) }, true);
  feed.kimiNativeEvent(ref, source, { kind: 'text', id: 't2', text: 'more', at: 0 }, true);
  feed.kimiNativeEvent(ref, source, { kind: 'prompt', id: 'msg_b', text: 'live', at: 0 });
  expect(times((await feed.snapshot(ref)).items)).toEqual([
    ['prompt', CREATED], ['text', WRITTEN], ['error', NOW], ['text', WRITTEN], ['prompt', NOW],
  ]);
});

it('closes the turn an untimed Kimi wire left open at the time of its last row', async () => {
  const cwd = '/work/project';
  const home = path.join(root, 'kimi-home');
  const dir = path.join(home, 'sessions', workspaceKey(cwd), source, 'agents', 'main');
  await mkdir(dir, { recursive: true });
  const prompt = { type: 'context.append_message', agentId: 'main',
    message: { role: 'user', id: 'msg_old', origin: { kind: 'user' }, content: [{ type: 'text', text: 'old' }] } };
  await writeFile(path.join(dir, 'wire.jsonl'),
    [{ type: 'metadata', protocol_version: '1.5', min_protocol_version: '1.5' }, prompt]
      .map((row) => JSON.stringify(row) + '\n').join(''));
  const { feed, ref } = start('kimi', { kimiNativeBinding: { home, cwd } });
  expect(times((await feed.snapshot(ref)).items)).toEqual([['prompt', CREATED], ['turn', CREATED]]);
});

it('keeps turns imported from a Kimi ACP replay at the time of what stands before them', async () => {
  const { feed, ref } = start('kimi');
  await mkdir(workPaths(ref.projectPath, ref.workId).dir, { recursive: true });
  const dir = (await kimiArchiveDirectory(ref.projectPath, ref.workId, ref.sessionId, true))!;
  const hand = async (archive: FeedItem[], chunks: [string, string][]) => {
    await writeFile(path.join(dir, uuid + '.json'), JSON.stringify(archive));
    const projection = await feed.kimiPrepareHistory(ref, uuid,
      chunks.flatMap(([prompt, reply]) => [{ author: 'user' as const, text: prompt }, { author: 'agent' as const, text: reply }]),
      { kind: 'handoff', incomplete: false, home: root, cwd: root, sessionId: source });
    projection.publish();
    return (await feed.snapshot(ref)).items;
  };
  expect(times(await hand([], [['terminal', 'answer']]))).toEqual(
    [['prompt', CREATED], ['text', CREATED], ['turn', CREATED]]);
  const archived: FeedItem[] = [
    { id: 'kimi:prompt:1', at: WRITTEN, kind: 'prompt', text: 'kept', images: 0 },
    { id: 'turn:#2', at: WRITTEN, kind: 'turn', durationMs: null },
  ];
  expect(times(await hand(archived, [['kept', ''], ['terminal', 'answer']])).slice(2)).toEqual(
    [['prompt', WRITTEN], ['text', WRITTEN], ['turn', WRITTEN]]);
});

it('gives a Grok replay turn without agentTimestampMs the time of the item before it', async () => {
  const { feed, ref } = start('grok');
  const run = 'generation';
  await feed.grokStart(ref, run);
  const turn = (index: number, at?: string): GrokSessionUpdate[] => [
    { phase: 'history', sessionId: uuid, meta: { eventId: `user-${index}`, ...(at ? { agentTimestampMs: Date.parse(at) } : {}) },
      update: { sessionUpdate: 'user_message_chunk', _meta: { promptIndex: index }, content: { type: 'text', text: `p${index}` } } },
    { phase: 'history', sessionId: uuid, meta: { eventId: `done-${index}`, isReplay: true },
      update: { sessionUpdate: 'turn_completed', prompt_id: `source-${index}`, stop_reason: 'end_turn' } },
  ];
  for (const frame of [...turn(0), ...turn(1, WRITTEN), ...turn(2)]) feed.grokUpdate(ref, run, frame);
  feed.grokFinishHistory(ref, run, uuid, 3);
  expect(times((await feed.snapshot(ref)).items)).toEqual([
    ['prompt', CREATED], ['turn', CREATED], ['prompt', WRITTEN], ['turn', WRITTEN], ['prompt', WRITTEN], ['turn', WRITTEN],
  ]);
});

it('ends a Grok journal turn that events.jsonl reports without a time at the time of its last item', () => {
  const read = foldGrokJournal(emptyFeedState(), newGrokJournalFold(uuid), {
    events: [{ type: 'turn_started', turn_number: 0 }, { type: 'turn_ended', outcome: 'completed' }],
    updates: [{ at: WRITTEN, frame: { sessionId: uuid, phase: 'history',
      update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'asked' }, _meta: { promptIndex: 0 } } } }],
  }, Date.parse(NOW), 0);
  expect(times(read.state.items)).toEqual([['prompt', WRITTEN], ['turn', WRITTEN]]);
});
