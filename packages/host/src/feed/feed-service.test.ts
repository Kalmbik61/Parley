/**
 * Служба ленты (план 2026-10-01, Task 2, «Тесты»): снимок и дельты по `revision`, пачка 50 мс,
 * кольцо по числу и байтам, сев из журнала, удержание и снятие хуков, решения окна.
 * Приёмник здесь не нужен: запрос хука — заглушка без HTTP (`hookRequest`).
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { realpath, rename, symlink, copyFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  FeedItem,
  FeedPermissionCard,
  FeedPlanCard,
  FeedQuestionCard,
  RawRecord,
  WorkSession,
} from '@parley/core';
import {
  FEED_IMAGE_SWEEP_MS,
  FEED_IMAGE_TTL_MS,
  FEED_IMAGES_PER_CALL,
  parleyHome,
  readJsonlRecords,
} from '@parley/core';
import { FEED_MAIL_FEATURE, FEED_RESYNC_FEATURE, FEED_SCHEMA_VERSION, progressResult } from '@parley/protocol';
import type { EventData, SessionRef } from '@parley/protocol';
import { fakeClient, fakeFeedDeps, hookRequest, REF } from '../../test/feed-fakes.js';
import type { FakeFeedDeps } from '../../test/feed-fakes.js';
import { makePng } from '../../test/png.js';
import { HostError } from '../errors.js';
import {
  createFeedService,
  FEED_BATCH_MS,
  FEED_CLIENT_DROP_BYTES,
  FEED_IDLE_EVICT_MS,
  FEED_MAX_ITEMS,
  FEED_SEED_CONCURRENCY,
  readRecordsTail,
  SEED_RECORD_WINDOW,
  TERMINAL_MESSAGE_POLL_MS,
  TERMINAL_MESSAGE_WAIT_MS,
  TERMINAL_PROMPT_CONFIRM_MS,
  TERMINAL_PROMPT_FIND_MS,
  TERMINAL_PROMPT_FIND_STEP_MS,
  TERMINAL_PROMPT_WATCH_MS,
  withoutMail,
} from './feed-service.js';
import { codexScreen } from '../../../core/test/codex-screens.js';
import type { FeedService, FeedServiceOptions } from './feed-service.js';
import * as progressModule from './progress.js';
import * as codexSource from './codex-source.js';

/** After the check of an own transcript (`lstat` of the file) a test swaps the file or its folder, as the agent could. */
const checked = vi.hoisted(() => ({ after: undefined as ((file: string) => Promise<void>) | undefined }));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: async (file: string) => {
      const info = await actual.lstat(file);
      await checked.after?.(file);
      return info;
    },
  };
});

const FIXTURES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../core/src/feed/fixtures',
);

const SESSION = 'c-1';
const prompt = (text: string) => ({
  hook_event_name: 'UserPromptSubmit',
  session_id: SESSION,
  prompt: text,
});
const pre = (id: string, name: string, input: Record<string, unknown>) => ({
  hook_event_name: 'PreToolUse',
  session_id: SESSION,
  tool_name: name,
  tool_input: input,
  tool_use_id: id,
});
const permission = (name: string, input: Record<string, unknown>, suggestions: unknown[] = []) => ({
  hook_event_name: 'PermissionRequest',
  session_id: SESSION,
  tool_name: name,
  tool_input: input,
  permission_suggestions: suggestions,
});
const post = (id: string, name: string, input: Record<string, unknown>, response: unknown) => ({
  hook_event_name: 'PostToolUse',
  session_id: SESSION,
  tool_name: name,
  tool_input: input,
  tool_response: response,
  tool_use_id: id,
});
const display = (messageId: string, index: number, delta: string, final = false) => ({
  hook_event_name: 'MessageDisplay',
  session_id: SESSION,
  message_id: messageId,
  index,
  delta,
  final,
});

const QUESTIONS = [
  {
    question: 'Which fruit?',
    header: 'Fruit',
    options: [
      { label: 'Apple', description: 'A red or green fruit' },
      { label: 'Pear', description: null },
    ],
    multiSelect: false,
  },
];
const PLAN = {
  plan: '1. Create `hello.txt`.\n2. Write `hi`.\n',
  planFilePath: '~/.claude/plans/p.md',
};

let fakes: FakeFeedDeps;
let service: FeedService;
let tempDirs: string[] = [];

function start(options: FeedServiceOptions = {}): FeedService {
  service = createFeedService(fakes.deps, options);
  return service;
}

function send(body: Record<string, unknown>) {
  const request = hookRequest(body);
  service.onHook(request);
  return request;
}

describe('scheduled prompt refusal', () => {
  it.each(['claude', 'codex'])('denies a %s hook immediately and leaves a manual neighbor interactive', async provider => {
    const manual = { ...REF, sessionId: 's-999' };
    fakes = fakeFeedDeps([{ ref: REF, provider }, { ref: manual, provider }]);
    const refuse = vi.fn<(ref: SessionRef, kind: string) => boolean>(ref => ref.sessionId === REF.sessionId);
    start({ refuseScheduledPrompt: refuse });
    const body = permission('Bash', { command: 'private tool argument' });
    const scheduled = hookRequest(body);
    expect(service.refuseScheduledHook(scheduled)).toBe(true);
    expect(scheduled.responses).toEqual([{
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny' } },
    }]);
    expect(refuse.mock.calls).toEqual([[REF, 'approval']]);
    expect(service.peekAttention(REF)).toEqual([]);

    const human = hookRequest(body, manual);
    expect(service.refuseScheduledHook(human)).toBe(false);
    service.onHook(human);
    expect(human.responses).toEqual([]);
    expect((await service.snapshot(manual)).items).toContainEqual(expect.objectContaining({ kind: 'permission', state: 'pending' }));
  });

  it.each([
    { body: pre('q', 'AskUserQuestion', { questions: QUESTIONS }), kind: 'question', reply: {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    } },
    { body: { hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'private tool argument' }, kind: 'approval', reply: {} },
    { body: { hook_event_name: 'Notification', notification_type: 'elicitation_dialog' }, kind: 'question', reply: {} },
  ] as const)('consumes $body.hook_event_name before a card or notification', ({ body, kind, reply }) => {
    const refuse = vi.fn<(ref: SessionRef, kind: string) => boolean>(() => true);
    start({ refuseScheduledPrompt: refuse });
    const request = hookRequest(body);
    expect(service.refuseScheduledHook(request)).toBe(true);
    expect(request.responses).toEqual([reply]);
    expect(refuse.mock.calls).toEqual([[REF, kind]]);
    expect(service.peekAttention(REF)).toEqual([]);
  });
});

const feedChanged = (client: ReturnType<typeof fakeClient>): Array<EventData<'feed.changed'>> =>
  client.sent
    .filter((message) => 'event' in message && message.event === 'feed.changed')
    .map((message) => (message as { data: EventData<'feed.changed'> }).data);

const ofKind = <K extends FeedItem['kind']>(items: readonly FeedItem[], kind: K) =>
  items.filter((item): item is Extract<FeedItem, { kind: K }> => item.kind === kind);

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'feed-'));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  fakes = fakeFeedDeps();
});

it('publishes live API retries from the log once and keeps the turn open', async () => {
  const root = await tempRoot();
  const file = path.join(root, 'log.jsonl');
  await writeFile(file, '');
  fakes.setLogFile(file);
  const time = Date.parse('2026-10-05T10:00:00.000Z');
  start({ roots: () => [root], now: () => time });
  const client = fakeClient();
  service.subscribe(REF, client);
  send(prompt('hello'));
  send(display('answer', 0, 'Partial '));
  await writeFile(file, `${JSON.stringify({
    type: 'system', subtype: 'api_error', uuid: 'retry-6',
    timestamp: new Date(time + 1000).toISOString(),
    error: { status: 429, message: 'Usage limit reached for 5 hour.' },
    retryInMs: 8000, retryAttempt: 6, maxRetries: 10,
  })}\n`);
  fakes.emitLog();
  await vi.waitFor(async () => {
    const snapshot = await service.snapshot(REF);
    expect(ofKind(snapshot.items, 'error')).toHaveLength(1);
  });
  expect(feedChanged(client).flatMap((delta) => delta.upsert)).toContainEqual(
    expect.objectContaining({ kind: 'error', retry: { delayMs: 8000, attempt: 6, maxAttempts: 10 } }),
  );
  fakes.emitLog();
  send(display('answer', 1, 'Recovered', true));
  const snapshot = await service.snapshot(REF);
  expect(ofKind(snapshot.items, 'error')).toHaveLength(1);
  expect(ofKind(snapshot.items, 'turn')).toHaveLength(0);
  expect(ofKind(snapshot.items, 'text')[0]).toMatchObject({ text: 'Partial Recovered' });
  expect(ofKind(snapshot.items, 'error')[0]).toMatchObject({ retry: { resolved: true } });
});

afterEach(async () => {
  await service?.stop();
  vi.useRealTimers();
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs = [];
});

describe('feed.progress source, quota and lifecycle', () => {
  const THREAD = '019ce3d5-584a-7be2-922e-b8185a8d7c19';
  const OTHER_THREAD = '019ce3d5-9999-7be2-922e-b8185a8d7c00';
  const LAUNCH = '12345678-1234-1234-1234-123456789abc';
  const NEXT_LAUNCH = '22345678-1234-1234-1234-123456789abc';
  function provenance() {
    const stamp = { provider: 'claude', providerSessionId: SESSION as string | null, startedAtProcess: 'SECRET-process-A' as string | null, pid: 1 as number | null,
      codexThreadBinding: undefined as WorkSession['codexThreadBinding'] };
    const entry = fakes.deps.works.entry;
    vi.spyOn(fakes.deps.works, 'entry').mockImplementation((...args) => {
      const value = entry(...args);
      const { codexThreadBinding, ...source } = stamp;
      return value === undefined ? undefined : { ...value, map: { ...value.map,
        sessions: value.map.sessions.map((session) => {
          const next = { ...session, ...source };
          if (codexThreadBinding === undefined) delete next.codexThreadBinding;
          else next.codexThreadBinding = codexThreadBinding;
          return next;
        }),
      } };
    });
    return stamp;
  }

  function codexProvenance() {
    const stamp = provenance();
    stamp.provider = 'codex';
    stamp.providerSessionId = THREAD;
    stamp.codexThreadBinding = { launchRevision: LAUNCH, pid: 1, startedAtProcess: stamp.startedAtProcess!, threadId: THREAD };
    return stamp;
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  }

  const toolId = (id: string): string => createHash('sha256').update(`tool:${id}`).digest('hex');

  async function cold(readRecords?: FeedServiceOptions['readRecords']) {
    const root = await tempRoot();
    const file = path.join(root, 'log.jsonl');
    await copyFile(path.join(FIXTURES, 'synthetic-write.jsonl'), file);
    fakes.setLogFile(file);
    start({ roots: () => [root], ...(readRecords === undefined ? {} : { readRecords }) });
    return file;
  }

  async function codexLog() {
    const root = await tempRoot();
    const file = path.join(root, 'rollout.jsonl');
    const row = (ordinal: number, id = `cmd-${ordinal}`) => JSON.stringify({ timestamp: '2026-10-26T12:00:00.000Z', ordinal,
      type: 'event_msg', payload: { type: 'item_completed', item: {
        type: 'CommandExecution', id, command: ['SECRET-command'], status: 'completed', exit_code: 0,
      } } });
    await writeFile(file, `${row(1)}\n`);
    fakes.setLogFile(file);
    return { file, row };
  }

  it.each(['missing', 'unverified', 'extra-key', 'invalid-nonce', 'pid', 'process-stamp', 'raw-thread'] as const)(
    'Codex rejects %s proof while raw Chat still seeds normally', async (invalid) => {
      const stamp = codexProvenance();
      if (invalid === 'missing') stamp.codexThreadBinding = undefined;
      else if (invalid === 'unverified') stamp.codexThreadBinding!.threadId = null;
      else if (invalid === 'extra-key') Object.assign(stamp.codexThreadBinding!, { extra: 'SECRET-proof' });
      else if (invalid === 'invalid-nonce') stamp.codexThreadBinding!.launchRevision = 'SECRET-invalid-nonce';
      else if (invalid === 'pid') stamp.codexThreadBinding!.pid = 2;
      else if (invalid === 'process-stamp') stamp.codexThreadBinding!.startedAtProcess = 'SECRET-other-process';
      else stamp.providerSessionId = OTHER_THREAD;
      await codexLog();
      start();
      expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'unavailable', recent: [], current: null });
      expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(1);
      expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
    },
  );

  it('Codex fallback seed stays raw-only; late same-thread proof admits subsequent new IDs only', async () => {
    const stamp = codexProvenance();
    const proof = stamp.codexThreadBinding!;
    stamp.codexThreadBinding = undefined;
    const { file, row } = await codexLog();
    start();
    expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(1);
    expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
    stamp.codexThreadBinding = proof;
    fakes.setSessions([{ ref: REF, provider: 'codex' }]);
    expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
    fakes.emitLog();
    await vi.waitFor(async () => expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'available', recent: [] }));
    writeFileSync(file, `${row(2, 'cmd-1')}\n${row(3)}\n`, { flag: 'a' });
    fakes.emitLog();
    await vi.waitFor(async () => expect((await service.progress(REF, fakeClient())).recent.map((line) => line.id)).toEqual([toolId('cmd-3')]));
    expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(2);
  });

  it('Codex retained same-nonce proof for process A never authorizes repeated starts of process B', async () => {
    const stamp = codexProvenance();
    const originalProof = { ...stamp.codexThreadBinding! };
    const { file, row } = await codexLog();
    start();
    expect((await service.progress(REF, fakeClient())).availability).toBe('available');
    fakes.setProcess({ pid: 2 });
    stamp.pid = 2;
    stamp.startedAtProcess = 'SECRET-process-B';
    for (let attempt = 0; attempt < 2; attempt++) {
      fakes.emitStart(REF);
      fakes.setSessions([{ ref: REF, provider: 'codex' }]);
      writeFileSync(file, `${row(attempt + 2)}\n`, { flag: 'a' });
      fakes.emitLog();
      await vi.waitFor(async () => expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(attempt + 2));
      expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
    }
    expect(stamp.codexThreadBinding).toEqual(originalProof);
  });

  it('Codex nonce change alone invalidates an epoch with identical thread and process values', async () => {
    const stamp = codexProvenance();
    const { file, row } = await codexLog();
    start();
    expect((await service.progress(REF, fakeClient())).recent.map((line) => line.id)).toEqual([toolId('cmd-1')]);
    stamp.codexThreadBinding = { ...stamp.codexThreadBinding!, launchRevision: NEXT_LAUNCH };
    fakes.setSessions([{ ref: REF, provider: 'codex' }]);
    expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
    writeFileSync(file, `${row(2)}\n`, { flag: 'a' });
    fakes.emitLog();
    await vi.waitFor(async () => expect((await service.progress(REF, fakeClient())).recent.map((line) => line.id)).toEqual([toolId('cmd-2')]));
    const json = JSON.stringify(await service.progress(REF, fakeClient()));
    for (const secret of [THREAD, LAUNCH, NEXT_LAUNCH, stamp.startedAtProcess!, file, 'SECRET-command', 'codexThreadBinding']) expect(json).not.toContain(secret);
  });

  it.each(['nonce', 'tail-file'] as const)('Codex checks %s after a cold read awaits and keeps raw Chat intact', async (change) => {
    const stamp = codexProvenance();
    const { file, row } = await codexLog();
    const entered = deferred<void>();
    const release = deferred<void>();
    const original = codexSource.createRolloutTail;
    let first = true;
    const create = vi.spyOn(codexSource, 'createRolloutTail').mockImplementation((...args) => {
      const tail = original(...args);
      return { ...tail, read: async () => {
        const records = await tail.read();
        if (first) { first = false; entered.resolve(undefined); await release.promise; }
        return records;
      } };
    });
    try {
      start();
      const pending = service.progress(REF, fakeClient());
      await entered.promise;
      if (change === 'nonce') stamp.codexThreadBinding = { ...stamp.codexThreadBinding!, launchRevision: NEXT_LAUNCH };
      else { const other = path.join(path.dirname(file), 'other.jsonl'); await writeFile(other, ''); fakes.setLogFile(other); }
      fakes.setSessions([{ ref: REF, provider: 'codex' }]);
      release.resolve(undefined);
      expect(await pending).toMatchObject({ availability: 'unavailable', recent: [] });
      // Журнал сменился (b-005): лента пересеяна на новый (пустой) журнал и не хранит чужую историю.
      expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(change === 'nonce' ? 1 : 0);
      writeFileSync(file, `${row(2)}\n`, { flag: 'a' });
      fakes.emitLog();
      if (change === 'nonce') {
        await vi.waitFor(async () => expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(2));
        expect((await service.progress(REF, fakeClient())).recent.map((line) => line.id)).toEqual([toolId('cmd-2')]);
      } else {
        // Хвост идёт по новому журналу: запись в прежний не приходит.
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(0);
        // Пересев на журнал, который сошёлся с доказательством, — прошлые вызовы в progress не попадают.
        expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'available', recent: [] });
        fakes.setLogFile(file);
        fakes.setSessions([{ ref: REF, provider: 'codex' }]);
        await vi.waitFor(async () => expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(2));
        expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'available', recent: [] });
      }
    } finally { release.resolve(undefined); create.mockRestore(); }
  });

  it('Codex stopped cold seed accepts a complete proof but exit does not confirm a pending restart', async () => {
    codexProvenance();
    await codexLog();
    fakes.setProcess(null);
    start();
    expect((await service.progress(REF, fakeClient())).recent).toHaveLength(1);
    fakes.setProcess({ pid: 2 });
    fakes.emitStart(REF);
    fakes.setProcess(null);
    fakes.emitExit(REF);
    expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
  });

  it.each(['before-exit', 'after-exit'] as const)('Codex first-feed start %s cannot recover retained process A proof after unconfirmed B exits', async (creation) => {
    codexProvenance();
    const { file, row } = await codexLog();
    const entry = vi.mocked(fakes.deps.works.entry).getMockImplementation()!;
    let visible = creation === 'before-exit';
    vi.mocked(fakes.deps.works.entry).mockImplementation((...args) => visible ? entry(...args) : undefined);
    fakes.setProcess({ pid: 2 });
    start();
    fakes.emitStart(REF);
    if (visible) {
      expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(1);
      expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
    }
    fakes.setProcess(null);
    fakes.emitExit(REF);
    visible = true;
    expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(1);
    writeFileSync(file, `${row(2)}\n`, { flag: 'a' });
    fakes.emitLog();
    await vi.waitFor(async () => expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(2));
    expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
  });

  it('Codex deferred first feed accepts a map-confirmed B stopped cold seed after log indexing', async () => {
    const stamp = codexProvenance();
    const previousProof = stamp.codexThreadBinding!;
    const { file, row } = await codexLog();
    fakes.setLogFile(null);
    const entry = vi.mocked(fakes.deps.works.entry).getMockImplementation()!;
    let visible = false;
    vi.mocked(fakes.deps.works.entry).mockImplementation((...args) => visible ? entry(...args) : undefined);
    fakes.setProcess({ pid: 2 });
    start();
    fakes.emitStart(REF);
    stamp.pid = 2;
    stamp.startedAtProcess = 'SECRET-process-B';
    stamp.codexThreadBinding = undefined;
    visible = true;
    fakes.setSessions([{ ref: REF, provider: 'codex' }]);
    fakes.setProcess(null);
    fakes.emitExit(REF);
    fakes.setLogFile(file);
    expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
    stamp.codexThreadBinding = previousProof;
    expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
    stamp.codexThreadBinding = { launchRevision: NEXT_LAUNCH, pid: 2, startedAtProcess: stamp.startedAtProcess, threadId: THREAD };
    expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'available', recent: [] });
    expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(1);
    writeFileSync(file, `${row(2)}\n`, { flag: 'a' });
    fakes.emitLog();
    await vi.waitFor(async () => expect((await service.progress(REF, fakeClient())).recent.map((line) => line.id)).toEqual([toolId('cmd-2')]));
  });

  it.each(['removal', 'stop'] as const)('Codex pending start without a feed is cleaned up on %s', async (cleanup) => {
    codexProvenance();
    await codexLog();
    const entry = vi.mocked(fakes.deps.works.entry).getMockImplementation()!;
    let visible = false;
    vi.mocked(fakes.deps.works.entry).mockImplementation((...args) => visible ? entry(...args) : undefined);
    fakes.setProcess({ pid: 2 });
    start();
    fakes.emitStart(REF);
    if (cleanup === 'removal') fakes.setSessions([]);
    else await service.stop();
    fakes.setProcess(null);
    visible = true;
    fakes.setSessions([{ ref: REF, provider: 'codex' }]);
    if (cleanup === 'stop') start();
    expect((await service.progress(REF, fakeClient())).recent).toHaveLength(1);
  });

  it('Codex checks the full nonce again at delivery after the projection runs', async () => {
    const stamp = codexProvenance();
    await codexLog();
    start();
    expect((await service.progress(REF, fakeClient())).recent).toHaveLength(1);
    const original = progressModule.projectProgress;
    const projection = vi.spyOn(progressModule, 'projectProgress').mockImplementationOnce((...args) => {
      const result = original(...args);
      stamp.codexThreadBinding = { ...stamp.codexThreadBinding!, launchRevision: NEXT_LAUNCH };
      return result;
    });
    try { expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'unavailable', recent: [] }); }
    finally { projection.mockRestore(); }
  });

  it.each(['binding', 'file'] as const)('Codex never relabels a retained tail after a foreign %s observed only by progress', async (change) => {
    const stamp = codexProvenance();
    const { file, row } = await codexLog();
    start();
    expect((await service.progress(REF, fakeClient())).recent).toHaveLength(1);
    if (change === 'binding') stamp.providerSessionId = OTHER_THREAD;
    else {
      const other = path.join(path.dirname(file), 'other.jsonl');
      await writeFile(other, '');
      fakes.setLogFile(other);
    }
    expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
    stamp.providerSessionId = THREAD;
    fakes.setLogFile(file);
    writeFileSync(file, `${row(2)}\n`, { flag: 'a' });
    fakes.emitLog();
    await vi.waitFor(async () => expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(2));
    expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
  });

  it('Codex neighbours in the same cwd cannot authorize a fallback to the other session log', async () => {
    const otherRef = { ...REF, sessionId: 's-02' };
    fakes.setSessions([{ ref: REF, provider: 'codex' }, { ref: otherRef, provider: 'codex' }]);
    codexProvenance();
    const entry = vi.mocked(fakes.deps.works.entry).getMockImplementation()!;
    vi.mocked(fakes.deps.works.entry).mockImplementation((...args) => {
      const value = entry(...args);
      return value === undefined ? undefined : { ...value, map: { ...value.map,
        sessions: value.map.sessions.map((session) => session.id === otherRef.sessionId
          ? { ...session, codexThreadBinding: { ...session.codexThreadBinding!, launchRevision: NEXT_LAUNCH, threadId: OTHER_THREAD } } : session),
      } };
    });
    await codexLog();
    start();
    expect((await service.progress(REF, fakeClient())).recent).toHaveLength(1);
    expect(ofKind((await service.snapshot(otherRef)).items, 'tool')).toHaveLength(1);
    expect(await service.progress(otherRef, fakeClient())).toMatchObject({ availability: 'unavailable', recent: [], current: null });
    expect((await service.progress(REF, fakeClient())).availability).toBe('available');
  });

  it('validates ref and session before any source lookup or read', async () => {
    provenance();
    start();
    const lookup = vi.spyOn(fakes.deps.activity, 'logFile');
    await expect(service.progress({ ...REF, projectPath: null as unknown as string }, fakeClient())).rejects.toMatchObject({ code: 'bad_request' });
    await expect(service.progress({ ...REF, sessionId: 'missing' }, fakeClient())).rejects.toMatchObject({ code: 'not_found' });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('seeds once, preserves feed revision and Chat subscriptions, and emits no source stamp', async () => {
    provenance();
    const read = vi.fn(async (file: string) => (await readJsonlRecords(file)).records);
    await cold(read);
    const client = fakeClient();
    service.subscribe(REF, client);
    const result = await service.progress(REF, client);
    const snapshot = await service.snapshot(REF);
    expect(result.availability).toBe('available');
    expect(result.recent.length).toBeGreaterThan(0);
    expect(result.revision).toBe(snapshot.revision);
    expect(progressResult.safeParse(result).success).toBe(true);
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect(service.subscriberCount()).toBe(1);
    expect(await service.progress(REF, client)).toEqual(result);
    expect(read).toHaveBeenCalledOnce();
  });

  it.each(['providerSessionId', 'startedAtProcess'] as const)('fails closed with missing %s without reading or relabeling old state', async (field) => {
    const stamp = provenance();
    stamp[field] = null;
    const read = vi.fn(async () => []);
    await cold(read);
    expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'unavailable', recent: [] });
    expect(read).not.toHaveBeenCalled();
    send(pre('old-tool', 'Read', { path: 'SECRET' }));
    stamp[field] = 'newly-known';
    expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'unavailable', recent: [] });
    expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(1);
  });

  it.each(['provider', 'providerSessionId', 'startedAtProcess'] as const)('invalidates progress on %s change; only provider takeover replaces Chat', async (field) => {
    const stamp = provenance();
    start();
    send(pre('old', 'Read', {}));
    const before = await service.progress(REF, fakeClient());
    expect(before.availability).toBe('available');
    const previous = { ...stamp };
    stamp[field] = field === 'provider' ? 'codex' : 'SECRET-new';
    fakes.setSessions([{ ref: REF }]);
    expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'unavailable', recent: [], revision: before.revision + (field === 'provider' ? 1 : 0) });
    Object.assign(stamp, previous);
    fakes.setSessions([{ ref: REF }]);
    expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'unavailable', recent: [] });
    expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(field === 'provider' ? 0 : 1);
  });

  it('invalidates a restart event even before the work map publishes a new process stamp', async () => {
    provenance();
    start();
    send(pre('old', 'Read', {}));
    expect((await service.progress(REF, fakeClient())).availability).toBe('available');
    fakes.emitStart(REF);
    expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'unavailable', recent: [] });
  });

  it('recovers Claude after markStarted only from matching new hooks, excluding early and updated old IDs', async () => {
    const stamp = provenance();
    start();
    send(pre('old', 'Read', {}));
    expect((await service.progress(REF, fakeClient())).recent.map((row) => row.id)).toEqual([toolId('old')]);
    fakes.setProcess({ pid: 2 });
    fakes.emitStart(REF);
    send(pre('early', 'Read', {}));
    expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
    stamp.pid = 2;
    stamp.startedAtProcess = 'SECRET-process-new';
    fakes.setSessions([{ ref: REF }]);
    expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
    send(post('old', 'Read', {}, 'SECRET old response'));
    expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'available', recent: [], current: null });
    send(pre('fresh', 'Write', {}));
    expect((await service.progress(REF, fakeClient())).recent.map((row) => row.id)).toEqual([toolId('fresh')]);
    expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(3);
  });

  it('does not grant Claude rows from a wrong provider session hook', async () => {
    provenance();
    start();
    send({ ...pre('wrong', 'Read', {}), session_id: 'other-binding' });
    expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
    send(pre('right', 'Read', {}));
    expect((await service.progress(REF, fakeClient())).recent.map((row) => row.id)).toEqual([toolId('right')]);
  });

  it('recovers a new Claude session whose first hook precedes markStarted', async () => {
    const stamp = provenance();
    stamp.pid = null;
    stamp.startedAtProcess = null;
    fakes.setProcess({ pid: 7 });
    start();
    send(pre('before-mark-started', 'Read', {}));
    expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
    stamp.pid = 7;
    stamp.startedAtProcess = 'SECRET-started-7';
    fakes.setSessions([{ ref: REF }]);
    expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
    send(pre('after-mark-started', 'Write', {}));
    expect((await service.progress(REF, fakeClient())).recent.map((row) => row.id)).toEqual([toolId('after-mark-started')]);
  });

  it('does not replay history from a trustworthy seed started after lifecycle invalidation', async () => {
    const stamp = provenance();
    const root = await tempRoot();
    const file = path.join(root, 'log.jsonl');
    await copyFile(path.join(FIXTURES, 'synthetic-write.jsonl'), file);
    start({ roots: () => [root] });
    service.noteMode(REF, 'plan');
    fakes.setProcess({ pid: 2 });
    fakes.emitStart(REF);
    stamp.pid = 2;
    stamp.startedAtProcess = 'SECRET-process-2';
    fakes.setSessions([{ ref: REF }]);
    fakes.setLogFile(file);
    expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'available', recent: [], current: null });
    expect(ofKind((await service.snapshot(REF)).items, 'tool').length).toBeGreaterThan(0);
    send(pre('fresh-after-seed', 'Write', {}));
    expect((await service.progress(REF, fakeClient())).recent.map((row) => row.id)).toEqual([toolId('fresh-after-seed')]);
  });

  it('does not confirm pending onStart merely because the unconfirmed PTY later exits', async () => {
    provenance();
    start();
    send(pre('old', 'Read', {}));
    fakes.setProcess({ pid: 2 });
    fakes.emitStart(REF);
    send(pre('early', 'Read', {}));
    fakes.setProcess(null);
    fakes.emitExit(REF);
    expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'unavailable', recent: [] });
  });

  it('allows a trustworthy cold seed of a stopped session without an unconfirmed onStart', async () => {
    provenance();
    fakes.setProcess(null);
    await cold();
    expect((await service.progress(REF, fakeClient())).availability).toBe('available');
  });

  it('bounds eligibility to retained main-tool IDs through ring trim and new epochs', async () => {
    const stamp = provenance();
    start({ maxItems: 3 });
    const sets: Set<string>[] = [];
    let first = true;
    const add = Set.prototype.add;
    const spy = vi.spyOn(Set.prototype, 'add').mockImplementation(function (this: Set<string>, value: string) {
      // Снимаем retained epoch sets; batch.removed вправе копить вытеснения до flush.
      if (((first && value === 'tool:bounded-0') || value === 'tool:bounded-fresh') && !sets.includes(this)) sets.push(this);
      return add.call(this, value);
    });
    try {
      for (let i = 0; i < 40; i += 1) {
        send(pre(`bounded-${i}`, 'Read', {}));
        first = false;
      }
      expect((await service.progress(REF, fakeClient())).recent.map((row) => row.id)).toEqual([37, 38, 39].map((i) => toolId(`bounded-${i}`)));
      expect(sets.length).toBeGreaterThan(0);
      expect(sets.filter((set) => set.size > 3).map((set) => [...set])).toEqual([]);
      fakes.setProcess({ pid: 2 });
      fakes.emitStart(REF);
      stamp.pid = 2;
      stamp.startedAtProcess = 'SECRET-process-new';
      send(post('bounded-39', 'Read', {}, 'SECRET'));
      expect((await service.progress(REF, fakeClient())).recent).toEqual([]);
      send(pre('bounded-fresh', 'Write', {}));
      expect((await service.progress(REF, fakeClient())).recent.map((row) => row.id)).toEqual([toolId('bounded-fresh')]);
      expect(sets.every((set) => set.size <= 3)).toBe(true);
      fakes.setSessions([]);
      expect(sets.every((set) => set.size <= 3)).toBe(true);
    } finally { spy.mockRestore(); }
  });

  it('recovers Codex on normal late thread seed, keeps same-thread binding and rejects a retained foreign tail', async () => {
    const stamp = codexProvenance();
    stamp.providerSessionId = null;
    const root = await tempRoot();
    const file = path.join(root, 'rollout.jsonl');
    const other = path.join(root, 'other.jsonl');
    const row = (ordinal: number) => JSON.stringify({ timestamp: '2026-10-26T12:00:00.000Z', ordinal, type: 'event_msg', payload: {
      type: 'item_completed', item: { type: 'CommandExecution', id: `cmd-${ordinal}`, command: ['SECRET'], status: 'completed', exit_code: 0 },
    } });
    await writeFile(file, `${row(1)}\n`);
    await writeFile(other, '');
    vi.spyOn(fakes.deps.activity, 'logFile').mockImplementation(() => stamp.providerSessionId === null ? null : stamp.providerSessionId === THREAD ? file : other);
    start();
    service.onHook(hookRequest({ hook_event_name: 'SessionStart', session_id: SESSION }));
    expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
    stamp.providerSessionId = THREAD;
    fakes.setSessions([{ ref: REF, provider: 'codex' }]);
    fakes.emitLog();
    await vi.waitFor(async () => expect((await service.progress(REF, fakeClient())).recent.map((line) => line.id)).toEqual([toolId('cmd-1')]));
    fakes.setSessions([{ ref: REF, provider: 'codex' }]);
    expect((await service.progress(REF, fakeClient())).recent).toHaveLength(1);
    stamp.providerSessionId = 'different-thread';
    fakes.setSessions([{ ref: REF, provider: 'codex' }]);
    writeFileSync(file, `${row(2)}\n`, { flag: 'a' });
    fakes.emitLog();
    // Другой тред (b-005): лента пересеяна на его (пустой) журнал, запись в прежний не приходит.
    await vi.waitFor(async () => expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(0));
    expect((await service.progress(REF, fakeClient())).availability).toBe('unavailable');
    stamp.providerSessionId = THREAD;
    fakes.setSessions([{ ref: REF, provider: 'codex' }]);
    writeFileSync(file, `${row(3)}\n`, { flag: 'a' });
    fakes.emitLog();
    await vi.waitFor(async () => expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(3));
    expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'available', recent: [] });
  });

  it('caps retained eligibility at FEED_MAX_ITEMS even with a larger configured raw ring', async () => {
    provenance();
    start({ maxItems: FEED_MAX_ITEMS + 2 });
    const retained: Set<string>[] = [];
    let first = true;
    const add = Set.prototype.add;
    const spy = vi.spyOn(Set.prototype, 'add').mockImplementation(function (this: Set<string>, value: string) {
      if (first && value === 'tool:cap-0' && !retained.includes(this)) retained.push(this);
      return add.call(this, value);
    });
    try {
      for (let i = 0; i < FEED_MAX_ITEMS + 2; i += 1) {
        send(pre(`cap-${i}`, 'Read', {}));
        first = false;
      }
      expect(retained.length).toBeGreaterThan(0);
      expect(retained.every((set) => set.size <= FEED_MAX_ITEMS)).toBe(true);
      expect((await service.progress(REF, fakeClient())).recent).toHaveLength(20);
    } finally { spy.mockRestore(); }
  });

  it('rejects quota overflow before source lookup or projection and scopes it per client', async () => {
    provenance();
    let time = 0;
    start({ now: () => time });
    send(pre('tool', 'Read', {}));
    const client = fakeClient();
    const lookup = vi.spyOn(fakes.deps.activity, 'logFile');
    const project = vi.spyOn(progressModule, 'projectProgress');
    try {
      for (let i = 0; i < 4; i += 1) await service.progress(REF, client);
      const reads = lookup.mock.calls.length;
      const projections = project.mock.calls.length;
      await expect(service.progress(REF, client)).rejects.toMatchObject({ code: 'conflict', data: { reason: 'island-progress-rate-limit', retryAfterMs: 250 } });
      expect(lookup).toHaveBeenCalledTimes(reads);
      expect(project).toHaveBeenCalledTimes(projections);
      expect((await service.progress(REF, fakeClient())).availability).toBe('available');
      time = 1000;
      expect((await service.progress(REF, client)).availability).toBe('available');
    } finally { project.mockRestore(); }
  });

  it('shares a cold read with Chat and other clients, rejects concurrent calls from the same client', async () => {
    provenance();
    const held = deferred<RawRecord[]>();
    const read = vi.fn(() => held.promise);
    const file = await cold(read);
    const client = fakeClient();
    const first = service.progress(REF, client);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    await expect(service.progress(REF, client)).rejects.toMatchObject({ code: 'conflict', data: { reason: 'island-progress-rate-limit' } });
    const second = service.progress(REF, fakeClient());
    const chat = service.snapshot(REF);
    held.resolve((await readJsonlRecords(file)).records);
    const [a, b, snapshot] = await Promise.all([first, second, chat]);
    expect(a).toEqual(b);
    expect(a.availability).toBe('available');
    expect(a.revision).toBe(snapshot.revision);
    expect(read).toHaveBeenCalledOnce();
    expect(service.subscriberCount()).toBe(0);
  });

  it('does not attach newly known provenance to an unknown source read already started by Chat', async () => {
    const stamp = provenance();
    stamp.startedAtProcess = null;
    const held = deferred<RawRecord[]>();
    const read = vi.fn(() => held.promise);
    const file = await cold(read);
    const chat = service.snapshot(REF);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    stamp.startedAtProcess = 'SECRET-newly-known-process';
    const pending = service.progress(REF, fakeClient());
    held.resolve((await readJsonlRecords(file)).records);
    expect(await pending).toMatchObject({ availability: 'unavailable', recent: [] });
    await chat;
    expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'unavailable', recent: [] });
    expect(read).toHaveBeenCalledOnce();
  });

  it('returns unavailable after 2s but retains the underlying per-ref read until it settles', async () => {
    provenance();
    const held = deferred<RawRecord[]>();
    const read = vi.fn(() => held.promise);
    const file = await cold(read);
    vi.useFakeTimers();
    const client = fakeClient();
    const first = service.progress(REF, client);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(2000);
    expect(await first).toMatchObject({ availability: 'unavailable', recent: [] });
    const second = service.progress(REF, client);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await second).toMatchObject({ availability: 'unavailable', recent: [] });
    expect(read).toHaveBeenCalledOnce();
    held.resolve((await readJsonlRecords(file)).records);
    await vi.waitFor(async () => expect((await service.progress(REF, client)).availability).toBe('available'));
    expect(read).toHaveBeenCalledOnce();
  });

  it('keeps the raw Claude cold seed after a process starts during the read', async () => {
    const stamp = provenance();
    const held = deferred<RawRecord[]>();
    const read = vi.fn(() => held.promise);
    const file = await cold(read);
    const chat = service.snapshot(REF);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    stamp.startedAtProcess = 'SECRET-resumed';
    fakes.emitStart(REF);
    held.resolve((await readJsonlRecords(file)).records);
    expect(ofKind((await chat).items, 'tool').length).toBeGreaterThan(0);
    expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'unavailable', recent: [] });
    expect(read).toHaveBeenCalledOnce();
  });

  it('keeps the raw Codex cold seed and later polling after Resume during its read', async () => {
    const stamp = codexProvenance();
    const entered = deferred<void>();
    const release = deferred<void>();
    const original = codexSource.createRolloutTail;
    const create = vi.spyOn(codexSource, 'createRolloutTail').mockImplementation((...args) => {
      const tail = original(...args);
      return { ...tail, read: async () => {
        const records = await tail.read();
        entered.resolve(undefined);
        await release.promise;
        return records;
      } };
    });
    try {
      const root = await tempRoot();
      const file = path.join(root, 'rollout.jsonl');
      const row = (ordinal: number) => JSON.stringify({ timestamp: '2026-10-26T12:00:00.000Z', ordinal, type: 'event_msg', payload: {
        type: 'item_completed', item: { type: 'CommandExecution', id: `cmd-${ordinal}`, command: ['SECRET'], status: 'completed', exit_code: 0 },
      } });
      await writeFile(file, `${row(1)}\n`);
      fakes.setLogFile(file);
      start();
      const chat = service.snapshot(REF);
      await entered.promise;
      stamp.startedAtProcess = 'SECRET-resumed';
      stamp.codexThreadBinding = { ...stamp.codexThreadBinding!, launchRevision: NEXT_LAUNCH, startedAtProcess: stamp.startedAtProcess };
      fakes.emitStart(REF);
      release.resolve(undefined);
      expect(ofKind((await chat).items, 'tool')).toHaveLength(1);
      expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'unavailable', recent: [] });
      writeFileSync(file, `${row(2)}\n`, { flag: 'a' });
      fakes.emitLog();
      await vi.waitFor(async () => expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(2));
      expect((await service.progress(REF, fakeClient())).recent.map((line) => line.id)).toEqual([toolId('cmd-2')]);
    } finally { release.resolve(undefined); create.mockRestore(); }
  });

  it.each(['binding', 'process', 'remove-readd', 'dropClient', 'stop'] as const)('suppresses late delivery after %s and does not restore stale rows', async (change) => {
    const stamp = provenance();
    const held = deferred<RawRecord[]>();
    const read = vi.fn(() => held.promise);
    const file = await cold(read);
    const client = fakeClient();
    const pending = service.progress(REF, client);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    if (change === 'binding') stamp.providerSessionId = 'SECRET-binding-B';
    if (change === 'process') stamp.startedAtProcess = 'SECRET-process-B';
    if (change === 'remove-readd') {
      fakes.setSessions([]);
      fakes.setSessions([{ ref: REF }]);
      service.onHook(hookRequest(pre('new-B', 'Write', {})));
    }
    if (change === 'dropClient') service.dropClient(client);
    if (change === 'stop') await service.stop();
    held.resolve((await readJsonlRecords(file)).records);
    expect(await pending).toMatchObject({ availability: 'unavailable', recent: [] });
    if (change === 'binding' || change === 'process') {
      fakes.setLogFile(null);
      expect(ofKind((await service.snapshot(REF)).items, 'tool').length).toBeGreaterThan(0);
    }
    if (change === 'remove-readd') {
      const result = await service.progress(REF, fakeClient());
      expect(result.availability).toBe('available');
      expect(result.recent).toHaveLength(1);
    }
  });

  it('keeps the old read pinned across removal/readd and dropClient clears pending delivery and quota', async () => {
    provenance();
    const held = deferred<RawRecord[]>();
    const read = vi.fn(() => held.promise);
    await cold(read);
    const client = fakeClient();
    const first = service.progress(REF, client);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    service.dropClient(client);
    expect(await first).toMatchObject({ availability: 'unavailable' });
    fakes.setSessions([]);
    fakes.setSessions([{ ref: REF }]);
    const next = service.progress(REF, client);
    await new Promise((resolve) => setImmediate(resolve));
    expect(read).toHaveBeenCalledOnce();
    held.resolve([]);
    expect(await next).toMatchObject({ availability: 'unavailable', recent: [] });
  });

  it('keeps same-provider sessions and identical work-relative refs in different projects separate', async () => {
    const refs = [REF, { ...REF, sessionId: 's-02' }, { ...REF, projectPath: '/other/proj' }];
    fakes.setSessions(refs.map((ref) => ({ ref })));
    provenance();
    start();
    refs.forEach((ref, index) => service.onHook(hookRequest(pre(`tool-${index}`, 'Read', {}), ref)));
    const results = await Promise.all(refs.map((ref) => service.progress(ref, fakeClient())));
    expect(results.every((result) => result.availability === 'available' && result.recent.length === 1)).toBe(true);
    expect(new Set(results.map((result) => result.recent[0]?.id)).size).toBe(3);
  });

  it('updates closed-Chat Codex progress only through existing log updates, without extra polling or deadlock', async () => {
    const stamp = codexProvenance();
    const root = await tempRoot();
    const file = path.join(root, 'rollout.jsonl');
    const record = (ordinal: number) => JSON.stringify({ timestamp: '2026-10-26T12:00:00.000Z', ordinal, type: 'event_msg', payload: {
      type: 'item_completed', thread_id: 'main', turn_id: 'turn', item: { type: 'CommandExecution', id: `cmd-${ordinal}`, command: ['SECRET'], status: 'completed', exit_code: 0 },
    } });
    const started = JSON.stringify({ timestamp: '2026-10-26T11:59:59.000Z', ordinal: 0, type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } });
    await writeFile(file, `${started}\n${record(1)}\n`);
    fakes.setLogFile(file);
    start();
    const first = await service.progress(REF, fakeClient());
    expect(first.recent).toHaveLength(1);
    writeFileSync(file, `${record(2)}\n`, { flag: 'a' });
    expect((await service.progress(REF, fakeClient())).recent).toHaveLength(1);
    const client = fakeClient();
    service.subscribe(REF, client);
    fakes.emitLog();
    const [snapshot, progress] = await Promise.all([service.snapshot(REF), service.progress(REF, fakeClient())]);
    expect(snapshot.items.length).toBeGreaterThan(0);
    expect(progressResult.safeParse(progress).success).toBe(true);
    await vi.waitFor(async () => expect((await service.progress(REF, fakeClient())).recent).toHaveLength(2));
    service.unsubscribe(REF, client);
    writeFileSync(file, `${record(3)}\n`, { flag: 'a' });
    writeFileSync(file, `${JSON.stringify({ timestamp: '2026-10-26T12:00:01.000Z', ordinal: 4, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn' } })}\n`, { flag: 'a' });
    fakes.emitLog();
    await vi.waitFor(async () => expect((await service.progress(REF, fakeClient())).recent).toHaveLength(3));
    const done = await service.snapshot(REF);
    expect(ofKind(done.items, 'turn')).toHaveLength(1);
    expect(ofKind(done.items, 'turn')[0]?.interrupted).toBeUndefined();
    expect((await service.progress(REF, fakeClient())).current).toBeNull();
    expect(service.subscriberCount()).toBe(0);
    // Raw Chat сохраняет retained tail после restart; progress не переименовывает прежний provenance.
    stamp.startedAtProcess = 'SECRET-process-restarted';
    stamp.codexThreadBinding = { ...stamp.codexThreadBinding!, launchRevision: NEXT_LAUNCH, startedAtProcess: stamp.startedAtProcess };
    fakes.emitStart(REF);
    writeFileSync(file, `${record(5)}\n`, { flag: 'a' });
    fakes.emitLog();
    await vi.waitFor(async () => expect(ofKind((await service.snapshot(REF)).items, 'tool')).toHaveLength(4));
    expect((await service.progress(REF, fakeClient())).recent.map((line) => line.id)).toEqual([toolId('cmd-5')]);
    await service.stop();
  });

  it.each(['remove-readd', 'stop'] as const)('does not publish a late raw Codex poll after %s', async (change) => {
    const stamp = codexProvenance();
    const entered = deferred<void>();
    const release = deferred<void>();
    const original = codexSource.createRolloutTail;
    let polling: Promise<unknown> | undefined;
    const create = vi.spyOn(codexSource, 'createRolloutTail').mockImplementation((...args) => {
      const tail = original(...args);
      let count = 0;
      return { ...tail, read: () => {
        const run = (async () => {
          const records = await tail.read();
          if (++count === 2) { entered.resolve(undefined); await release.promise; }
          return records;
        })();
        if (count > 0) polling = run;
        return run;
      } };
    });
    try {
      const root = await tempRoot();
      const file = path.join(root, 'rollout.jsonl');
      const row = (ordinal: number) => JSON.stringify({ timestamp: '2026-10-26T12:00:00.000Z', ordinal, type: 'event_msg', payload: {
        type: 'item_completed', item: { type: 'CommandExecution', id: `A-${ordinal}`, command: ['SECRET-A'], status: 'completed', exit_code: 0 },
      } });
      await writeFile(file, `${row(1)}\n`);
      fakes.setLogFile(file);
      start();
      await service.progress(REF, fakeClient());
      const client = fakeClient();
      service.subscribe(REF, client);
      writeFileSync(file, `${row(2)}\n`, { flag: 'a' });
      fakes.emitLog();
      await entered.promise;
      if (change === 'stop') await service.stop();
      else {
        fakes.setSessions([]);
        stamp.provider = 'claude';
        stamp.providerSessionId = SESSION;
        fakes.setSessions([{ ref: REF }]);
        service.onHook(hookRequest(pre('new-B', 'Write', {})));
        service.subscribe(REF, client);
        await service.progress(REF, fakeClient());
      }
      const before = [...client.sent];
      release.resolve(undefined);
      await polling;
      await new Promise((resolve) => setImmediate(resolve));
      expect(client.sent).toEqual(before);
      if (change === 'remove-readd') expect(ofKind((await service.snapshot(REF)).items, 'tool').map((item) => item.toolUseId)).toEqual(['new-B']);
    } finally { release.resolve(undefined); create.mockRestore(); }
  });

  it('returns unavailable for missing or failed sources without exposing source errors', async () => {
    provenance();
    await cold(async () => { throw new Error('SECRET-source-failure'); });
    const result = await service.progress(REF, fakeClient());
    expect(result).toMatchObject({ availability: 'unavailable', recent: [] });
    expect(JSON.stringify(result)).not.toContain('SECRET');
    await service.stop();
    fakes.setLogFile(null);
    start();
    expect(await service.progress(REF, fakeClient())).toMatchObject({ availability: 'unavailable', recent: [] });
  });

  it('clears caller timers on stop while the underlying read remains pending', async () => {
    provenance();
    const held = deferred<RawRecord[]>();
    const read = vi.fn(() => held.promise);
    await cold(read);
    vi.useFakeTimers();
    const pending = service.progress(REF, fakeClient());
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    await service.stop();
    expect(await pending).toMatchObject({ availability: 'unavailable' });
    expect(vi.getTimerCount()).toBe(0);
    held.resolve([]);
  });
});

describe('снимок и дельты', () => {
  it('снимок живой ленты пишет строку с items, bytes и seedMs null', async () => {
    start();
    send(prompt('go'));

    const snapshot = await service.snapshot(REF);

    expect(fakes.log.info).toHaveBeenCalledWith('лента: снимок', expect.objectContaining({
      sessionId: REF.sessionId,
      workId: REF.workId,
      items: snapshot.items.length,
      bytes: expect.any(Number),
      seedMs: null,
      totalMs: expect.any(Number),
    }));
  });

  it('scope attention: ждущие карточки и последний text после последнего prompt, в порядке ленты', async () => {
    start();
    send(prompt('go'));
    send(display('m0', 0, 'old', true));
    send(pre('t1', 'Bash', { command: 'ls' }));
    send(permission('Bash', { command: 'ls' }));
    const question = send(pre('q1', 'AskUserQuestion', { questions: QUESTIONS }));
    const questionCard = ofKind((await service.snapshot(REF)).items, 'question')[0] as FeedQuestionCard;
    service.decide(REF, questionCard.cardId, { kind: 'question', answers: { 'Which fruit?': 'Pear' } });
    expect(question.responses).toHaveLength(1);
    send(display('m1', 0, 'one', true));
    send(display('m2', 0, 'two', true));
    send(pre('pl1', 'ExitPlanMode', PLAN));
    send(permission('ExitPlanMode', PLAN));

    const full = await service.snapshot(REF);
    const cut = await service.snapshot(REF, undefined, 'attention');

    expect(cut.items.map((item) => item.kind)).toEqual(['permission', 'text', 'plan']);
    expect(ofKind(cut.items, 'text')[0]).toMatchObject({ text: 'two' });
    expect(full.items.length).toBeGreaterThan(cut.items.length);
    expect(ofKind(full.items, 'text')).toHaveLength(3);
    expect(cut).toMatchObject({ revision: full.revision, schemaVersion: full.schemaVersion, mode: full.mode });
    // Лёгкий вызов `scope: 'attention'` на живой ленте без сева строку не пишет (D5-2): последняя строка — от полного снимка.
    expect(fakes.log.info).toHaveBeenLastCalledWith('лента: снимок', expect.objectContaining({ scope: null }));
  });

  it('scope attention: живая лента без сева — строки журнала нет; тот же вызов без scope — строка есть', async () => {
    start();
    send(prompt('go'));
    await service.snapshot(REF, undefined, 'attention');
    expect(fakes.log.info.mock.calls.filter(([msg]) => msg === 'лента: снимок')).toHaveLength(0);

    await service.snapshot(REF);
    expect(fakes.log.info.mock.calls.filter(([msg]) => msg === 'лента: снимок')).toHaveLength(1);
  });

  it('scope attention: пустая лента — пусто; без prompt — последний text вообще; без text — только карточки', async () => {
    start();
    expect((await service.snapshot(REF, undefined, 'attention')).items).toEqual([]);

    send(display('m1', 0, 'one', true));
    send(display('m2', 0, 'two', true));
    expect((await service.snapshot(REF, undefined, 'attention')).items.map((item) => item.kind)).toEqual(['text']);
    expect(ofKind((await service.snapshot(REF, undefined, 'attention')).items, 'text')[0]).toMatchObject({ text: 'two' });

    send(prompt('go'));
    expect((await service.snapshot(REF, undefined, 'attention')).items).toEqual([]);
    send(permission('Bash', { command: 'ls' }));
    expect((await service.snapshot(REF, undefined, 'attention')).items.map((item) => item.kind)).toEqual(['permission']);
  });

  it('дельты идут подписчику по revision, снимок сбрасывает пачку и продолжает счёт', async () => {
    vi.useFakeTimers();
    start();
    const client = fakeClient();
    service.subscribe(REF, client);

    send(prompt('go'));
    vi.advanceTimersByTime(50);
    send(pre('t1', 'Bash', { command: 'ls' }));
    const snapshot = await service.snapshot(REF);

    const deltas = feedChanged(client);
    expect(deltas.map((delta) => delta.revision)).toEqual([1, 2]);
    expect(deltas[0]?.upsert.map((item) => item.kind)).toEqual(['prompt']);
    expect(deltas[1]?.upsert.map((item) => item.id)).toEqual(['tool:t1']);
    expect(snapshot).toMatchObject({ revision: 2, schemaVersion: FEED_SCHEMA_VERSION });
    expect(snapshot.items.map((item) => item.kind)).toEqual(['prompt', 'tool']);

    send(post('t1', 'Bash', { command: 'ls' }, { stdout: 'a', stderr: '' }));
    vi.advanceTimersByTime(50);
    expect(feedChanged(client).at(-1)?.revision).toBe(3);
  });

  it('пачка 50 мс: несколько MessageDisplay — одна дельта с последней версией текста', () => {
    vi.useFakeTimers();
    start();
    const client = fakeClient();
    service.subscribe(REF, client);

    send(prompt('go'));
    send(display('m1', 0, 'one\n'));
    send(display('m1', 1, 'two\n'));
    vi.advanceTimersByTime(49);
    send(display('m1', 2, 'three\n', true));
    expect(feedChanged(client)).toHaveLength(0);
    vi.advanceTimersByTime(1);

    const deltas = feedChanged(client);
    expect(deltas).toHaveLength(1);
    const texts = ofKind(deltas[0]?.upsert ?? [], 'text');
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatchObject({ text: 'one\ntwo\nthree\n', streaming: false });
  });

  it('MessageDisplay получает ответ сразу, до отправки пачки', () => {
    vi.useFakeTimers();
    start();
    const request = send(display('m1', 0, 'hi\n'));
    expect(request.responses).toEqual([{}]);
  });

  it('отписка снимает подписку', () => {
    vi.useFakeTimers();
    start();
    const gone = fakeClient();
    service.subscribe(REF, gone);
    service.unsubscribe(REF, gone);

    send(prompt('a'));
    vi.advanceTimersByTime(50);

    expect(feedChanged(gone)).toHaveLength(0);
  });

  it('send() === false (буфер сокета выше порога) подписку не снимает: дельты идут дальше подряд', () => {
    // Буфер переполняет большой ответ самому окну (снимок ленты в 4 МиБ), а не медленный клиент: снятая
    // молча подписка оставляла чат на «Working…», пока человек не переключит вид (2026-10-15).
    vi.useFakeTimers();
    start();
    const busy = fakeClient(() => false);
    service.subscribe(REF, busy);

    send(prompt('a'));
    vi.advanceTimersByTime(50);
    send(prompt('b'));
    vi.advanceTimersByTime(50);
    send(prompt('c'));
    vi.advanceTimersByTime(50);

    const deltas = feedChanged(busy);
    expect(deltas).toHaveLength(3);
    const first = deltas[0]?.revision ?? 0;
    expect(deltas.map((delta) => delta.revision)).toEqual([first, first + 1, first + 2]);
    expect(deltas.flatMap((delta) => ofKind(delta.upsert, 'prompt').map((item) => item.text))).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  describe('буфер окна выше FEED_CLIENT_DROP_BYTES', () => {
    const MIB = 1024 * 1024;
    const resyncs = (client: ReturnType<typeof fakeClient>) =>
      client.sent.filter((message) => 'event' in message && message.event === 'feed.resync');

    it('окно с признаком и буфером 40 МиБ: подписки сняты, feed.resync на каждую, дельта ушла раньше', () => {
      vi.useFakeTimers();
      const other = { ...REF, sessionId: 's-02' };
      fakes = fakeFeedDeps([{ ref: REF }, { ref: other }]);
      start();
      const window = fakeClient(() => true, { features: [FEED_RESYNC_FEATURE], writableLength: () => 40 * MIB });
      service.subscribe(REF, window);
      service.subscribe(other, window);
      const stays = fakeClient();
      service.subscribe(REF, stays);

      send(prompt('a'));
      vi.advanceTimersByTime(50);

      expect(feedChanged(window)).toHaveLength(1);
      expect(window.sent.map((message) => ('event' in message ? message.event : null))).toEqual(['feed.changed', 'feed.resync', 'feed.resync']);
      expect(resyncs(window).map((message) => (message as { data: EventData<'feed.resync'> }).data.ref.sessionId).sort()).toEqual([other.sessionId, REF.sessionId].sort());
      expect(fakes.log.info).toHaveBeenCalledWith('лента: клиент отписан по буферу', { op: 'feed.clientDropped', client: 'test', queuedBytes: 40 * MIB, feeds: 2 });

      send(prompt('b'));
      vi.advanceTimersByTime(50);
      expect(feedChanged(window)).toHaveLength(1);
      expect(feedChanged(stays)).toHaveLength(2);
    });

    it('без признака feed-resync подписка остаётся (старое окно, мост телефона)', () => {
      vi.useFakeTimers();
      start();
      const old = fakeClient(() => true, { writableLength: () => 40 * MIB });
      service.subscribe(REF, old);

      send(prompt('a'));
      vi.advanceTimersByTime(50);
      send(prompt('b'));
      vi.advanceTimersByTime(50);

      expect(feedChanged(old)).toHaveLength(2);
      expect(resyncs(old)).toHaveLength(0);
    });

    it('ровно 32 МиБ — подписка остаётся', () => {
      vi.useFakeTimers();
      start();
      const edge = fakeClient(() => true, { features: [FEED_RESYNC_FEATURE], writableLength: () => FEED_CLIENT_DROP_BYTES });
      service.subscribe(REF, edge);

      send(prompt('a'));
      vi.advanceTimersByTime(50);
      send(prompt('b'));
      vi.advanceTimersByTime(50);

      expect(FEED_CLIENT_DROP_BYTES).toBe(32 * MIB);
      expect(feedChanged(edge)).toHaveLength(2);
      expect(resyncs(edge)).toHaveLength(0);
    });
  });

  it('снимок и подписка неизвестной сессии — not_found', async () => {
    start();
    const ref = { ...REF, sessionId: 's-99' };
    await expect(service.snapshot(ref)).rejects.toMatchObject({ code: 'not_found' });
    expect(() => service.subscribe(ref, fakeClient())).toThrow(HostError);
  });

  it('клиент отключился от хоста — dropClient снимает его подписки', () => {
    vi.useFakeTimers();
    start();
    const gone = fakeClient();
    const stays = fakeClient();
    service.subscribe(REF, gone);
    service.subscribe(REF, stays);
    service.dropClient(gone);

    send(prompt('a'));
    vi.advanceTimersByTime(50);

    expect(feedChanged(gone)).toHaveLength(0);
    expect(feedChanged(stays)).toHaveLength(1);
  });

  it('subscriberCount считает подписки и падает до нуля после dropClient', () => {
    start();
    const first = fakeClient();
    const second = fakeClient();
    expect(service.subscriberCount()).toBe(0);

    service.subscribe(REF, first);
    service.subscribe(REF, second);
    expect(service.subscriberCount()).toBe(2);

    service.dropClient(first);
    expect(service.subscriberCount()).toBe(1);
    service.dropClient(second);
    expect(service.subscriberCount()).toBe(0);
  });

  it('сессия пропала из работ: удержанным {}, лента и подписки забыты, таймеры сняты', async () => {
    vi.useFakeTimers();
    start();
    // Один таймер у службы постоянный — уборка старых картинок; он живёт до stop(), а не до конца сессии.
    const permanent = vi.getTimerCount();
    const client = fakeClient();
    service.subscribe(REF, client);
    send(prompt('go'));
    send(pre('t1', 'Bash', { command: 'ls' }));
    const request = send(permission('Bash', { command: 'ls' }));

    fakes.setSessions([]);

    expect(request.responses).toEqual([{}]);
    expect(vi.getTimerCount()).toBe(permanent);
    await expect(service.snapshot(REF)).rejects.toMatchObject({ code: 'not_found' });

    // Та же сессия заведена заново — лента с чистого листа, старый подписчик ничего не получает.
    fakes.setSessions([{ ref: REF }]);
    await expect(service.snapshot(REF)).resolves.toMatchObject({ items: [], revision: 0 });
    send(prompt('again'));
    vi.advanceTimersByTime(50);
    expect(feedChanged(client)).toHaveLength(0);
  });
});

describe('журнал задержек: feed.firstDelta', () => {
  const firstDeltaCalls = () =>
    fakes.log.info.mock.calls.filter(
      ([, data]) => (data as { op?: string } | undefined)?.op === 'feed.firstDelta',
    );

  it('эхо промпта метку не снимает: запись по первой дельте агента, вторая пачка молчит', () => {
    vi.useFakeTimers();
    let time = 1_000_000;
    start({ now: () => time });
    const client = fakeClient();
    service.subscribe(REF, client);

    service.markSent(REF);
    time += 500;
    send(prompt('go'));
    vi.advanceTimersByTime(50);
    expect(feedChanged(client)).toHaveLength(1);
    expect(firstDeltaCalls()).toHaveLength(0);

    time += 1_000;
    send(pre('t1', 'Bash', { command: 'ls' }));
    vi.advanceTimersByTime(50);

    expect(firstDeltaCalls()).toEqual([
      ['лента: первая дельта после отправки', { op: 'feed.firstDelta', ref: REF, sinceSendMs: 1_500 }],
    ]);

    send(pre('t2', 'Bash', { command: 'pwd' }));
    vi.advanceTimersByTime(50);
    expect(feedChanged(client)).toHaveLength(3);
    expect(firstDeltaCalls()).toHaveLength(1);
  });

  it('пишется и без подписчиков: Chat мог быть закрыт, а отправка прошла', () => {
    vi.useFakeTimers();
    let time = 5_000;
    start({ now: () => time });

    service.markSent(REF);
    time += 700;
    send(pre('t1', 'Bash', { command: 'ls' }));
    vi.advanceTimersByTime(50);

    expect(firstDeltaCalls()).toEqual([
      ['лента: первая дельта после отправки', { op: 'feed.firstDelta', ref: REF, sinceSendMs: 700 }],
    ]);
  });

  it('exit процесса снимает метку: следующая дельта записи не даёт', () => {
    vi.useFakeTimers();
    let time = 20_000;
    start({ now: () => time });

    service.markSent(REF);
    time += 400;
    fakes.emitExit(REF);
    vi.advanceTimersByTime(50);
    time += 60_000;
    send(pre('t1', 'Bash', { command: 'ls' }));
    vi.advanceTimersByTime(50);

    expect(firstDeltaCalls()).toHaveLength(0);
  });

  it('пустая пачка метку не снимает, без markSent записи нет', async () => {
    vi.useFakeTimers();
    let time = 9_000;
    start({ now: () => time });

    send(prompt('before'));
    vi.advanceTimersByTime(50);
    expect(firstDeltaCalls()).toHaveLength(0);

    service.markSent(REF);
    await service.snapshot(REF);
    expect(firstDeltaCalls()).toHaveLength(0);

    time += 300;
    send(pre('t1', 'Bash', { command: 'ls' }));
    vi.advanceTimersByTime(50);
    expect(firstDeltaCalls()).toEqual([
      ['лента: первая дельта после отправки', { op: 'feed.firstDelta', ref: REF, sinceSendMs: 300 }],
    ]);
  });
});

describe('кольцо', () => {
  it('2 001-й элемент вытесняет первый, removed — в дельте', async () => {
    vi.useFakeTimers();
    start();
    const client = fakeClient();
    service.subscribe(REF, client);
    for (let i = 0; i < FEED_MAX_ITEMS; i += 1) send(prompt(`p${i}`));
    vi.advanceTimersByTime(50);
    const first = (await service.snapshot(REF)).items[0];

    send(prompt('last'));
    vi.advanceTimersByTime(50);

    const delta = feedChanged(client).at(-1);
    expect(delta?.removed).toEqual([first?.id]);
    expect(delta?.upsert.map((item) => (item.kind === 'prompt' ? item.text : ''))).toEqual([
      'last',
    ]);
    const snapshot = await service.snapshot(REF);
    expect(snapshot.items).toHaveLength(FEED_MAX_ITEMS);
    expect(snapshot.items.some((item) => item.id === first?.id)).toBe(false);
  });

  it('предел байтов: старые элементы уходят, пока JSON ленты не уложится', async () => {
    start({ maxBytes: 4_000 });
    for (let i = 0; i < 20; i += 1) send(prompt(`${i}:${'x'.repeat(500)}`));

    const { items } = await service.snapshot(REF);
    const bytes = items.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0);
    expect(bytes).toBeLessThanOrEqual(4_000);
    expect(items.length).toBeGreaterThan(0);
    expect(items.at(-1)).toMatchObject({ kind: 'prompt', text: `19:${'x'.repeat(500)}` });
  });

  it('один элемент тяжелее предела байтов остаётся: лента не пустеет', async () => {
    start({ maxBytes: 100 });
    send(prompt('x'.repeat(500)));
    send(prompt('y'.repeat(500)));

    const { items } = await service.snapshot(REF);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'prompt', text: 'y'.repeat(500) });
  });

  it('вытесненная ждущая карточка отпускает свой хук пустым ответом', () => {
    start({ maxItems: 3 });
    send(prompt('go'));
    send(pre('t1', 'Bash', { command: 'ls' }));
    const request = send(permission('Bash', { command: 'ls' }));
    expect(request.responses).toEqual([]);
    send(prompt('a'));
    send(prompt('b'));
    send(prompt('c'));
    expect(request.responses).toEqual([{}]);
  });
});

describe('guest local permission boundary', () => {
  function guestProcess() {
    const get = fakes.deps.pty.get;
    fakes.deps.pty.get = ref => ({ ...get(ref)!, guest: true });
  }

  it('rejects phone and internal decisions while preserving a local held permission reply', () => {
    guestProcess();
    start();
    send(prompt('go'));
    send(pre('t1', 'Bash', { command: 'echo synthetic' }));
    const held = send(permission('Bash', { command: 'echo synthetic' }));
    const decision = { kind: 'permission', behavior: 'allow' } as const;
    expect(() => service.decide(REF, 'permission:t1', decision)).toThrow(/local/i);
    expect(() => service.decide(REF, 'permission:t1', decision, { ...fakeClient(), role: 'remote' })).toThrow(/local/i);
    expect(() => service.decide(REF, 'permission:t1', decision, { ...fakeClient(), role: 'guest' })).toThrow(/local/i);
    expect(held.responses).toEqual([]);
    expect(service.decide(REF, 'permission:t1', decision, fakeClient())).toEqual({ applied: true, state: 'allowed' });
    expect(held.responses).toHaveLength(1);
    expect(fakes.writes).toEqual([]);
  });

  it('only a verified local owner can interrupt a guest process', () => {
    guestProcess();
    start();
    expect(() => service.interrupt(REF)).toThrow(/local/i);
    expect(() => service.interrupt(REF, { ...fakeClient(), role: 'remote' })).toThrow(/local/i);
    expect(fakes.writes).toEqual([]);
    service.interrupt(REF, fakeClient());
    expect(fakes.writes).toEqual(['\x1b']);
  });
});

describe('удержание хуков и решения', () => {
  it('PermissionRequest держится до решения окна; второе решение ничего не шлёт', () => {
    start();
    const suggestions = [
      { type: 'addRules', rules: [{ toolName: 'Bash' }], destination: 'session' },
    ];
    send(prompt('go'));
    expect(send(pre('t1', 'Bash', { command: 'ls' })).responses).toEqual([{}]);
    const request = send(permission('Bash', { command: 'ls' }, suggestions));
    expect(request.responses).toEqual([]);

    const first = service.decide(REF, 'permission:t1', {
      kind: 'permission',
      behavior: 'allow',
      always: true,
    });
    const second = service.decide(REF, 'permission:t1', { kind: 'permission', behavior: 'deny' });

    expect(first).toEqual({ applied: true, state: 'allowed' });
    expect(second).toEqual({ applied: false, state: 'allowed' });
    expect(request.responses).toEqual([
      {
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: { behavior: 'allow', updatedPermissions: suggestions },
        },
      },
    ]);
  });

  it('PostToolUse того же вызова: хуку {}, карточка elsewhere, решение после — applied false', async () => {
    start();
    send(prompt('go'));
    send(pre('t1', 'Bash', { command: 'ls' }));
    const request = send(permission('Bash', { command: 'ls' }));
    send(post('t1', 'Bash', { command: 'ls' }, { stdout: '', stderr: '' }));

    expect(request.responses).toEqual([{}]);
    const card = ofKind((await service.snapshot(REF)).items, 'permission')[0];
    expect(card?.state).toBe('elsewhere');
    expect(service.decide(REF, 'permission:t1', { kind: 'permission', behavior: 'allow' })).toEqual(
      {
        applied: false,
        state: 'elsewhere',
      },
    );
    expect(request.responses).toHaveLength(1);
  });

  it('decide: карточки нет — not_found; решение не того вида — applied false и хук ждёт', () => {
    start();
    send(prompt('go'));
    send(pre('t1', 'Bash', { command: 'ls' }));
    const request = send(permission('Bash', { command: 'ls' }));

    expect(() =>
      service.decide(REF, 'permission:nope', { kind: 'permission', behavior: 'allow' }),
    ).toThrow(HostError);
    expect(service.decide(REF, 'permission:t1', { kind: 'question', answers: {} })).toEqual({
      applied: false,
      state: 'pending',
    });
    expect(request.responses).toEqual([]);
  });

  it('вопрос: PreToolUse(AskUserQuestion) удержан, ответ несёт полный tool_input и answers', async () => {
    start();
    const input = { questions: QUESTIONS, note: 'n'.repeat(20_000) };
    send(prompt('go'));
    const request = send(pre('q1', 'AskUserQuestion', input));
    expect(request.responses).toEqual([]);

    const card = ofKind((await service.snapshot(REF)).items, 'question')[0] as FeedQuestionCard;
    expect(card.truncated).toBe(true);
    expect(
      service.decide(REF, card.cardId, { kind: 'question', answers: { 'Which fruit?': 'Pear' } }),
    ).toEqual({
      applied: true,
      state: 'answered',
    });
    expect(request.responses).toEqual([
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          updatedInput: { ...input, answers: { 'Which fruit?': 'Pear' } },
        },
      },
    ]);
  });

  it('PreToolUse(ExitPlanMode) — {} сразу; PermissionRequest(ExitPlanMode) удержан за карточкой plan', async () => {
    start();
    send(prompt('plan it'));
    expect(send(pre('pl1', 'ExitPlanMode', PLAN)).responses).toEqual([{}]);
    const request = send(permission('ExitPlanMode', PLAN));
    expect(request.responses).toEqual([]);

    const items = (await service.snapshot(REF)).items;
    expect(ofKind(items, 'permission')).toHaveLength(0);
    const plan = ofKind(items, 'plan')[0] as FeedPlanCard;
    expect(plan.cardId).toBe('plan:pl1');

    expect(service.decide(REF, 'plan:pl1', { kind: 'plan', choice: 'auto-accept' })).toEqual({
      applied: true,
      state: 'allowed',
    });
    expect(request.responses).toEqual([
      {
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: {
            behavior: 'allow',
            updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
          },
        },
      },
    ]);
  });

  it('PermissionRequest(ExitPlanMode) без карточки plan: карточка permission, решение plan не идёт, permission — allow', async () => {
    start();
    send(prompt('go'));
    const request = send(permission('ExitPlanMode', PLAN));
    expect(request.responses).toEqual([]);

    const card = ofKind((await service.snapshot(REF)).items, 'permission')[0] as FeedPermissionCard;
    expect(card.toolName).toBe('ExitPlanMode');
    expect(service.decide(REF, card.cardId, { kind: 'plan', choice: 'auto-accept' })).toEqual({
      applied: false,
      state: 'pending',
    });
    expect(request.responses).toEqual([]);

    expect(service.decide(REF, card.cardId, { kind: 'permission', behavior: 'allow' })).toEqual({
      applied: true,
      state: 'allowed',
    });
    expect(request.responses).toEqual([
      { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } },
    ]);
  });

  it('карточка плана до PermissionRequest: решать нечем — applied false, состояние pending', () => {
    start();
    send(pre('pl1', 'ExitPlanMode', PLAN));
    expect(service.decide(REF, 'plan:pl1', { kind: 'plan', choice: 'manual' })).toEqual({
      applied: false,
      state: 'pending',
    });
  });

  it('синтетический поток: вопросы и план удержаны, PostToolUse снимает их {}, прочее — {} сразу', () => {
    start();
    const held: Array<{ event: unknown; request: ReturnType<typeof hookRequest> }> = [];
    for (const body of [
      prompt('Pick a fruit and review a plan.'),
      pre('q1', 'AskUserQuestion', { questions: QUESTIONS }),
      post('q1', 'AskUserQuestion', { questions: QUESTIONS }, { answers: { 'Which fruit?': 'Pear' } }),
      pre('q2', 'AskUserQuestion', { questions: QUESTIONS }),
      post('q2', 'AskUserQuestion', { questions: QUESTIONS }, { answers: { 'Which fruit?': 'Pear' } }),
      permission('ExitPlanMode', PLAN),
      post('plan-1', 'ExitPlanMode', PLAN, {}),
    ]) {
      const request = send({ ...body, session_id: SESSION });
      if (request.responses.length === 0) held.push({ event: body['hook_event_name'], request });
    }
    // Первый вопрос и второй — PreToolUse, план — PermissionRequest; все сняты своим PostToolUse.
    expect(held.map((item) => item.event)).toEqual([
      'PreToolUse',
      'PreToolUse',
      'PermissionRequest',
    ]);
    for (const { request } of held) expect(request.responses).toEqual([{}]);
  });

  it('таймаут часа: хуку {}, карточка stale (фальшивые таймеры)', async () => {
    vi.useFakeTimers();
    start();
    send(prompt('go'));
    send(pre('t1', 'Bash', { command: 'ls' }));
    const request = send(permission('Bash', { command: 'ls' }));

    vi.advanceTimersByTime(3_600_000);

    expect(request.responses).toEqual([{}]);
    const card = ofKind((await service.snapshot(REF)).items, 'permission')[0] as FeedPermissionCard;
    expect(card.state).toBe('stale');
  });

  it('CLI закрыл удержанный запрос сам — карточка elsewhere, решение не применяется', async () => {
    start();
    send(pre('t1', 'Bash', { command: 'ls' }));
    const request = send(permission('Bash', { command: 'ls' }));
    request.abandon();

    expect(ofKind((await service.snapshot(REF)).items, 'permission')[0]?.state).toBe('elsewhere');
    expect(
      service.decide(REF, 'permission:t1', { kind: 'permission', behavior: 'allow' }).applied,
    ).toBe(false);
  });

  it('активность стала idle — ждущая карточка elsewhere, хуку {}; удержанный вопрос не трогается', async () => {
    start();
    send(prompt('go'));
    send(pre('t1', 'Bash', { command: 'ls' }));
    const bash = send(permission('Bash', { command: 'ls' }));
    const question = send(pre('q1', 'AskUserQuestion', { questions: QUESTIONS }));

    fakes.emitActivity(REF, 'working');
    fakes.emitActivity(REF, 'idle');

    expect(bash.responses).toEqual([{}]);
    expect(question.responses).toEqual([]);
    const items = (await service.snapshot(REF)).items;
    expect(ofKind(items, 'permission')[0]?.state).toBe('elsewhere');
    expect(ofKind(items, 'question')[0]?.state).toBe('pending');
  });

  it('удержанный вопрос: службе активности — questionHeld(ref, true, текст первого вопроса) один раз; ответ окна — false', () => {
    start();
    const held = vi.mocked(fakes.deps.activity.questionHeld);
    send(prompt('go'));
    const request = send(pre('q1', 'AskUserQuestion', { questions: QUESTIONS }));
    expect(request.responses).toEqual([]);
    expect(held.mock.calls).toEqual([[REF, true, 'Which fruit?']]);

    service.decide(REF, 'question:q1', { kind: 'question', answers: { 'Which fruit?': 'Pear' } });
    expect(held.mock.calls).toEqual([
      [REF, true, 'Which fruit?'],
      [REF, false],
    ]);
  });

  it('удержанный вопрос: из нескольких вопросов в detail — текст первого; без текста вопроса — null', () => {
    start();
    const held = vi.mocked(fakes.deps.activity.questionHeld);
    send(prompt('go'));
    send(
      pre('q1', 'AskUserQuestion', {
        questions: [{ question: 'Which DB?', options: [] }, { question: 'Which cache?', options: [] }],
      }),
    );
    expect(held.mock.calls).toEqual([[REF, true, 'Which DB?']]);

    service.decide(REF, 'question:q1', { kind: 'question', answers: { 'Which DB?': 'pg' } });
    held.mockClear();
    send(pre('q2', 'AskUserQuestion', { questions: [] }));
    expect(held.mock.calls).toEqual([[REF, true, null]]);
  });

  it('вопрос: CLI закрыл запрос сам — questionHeld(ref, false)', () => {
    start();
    const held = vi.mocked(fakes.deps.activity.questionHeld);
    send(prompt('go'));
    const request = send(pre('q1', 'AskUserQuestion', { questions: QUESTIONS }));
    request.abandon();
    expect(held.mock.calls).toEqual([
      [REF, true, 'Which fruit?'],
      [REF, false],
    ]);
  });

  it('вопрос: таймаут часа — questionHeld(ref, false)', () => {
    vi.useFakeTimers();
    start();
    const held = vi.mocked(fakes.deps.activity.questionHeld);
    send(prompt('go'));
    send(pre('q1', 'AskUserQuestion', { questions: QUESTIONS }));
    vi.advanceTimersByTime(3_600_000);
    expect(held.mock.calls).toEqual([
      [REF, true, 'Which fruit?'],
      [REF, false],
    ]);
  });

  it('вопрос: stop() — questionHeld(ref, false)', () => {
    start();
    const held = vi.mocked(fakes.deps.activity.questionHeld);
    send(prompt('go'));
    send(pre('q1', 'AskUserQuestion', { questions: QUESTIONS }));
    void service.stop();
    expect(held.mock.calls).toEqual([
      [REF, true, 'Which fruit?'],
      [REF, false],
    ]);
  });

  it('удержанный PermissionRequest службу активности не трогает: диалог показывает сам CLI', () => {
    start();
    send(prompt('go'));
    send(pre('t1', 'Bash', { command: 'ls' }));
    send(permission('Bash', { command: 'ls' }));
    expect(fakes.deps.activity.questionHeld).not.toHaveBeenCalled();
  });

  it('решение окна на удержанный PermissionRequest — отметка «ответили» службе активности', () => {
    start();
    send(prompt('go'));
    send(pre('t1', 'Bash', { command: 'ls' }));
    send(permission('Bash', { command: 'ls' }));
    expect(fakes.deps.activity.permissionAnswered).not.toHaveBeenCalled();

    service.decide(REF, 'permission:t1', { kind: 'permission', behavior: 'allow' });
    expect(vi.mocked(fakes.deps.activity.permissionAnswered).mock.calls).toEqual([[REF]]);
  });

  it('PermissionRequest: ответили в терминале (CLI закрыл запрос) — отметка «ответили»', () => {
    start();
    send(prompt('go'));
    send(pre('t1', 'Bash', { command: 'ls' }));
    const request = send(permission('Bash', { command: 'ls' }));
    request.abandon();
    expect(vi.mocked(fakes.deps.activity.permissionAnswered).mock.calls).toEqual([[REF]]);
  });

  it('PermissionRequest: таймаут (stale) отметки не ставит — диалог в терминале ждёт человека', () => {
    vi.useFakeTimers();
    start();
    send(prompt('go'));
    send(pre('t1', 'Bash', { command: 'ls' }));
    send(permission('Bash', { command: 'ls' }));
    vi.advanceTimersByTime(3_600_000);
    expect(fakes.deps.activity.permissionAnswered).not.toHaveBeenCalled();
  });

  it('решение на вопрос PreToolUse и его abandon отметки не ставят', () => {
    start();
    send(prompt('go'));
    send(pre('q1', 'AskUserQuestion', { questions: QUESTIONS }));
    service.decide(REF, 'question:q1', { kind: 'question', answers: { 'Which fruit?': 'Pear' } });
    const other = send(pre('q2', 'AskUserQuestion', { questions: QUESTIONS }));
    other.abandon();
    expect(fakes.deps.activity.permissionAnswered).not.toHaveBeenCalled();
  });

  it('pty.exit: висящим {}, карточки stale, ход закрыт чертой', async () => {
    start();
    send(prompt('go'));
    send(pre('t1', 'Bash', { command: 'ls' }));
    const request = send(permission('Bash', { command: 'ls' }));

    fakes.emitExit(REF);

    expect(request.responses).toEqual([{}]);
    const items = (await service.snapshot(REF)).items;
    expect(ofKind(items, 'permission')[0]?.state).toBe('stale');
    expect(ofKind(items, 'tool')[0]?.status).toBe('rejected');
    expect(items.at(-1)?.kind).toBe('turn');
  });

  it('stop(): всем удержанным {}, новые события — {} сразу', () => {
    start();
    send(pre('t1', 'Bash', { command: 'ls' }));
    const request = send(permission('Bash', { command: 'ls' }));
    void service.stop();

    expect(request.responses).toEqual([{}]);
    expect(send(pre('q1', 'AskUserQuestion', { questions: QUESTIONS })).responses).toEqual([{}]);
  });

  it('stop() снимает таймеры пачки и удержания', () => {
    vi.useFakeTimers();
    start();
    send(prompt('go'));
    send(pre('t1', 'Bash', { command: 'ls' }));
    send(permission('Bash', { command: 'ls' }));
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    void service.stop();

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('сев из журнала', () => {
  /** Корень истории Claude с журналом сессии и синтетическим журналом субагента. */
  async function history(): Promise<{ root: string; session: string }> {
    const dir = await tempRoot();
    const root = path.join(dir, 'projects');
    const session = path.join(root, '-proj', 'sess.jsonl');
    await mkdir(path.join(root, '-proj', 'sess', 'subagents'), { recursive: true });
    await copyFile(path.join(FIXTURES, 'synthetic-agents.jsonl'), session);
    await copyFile(
      path.join(FIXTURES, 'synthetic-agent.jsonl'),
      path.join(root, '-proj', 'sess', 'subagents', 'agent-agent-1.jsonl'),
    );
    await copyFile(
      path.join(FIXTURES, 'synthetic-write.jsonl'),
      path.join(root, '-proj', 'write.jsonl'),
    );
    return { root, session };
  }

  function countingReader() {
    const files: string[] = [];
    const read = async (file: string): Promise<RawRecord[]> => {
      files.push(file);
      return (await readJsonlRecords(file)).records;
    };
    return { files, read };
  }

  /** Читатель, который считает дочитанные журналы: сев вне снимка идёт в фоне, и ждать надо его конца. */
  function finishingReader() {
    let finished = 0;
    const read = async (file: string): Promise<RawRecord[]> => {
      const { records } = await readJsonlRecords(file);
      finished += 1;
      return records;
    };
    return { finished: () => finished, read };
  }

  it('GLM snapshot seeds the Claude Code transcript and its subagent feed', async () => {
    const { root, session } = await history();
    fakes.setSessions([{ ref: REF, provider: 'glm' }]);
    fakes.setLogFile(session);
    const reader = countingReader();
    start({ roots: () => [root], readRecords: reader.read });

    const snapshot = await service.snapshot(REF);
    expect(snapshot.items.length).toBeGreaterThan(0);
    const agent = await service.snapshot(REF, 'agent-1');
    expect(agent.items.length).toBeGreaterThan(0);
    expect(reader.files).toHaveLength(2);
  });

  it('own sandbox root (12.5): a regular transcript seeds', async () => {
    // A real path, as the host uses for `state`: no link is allowed anywhere in it.
    const { root: given, session } = await history();
    const root = await realpath(given);
    fakes.setSessions([{ ref: REF, provider: 'glm' }]);
    fakes.setLogFile(path.join(root, path.relative(given, session)));
    start({ roots: () => [], ownRoots: () => [root] });
    expect((await service.snapshot(REF)).items.length).toBeGreaterThan(0);
  });

  it('own sandbox root (12.5): a linked transcript stays unread', async () => {
    const { root: given, session } = await history();
    const root = await realpath(given);
    const link = path.join(root, '-proj', 'planted.jsonl');
    await symlink(session, link);
    fakes.setSessions([{ ref: REF, provider: 'glm' }]);
    fakes.setLogFile(link);
    start({ roots: () => [], ownRoots: () => [root] });
    expect((await service.snapshot(REF)).items).toEqual([]);
  });

  it.each(['file', 'folder'] as const)('own sandbox root: the %s is swapped for a link right after the check, the other transcript stays unread', async (what) => {
    const { root: given } = await history();
    const root = await realpath(given);
    const human = path.join(path.dirname(root), 'human');
    const line = (text: string) => `${JSON.stringify({ type: 'user', uuid: 'u-1', sessionId: 'x', timestamp: '2026-12-12T10:00:00.000Z', message: { role: 'user', content: text } })}\n`;
    const file = path.join(root, '-copy', 'a.jsonl');
    await mkdir(human);
    await mkdir(path.dirname(file));
    await writeFile(path.join(human, 'a.jsonl'), line('HUMAN TEXT'));
    await writeFile(file, line('agent text'));
    // The old code looked at the file twice before opening it: the file is swapped after the last look.
    let left = what === 'file' ? 2 : 1;
    checked.after = async (seen) => {
      if (seen !== file) return;
      left -= 1;
      if (left !== 0) return;
      const at = what === 'file' ? file : path.dirname(file);
      await rename(at, path.join(path.dirname(root), 'moved'));
      await symlink(what === 'file' ? path.join(human, 'a.jsonl') : human, at);
    };
    fakes.setSessions([{ ref: REF, provider: 'glm' }]);
    fakes.setLogFile(file);
    start({ roots: () => [], ownRoots: () => [root] });
    try {
      const items = JSON.stringify((await service.snapshot(REF)).items);
      expect(items).toContain('agent text');
      expect(items).not.toContain('HUMAN TEXT');
    } finally { checked.after = undefined; }
  });

  it('mail: the Claude session transcript shows delivered letters, a subagent transcript does not', async () => {
    const { root, session } = await history();
    const mailLog = path.join(FIXTURES, 'mail', 'claude-tools.transcript.jsonl');
    await copyFile(mailLog, session);
    await copyFile(mailLog, path.join(root, '-proj', 'sess', 'subagents', 'agent-agent-1.jsonl'));
    fakes.setSessions([{ ref: REF, provider: 'glm' }]);
    fakes.setLogFile(session);
    start({ roots: () => [root] });

    const main = await service.snapshot(REF, undefined, undefined, fakeClient(undefined, { features: [FEED_MAIL_FEATURE] }));
    expect(main.items.filter((item) => item.kind === 'mail').map((item) => item.id)).toEqual(['mail:m-9001', 'mail:m-9003', 'mail:m-9010']);
    const agent = await service.snapshot(REF, 'agent-1');
    expect(agent.items.some((item) => item.kind === 'tool' && item.toolUseId === 'toolu_mail_check')).toBe(true);
    expect(agent.items.some((item) => item.kind === 'mail')).toBe(false);
  });

  it.each([
    ['no process', null, 'failed'],
    ['a process started after the agent', { pid: 1, startedAt: Date.parse('2026-10-01T11:00:00.000Z') }, 'failed'],
    ['the process that started the agent', { pid: 1, startedAt: Date.parse('2026-10-01T09:00:00.000Z') }, 'running'],
  ] as const)('a seeded background agent with %s reads as the last column; a process exit fails it (%#)', async (_name, process, status) => {
    const { root, session } = await history();
    await writeFile(session, [
      { type: 'assistant', uuid: 'a-1', timestamp: '2026-10-01T10:00:00.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't-bg', name: 'Agent', input: { prompt: 'p', run_in_background: true } }] } },
    ].map((record) => `${JSON.stringify(record)}\n`).join(''));
    fakes.setLogFile(session);
    fakes.setProcess(process);
    start({ roots: () => [root] });
    const agent = async () => ofKind((await service.snapshot(REF)).items, 'agent')[0];
    expect((await agent())?.status).toBe(status);
    const client = fakeClient();
    service.subscribe(REF, client);
    fakes.emitExit(REF);
    expect((await agent())?.status).toBe('failed');
  });

  it('GLM transcript discovered after subscription seeds and sends a delta', async () => {
    const { root } = await history();
    fakes.setSessions([{ ref: REF, provider: 'glm' }]);
    const reader = countingReader();
    start({ roots: () => [root], readRecords: reader.read });
    const client = fakeClient();
    service.subscribe(REF, client);
    await expect(service.snapshot(REF)).resolves.toMatchObject({ items: [] });

    fakes.setLogFile(path.join(root, '-proj', 'write.jsonl'));
    fakes.emitLog();
    await vi.waitFor(() => expect(feedChanged(client)).toHaveLength(1));
    expect(ofKind(feedChanged(client)[0]?.upsert ?? [], 'tool').length).toBeGreaterThan(0);
    expect(reader.files).toHaveLength(1);
  });

  it('сессия без providerSessionId, активная: журнал появился — сеется, а изменение, её не задевшее, не сеет', async () => {
    const { root } = await history();
    const reader = countingReader();
    start({ roots: () => [root], readRecords: reader.read });
    const client = fakeClient();
    service.subscribe(REF, client);
    await expect(service.snapshot(REF)).resolves.toMatchObject({ items: [] });

    fakes.setLogFile(path.join(root, '-proj', 'write.jsonl'));
    // Чужое изменение: индекс сообщает, что запись эту сессию не задела.
    fakes.emitLog({ affects: () => false });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reader.files).toHaveLength(0);
    expect(feedChanged(client)).toHaveLength(0);

    fakes.emitLog({ affects: (session) => session.id === REF.sessionId });
    await vi.waitFor(() => expect(feedChanged(client)).toHaveLength(1));
    expect(ofKind(feedChanged(client)[0]?.upsert ?? [], 'tool').length).toBeGreaterThan(0);
    expect(reader.files).toHaveLength(1);
  });

  it('снимок без живых событий сеет из журнала один раз: вызовы и дифф на месте', async () => {
    const { root } = await history();
    fakes.setLogFile(path.join(root, '-proj', 'write.jsonl'));
    const reader = countingReader();
    start({ roots: () => [root], readRecords: reader.read });

    const first = await service.snapshot(REF);
    const second = await service.snapshot(REF);

    expect(reader.files).toHaveLength(1);
    const tools = ofKind(first.items, 'tool');
    expect(tools.some((tool) => tool.patch?.some((hunk) => hunk.lines.includes('+gamma')))).toBe(
      true,
    );
    expect(first.revision).toBe(0);
    expect(second.items).toEqual(first.items);
  });

  it('снимок с севом из журнала пишет seedMs числом, повторный — null', async () => {
    const { root } = await history();
    fakes.setLogFile(path.join(root, '-proj', 'write.jsonl'));
    start({ roots: () => [root], readRecords: countingReader().read });

    await service.snapshot(REF);
    await service.snapshot(REF);

    const lines = fakes.log.info.mock.calls.filter(([msg]) => msg === 'лента: снимок');
    expect(lines).toHaveLength(2);
    expect(lines[0]?.[1]).toMatchObject({ sessionId: REF.sessionId, workId: REF.workId, seedMs: expect.any(Number) });
    expect(lines[1]?.[1]).toMatchObject({ seedMs: null });
  });

  it('scope attention с севом из журнала пишет строку: seedMs числом, scope и sentBytes', async () => {
    const { root } = await history();
    fakes.setLogFile(path.join(root, '-proj', 'write.jsonl'));
    start({ roots: () => [root], readRecords: countingReader().read });

    await service.snapshot(REF, undefined, 'attention');

    const lines = fakes.log.info.mock.calls.filter(([msg]) => msg === 'лента: снимок');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.[1]).toMatchObject({ scope: 'attention', sentBytes: expect.any(Number), seedMs: expect.any(Number) });
  });

  it('журнал ещё не известен индексу — следующий снимок сеет, когда он появится', async () => {
    const { root } = await history();
    const reader = countingReader();
    start({ roots: () => [root], readRecords: reader.read });

    await expect(service.snapshot(REF)).resolves.toMatchObject({ items: [], revision: 0 });
    expect(reader.files).toHaveLength(0);

    fakes.setLogFile(path.join(root, '-proj', 'write.jsonl'));
    const seeded = await service.snapshot(REF);
    expect(reader.files).toHaveLength(1);
    expect(ofKind(seeded.items, 'tool').length).toBeGreaterThan(0);
  });

  it('журнал появился у индекса после снимка — лента сеется и уходит подписчику дельтой', async () => {
    const { root } = await history();
    const reader = countingReader();
    start({ roots: () => [root], readRecords: reader.read });
    const client = fakeClient();
    service.subscribe(REF, client);
    // Окно подключилось раньше, чем индекс журналов построился: снимок пуст, второй оно не попросит.
    await expect(service.snapshot(REF)).resolves.toMatchObject({ items: [], revision: 0 });

    fakes.setLogFile(path.join(root, '-proj', 'write.jsonl'));
    fakes.emitLog();
    await vi.waitFor(() => expect(feedChanged(client)).toHaveLength(1));

    const delta = feedChanged(client)[0];
    expect(delta?.revision).toBe(1);
    expect(ofKind(delta?.upsert ?? [], 'tool').length).toBeGreaterThan(0);
    const snapshot = await service.snapshot(REF);
    expect(snapshot.revision).toBe(1);
    expect(snapshot.items).toEqual(delta?.upsert);
    // Следующие изменения журналов ленту заново не сеют и ничего не шлют.
    fakes.emitLog();
    await service.snapshot(REF);
    expect(reader.files).toHaveLength(1);
    expect(feedChanged(client)).toHaveLength(1);
  });

  it('поздний сев без подписчиков дельту не шлёт: посеянное отдаёт следующий снимок', async () => {
    const { root } = await history();
    const reader = finishingReader();
    start({ roots: () => [root], readRecords: reader.read });
    await service.snapshot(REF);

    fakes.setLogFile(path.join(root, '-proj', 'write.jsonl'));
    fakes.emitLog();
    await vi.waitFor(() => expect(reader.finished()).toBe(1));

    const snapshot = await service.snapshot(REF);
    expect(snapshot.revision).toBe(0);
    expect(ofKind(snapshot.items, 'tool').length).toBeGreaterThan(0);
    expect(reader.finished()).toBe(1);
  });

  it('процесс сессии запущен — лента сеется до живых событий: история цела, даже если чат открыли позже', async () => {
    const { root } = await history();
    fakes.setLogFile(path.join(root, '-proj', 'write.jsonl'));
    const reader = finishingReader();
    start({ roots: () => [root], readRecords: reader.read });

    fakes.emitStart(REF);
    await vi.waitFor(() => expect(reader.finished()).toBe(1));
    send(prompt('live'));

    const snapshot = await service.snapshot(REF);
    expect(reader.finished()).toBe(1);
    expect(ofKind(snapshot.items, 'tool').length).toBeGreaterThan(0);
    expect(snapshot.items.at(-1)).toMatchObject({ kind: 'prompt', text: 'live' });
  });

  it('запуск раньше индекса журналов: лента сеется, когда журнал появится, и живое идёт следом', async () => {
    const { root } = await history();
    const reader = finishingReader();
    start({ roots: () => [root], readRecords: reader.read });

    fakes.emitStart(REF);
    fakes.setLogFile(path.join(root, '-proj', 'write.jsonl'));
    fakes.emitLog();
    await vi.waitFor(() => expect(reader.finished()).toBe(1));
    send(prompt('live'));

    const snapshot = await service.snapshot(REF);
    expect(ofKind(snapshot.items, 'tool').length).toBeGreaterThan(0);
    expect(snapshot.items.at(-1)).toMatchObject({ kind: 'prompt', text: 'live' });
  });

  it('запуск сессии Codex ленту не заводит и журнал не читает', async () => {
    const { root } = await history();
    fakes = fakeFeedDeps([{ ref: REF, provider: 'codex' }]);
    fakes.setLogFile(path.join(root, '-proj', 'write.jsonl'));
    const reader = finishingReader();
    start({ roots: () => [root], readRecords: reader.read });

    fakes.emitStart(REF);
    fakes.emitLog();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(reader.finished()).toBe(0);
  });

  it('журнал оборван посреди хода — сев закрывает ход чертой interrupted, идущий вызов отклонён', async () => {
    const dir = await tempRoot();
    const root = path.join(dir, 'projects');
    await mkdir(path.join(root, '-proj'), { recursive: true });
    const file = path.join(root, '-proj', 'broken.jsonl');
    const record = (value: Record<string, unknown>) => JSON.stringify({ sessionId: 's', ...value });
    await writeFile(
      file,
      [
        record({ type: 'user', uuid: 'u1', timestamp: '2026-10-02T10:00:00.000Z', message: { role: 'user', content: 'сделай' } }),
        record({
          type: 'assistant',
          uuid: 'a1',
          timestamp: '2026-10-02T10:00:05.000Z',
          message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 600' } }] },
        }),
      ].join('\n'),
    );
    fakes.setLogFile(file);
    start({ roots: () => [root] });

    const snapshot = await service.snapshot(REF);

    expect(snapshot.items.map((item) => item.kind)).toEqual(['prompt', 'tool', 'turn']);
    expect(ofKind(snapshot.items, 'tool')[0]).toMatchObject({ status: 'rejected' });
    expect(snapshot.items.at(-1)).toMatchObject({
      kind: 'turn',
      interrupted: true,
      at: '2026-10-02T10:00:05.000Z',
      durationMs: 5000,
    });
  });

  it('живые события уже были — журнал не читается', async () => {
    const { root } = await history();
    fakes.setLogFile(path.join(root, '-proj', 'write.jsonl'));
    const reader = countingReader();
    start({ roots: () => [root], readRecords: reader.read });
    send(prompt('live'));

    const snapshot = await service.snapshot(REF);
    expect(reader.files).toHaveLength(0);
    expect(snapshot.items.map((item) => item.kind)).toEqual(['prompt']);
  });

  it('журнала нет или он вне корней — пустая лента без ошибки и без чтения', async () => {
    const { root } = await history();
    const outside = await tempRoot();
    const reader = countingReader();
    start({ roots: () => [root], readRecords: reader.read });

    await expect(service.snapshot(REF)).resolves.toMatchObject({ items: [], revision: 0 });

    // Вне корней лежит синтетический журнал — и всё равно не читается.
    const foreign = path.join(outside, 'x.jsonl');
    await copyFile(path.join(FIXTURES, 'synthetic-write.jsonl'), foreign);
    fakes.setLogFile(foreign);
    await service.stop();
    start({ roots: () => [root], readRecords: reader.read });
    await expect(service.snapshot(REF)).resolves.toMatchObject({ items: [], revision: 0 });
    expect(reader.files).toHaveLength(0);
  });

  it('readRecordsTail: только последние записи журнала, по порядку', async () => {
    const dir = await tempRoot();
    const file = path.join(dir, 'big.jsonl');
    const lines = Array.from({ length: 25 }, (_, i) => JSON.stringify({ type: 'user', i }));
    await writeFile(file, `${lines.join('\n')}\n`);

    const tail = await readRecordsTail(file, 10);
    expect(tail.map((record) => record['i'])).toEqual(
      Array.from({ length: 10 }, (_, i) => i + 15),
    );
    expect(await readRecordsTail(file, 100)).toHaveLength(25);
  });

  it('readRecordsTail с maxBytes меньше файла: записи последних байт по порядку, неполная первая отброшена', async () => {
    const dir = await tempRoot();
    const file = path.join(dir, 'big.jsonl');
    const lines = Array.from({ length: 25 }, (_, i) => JSON.stringify({ type: 'user', i }));
    await writeFile(file, `${lines.join('\n')}\n`);
    // Каждая строка `{"type":"user","i":N}` — 20 байт с переводом для N < 10 и 21 для N >= 10.
    const tail = await readRecordsTail(file, SEED_RECORD_WINDOW, 100);
    const got = tail.map((record) => record['i'] as number);
    expect(got.length).toBeGreaterThan(0);
    expect(got.length).toBeLessThan(25);
    expect(got).toEqual(Array.from({ length: got.length }, (_, i) => 25 - got.length + i));
    expect(await readRecordsTail(file, SEED_RECORD_WINDOW, 100_000)).toHaveLength(25);
  });

  /** Журнал из строк JSON; `prompt` — запись пользователя, `filler` — запись, из которой лента не делает элементов. */
  const userLine = (n: number, text = `prompt ${n}`) =>
    JSON.stringify({
      sessionId: 's',
      type: 'user',
      uuid: `u${n}`,
      timestamp: `2026-10-02T10:00:${String(n % 60).padStart(2, '0')}.000Z`,
      message: { role: 'user', content: text },
    });
  const fillerLine = (n: number) => JSON.stringify({ sessionId: 's', type: 'attachment', uuid: `f${n}`, pad: 'x'.repeat(2000) });

  async function writeLog(lines: string[]): Promise<{ root: string; file: string }> {
    const dir = await tempRoot();
    const root = path.join(dir, 'projects');
    await mkdir(path.join(root, '-proj'), { recursive: true });
    const file = path.join(root, '-proj', 'tail.jsonl');
    await writeFile(file, `${lines.join('\n')}\n`);
    return { root, file };
  }

  function sizedReader() {
    const sizes: (number | undefined)[] = [];
    const read = (file: string, maxBytes?: number): Promise<RawRecord[]> => {
      sizes.push(maxBytes);
      return readRecordsTail(file, SEED_RECORD_WINDOW, maxBytes);
    };
    return { sizes, read };
  }

  it('хвост растёт вдвое, пока лента не полна: результат равен чтению целиком', async () => {
    const lines = [userLine(1), userLine(2), userLine(3), ...Array.from({ length: 40 }, (_, i) => fillerLine(i))];
    const { root, file } = await writeLog(lines);
    fakes.setLogFile(file);
    const reader = sizedReader();
    start({ roots: () => [root], readRecords: reader.read, seedTailBytes: 1024 });

    const grown = await service.snapshot(REF);
    const size = (await stat(file)).size;
    expect(reader.sizes[0]).toBe(1024);
    reader.sizes.forEach((bytes, index) => expect(bytes).toBe(1024 * 2 ** index));
    expect(reader.sizes.at(-1) as number).toBeGreaterThanOrEqual(size);
    expect(reader.sizes.at(-2) as number).toBeLessThan(size);
    const whole = await createFeedService(fakes.deps, { roots: () => [root] }).snapshot(REF);
    expect(grown.items).toEqual(whole.items);
    expect(ofKind(grown.items, 'prompt')).toHaveLength(3);
  });

  it('полная лента из первого хвоста — одно чтение', async () => {
    const { root, file } = await writeLog(Array.from({ length: 40 }, (_, i) => userLine(i)));
    fakes.setLogFile(file);
    const reader = sizedReader();
    start({ roots: () => [root], readRecords: reader.read, seedTailBytes: 1024, maxItems: 3 });

    const snapshot = await service.snapshot(REF);
    expect(reader.sizes).toEqual([1024]);
    expect(snapshot.items).toHaveLength(3);
  });

  it('запись длиннее хвоста попадает в ленту следующим шагом', async () => {
    const big = 'я'.repeat(5000);
    const { root, file } = await writeLog([userLine(1, 'first'), userLine(2, big)]);
    fakes.setLogFile(file);
    const reader = sizedReader();
    start({ roots: () => [root], readRecords: reader.read, seedTailBytes: 1024 });

    const snapshot = await service.snapshot(REF);
    expect(reader.sizes.length).toBeGreaterThan(1);
    expect(ofKind(snapshot.items, 'prompt').map((item) => item.text)).toEqual(['first', big]);
  });

  describe('очередь посевов', () => {
    const refOf = (n: number) => ({ ...REF, sessionId: `q-${n}` });

    /** Читатель на отложенных промисах: помнит порядок обращений (по имени файла сессии) и число идущих разом. */
    async function queueSetup(count: number) {
      const { root, file } = await history().then(async (h) => ({ root: h.root, file: path.join(h.root, '-proj', 'write.jsonl') }));
      const refs = Array.from({ length: count }, (_, i) => refOf(i + 1));
      fakes.setSessions(refs.map((ref) => ({ ref })));
      for (const ref of refs) {
        const own = path.join(root, '-proj', `${ref.sessionId}.jsonl`);
        await copyFile(file, own);
        fakes.setSessionLogFile(ref.sessionId, own);
      }
      const order: string[] = [];
      const gates = new Map<string, () => void>();
      let active = 0;
      let peak = 0;
      const read = async (own: string): Promise<RawRecord[]> => {
        const name = path.basename(own, '.jsonl');
        order.push(name);
        active += 1;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => gates.set(name, resolve));
        active -= 1;
        return [];
      };
      const release = (name: string) => {
        const gate = gates.get(name);
        expect(gate, `читатель ${name} ещё не обратился`).toBeDefined();
        gates.delete(name);
        gate?.();
      };
      start({ roots: () => [root], readRecords: read });
      return { refs, order, release, peak: () => peak, running: () => active, gates };
    }

    it('не больше двух посевов разом, все сеются', async () => {
      const q = await queueSetup(5);
      for (const ref of q.refs) fakes.emitStart(ref);
      await vi.waitFor(() => expect(q.order).toHaveLength(FEED_SEED_CONCURRENCY));
      expect(q.running()).toBe(2);
      while (q.order.length < 5 || q.gates.size > 0) {
        const name = q.order.find((candidate) => q.gates.has(candidate));
        if (name === undefined) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          continue;
        }
        q.release(name);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(q.order).toHaveLength(5);
      expect(q.peak()).toBeLessThanOrEqual(2);
    });

    it('снимок окна обгоняет фоновые посевы', async () => {
      const q = await queueSetup(5);
      for (const ref of q.refs.slice(0, 4)) fakes.emitStart(ref);
      await vi.waitFor(() => expect([...q.order].sort()).toEqual(['q-1', 'q-2']));
      const snapshot = service.snapshot(q.refs[4] as typeof REF);
      q.release('q-1');
      await vi.waitFor(() => expect(q.order.slice(2)).toEqual(['q-5']));
      q.release('q-2');
      q.release('q-5');
      await snapshot;
      await vi.waitFor(() => expect(q.order.slice(3).sort()).toEqual(['q-3', 'q-4']));
      for (const name of ['q-3', 'q-4']) await vi.waitFor(() => q.release(name));
    });

    it('снимок поднимает свой фоновый посев', async () => {
      const q = await queueSetup(4);
      for (const ref of q.refs) fakes.emitStart(ref);
      await vi.waitFor(() => expect([...q.order].sort()).toEqual(['q-1', 'q-2']));
      const snapshot = service.snapshot(q.refs[3] as typeof REF);
      q.release('q-1');
      await vi.waitFor(() => expect(q.order.slice(2)).toEqual(['q-4']));
      q.release('q-2');
      q.release('q-4');
      await snapshot;
      await vi.waitFor(() => expect(q.order).toHaveLength(4));
      expect(q.order.filter((name) => name === 'q-4')).toHaveLength(1);
      await vi.waitFor(() => q.release('q-3'));
    });

    it('stop() отпускает очередь: ждущий снимок завершается пустой лентой', async () => {
      const q = await queueSetup(3);
      for (const ref of q.refs.slice(0, 2)) fakes.emitStart(ref);
      await vi.waitFor(() => expect([...q.order].sort()).toEqual(['q-1', 'q-2']));
      const waiting = service.snapshot(q.refs[2] as typeof REF);
      await service.stop();
      await expect(waiting).resolves.toMatchObject({ items: [] });
      expect([...q.order].sort()).toEqual(['q-1', 'q-2']);
      q.release('q-1');
      q.release('q-2');
    });
  });

  it('снимок субагента по agentId — из его журнала, revision 0', async () => {
    const { root, session } = await history();
    fakes.setLogFile(session);
    start({ roots: () => [root] });

    const snapshot = await service.snapshot(REF, 'agent-1');
    expect(snapshot.revision).toBe(0);
    expect(ofKind(snapshot.items, 'tool').length).toBeGreaterThan(0);
  });

  it('субагент: путь вне корней, нет файла или кривой id — not_found, файл не читается', async () => {
    const { root, session } = await history();
    const reader = countingReader();
    fakes.setLogFile(session);
    start({ roots: () => [path.join(root, 'elsewhere')], readRecords: reader.read });

    await expect(service.snapshot(REF, 'agent-1')).rejects.toMatchObject({
      code: 'not_found',
    });
    service = createFeedService(fakes.deps, { roots: () => [root], readRecords: reader.read });
    await expect(service.snapshot(REF, 'nope')).rejects.toMatchObject({ code: 'not_found' });
    await expect(service.snapshot(REF, '../sess')).rejects.toMatchObject({ code: 'not_found' });
    expect(reader.files).toHaveLength(0);
  });

  it('снимок субагента режется тем же пределом байтов — остаётся хвост', async () => {
    const { root, session } = await history();
    fakes.setLogFile(session);
    const full = await createFeedService(fakes.deps, { roots: () => [root] }).snapshot(
      REF,
      'agent-1',
    );
    const last = full.items.at(-1) as FeedItem;
    const limit = Buffer.byteLength(JSON.stringify(last)) + 10;
    start({ roots: () => [root], maxBytes: limit });

    const cut = await service.snapshot(REF, 'agent-1');
    const bytes = cut.items.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0);
    expect(bytes).toBeLessThanOrEqual(limit);
    expect(cut.items.length).toBeLessThan(full.items.length);
    expect(cut.items.at(-1)).toEqual(last);
  });
});

describe('Stop из чата: feed.interrupt (живая проверка 2026-10-02)', () => {
  const ESC = '\x1b';
  const BACKSPACE = '\x7f';
  const INPUT = (text: string) => ['⏺ ответ', '────────', `❯ ${text}`, '────────', '  ⏵⏵ auto mode on'];

  it('ход без ответа CLI бросает молча: лента закрывает его сама и стирает возвращённый в поле текст', async () => {
    vi.useFakeTimers();
    start({ interruptGraceMs: 1000 });
    const client = fakeClient();
    service.subscribe(REF, client);
    send(prompt('Сосчитай от 1 до 40'));
    fakes.setScreen(INPUT('Сосчитай от 1 до 40'));

    service.interrupt(REF);
    expect(fakes.writes).toEqual([ESC]);
    vi.advanceTimersByTime(999);
    expect(fakes.writes).toHaveLength(1);
    vi.advanceTimersByTime(60);

    expect(fakes.writes[1]).toBe(BACKSPACE.repeat('Сосчитай от 1 до 40'.length));
    const snapshot = await service.snapshot(REF);
    expect(snapshot.items.at(-1)).toMatchObject({ kind: 'turn', interrupted: true });
    expect(feedChanged(client).at(-1)?.upsert.at(-1)).toMatchObject({ kind: 'turn', interrupted: true });
  });

  it('за срок пришло событие хода (ответ уже шёл) — ленту не трогаем: ход закроет запись журнала или Stop', async () => {
    vi.useFakeTimers();
    start({ interruptGraceMs: 1000 });
    send(prompt('go'));
    fakes.setScreen(INPUT('go'));

    service.interrupt(REF);
    send(display('m1', 0, 'Отвечаю'));
    vi.advanceTimersByTime(1100);

    expect(fakes.writes).toEqual([ESC]);
    const snapshot = await service.snapshot(REF);
    expect(ofKind(snapshot.items, 'turn')).toHaveLength(0);
  });

  it('экран не показывает текст промпта в поле ввода — ход закрыт, но ничего не стирается', async () => {
    vi.useFakeTimers();
    start({ interruptGraceMs: 1000 });
    send(prompt('длинный вопрос человека'));
    fakes.setScreen(INPUT(''));

    service.interrupt(REF);
    vi.advanceTimersByTime(1100);

    expect(fakes.writes).toEqual([ESC]);
    expect((await service.snapshot(REF)).items.at(-1)).toMatchObject({ kind: 'turn', interrupted: true });
  });

  it('человек набирает в терминале сам — его строку не стираем', async () => {
    vi.useFakeTimers();
    start({ interruptGraceMs: 1000 });
    send(prompt('вопрос'));
    fakes.setScreen(INPUT('вопрос'));
    fakes.setProcess({ pid: 1, draft: true });

    service.interrupt(REF);
    vi.advanceTimersByTime(1100);

    expect(fakes.writes).toEqual([ESC]);
  });

  it('длинная вставка стоит в поле меткой [Pasted text #N] — стирается; многострочный промпт сверяется по первой строке', async () => {
    vi.useFakeTimers();
    start({ interruptGraceMs: 1000 });
    send(prompt('первая строка\nвторая строка'));
    fakes.setScreen(INPUT('первая строка'));
    service.interrupt(REF);
    vi.advanceTimersByTime(1100);
    expect(fakes.writes[1]).toBe(BACKSPACE.repeat('первая строка\nвторая строка'.length));

    send(prompt('x'.repeat(900)));
    fakes.setScreen(INPUT('[Pasted text #1 +3 lines]'));
    service.interrupt(REF);
    vi.advanceTimersByTime(1100);
    expect(fakes.writes[3]).toBe(BACKSPACE.repeat(900));
  });

  it('хода в ленте нет — только Esc; сессия не запущена — not_found; процесс сменился за срок — ничего', async () => {
    vi.useFakeTimers();
    start({ interruptGraceMs: 1000 });
    service.interrupt(REF);
    vi.advanceTimersByTime(1100);
    expect(fakes.writes).toEqual([ESC]);

    send(prompt('go'));
    fakes.setScreen(INPUT('go'));
    service.interrupt(REF);
    fakes.setProcess({ pid: 2 });
    vi.advanceTimersByTime(1100);
    expect(fakes.writes).toEqual([ESC, ESC]);
    expect(ofKind((await service.snapshot(REF)).items, 'turn')).toHaveLength(0);

    fakes.setProcess(null);
    expect(() => service.interrupt(REF)).toThrow(HostError);
  });

  it('stop() снимает присмотр за Esc', async () => {
    vi.useFakeTimers();
    start({ interruptGraceMs: 1000 });
    send(prompt('go'));
    fakes.setScreen(INPUT('go'));
    service.interrupt(REF);
    await service.stop();
    vi.advanceTimersByTime(1100);
    expect(fakes.writes).toEqual([ESC]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('режим разрешений (план 2026-10-01, решение 4)', () => {
  it('снимок несёт режим из permission_mode события; без событий — null', async () => {
    start();
    await expect(service.snapshot(REF)).resolves.toMatchObject({ mode: null });

    send({ ...prompt('go'), permission_mode: 'plan' });
    await expect(service.snapshot(REF)).resolves.toMatchObject({ mode: 'plan' });
  });

  it('дельта несёт режим; смена режима без элементов тоже уходит дельтой', () => {
    vi.useFakeTimers();
    start();
    const client = fakeClient();
    service.subscribe(REF, client);

    send({ ...prompt('go'), permission_mode: 'default' });
    vi.advanceTimersByTime(50);
    // Событие без новых элементов (PostToolUse без вызова не меняет ленту), но с другим режимом.
    send({ hook_event_name: 'Notification', session_id: SESSION, permission_mode: 'acceptEdits' });
    vi.advanceTimersByTime(50);

    const deltas = feedChanged(client);
    expect(deltas.map((delta) => delta.mode)).toEqual(['default', 'acceptEdits']);
    expect(deltas[1]?.upsert).toEqual([]);
    expect(deltas.map((delta) => delta.revision)).toEqual([1, 2]);
  });

  it('тот же режим дельты не рождает', () => {
    vi.useFakeTimers();
    start();
    const client = fakeClient();
    service.subscribe(REF, client);

    send({ ...prompt('go'), permission_mode: 'default' });
    vi.advanceTimersByTime(50);
    send({ hook_event_name: 'Notification', session_id: SESSION, permission_mode: 'default' });
    vi.advanceTimersByTime(50);

    expect(feedChanged(client)).toHaveLength(1);
  });

  it('noteMode ставит режим и шлёт дельту без элементов', async () => {
    vi.useFakeTimers();
    start();
    const client = fakeClient();
    service.subscribe(REF, client);

    service.noteMode(REF, 'plan');
    vi.advanceTimersByTime(50);

    expect(feedChanged(client)).toEqual([
      { ref: REF, conversation: { provider: 'claude', providerSessionId: null, agentRevision: null }, revision: 1, upsert: [], removed: [], mode: 'plan' },
    ]);
    await expect(service.snapshot(REF)).resolves.toMatchObject({ mode: 'plan', revision: 1 });

    service.noteMode(REF, 'plan');
    vi.advanceTimersByTime(50);
    expect(feedChanged(client)).toHaveLength(1);
  });

  it('сев из журнала ставит режим последней записи permission-mode', async () => {
    const dir = await tempRoot();
    const root = path.join(dir, 'projects');
    await mkdir(path.join(root, '-proj'), { recursive: true });
    const file = path.join(root, '-proj', 'write.jsonl');
    await copyFile(path.join(FIXTURES, 'synthetic-write.jsonl'), file);
    fakes.setLogFile(file);
    start({
      roots: () => [root],
      readRecords: async (name) => (await readJsonlRecords(name)).records,
    });

    await expect(service.snapshot(REF)).resolves.toMatchObject({ mode: 'default', revision: 0 });
  });
});

describe('прерывание Esc по записи журнала (решение 5)', () => {
  const interruptRecord = (at: string, suffix = ''): string =>
    `${JSON.stringify({
      type: 'user',
      timestamp: at,
      sessionId: SESSION,
      message: { role: 'user', content: [{ type: 'text', text: `[Request interrupted by user${suffix}]` }] },
    })}\n`;

  async function logUnder(root: string): Promise<string> {
    const file = path.join(root, 'log.jsonl');
    await writeFile(file, '');
    fakes.setLogFile(file);
    return file;
  }

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

  describe('изменение журнала будит только ленты своих сессий', () => {
    const REF_B: SessionRef = { ...REF, sessionId: 's-02' };
    const only = (sessionId: string) => ({ affects: (session: { id: string }) => session.id === sessionId });

    /** Две сессии с открытым ходом; шпион пишет, у какой сессии спросили журнал при проверке прерываний. */
    async function twoOpenTurns(): Promise<string[]> {
      fakes = fakeFeedDeps([{ ref: REF }, { ref: REF_B }]);
      const root = await tempRoot();
      await logUnder(root);
      const asked: string[] = [];
      const logFile = fakes.deps.activity.logFile;
      vi.spyOn(fakes.deps.activity, 'logFile').mockImplementation((ref) => {
        asked.push(ref.sessionId);
        return logFile(ref);
      });
      start({ roots: () => [root] });
      service.onHook(hookRequest(prompt('go'), REF));
      service.onHook(hookRequest(prompt('go'), REF_B));
      asked.length = 0;
      return asked;
    }

    it('изменение журнала A не трогает ленту B', async () => {
      const asked = await twoOpenTurns();
      // Вторая рассылка идёт сразу за первой: если бы первая задела B, B спросили бы дважды.
      fakes.emitLog(only(REF.sessionId));
      fakes.emitLog(only(REF_B.sessionId));
      await vi.waitFor(() => expect(asked.length).toBeGreaterThanOrEqual(2));
      await settle();
      expect(asked).toEqual([REF.sessionId, REF_B.sessionId]);
    });

    it('без аргумента (первый полный список) — все ленты', async () => {
      const asked = await twoOpenTurns();
      fakes.emitLog();
      await vi.waitFor(() => expect(asked.length).toBeGreaterThanOrEqual(2));
      await settle();
      expect([...asked].sort()).toEqual([REF.sessionId, REF_B.sessionId]);
    });
  });

  it('запись о прерывании новее начала хода: черта interrupted, вызов отклонён, удержанный вопрос — {} и questionHeld(false)', async () => {
    const root = await tempRoot();
    const file = await logUnder(root);
    start({ roots: () => [root] });
    send(prompt('go'));
    send(pre('t1', 'Bash', { command: 'sleep 9' }));
    const question = send(pre('q1', 'AskUserQuestion', { questions: QUESTIONS }));
    expect(question.responses).toEqual([]);
    const startedAt = ofKind((await service.snapshot(REF)).items, 'prompt')[0]!.at;

    await writeFile(file, interruptRecord(new Date(Date.parse(startedAt) + 1_000).toISOString(), ' for tool use'), { flag: 'a' });
    fakes.emitLog();

    await vi.waitFor(async () => {
      expect((await service.snapshot(REF)).items.at(-1)).toMatchObject({ kind: 'turn', interrupted: true });
    });
    const { items } = await service.snapshot(REF);
    expect(ofKind(items, 'tool')[0]?.status).toBe('rejected');
    expect(ofKind(items, 'question')[0]?.state).toBe('elsewhere');
    expect(question.responses).toEqual([{}]);
    expect(vi.mocked(fakes.deps.activity.questionHeld).mock.calls.at(-1)).toEqual([REF, false]);

    // Журнал изменился ещё раз — второй черты нет: ход уже закрыт.
    fakes.emitLog();
    await settle();
    expect(ofKind((await service.snapshot(REF)).items, 'turn')).toHaveLength(1);
  });

  it('the interrupt record fails the foreground agent and keeps the background one', async () => {
    const root = await tempRoot();
    const file = await logUnder(root);
    start({ roots: () => [root] });
    send(prompt('go'));
    send(pre('fg', 'Agent', { prompt: 'p' }));
    send(pre('bg', 'Agent', { prompt: 'p', run_in_background: true }));
    const startedAt = ofKind((await service.snapshot(REF)).items, 'prompt')[0]!.at;

    await writeFile(file, interruptRecord(new Date(Date.parse(startedAt) + 1_000).toISOString()), { flag: 'a' });
    fakes.emitLog();

    await vi.waitFor(async () => {
      expect(ofKind((await service.snapshot(REF)).items, 'agent').map((agent) => agent.status)).toEqual(['failed', 'running']);
    });
  });

  it('запись старше начала хода не закрывает ход; журнал вне корней истории не читается', async () => {
    const root = await tempRoot();
    const file = await logUnder(root);
    await writeFile(file, interruptRecord(new Date(Date.now() - 60_000).toISOString()), { flag: 'a' });
    start({ roots: () => [root] });
    send(prompt('go'));
    fakes.emitLog();
    await settle();
    expect(ofKind((await service.snapshot(REF)).items, 'turn')).toHaveLength(0);

    const outside = await tempRoot();
    const foreign = path.join(outside, 'log.jsonl');
    await writeFile(foreign, interruptRecord(new Date(Date.now() + 60_000).toISOString()));
    fakes.setLogFile(foreign);
    fakes.emitLog();
    await settle();
    expect(ofKind((await service.snapshot(REF)).items, 'turn')).toHaveLength(0);
  });
});

describe('лента Codex', () => {
  const stamp = (n: number): string => new Date(Date.UTC(2026, 9, 7, 10, 0, n)).toISOString();
  const line = (n: number, ordinal: number, type: string, payload: Record<string, unknown>) => ({
    timestamp: stamp(n),
    ordinal,
    type,
    payload,
  });
  const meta = (id: string) => line(0, 0, 'session_meta', { id, cwd: '/tmp/p', cli_version: '0.160.0', source: 'cli' });
  const started = (n: number) => line(n, n, 'event_msg', { type: 'task_started', turn_id: 'u1' });
  const complete = (n: number) => line(n, n, 'event_msg', { type: 'task_complete', turn_id: 'u1' });
  const item = (n: number, thread: string, body: Record<string, unknown>) =>
    line(n, n, 'event_msg', { type: 'item_completed', thread_id: thread, turn_id: 'u1', item: body });
  const userMessage = (n: number, id: string, text: string) =>
    item(n, 'th-main', { type: 'UserMessage', id, content: [{ type: 'text', text }] });
  const command = (n: number, id: string, cmd: string, thread = 'th-main') =>
    item(n, thread, {
      type: 'CommandExecution',
      id,
      command: [cmd],
      cwd: '/tmp/p',
      parsed_cmd: [],
      source: 'agent',
      status: 'completed',
      aggregated_output: '',
      exit_code: 0,
    });
  const subagent = (n: number, child: string, kind: string) =>
    item(n, 'th-main', { type: 'SubAgentActivity', id: `sa${n}`, kind, agent_thread_id: child, agent_path: '/root/explorer' });
  const childMeta = (id: string, parent: string, historyStart: number) =>
    line(2, 0, 'session_meta', {
      id,
      parent_thread_id: parent,
      forked_from_id: parent,
      agent_nickname: 'explorer',
      subagent_history_start_ordinal: historyStart,
      source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1, agent_path: '/root/explorer', agent_nickname: 'explorer', agent_role: 'explorer' } } },
    });
  const parentCopy = (n: number) => command(n, `parent_old${n}`, 'ls', 'th-parent');
  const task = (n: number, text: string) =>
    line(n, n, 'response_item', {
      type: 'agent_message',
      author: '/root',
      recipient: '/root/explorer',
      content: [{ type: 'input_text', text }],
    });

  const body = (rows: object[]): string => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
  const writeRollout = (file: string, rows: object[]) => writeFile(file, body(rows));
  const appendRollout = (file: string, rows: object[]) => writeFile(file, body(rows), { flag: 'a' });

  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await tempRoot();
    file = path.join(dir, 'main.jsonl');
    fakes = fakeFeedDeps([{ ref: REF, provider: 'codex' }]);
    fakes.setLogFile(file);
  });

  it('снимок — лента из журнала Codex', async () => {
    await writeRollout(file, [meta('th-main'), started(1), userMessage(2, 'um1', 'Почини тесты'), command(3, 'c1', 'ls'), complete(4)]);
    start();
    const snapshot = await service.snapshot(REF);
    expect(snapshot.items.map((entry) => entry.kind)).toEqual(['prompt', 'tool', 'turn']);
  });

  it('openTurn дочитывает журнал при закрытом чате; конец хода — null', async () => {
    await writeRollout(file, [meta('th-main'), started(1), userMessage(2, 'um1', 'first'), complete(3)]);
    start();
    expect(await service.openTurn(REF)).toBeNull();
    await appendRollout(file, [started(4), userMessage(5, 'um2', 'second')]);
    expect(await service.openTurn(REF)).toMatchObject({ startedAt: stamp(4), items: [{}, {}, { kind: 'prompt', text: 'second' }] });
    await appendRollout(file, [complete(6)]);
    expect(await service.openTurn(REF)).toBeNull();
  });

  it('дописанные строки приходят дельтой по изменению журналов', async () => {
    await writeRollout(file, [meta('th-main'), started(1)]);
    start();
    const client = fakeClient();
    service.subscribe(REF, client);
    await service.snapshot(REF);
    await appendRollout(file, [userMessage(2, 'um1', 'go')]);
    fakes.emitLog();
    await vi.waitFor(() =>
      expect(feedChanged(client).flatMap((delta) => delta.upsert.map((entry) => entry.kind))).toContain('prompt'),
    );
  });

  it('рестарт хоста посреди хода: процесса нет — ход закрыт Interrupted; процесс жив — не закрыт (Review Focus 5)', async () => {
    await writeRollout(file, [meta('th-main'), started(1), userMessage(2, 'um1', 'go'), command(3, 'c1', 'sleep 100')]);
    fakes.setProcess(null);
    start();
    const dead = await service.snapshot(REF);
    expect(dead.items.at(-1)).toMatchObject({ kind: 'turn', interrupted: true });
    await service.stop();
    fakes = fakeFeedDeps([{ ref: REF, provider: 'codex' }]);
    fakes.setLogFile(file);
    fakes.setProcess({ pid: 42 });
    start();
    const alive = await service.snapshot(REF);
    expect(alive.items.some((entry) => entry.kind === 'turn')).toBe(false);
  });

  it('агент Codex: карточка, сведения и вызовы из его журнала; снимок агента — его лента', async () => {
    await writeRollout(file, [meta('th-main'), started(1), subagent(2, 'th-child', 'started')]);
    const childFile = path.join(dir, 'child.jsonl');
    await writeRollout(childFile, [childMeta('th-child', 'th-main', 3), parentCopy(1), parentCopy(2), task(3, 'Найди newAgent'), command(4, 'cc1', 'rg newAgent', 'th-child')]);
    fakes.setChildLogFile('th-child', childFile);
    start();
    await service.snapshot(REF);
    await vi.waitFor(async () => {
      const card = (await service.snapshot(REF)).items.find((entry) => entry.kind === 'agent');
      expect(card).toMatchObject({ prompt: 'Найди newAgent', toolCount: 1 });
    });
    const sub = await service.snapshot(REF, 'th-child');
    expect(sub.items.some((entry) => entry.kind === 'tool' && entry.toolUseId === 'cc1')).toBe(true);
  });

  const mailCall = (n: number, id: string, thread: string) =>
    item(n, thread, {
      type: 'McpToolCall',
      id,
      server: 'parley',
      tool: 'check_inbox',
      arguments: {},
      status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ messages: [{ id: `m-${id}`, from: 's-9', fromLabel: null, at: '2030-01-05T10:00:00.000Z', text: 'hello', kind: 'note', room: null }] }) }] },
    });

  it('mail: the Codex root feed shows delivered letters, the child agent snapshot does not', async () => {
    await writeRollout(file, [meta('th-main'), started(1), subagent(2, 'th-child', 'started'), mailCall(3, 'root-mail', 'th-main')]);
    const childFile = path.join(dir, 'child.jsonl');
    await writeRollout(childFile, [childMeta('th-child', 'th-main', 3), parentCopy(1), parentCopy(2), task(3, 'Read the mail'), mailCall(4, 'child-mail', 'th-child')]);
    fakes.setChildLogFile('th-child', childFile);
    start();
    const root = await service.snapshot(REF, undefined, undefined, fakeClient(undefined, { features: [FEED_MAIL_FEATURE] }));
    expect(root.items.filter((entry) => entry.kind === 'mail').map((entry) => entry.id)).toEqual(['mail:m-root-mail']);
    const sub = await service.snapshot(REF, 'th-child');
    expect(sub.items.some((entry) => entry.kind === 'tool' && entry.toolUseId === 'child-mail')).toBe(true);
    expect(sub.items.some((entry) => entry.kind === 'mail')).toBe(false);
  });

  it('a Codex agent from a journal without a live process is failed', async () => {
    await writeRollout(file, [meta('th-main'), started(1), subagent(2, 'th-child', 'started')]);
    fakes.setProcess(null);
    start();
    expect(ofKind((await service.snapshot(REF)).items, 'agent')[0]?.status).toBe('failed');
  });

  it('сессия Codex без providerSessionId, активная: журнал появился — сеется по изменению, задевшему её', async () => {
    await writeRollout(file, [meta('th-main'), started(1)]);
    fakes.setLogFile(null);
    start();
    const client = fakeClient();
    service.subscribe(REF, client);
    await service.snapshot(REF);

    fakes.setLogFile(file);
    fakes.emitLog({ affects: () => false });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(feedChanged(client)).toHaveLength(0);

    await appendRollout(file, [userMessage(2, 'um1', 'go')]);
    fakes.emitLog({ affects: (session) => session.id === REF.sessionId });
    await vi.waitFor(() =>
      expect(feedChanged(client).flatMap((delta) => delta.upsert.map((entry) => entry.kind))).toContain('prompt'),
    );
  });

  it('журнал порождённого треда задел родителя (affects по предкам): лента родителя перечитывает агента', async () => {
    await writeRollout(file, [meta('th-main'), started(1), subagent(2, 'th-child', 'started')]);
    const childFile = path.join(dir, 'child.jsonl');
    await writeRollout(childFile, [childMeta('th-child', 'th-main', 3), parentCopy(1), parentCopy(2), task(3, 'Найди newAgent'), command(4, 'cc1', 'rg newAgent', 'th-child')]);
    fakes.setChildLogFile('th-child', childFile);
    start();
    await service.snapshot(REF);
    await vi.waitFor(async () => {
      const card = (await service.snapshot(REF)).items.find((entry) => entry.kind === 'agent');
      expect(card).toMatchObject({ toolCount: 1 });
    });

    // Дописан журнал ребёнка; индекс сообщает об изменении, которое задело сессию родителя (запись в цепочке предков).
    await appendRollout(childFile, [command(5, 'cc2', 'rg other', 'th-child')]);
    fakes.emitLog({ affects: (session) => session.id === REF.sessionId });
    await vi.waitFor(async () => {
      const card = (await service.snapshot(REF)).items.find((entry) => entry.kind === 'agent');
      expect(card).toMatchObject({ toolCount: 2 });
    });
  });

  it('Stop у Codex — только Esc, без стирания промпта', () => {
    fakes.setProcess({ pid: 42 });
    start();
    service.interrupt(REF);
    expect(fakes.writes).toEqual(['\x1b']);
  });

  describe('привязка треда меняется (b-005, часть A)', () => {
    const T_A = 'th-a';
    const T_B = 'th-b';
    let fileA: string;
    let fileB: string;
    let thread: string | null;

    /** Карта работ с настоящим `providerSessionId`; журнал индекса следует за ним. */
    function bind(next: string, logFile: string): void {
      thread = next;
      fakes.setLogFile(logFile);
    }
    const toolIds = async (): Promise<string[]> =>
      (await service.snapshot(REF)).items.flatMap((entry) => (entry.kind === 'tool' ? [entry.toolUseId] : []));
    const rebind = (next: string, logFile: string): void => {
      bind(next, logFile);
      fakes.setSessions([{ ref: REF, provider: 'codex' }]);
    };

    beforeEach(async () => {
      fileA = path.join(dir, 'a.jsonl');
      fileB = path.join(dir, 'b.jsonl');
      await writeRollout(fileA, [meta(T_A), started(1), command(2, 'a1', 'ls a')]);
      await writeRollout(fileB, [meta(T_B), started(1), command(2, 'b1', 'ls b')]);
      thread = T_B;
      const entry = fakes.deps.works.entry;
      vi.spyOn(fakes.deps.works, 'entry').mockImplementation((...args) => {
        const value = entry(...args);
        return value === undefined
          ? undefined
          : ({ ...value, map: { ...value.map, sessions: value.map.sessions.map((session) => ({ ...session, providerSessionId: thread })) } } as typeof value);
      });
      bind(T_B, fileB);
    });

    it('смена привязки пересевает ленту: чужих элементов нет, в дельте они в removed', async () => {
      start();
      const client = fakeClient();
      service.subscribe(REF, client);
      expect(await toolIds()).toEqual(['b1']);
      const bItem = (await service.snapshot(REF)).items.find((entry) => entry.kind === 'tool')!;
      rebind(T_A, fileA);
      await vi.waitFor(async () => expect(await toolIds()).toEqual(['a1']));
      const deltas = feedChanged(client);
      expect(deltas.flatMap((delta) => delta.removed)).toContain(bItem.id);
      expect(deltas.flatMap((delta) => delta.upsert).some((entry) => entry.kind === 'tool' && entry.toolUseId === 'a1')).toBe(true);
    });

    it('publishes removals before reused IDs so a subscribed client sees native replacement order', async () => {
      await writeRollout(fileB, [meta(T_B), started(1), command(2, 'shared', 'old shared'), command(3, 'old', 'old only')]);
      await writeRollout(fileA, [meta(T_A), started(1), command(2, 'new', 'new only'), command(3, 'shared', 'new shared')]);
      start();
      const client = fakeClient();
      service.subscribe(REF, client);
      const before = await service.snapshot(REF);
      const installed = new Map(before.items.map(item => [item.id, item]));
      const offset = feedChanged(client).length;
      rebind(T_A, fileA);
      expect(await toolIds()).toEqual(['new', 'shared']);
      for (const delta of feedChanged(client).slice(offset)) {
        for (const item of delta.upsert) installed.set(item.id, item);
        for (const id of delta.removed) installed.delete(id);
      }
      expect(Array.from(installed.values())).toEqual((await service.snapshot(REF)).items);
    });

    it('a snapshot after rebind does not wait for a delayed read of the old root', async () => {
      let entered!: () => void;
      let release!: () => void;
      const reading = new Promise<void>(done => { entered = done; });
      const gate = new Promise<void>(done => { release = done; });
      const original = codexSource.createRolloutTail;
      const create = vi.spyOn(codexSource, 'createRolloutTail').mockImplementation((source) => {
        const tail = original(source);
        return { ...tail, read: async () => {
          const records = await tail.read();
          if (source === fileB) { entered(); await gate; }
          return records;
        } };
      });
      try {
        start();
        const client = fakeClient();
        service.subscribe(REF, client);
        const previous = toolIds();
        await reading;
        // Deliberately leave works.onChange behind the map read.
        bind(T_A, fileA);
        const next = await Promise.race([toolIds(), new Promise<null>(done => setTimeout(() => done(null), 250))]);
        release();
        expect(next).toEqual(['a1']);
        expect(await previous).toEqual(['a1']);
        expect(feedChanged(client).flatMap(d => d.upsert).some(item => item.kind === 'tool' && item.toolUseId === 'b1')).toBe(false);
      } finally {
        release();
        create.mockRestore();
      }
    });

    it('после пересева хвост идёт только по новому файлу', async () => {
      start();
      await service.snapshot(REF);
      rebind(T_A, fileA);
      await vi.waitFor(async () => expect(await toolIds()).toEqual(['a1']));
      await appendRollout(fileB, [command(3, 'b2', 'ls b2')]);
      fakes.emitLog();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await toolIds()).toEqual(['a1']);
      await appendRollout(fileA, [command(3, 'a2', 'ls a2')]);
      fakes.emitLog();
      await vi.waitFor(async () => expect(await toolIds()).toEqual(['a1', 'a2']));
    });

    it('смена привязки во время сева: устаревший результат отброшен, итог — только файл A', async () => {
      const entered = (() => {
        let resolve!: () => void;
        return { promise: new Promise<void>((done) => { resolve = done; }), resolve };
      })();
      let release!: () => void;
      const gate = new Promise<void>((done) => { release = done; });
      const original = codexSource.createRolloutTail;
      let first = true;
      const create = vi.spyOn(codexSource, 'createRolloutTail').mockImplementation((...args) => {
        const tail = original(...args);
        return { ...tail, read: async () => {
          const records = await tail.read();
          if (first) { first = false; entered.resolve(); await gate; }
          return records;
        } };
      });
      try {
        start();
        const pending = service.snapshot(REF);
        await entered.promise;
        rebind(T_A, fileA);
        release();
        await pending;
        await vi.waitFor(async () => expect(await toolIds()).toEqual(['a1']));
        await appendRollout(fileB, [command(3, 'b2', 'ls b2')]);
        fakes.emitLog();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(await toolIds()).toEqual(['a1']);
      } finally {
        release();
        create.mockRestore();
      }
    });

    it('привязка снята (тред null, журнал неизвестен): лента пуста, чужие элементы в removed, хвост снят; новая привязка сеет заново', async () => {
      start();
      const client = fakeClient();
      service.subscribe(REF, client);
      expect(await toolIds()).toEqual(['b1']);
      const bItem = (await service.snapshot(REF)).items.find((entry) => entry.kind === 'tool')!;
      thread = null;
      fakes.setLogFile(null);
      fakes.setSessions([{ ref: REF, provider: 'codex' }]);
      await vi.waitFor(async () => expect(await toolIds()).toEqual([]));
      expect(feedChanged(client).flatMap((delta) => delta.removed)).toContain(bItem.id);
      // Старый файл больше не читается: запись в него не попадает в ленту.
      await appendRollout(fileB, [command(3, 'b2', 'ls b2')]);
      fakes.emitLog();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await toolIds()).toEqual([]);
      // Появился журнал другого треда: пустая лента сеется из него.
      rebind(T_A, fileA);
      fakes.emitLog();
      await vi.waitFor(async () => expect(await toolIds()).toEqual(['a1']));
    });

    it('та же привязка (тот же тред и файл) не пересевает: элементы те же, removed нет', async () => {
      start();
      const client = fakeClient();
      service.subscribe(REF, client);
      const before = (await service.snapshot(REF)).items;
      rebind(T_B, fileB);
      fakes.emitLog();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const after = (await service.snapshot(REF)).items;
      expect(after).toEqual(before);
      expect(feedChanged(client).flatMap((delta) => delta.removed)).toEqual([]);
    });
  });

  describe('картинки результатов инструментов (план 2026-10-09)', () => {
    const CAPTION = "Took a screenshot of the current page's viewport.";
    const shotCall = (n: number, id: string, png: Buffer, thread = 'th-main') =>
      item(n, thread, {
        type: 'McpToolCall',
        id,
        server: 'chrome-devtools',
        tool: 'take_screenshot',
        arguments: {},
        status: 'completed',
        result: {
          content: [
            { type: 'text', text: CAPTION },
            { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
          ],
        },
      });
    const toolsOf = (items: readonly FeedItem[]) => ofKind(items, 'tool');
    let imagesDir: string;

    beforeEach(async () => {
      imagesDir = path.join(await tempRoot(), 'feed-images');
    });

    it('сев из журнала: McpToolCall со скриншотом — ссылка у вызова, файл на месте, base64 в ленте нет', async () => {
      const png = makePng();
      await writeRollout(file, [
        meta('th-main'),
        started(1),
        userMessage(2, 'um1', 'снимок'),
        shotCall(3, 'exec-1', png),
        complete(4),
      ]);
      start({ imagesDir });

      const snapshot = await service.snapshot(REF);

      const tool = toolsOf(snapshot.items)[0];
      expect(tool).toMatchObject({ toolUseId: 'exec-1', name: 'mcp__chrome-devtools__take_screenshot', status: 'done' });
      expect(tool?.response?.text).toBe(`${CAPTION}\n[image png, 1 KB]`);
      const image = tool?.response?.images?.[0];
      expect(image).toMatchObject({ mime: 'image/png', bytes: png.length });
      expect(path.dirname(image?.path ?? '')).toBe(imagesDir);
      expect(readFileSync(image?.path ?? '').equals(png)).toBe(true);
      expect(JSON.stringify(snapshot)).not.toContain('iVBOR');
    });

    it('дописанная строка с картинкой приходит дельтой со ссылкой (опрос журнала)', async () => {
      const png = makePng(40, 30, 5);
      await writeRollout(file, [meta('th-main'), started(1)]);
      start({ imagesDir });
      const client = fakeClient();
      service.subscribe(REF, client);
      await service.snapshot(REF);

      await appendRollout(file, [shotCall(2, 'exec-2', png)]);
      fakes.emitLog();

      await vi.waitFor(() => {
        const tools = toolsOf(feedChanged(client).flatMap((delta) => delta.upsert));
        expect(tools[0]?.response?.images).toHaveLength(1);
      });
      const delta = feedChanged(client).flatMap((entry) => entry.upsert);
      const image = toolsOf(delta)[0]?.response?.images?.[0];
      expect(readFileSync(image?.path ?? '').equals(png)).toBe(true);
      expect(JSON.stringify(client.sent)).not.toContain('iVBOR');
    });

    it('агент Codex: в карточке вызов без ссылки, но с пометкой; в снимке агента — со ссылкой', async () => {
      const png = makePng(40, 30, 6);
      await writeRollout(file, [meta('th-main'), started(1), subagent(2, 'th-child', 'started')]);
      const childFile = path.join(dir, 'child.jsonl');
      await writeRollout(childFile, [childMeta('th-child', 'th-main', 1), shotCall(3, 'cc-shot', png, 'th-child')]);
      fakes.setChildLogFile('th-child', childFile);
      start({ imagesDir });
      await service.snapshot(REF);

      await vi.waitFor(async () => {
        const card = (await service.snapshot(REF)).items.find((entry) => entry.kind === 'agent');
        expect(card).toMatchObject({ toolCount: 1 });
      });
      const card = (await service.snapshot(REF)).items.find((entry) => entry.kind === 'agent');
      const nested = card?.kind === 'agent' ? card.children[0] : undefined;
      expect(nested?.response?.text).toBe(`${CAPTION}\n[image png, 1 KB]`);
      expect(nested?.response?.images).toBeUndefined();

      const sub = await service.snapshot(REF, 'th-child');
      const own = toolsOf(sub.items).find((tool) => tool.toolUseId === 'cc-shot');
      expect(own?.response?.images?.[0]?.mime).toBe('image/png');
      // Той же картинки с обоих путей — один файл.
      expect(readdirSync(imagesDir)).toHaveLength(1);
      expect(JSON.stringify(sub)).not.toContain('iVBOR');
    });

    it('один журнал читается снова: снимок агента дважды даёт ссылку оба раза', async () => {
      const png = makePng(40, 30, 7);
      await writeRollout(file, [meta('th-main'), started(1), subagent(2, 'th-child', 'started')]);
      const childFile = path.join(dir, 'child.jsonl');
      await writeRollout(childFile, [childMeta('th-child', 'th-main', 1), shotCall(3, 'cc-shot', png, 'th-child')]);
      fakes.setChildLogFile('th-child', childFile);
      start({ imagesDir });

      const first = await service.snapshot(REF, 'th-child');
      const second = await service.snapshot(REF, 'th-child');

      for (const snapshot of [first, second]) {
        expect(toolsOf(snapshot.items)[0]?.response?.images).toHaveLength(1);
      }
      expect(second.items).toEqual(first.items);
    });

    it('ImageView: файл агента копируется в imagesDir при севе и при опросе — лента ссылается на копию, переписанный файл не подменяет прежнюю', async () => {
      const first = makePng(40, 30, 8);
      const agentFile = path.join(dir, 'agent-shot.png');
      await writeFile(agentFile, first);
      const view = (n: number, id: string) =>
        item(n, 'th-main', { type: 'ImageView', id, path: pathToFileURL(agentFile).href });
      await writeRollout(file, [meta('th-main'), started(1), view(2, 'iv1')]);
      start({ imagesDir });
      const client = fakeClient();
      service.subscribe(REF, client);

      const seeded = toolsOf((await service.snapshot(REF)).items)[0];
      expect(seeded).toMatchObject({ name: 'ViewImage', toolUseId: 'iv1' });
      const copy = seeded?.response?.images?.[0];
      expect(path.dirname(copy?.path ?? '')).toBe(imagesDir);
      expect(copy?.path).not.toBe(agentFile);
      expect(readFileSync(copy?.path ?? '').equals(first)).toBe(true);

      // Агент переписал файл по тому же пути и посмотрел снова: опрос берёт то, что лежит там теперь.
      const second = makePng(40, 30, 9);
      await writeFile(agentFile, second);
      await appendRollout(file, [view(3, 'iv2')]);
      fakes.emitLog();
      await vi.waitFor(() => {
        const polled = toolsOf(feedChanged(client).flatMap((delta) => delta.upsert));
        expect(polled.find((tool) => tool.toolUseId === 'iv2')?.response?.images).toHaveLength(1);
      });
      const polled = toolsOf(feedChanged(client).flatMap((delta) => delta.upsert)).find(
        (tool) => tool.toolUseId === 'iv2',
      );
      const again = polled?.response?.images?.[0];
      expect(again?.path).not.toBe(copy?.path);
      expect(readFileSync(again?.path ?? '').equals(second)).toBe(true);
      expect(readFileSync(copy?.path ?? '').equals(first)).toBe(true);
      expect(readdirSync(imagesDir)).toHaveLength(2);
    });

    it('ImageView: файла агента уже нет — вызов остаётся без картинки, лента живёт', async () => {
      const gone = pathToFileURL(path.join(dir, 'gone.png')).href;
      await writeRollout(file, [
        meta('th-main'),
        started(1),
        item(2, 'th-main', { type: 'ImageView', id: 'iv1', path: gone }),
      ]);
      start({ imagesDir });

      const tool = toolsOf((await service.snapshot(REF)).items)[0];

      expect(tool).toMatchObject({ name: 'ViewImage', status: 'done' });
      expect(tool).not.toHaveProperty('response');
      expect(existsSync(imagesDir)).toBe(false);
    });
  });
});

describe('хуки Codex', () => {
  const CODEX_SESSION = 'th-main';
  const hook = (name: string, extra: Record<string, unknown> = {}) => ({
    hook_event_name: name,
    session_id: CODEX_SESSION,
    ...extra,
  });
  const permissionBash = (command: string) =>
    hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command } });

  beforeEach(() => {
    fakes = fakeFeedDeps([{ ref: REF, provider: 'codex' }]);
  });

  it('первый хук сессии Codex — decisions window; PermissionRequest удерживается и отвечается решением окна', async () => {
    start({ codexHooks: async () => true });
    const client = fakeClient();
    service.subscribe(REF, client);
    send(hook('SessionStart', { source: 'startup' }));
    const held = send(permissionBash('touch ~/x'));
    const snapshot = await service.snapshot(REF);
    expect(snapshot.decisions).toBe('window');
    const card = snapshot.items.find((entry) => entry.kind === 'permission');
    expect(held.responses).toEqual([]);
    service.decide(REF, (card as { cardId: string }).cardId, { kind: 'permission', behavior: 'allow' });
    expect(held.responses).toEqual([
      { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } },
    ]);
  });

  it('дельта несёт decisions, когда пришёл первый хук', async () => {
    start({ codexHooks: async () => true });
    const client = fakeClient();
    service.subscribe(REF, client);
    await service.snapshot(REF);
    send(hook('SessionStart', { source: 'startup' }));
    await vi.waitFor(() => {
      expect(feedChanged(client).some((data) => data.decisions === 'window')).toBe(true);
    });
  });

  it('хуков нет за 15 с после старта процесса — decisions terminal, лента на журнале работает', async () => {
    vi.useFakeTimers();
    try {
      start({ codexHookGraceMs: 15_000, codexHooks: async () => true });
      fakes.emitStart(REF);
      await vi.advanceTimersByTimeAsync(15_000);
      expect((await service.snapshot(REF)).decisions).toBe('terminal');
    } finally {
      vi.useRealTimers();
    }
  });

  it('сессии ещё нет в карте работ на старте процесса — таймер доверия взводится, когда она появилась', async () => {
    vi.useFakeTimers();
    try {
      fakes = fakeFeedDeps([]);
      start({ codexHookGraceMs: 15_000, codexHooks: async () => true });
      fakes.emitStart(REF);
      await vi.advanceTimersByTimeAsync(1_000);
      fakes.setSessions([{ ref: REF, provider: 'codex' }]);
      await vi.advanceTimersByTimeAsync(15_000);
      expect((await service.snapshot(REF)).decisions).toBe('terminal');
    } finally {
      vi.useRealTimers();
    }
  });

  it('режим не parley (хуки не нужны) — таймера доверия нет, decisions не задан', async () => {
    vi.useFakeTimers();
    try {
      start({ codexHookGraceMs: 15_000, codexHooks: async () => false });
      fakes.emitStart(REF);
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await service.snapshot(REF)).decisions).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // Настоящие таймеры: настройка читается с диска (`loadConfig`), и под фальшивыми таймерами это чтение не поспевает за их ходом.
  const decisionsAfterGrace = async (mode: string): Promise<unknown> => {
    process.env['PARLEY_CODEX_WRITE_APPROVALS'] = mode;
    try {
      start({ codexHookGraceMs: 30 });
      fakes.emitStart(REF);
      await new Promise((resolve) => setTimeout(resolve, 400));
      return (await service.snapshot(REF)).decisions;
    } finally {
      delete process.env['PARLEY_CODEX_WRITE_APPROVALS'];
    }
  };

  it('без опции хуки берутся из настройки: codexWriteApprovals = parley — таймер доверия есть', async () => {
    expect(await decisionsAfterGrace('parley')).toBe('terminal');
  });

  it('без опции хуки берутся из настройки: codexWriteApprovals = auto — таймера доверия нет', async () => {
    expect(await decisionsAfterGrace('auto')).toBeUndefined();
  });

  it('хук пришёл раньше срока — терминалом сессия не становится', async () => {
    vi.useFakeTimers();
    try {
      start({ codexHookGraceMs: 15_000, codexHooks: async () => true });
      fakes.emitStart(REF);
      await vi.advanceTimersByTimeAsync(1_000);
      send(hook('SessionStart', { source: 'startup' }));
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await service.snapshot(REF)).decisions).toBe('window');
    } finally {
      vi.useRealTimers();
    }
  });

  it('удержание PermissionRequest Codex — не дольше 590 с, потом карточка stale и пустой ответ', async () => {
    vi.useFakeTimers();
    try {
      start({ codexHooks: async () => true });
      send(hook('SessionStart'));
      const held = send(permissionBash('ls'));
      vi.advanceTimersByTime(590_000);
      expect(held.responses).toEqual([{}]);
      const card = (await service.snapshot(REF)).items.find((entry) => entry.kind === 'permission');
      expect(card).toMatchObject({ state: 'stale' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('хук без карточки получает пустой ответ сразу', () => {
    start({ codexHooks: async () => true });
    const request = send(hook('SessionStart'));
    expect(request.responses).toEqual([{}]);
  });

  // Разбор 2026-10-16: запрос одобрения Codex идёт из ячейки code mode, которая живёт дольше хода. Пустой ответ на конце
  // хода уводил Codex в его окно одобрения в TUI, и каждый следующий `exec` (и чтение карты) ждал его без срока.
  it('Stop Codex не отпускает удержанный PermissionRequest: карточка ждёт окна, решение доходит до хука', async () => {
    const file = path.join(await tempRoot(), 'main.jsonl');
    await writeFile(
      file,
      [
        { timestamp: '2030-01-01T10:00:00.000Z', ordinal: 0, type: 'session_meta', payload: { id: CODEX_SESSION, cwd: '/tmp/p', cli_version: '0.162.0', source: 'cli' } },
        { timestamp: '2030-01-01T10:00:01.000Z', ordinal: 1, type: 'event_msg', payload: { type: 'task_started', turn_id: 'u1' } },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
    );
    fakes.setLogFile(file);
    start({ codexHooks: async () => true });
    await service.snapshot(REF);
    send(hook('SessionStart', { source: 'startup' }));
    const held = send(permissionBash('pnpm test'));
    send(hook('Stop', { last_assistant_message: 'ok' }));

    const items = (await service.snapshot(REF)).items;
    // Stop закрыл ход — иначе тест проверял бы не то.
    expect(items.filter((entry) => entry.kind === 'turn')).toHaveLength(1);
    const card = items.find((entry) => entry.kind === 'permission') as { cardId: string; state: string };
    expect(card.state).toBe('pending');
    expect(held.responses).toEqual([]);

    service.decide(REF, card.cardId, { kind: 'permission', behavior: 'allow' });
    expect(held.responses).toEqual([
      { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } },
    ]);
  });

  it('Codex у приглашения (активность idle) — удержанный PermissionRequest продолжает ждать окна', async () => {
    start({ codexHooks: async () => true });
    send(hook('SessionStart', { source: 'startup' }));
    const held = send(permissionBash('pnpm test'));

    fakes.emitActivity(REF, 'working');
    fakes.emitActivity(REF, 'idle');

    expect(held.responses).toEqual([]);
    const card = (await service.snapshot(REF)).items.find((entry) => entry.kind === 'permission');
    expect(card).toMatchObject({ state: 'pending' });
  });

  it('выход процесса Codex по-прежнему отпускает удержанный PermissionRequest: карточка stale, хуку {}', async () => {
    start({ codexHooks: async () => true });
    send(hook('SessionStart', { source: 'startup' }));
    const held = send(permissionBash('pnpm test'));
    fakes.emitExit(REF);
    expect(held.responses).toEqual([{}]);
    const card = (await service.snapshot(REF)).items.find((entry) => entry.kind === 'permission');
    expect(card).toMatchObject({ state: 'stale' });
  });

  it('Codex закрыл запрос сам — карточка elsewhere', async () => {
    start({ codexHooks: async () => true });
    const request = send(permissionBash('ls'));
    request.abandon();
    const card = (await service.snapshot(REF)).items.find((entry) => entry.kind === 'permission');
    expect(card).toMatchObject({ state: 'elsewhere' });
  });

  it('PostToolUse со скриншотом в tool_response идёт через тот же обход: файл в imagesDir, хук отвечен', async () => {
    const imagesDir = path.join(await tempRoot(), 'feed-images');
    start({ codexHooks: async () => true, imagesDir });
    const png = makePng();

    const request = send(
      hook('PostToolUse', {
        tool_name: 'mcp__chrome-devtools__take_screenshot',
        tool_use_id: 'exec-1',
        tool_input: {},
        tool_response: [
          { type: 'text', text: 'Took a screenshot' },
          { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
        ],
      }),
    );

    expect(request.responses).toEqual([{}]);
    expect(readdirSync(imagesDir)).toHaveLength(1);
  });
});

describe('картинки результатов инструментов (план 2026-10-09)', () => {
  const SHOT = 'mcp__chrome-devtools__take_screenshot';
  const MIB = 1024 * 1024;
  const imageBlock = (png: Buffer, mime = 'image/png') => ({
    type: 'image',
    source: { type: 'base64', media_type: mime, data: png.toString('base64') },
  });
  let imagesDir: string;

  beforeEach(async () => {
    imagesDir = path.join(await tempRoot(), 'feed-images');
  });

  const imageFiles = (): string[] => (existsSync(imagesDir) ? readdirSync(imagesDir) : []);
  const toolOf = async (id: string) =>
    ofKind((await service.snapshot(REF)).items, 'tool').find((tool) => tool.toolUseId === id);
  const shot = (id: string, response: unknown) => post(id, SHOT, {}, response);

  describe('хук Claude', () => {
    it('PostToolUse с массивом «текст + картинка»: у вызова ссылка на файл в imagesDir, base64 нет ни в ленте, ни в дельте', async () => {
      const png = makePng();
      start({ imagesDir });
      const client = fakeClient();
      service.subscribe(REF, client);
      send(prompt('сними страницу'));
      send(pre('t1', SHOT, {}));

      const request = send(shot('t1', [{ type: 'text', text: 'Took a screenshot' }, imageBlock(png)]));

      // Запись картинки синхронна: хук отвечен сразу, порядок событий не сдвинулся.
      expect(request.responses).toEqual([{}]);
      const tool = await toolOf('t1');
      expect(tool?.response?.text).toBe('Took a screenshot\n[image png, 1 KB]');
      const image = tool?.response?.images?.[0];
      expect(image).toMatchObject({ mime: 'image/png', bytes: png.length });
      expect(path.dirname(image?.path ?? '')).toBe(imagesDir);
      expect(readFileSync(image?.path ?? '').equals(png)).toBe(true);
      expect(ofKind(feedChanged(client).flatMap((delta) => delta.upsert), 'tool').at(-1)?.response?.images).toHaveLength(1);
      const wire = JSON.stringify([await service.snapshot(REF), client.sent]);
      expect(wire).not.toContain('iVBOR');
      expect(wire).not.toContain(png.toString('base64').slice(0, 40));
    });

    it('Read картинки: объект-картинка прямо в tool_response — тоже ссылка', async () => {
      const png = makePng(40, 30, 3);
      start({ imagesDir });
      send(pre('r1', 'Read', { file_path: '/tmp/a.png' }));

      const picture = {
        type: 'image',
        file: { base64: png.toString('base64'), type: 'image/png', originalSize: png.length },
      };
      send(post('r1', 'Read', { file_path: '/tmp/a.png' }, picture));

      const tool = await toolOf('r1');
      expect(tool?.response?.text).toBe('[image png, 1 KB]');
      expect(tool?.response?.images).toHaveLength(1);
      expect(imageFiles()).toHaveLength(1);
    });

    it('больше шести картинок в результате: ссылок шесть, остальные — пометка, файлов ровно шесть', async () => {
      start({ imagesDir });
      const pngs = Array.from({ length: FEED_IMAGES_PER_CALL + 2 }, (_, i) => makePng(40, 30, i + 1));
      send(pre('t1', SHOT, {}));

      send(shot('t1', pngs.map((png) => imageBlock(png))));

      const tool = await toolOf('t1');
      expect(tool?.response?.images).toHaveLength(FEED_IMAGES_PER_CALL);
      expect(tool?.response?.text.split('\n').filter((line) => line === '[image omitted]')).toHaveLength(2);
      expect(imageFiles()).toHaveLength(FEED_IMAGES_PER_CALL);
    });

    it('огромный результат: десять картинок по мегабайту и одна битая — шесть ссылок, остальные пометки, base64 нет, лента жива', async () => {
      start({ imagesDir });
      const jpeg = (): Buffer => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), randomBytes(MIB)]);
      const blocks: unknown[] = Array.from({ length: 10 }, () => imageBlock(jpeg(), 'image/jpeg'));
      // Битая стоит третьей: она места под ссылку не занимает.
      blocks.splice(2, 0, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: '!!!not base64!!!' } });
      send(pre('t1', SHOT, {}));

      const request = send(shot('t1', blocks));

      expect(request.responses).toEqual([{}]);
      const tool = await toolOf('t1');
      expect(tool?.response?.images).toHaveLength(FEED_IMAGES_PER_CALL);
      expect(tool?.response?.text.split('\n').filter((line) => line === '[image omitted]')).toHaveLength(5);
      expect(imageFiles()).toHaveLength(FEED_IMAGES_PER_CALL);
      const wire = JSON.stringify(await service.snapshot(REF));
      expect(wire).not.toContain('/9j/');
      expect(wire).not.toContain('!!!not base64!!!');
      send(prompt('дальше'));
      expect((await service.snapshot(REF)).items.at(-1)).toMatchObject({ kind: 'prompt', text: 'дальше' });
    });

    it('хранилище не пишет: картинка — [image omitted], одна строка в консоль с кодом, хук отвечен, лента живёт', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        // Родитель каталога картинок — обычный файл: создать каталог нельзя.
        const blocker = path.join(await tempRoot(), 'blocker');
        writeFileSync(blocker, 'x');
        start({ imagesDir: path.join(blocker, 'feed-images') });
        const png = makePng();
        send(pre('t1', SHOT, {}));

        const request = send(shot('t1', [{ type: 'text', text: 'Took a screenshot' }, imageBlock(png)]));

        expect(request.responses).toEqual([{}]);
        const tool = await toolOf('t1');
        expect(tool?.response?.text).toBe('Took a screenshot\n[image omitted]');
        expect(tool?.response?.images).toBeUndefined();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith('[parley] feed image', 'ENOTDIR');
        expect(JSON.stringify(warn.mock.calls)).not.toContain(png.toString('base64').slice(0, 24));
        send(prompt('дальше'));
        expect((await service.snapshot(REF)).items.at(-1)).toMatchObject({ kind: 'prompt', text: 'дальше' });
      } finally {
        warn.mockRestore();
      }
    });

    it('без imagesDir файлы идут в feed-images дома Parley', async () => {
      const home = path.join(parleyHome(), 'feed-images');
      // Ниже каталог удаляется: только если дом — песочница теста (`test/sandbox-home.ts`), а не настоящий ~/.parley.
      expect(home.startsWith(`${tmpdir()}${path.sep}`)).toBe(true);
      try {
        start();
        send(pre('t1', SHOT, {}));

        send(shot('t1', [imageBlock(makePng(40, 30, 9))]));

        const image = (await toolOf('t1'))?.response?.images?.[0];
        expect(path.dirname(image?.path ?? '')).toBe(home);
        expect(existsSync(image?.path ?? '')).toBe(true);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    it('вызов субагента: файл сохранён, в карточке у вызова пометка без ссылки', async () => {
      const png = makePng(40, 30, 12);
      start({ imagesDir });
      const nested = { agent_id: 'ag1', agent_type: 'Explore' };
      send(prompt('go'));
      send(pre('a1', 'Agent', { description: 'look', prompt: 'p', subagent_type: 'Explore' }));
      send({ hook_event_name: 'SubagentStart', session_id: SESSION, ...nested });
      send({ ...pre('c1', SHOT, {}), ...nested });

      const request = send({
        ...shot('c1', [{ type: 'text', text: 'Took a screenshot' }, imageBlock(png)]),
        ...nested,
      });

      expect(request.responses).toEqual([{}]);
      const card = ofKind((await service.snapshot(REF)).items, 'agent')[0];
      const child = card?.children[0];
      expect(child?.response?.text).toBe('Took a screenshot\n[image png, 1 KB]');
      expect(child?.response?.images).toBeUndefined();
      expect(imageFiles()).toHaveLength(1);
    });

    it('картинка вне результата инструмента (вход вызова) на диск не идёт', async () => {
      start({ imagesDir });
      const input = { content: [imageBlock(makePng())] };

      send(pre('w1', 'Write', input));
      send(post('w1', 'Write', input, 'ok'));

      expect(existsSync(imagesDir)).toBe(false);
    });
  });

  describe('журнал Claude', () => {
    const rec = (value: Record<string, unknown>): string => JSON.stringify({ sessionId: 's', ...value });
    const caption = { type: 'text', text: 'Took a screenshot' };
    const callRecord = rec({
      type: 'assistant',
      uuid: 'a1',
      timestamp: '2026-10-09T10:00:01.000Z',
      message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: SHOT, input: {} }] },
    });
    /** Результат вызова: картинка и в `toolUseResult`, и в `tool_result.content`, как пишет Claude Code. */
    const resultRecord = (png: Buffer): string =>
      rec({
        type: 'user',
        uuid: 'u2',
        timestamp: '2026-10-09T10:00:02.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [caption, imageBlock(png)] }] },
        toolUseResult: [caption, imageBlock(png)],
      });

    async function journal(lines: string[]): Promise<{ root: string; file: string }> {
      const root = path.join(await tempRoot(), 'projects');
      await mkdir(path.join(root, '-proj'), { recursive: true });
      const file = path.join(root, '-proj', 'sess.jsonl');
      await writeFile(file, `${lines.join('\n')}\n`);
      return { root, file };
    }

    it('сев: результат со скриншотом — ссылка, картинка промпта на диск не идёт, а счёт картинок промпта прежний', async () => {
      const png = makePng(40, 30, 1);
      const { root, file } = await journal([
        rec({
          type: 'user',
          uuid: 'u1',
          timestamp: '2026-10-09T10:00:00.000Z',
          message: { role: 'user', content: [{ type: 'text', text: 'посмотри' }, imageBlock(makePng(40, 30, 2))] },
        }),
        callRecord,
        resultRecord(png),
      ]);
      fakes.setLogFile(file);
      start({ roots: () => [root], imagesDir });

      const snapshot = await service.snapshot(REF);

      expect(ofKind(snapshot.items, 'prompt')[0]).toMatchObject({ text: 'посмотри', images: 1 });
      const tool = ofKind(snapshot.items, 'tool')[0];
      expect(tool?.response?.text).toBe('Took a screenshot\n[image png, 1 KB]');
      const image = tool?.response?.images?.[0];
      expect(readFileSync(image?.path ?? '').equals(png)).toBe(true);
      // Один файл: тот же скриншот в двух местах записи — одно имя, а картинка промпта не сохраняется.
      expect(imageFiles()).toEqual([path.basename(image?.path ?? '')]);
      expect(JSON.stringify(snapshot)).not.toContain('iVBOR');
    });

    it('Read картинки в записи, где toolUseResult.file.base64 пуст (Claude Code 2.1.28x): одна ссылка, [image omitted] нет, файл не осиротел', async () => {
      const png = makePng(40, 30, 11);
      const emptied = {
        type: 'image',
        file: {
          base64: '',
          type: 'image/png',
          originalSize: png.length,
          dimensions: { originalWidth: 40, originalHeight: 30, displayWidth: 40, displayHeight: 30 },
        },
      };
      const { root, file } = await journal([
        rec({
          type: 'assistant',
          uuid: 'a1',
          timestamp: '2026-10-09T10:00:01.000Z',
          message: {
            id: 'm1',
            role: 'assistant',
            content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/tmp/a.png' } }],
          },
        }),
        rec({
          type: 'user',
          uuid: 'u2',
          timestamp: '2026-10-09T10:00:02.000Z',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 't1', content: [imageBlock(png)] }],
          },
          toolUseResult: emptied,
        }),
      ]);
      fakes.setLogFile(file);
      start({ roots: () => [root], imagesDir });

      const tool = ofKind((await service.snapshot(REF)).items, 'tool')[0];

      expect(tool?.response?.text).toBe('[image png, 1 KB]');
      const image = tool?.response?.images?.[0];
      expect(readFileSync(image?.path ?? '').equals(png)).toBe(true);
      // Единственный файл на диске — тот, на который смотрит лента.
      expect(imageFiles()).toEqual([path.basename(image?.path ?? '')]);
    });

    it('те же сырые записи читаются дважды (сев и снимок субагента): ссылка оба раза, записи не тронуты', async () => {
      const { root, file } = await journal([]);
      const subagents = path.join(root, '-proj', 'sess', 'subagents');
      await mkdir(subagents, { recursive: true });
      await writeFile(path.join(subagents, 'agent-abc.jsonl'), '');
      const records = [callRecord, resultRecord(makePng(40, 30, 4))].map((line) => JSON.parse(line) as RawRecord);
      const before = structuredClone(records);
      fakes.setLogFile(file);
      start({ roots: () => [root], readRecords: async () => records, imagesDir });

      const main = await service.snapshot(REF);
      const sub = await service.snapshot(REF, 'abc');

      for (const items of [main.items, sub.items]) {
        expect(ofKind(items, 'tool')[0]?.response?.images).toHaveLength(1);
      }
      expect(records).toEqual(before);
      expect(imageFiles()).toHaveLength(1);
    });

    it('хвост журнала читается ради ретраев и прерываний: картинок в нём не ищут, лишних файлов нет', async () => {
      const root = await tempRoot();
      const file = path.join(root, 'log.jsonl');
      await writeFile(file, '');
      fakes.setLogFile(file);
      start({ roots: () => [root], imagesDir });
      send(prompt('go'));
      const startedAt = ofKind((await service.snapshot(REF)).items, 'prompt')[0]?.at ?? '';
      const interrupt = rec({
        type: 'user',
        timestamp: new Date(Date.parse(startedAt) + 1_000).toISOString(),
        message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
      });

      await writeFile(file, `${resultRecord(makePng(40, 30, 8))}\n${interrupt}\n`);
      fakes.emitLog();

      await vi.waitFor(async () => {
        expect((await service.snapshot(REF)).items.at(-1)).toMatchObject({ kind: 'turn', interrupted: true });
      });
      expect(imageFiles()).toEqual([]);
    });
  });

  describe('уборка старых файлов', () => {
    const NAME = (letter: string): string => `${letter.repeat(24)}.png`;
    const aged = (file: string, ms: number): void => {
      writeFileSync(file, 'x');
      const time = new Date(Date.now() - ms);
      utimesSync(file, time, time);
    };

    it('при создании службы файлы старше семи суток убираются (асинхронно), свежие остаются', async () => {
      await mkdir(imagesDir, { recursive: true });
      aged(path.join(imagesDir, NAME('a')), FEED_IMAGE_TTL_MS + 60_000);
      aged(path.join(imagesDir, NAME('b')), 60_000);

      start({ imagesDir });

      await vi.waitFor(() => expect(imageFiles()).toEqual([NAME('b')]));
    });

    it('таймер уборки не держит процесс хоста и взведён на шесть часов', () => {
      const real = globalThis.setInterval;
      const created: Array<{ timer: NodeJS.Timeout; ms: unknown }> = [];
      const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((handler: () => void, ms?: number) => {
        const timer = real(handler, ms);
        created.push({ timer, ms });
        return timer;
      }) as typeof setInterval);
      try {
        start({ imagesDir });
        // Таймеров два: уборка картинок (шесть часов) и обход простаивающих лент (раз в минуту); ни один не держит процесс.
        expect(created.map((entry) => entry.ms)).toEqual([FEED_IMAGE_SWEEP_MS, 60_000]);
        expect(created.every((entry) => !entry.timer.hasRef())).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });

    it('раз в шесть часов уборка повторяется; stop() снимает таймер', async () => {
      // Настоящий таймер: `vi.useFakeTimers()` ниже подменяет глобальный, а первой уборке надо дать закончиться по-настоящему.
      const realSetTimeout = globalThis.setTimeout;
      vi.useFakeTimers();
      await mkdir(imagesDir, { recursive: true });
      // Просроченный «сторож» убирается первой уборкой при создании службы: когда он исчез, список каталога этой уборки
      // уже прочитан, и файл `c`, появившийся позже, достанется только уборке по таймеру.
      aged(path.join(imagesDir, NAME('e')), FEED_IMAGE_TTL_MS + 60_000);
      start({ imagesDir });
      await vi.waitFor(() => expect(imageFiles()).toEqual([]));
      // Пока первая уборка не кончилась, вызов по таймеру получил бы её же обещание (одновременно идёт один проход).
      await new Promise<void>((resolve) => realSetTimeout(resolve, 50));
      aged(path.join(imagesDir, NAME('c')), FEED_IMAGE_TTL_MS + 60_000);

      vi.advanceTimersByTime(FEED_IMAGE_SWEEP_MS - 1);
      expect(imageFiles()).toEqual([NAME('c')]);
      vi.advanceTimersByTime(1);
      await vi.waitFor(() => expect(imageFiles()).toEqual([]));

      await service.stop();
      expect(vi.getTimerCount()).toBe(0);
      aged(path.join(imagesDir, NAME('d')), FEED_IMAGE_TTL_MS + 60_000);
      vi.advanceTimersByTime(FEED_IMAGE_SWEEP_MS * 2);
      expect(imageFiles()).toEqual([NAME('d')]);
    });
  });
});


it('attention peek reads settled reducer cards before the batched delta flush', async () => {
  vi.useFakeTimers();
  start();
  // Ленты нет в памяти — карточек нет; лента есть, но не посеяна и не живая — неизвестно.
  expect(service.peekAttention(REF)).toEqual([]);
  service.noteMode(REF, 'plan');
  expect(service.peekAttention(REF)).toBeUndefined();
  send(prompt('go'));
  send(pre('t1', 'Bash', { command: 'ls' }));
  send(permission('Bash', { command: 'ls' }));
  const snapshot = await service.snapshot(REF, undefined, 'attention');
  expect(service.peekAttention(REF)?.map((card) => card.cardId)).toEqual(['permission:t1']);
  service.decide(REF, 'permission:t1', { kind: 'permission', behavior: 'allow' });
  expect(service.peekAttention(REF)).toEqual([]);
  expect(snapshot.items.some((item) => item.kind === 'permission' && item.state === 'pending')).toBe(true);
});

describe('выгрузка лент (решение 5)', () => {
  const MINUTE = 60_000;

  /** Журнал без процесса: чтения считает счётчик; часы и обход — на фальшивых таймерах (файлы читаются обычным путём). */
  async function evictSetup(): Promise<{ reads: string[] }> {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const root = path.join(await tempRoot(), 'projects');
    await mkdir(path.join(root, '-proj'), { recursive: true });
    const file = path.join(root, '-proj', 'write.jsonl');
    await copyFile(path.join(FIXTURES, 'synthetic-write.jsonl'), file);
    fakes.setLogFile(file);
    fakes.setProcess(null);
    const reads: string[] = [];
    start({
      roots: () => [root],
      readRecords: async (own) => {
        reads.push(own);
        return (await readJsonlRecords(own)).records;
      },
    });
    return { reads };
  }

  it('закрытая сессия — лента уходит сразу, следующий снимок сеет заново', async () => {
    const { reads } = await evictSetup();
    const first = await service.snapshot(REF);
    expect(first.items.length).toBeGreaterThan(0);
    await service.snapshot(REF);
    expect(reads).toHaveLength(1);
    fakes.setSessions([{ ref: REF, lifecycle: 'closed' }]);
    expect(fakes.log.info).toHaveBeenCalledWith('лента выгружена', { op: 'feed.evicted', sessionId: REF.sessionId, reason: 'closed' });
    const again = await service.snapshot(REF);
    expect(reads).toHaveLength(2);
    expect(again.items).toEqual(first.items);
  });

  it('работа в архиве — лента уходит сразу', async () => {
    const { reads } = await evictSetup();
    await service.snapshot(REF);
    fakes.setSessions([{ ref: REF, archived: true }]);
    await service.snapshot(REF);
    expect(reads).toHaveLength(2);
  });

  it('без подписчиков 10 минут — уходит, 9 — нет', async () => {
    const stays = await evictSetup();
    await service.snapshot(REF);
    vi.advanceTimersByTime(9 * MINUTE);
    await service.snapshot(REF);
    expect(stays.reads).toHaveLength(1);
    await service.stop();

    fakes = fakeFeedDeps();
    const leaves = await evictSetup();
    await service.snapshot(REF);
    vi.advanceTimersByTime(FEED_IDLE_EVICT_MS);
    await service.snapshot(REF);
    expect(leaves.reads).toHaveLength(2);
  });

  it('не уходит при подписчике; после ухода последнего закрытая лента уходит сразу', async () => {
    const { reads } = await evictSetup();
    const client = fakeClient();
    service.subscribe(REF, client);
    await service.snapshot(REF);
    fakes.setSessions([{ ref: REF, lifecycle: 'closed' }]);
    vi.advanceTimersByTime(20 * MINUTE);
    await service.snapshot(REF);
    expect(reads).toHaveLength(1);
    service.unsubscribe(REF, client);
    await service.snapshot(REF);
    expect(reads).toHaveLength(2);
  });

  it('не уходит при удержанном хуке (карточка ждёт человека)', async () => {
    await evictSetup();
    send(prompt('go'));
    send(pre('t1', 'Bash', { command: 'ls' }));
    send(permission('Bash', { command: 'ls' }));
    fakes.setSessions([{ ref: REF, lifecycle: 'closed' }]);
    vi.advanceTimersByTime(20 * MINUTE);
    expect(service.peekAttention(REF)?.map((card) => card.cardId)).toEqual(['permission:t1']);
  });

  it('не уходит при живом процессе', async () => {
    const { reads } = await evictSetup();
    fakes.setProcess({ pid: 1 });
    await service.snapshot(REF);
    fakes.setSessions([{ ref: REF, lifecycle: 'closed' }]);
    vi.advanceTimersByTime(20 * MINUTE);
    await service.snapshot(REF);
    expect(reads).toHaveLength(1);
  });

  it('peekAttention без ленты — пустой список; после выгрузки тоже', async () => {
    await evictSetup();
    expect(service.peekAttention(REF)).toEqual([]);
    await service.snapshot(REF);
    fakes.setSessions([{ ref: REF, lifecycle: 'closed' }]);
    expect(service.peekAttention(REF)).toEqual([]);
  });

  it('обход не держит процесс и снимается в stop()', async () => {
    await evictSetup();
    const before = vi.getTimerCount();
    expect(before).toBeGreaterThan(0);
    await service.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('mail items: per-client gate (spec 2026-11-12 §3.5)', () => {
  const mailResponse = [{ type: 'text', text: JSON.stringify({ messages: [{ id: 'm-1', from: 's-9', fromLabel: null, at: '2030-01-05T10:00:00.000Z', text: 'hello', kind: 'note', room: null }] }) }];
  const deliver = (): void => {
    send(prompt('go'));
    send(pre('t1', 'mcp__parley__check_inbox', {}));
    send(post('t1', 'mcp__parley__check_inbox', {}, mailResponse));
  };
  const mailIn = (items: readonly FeedItem[]): FeedItem[] => items.filter((item) => item.kind === 'mail');

  it('snapshot: only a client with feed-mail gets mail, subscribed or not, and a caller without a client does not', async () => {
    start();
    deliver();
    const oldClient = fakeClient();
    const newClient = fakeClient(undefined, { features: [FEED_MAIL_FEATURE] });

    expect(mailIn((await service.snapshot(REF, undefined, undefined, newClient)).items).map((item) => item.id)).toEqual(['mail:m-1']);
    expect(mailIn((await service.snapshot(REF, undefined, undefined, oldClient)).items)).toEqual([]);
    expect(mailIn((await service.snapshot(REF)).items)).toEqual([]);
    service.subscribe(REF, oldClient);
    service.subscribe(REF, newClient);
    expect(mailIn((await service.snapshot(REF, undefined, undefined, oldClient)).items)).toEqual([]);
    expect(mailIn((await service.snapshot(REF, undefined, undefined, newClient)).items)).toHaveLength(1);
    // The ring itself is unchanged by the gate.
    expect(ofKind((await service.snapshot(REF, undefined, undefined, oldClient)).items, 'tool')).toHaveLength(1);
  });

  it('snapshots of an old and a new client carry the same revision', async () => {
    start();
    deliver();
    const oldSnap = await service.snapshot(REF, undefined, undefined, fakeClient());
    const newSnap = await service.snapshot(REF, undefined, undefined, fakeClient(undefined, { features: [FEED_MAIL_FEATURE] }));
    expect(oldSnap.revision).toBe(newSnap.revision);
    expect(newSnap.items.length).toBe(oldSnap.items.length + 1);
  });

  it('delta: an old and a new client on one feed get their own views with equal revisions', async () => {
    start();
    const oldClient = fakeClient();
    const newClient = fakeClient(undefined, { features: [FEED_MAIL_FEATURE] });
    service.subscribe(REF, oldClient);
    service.subscribe(REF, newClient);
    deliver();
    await service.snapshot(REF);

    const oldDeltas = feedChanged(oldClient);
    const newDeltas = feedChanged(newClient);
    expect(oldDeltas.length).toBeGreaterThan(0);
    expect(oldDeltas.map((delta) => delta.revision)).toEqual(newDeltas.map((delta) => delta.revision));
    expect(oldDeltas.flatMap((delta) => delta.upsert).some((item) => item.kind === 'mail')).toBe(false);
    expect(newDeltas.flatMap((delta) => delta.upsert).filter((item) => item.kind === 'mail').map((item) => item.id)).toEqual(['mail:m-1']);
    expect(oldDeltas.flatMap((delta) => delta.upsert).filter((item) => item.kind === 'tool')).toHaveLength(newDeltas.flatMap((delta) => delta.upsert).filter((item) => item.kind === 'tool').length);
  });

  it('delta: a mail item trimmed out of the ring leaves the old client\'s removed list', async () => {
    start({ maxItems: 2 });
    const oldClient = fakeClient();
    const newClient = fakeClient(undefined, { features: [FEED_MAIL_FEATURE] });
    service.subscribe(REF, oldClient);
    service.subscribe(REF, newClient);
    send(pre('t1', 'mcp__parley__check_inbox', {}));
    send(post('t1', 'mcp__parley__check_inbox', {}, mailResponse));
    await service.snapshot(REF);
    send(pre('t2', 'Bash', { command: 'ls' }));
    send(pre('t3', 'Bash', { command: 'pwd' }));
    await service.snapshot(REF);

    expect(feedChanged(newClient).flatMap((delta) => delta.removed)).toContain('mail:m-1');
    expect(feedChanged(oldClient).flatMap((delta) => delta.removed).filter((id) => id.startsWith('mail:'))).toEqual([]);
    expect(feedChanged(oldClient).map((delta) => delta.revision)).toEqual(feedChanged(newClient).map((delta) => delta.revision));
  });

  it('withoutMail: a mail-only delta stays as an empty delta with the same revision', () => {
    const mail = { id: 'mail:m-1', at: 't', kind: 'mail', via: 'pointer', toolUseId: null, letters: [] } as FeedItem;
    const data = { ref: REF, revision: 7, upsert: [mail], removed: ['mail:m-0'], mode: null };
    expect(withoutMail(data)).toEqual({ ref: REF, revision: 7, upsert: [], removed: [], mode: null });
  });
});

describe('inline mail: live item and reseed (spec 2026-11-12, M4)', () => {
  const POINTER = 'New messages (2) in r-90 "Demo room" and direct. Call check_inbox.';
  const mailRaw = (name: string) => readFileSync(path.join(FIXTURES, 'mail', name), 'utf8');
  const attachmentText = (): string => {
    const line = mailRaw('claude-inline.transcript.jsonl').split('\n').map((l) => (l.trim() === '' ? null : (JSON.parse(l) as { attachment?: { hookEvent?: string; content?: string[] } }))).find((r) => r?.attachment?.hookEvent === 'UserPromptSubmit');
    return line!.attachment!.content![0]!;
  };
  const JOURNAL_AT = '2030-01-05T10:00:00.040Z';
  const mailsOf = (items: readonly FeedItem[]) => items.filter((item) => item.kind === 'mail');
  const gate = () => fakeClient(undefined, { features: [FEED_MAIL_FEATURE] });

  async function transcript(withAttachment: boolean): Promise<{ root: string; file: string }> {
    const dir = await tempRoot();
    const root = path.join(dir, 'projects');
    const file = path.join(root, '-proj', 'sess.jsonl');
    await mkdir(path.dirname(file), { recursive: true });
    const lines = mailRaw('claude-inline.transcript.jsonl').split('\n').filter((l) => l.trim() !== '').filter((l) => withAttachment || !l.includes('"UserPromptSubmit"'));
    await writeFile(file, `${lines.join('\n')}\n`);
    return { root, file };
  }

  it('live: the pointer prompt, then mail:<first id>; a repeat of the notice leaves one item', async () => {
    start();
    send({ hook_event_name: 'UserPromptSubmit', session_id: SESSION, prompt: POINTER });
    service.delivered(REF, attachmentText(), JOURNAL_AT);
    service.delivered(REF, attachmentText(), JOURNAL_AT);
    service.delivered(REF, 'not a delivery', JOURNAL_AT);
    const items = (await service.snapshot(REF, undefined, undefined, gate())).items;
    expect(items.map((item) => item.kind)).toEqual(['prompt', 'mail']);
    expect(items[1]).toMatchObject({ id: 'mail:m-9001', via: 'pointer', toolUseId: null, at: JOURNAL_AT });
  });

  async function reseeded(withAttachment: boolean, journal: Array<{ at: string; text: string }>): Promise<FeedItem[]> {
    const { root, file } = await transcript(withAttachment);
    fakes.setSessions([{ ref: REF, provider: 'glm' }]);
    fakes.setLogFile(file);
    start({ roots: () => [root], readMailJournal: async () => journal });
    return (await service.snapshot(REF, undefined, undefined, gate())).items;
  }

  it('reseed with the attachment gives the live item, at included, in the same place', async () => {
    start();
    send({ hook_event_name: 'UserPromptSubmit', session_id: SESSION, prompt: POINTER });
    service.delivered(REF, attachmentText(), JOURNAL_AT);
    const live = mailsOf((await service.snapshot(REF, undefined, undefined, gate())).items)[0];
    await service.stop();
    fakes = fakeFeedDeps();

    const items = await reseeded(true, [{ at: JOURNAL_AT, text: attachmentText() }]);
    // The seed closes the open turn with a `turn` mark; the mail stays right after the pointer prompt.
    expect(items.map((item) => item.kind)).toEqual(['prompt', 'mail', 'turn']);
    expect(mailsOf(items)[0]).toEqual(live);
  });

  it('reseed without the attachment, journal line present: the same item after the pointer prompt', async () => {
    const items = await reseeded(false, [{ at: JOURNAL_AT, text: attachmentText() }]);
    expect(items.map((item) => item.kind)).toEqual(['prompt', 'mail', 'turn']);
    expect(mailsOf(items)[0]).toMatchObject({ id: 'mail:m-9001', at: JOURNAL_AT, via: 'pointer' });
  });

  it('reseed with the attachment and no journal line: the item is parsed from the attachment', async () => {
    const items = await reseeded(true, []);
    expect(items.map((item) => item.kind)).toEqual(['prompt', 'mail', 'turn']);
    expect(mailsOf(items)[0]).toMatchObject({ id: 'mail:m-9001', at: '2030-01-05T10:00:00.050Z' });
  });

  it('a subagent snapshot reads no journal', async () => {
    const { root, file } = await transcript(true);
    await mkdir(path.join(root, '-proj', 'sess', 'subagents'), { recursive: true });
    await copyFile(file, path.join(root, '-proj', 'sess', 'subagents', 'agent-abc.jsonl'));
    fakes.setSessions([{ ref: REF, provider: 'glm' }]);
    fakes.setLogFile(file);
    start({ roots: () => [root], readMailJournal: async () => [{ at: JOURNAL_AT, text: attachmentText() }] });
    const sub = await service.snapshot(REF, 'abc', undefined, gate());
    expect(mailsOf(sub.items)).toEqual([]);
  });
});

describe('вопрос терминала Codex становится карточкой (план слоя 2, задача 3)', () => {
  const screenOf = codexScreen;
  const QUESTION = 'Which color do you prefer?';
  // Часы — поддельные: поиск (100 мс), присмотр (1 с) и проверка после решения (1,5 с) идут по ним без реального ожидания.
  const advance = async (ms: number): Promise<void> => {
    await vi.advanceTimersByTimeAsync(ms);
  };
  const FIND_WINDOW = TERMINAL_PROMPT_FIND_MS + TERMINAL_PROMPT_FIND_STEP_MS;

  type Card = FeedPermissionCard | FeedQuestionCard;
  const cardsOf = async (): Promise<Card[]> =>
    (await service.snapshot(REF)).items.filter((item): item is Card => item.kind === 'permission' || item.kind === 'question');
  const pendingOf = async (): Promise<Card[]> => (await cardsOf()).filter((card) => card.state === 'pending');
  const blockedWith = (screen: string, need: 'approval' | 'question' | 'startup' = 'approval'): void => {
    fakes.setScreen(screenOf(screen));
    fakes.emitActivity(REF, 'blocked', need);
  };
  /** Таймеры службы без карточки и поиска: интервалы уборки; сверяем с ними, что поиск, присмотр и проверка сняты. */
  let baseTimers = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    fakes.setSessions([{ ref: REF, provider: 'codex' }]);
    start();
    baseTimers = vi.getTimerCount();
  });
  afterEach(async () => {
    await service.stop();
    vi.useRealTimers();
  });

  it('ожидание + экран одобрения команды: одна ждущая карточка permission с via terminal, decisions — window', async () => {
    blockedWith('command-approval-80x24');
    const [card] = (await pendingOf()) as FeedPermissionCard[];
    expect(card).toMatchObject({ kind: 'permission', toolName: 'Bash', toolInput: { command: 'touch created.txt' }, via: 'terminal' });
    expect((await service.snapshot(REF)).decisions).toBe('window');
  });

  const hookMenu = (selected = 1, count = '1 hook is new or changed.'): string[] =>
    screenOf('hooks-trust-80x24').map(line => line.replace('2 hooks are new or changed.', count)
      .replace(/^›/, ' ').replace(new RegExp('^  ' + selected + '[.]'), '› ' + selected + '.'));

  it('shows hook review before the first turn and submits the explicit Chat selection once', async () => {
    fakes.setScreen(hookMenu());
    fakes.emitActivity(REF, 'idle', 'startup');
    fakes.emitActivity(REF, 'blocked', 'startup');
    const pending = await pendingOf();
    expect(pending).toHaveLength(1);
    const card = pending[0] as FeedQuestionCard;
    const question = card.questions[0]!;
    expect(question.question).toContain('1 hook is new or changed.');
    expect(question.field).toMatchObject({ type: 'choice', required: true });
    expect(question.options.map(row => row.label)).toEqual(['Review hooks', 'Trust all and continue', "Continue without trusting (hooks won't run)"]);
    expect(fakes.writes).toEqual([]);
    const decision = { kind: 'question', answers: {}, values: { answer: 'Trust all and continue' } } as const;
    const response = service.decide(REF, card.id, decision);
    expect(await service.decide(REF, card.id, decision)).toMatchObject({ applied: false });
    expect(fakes.writes).toEqual(['\x1b[B']);
    fakes.setScreen(hookMenu(2));
    await advance(100);
    expect(await response).toEqual({ applied: true, state: 'answered' });
    expect(fakes.writes).toEqual(['\x1b[B', '\r']);
    expect((await cardsOf())[0]).toMatchObject({ answers: { [question.question]: 'Trust all and continue' } });
  });

  it('takes the native skip shortcut even when Trust all is highlighted', async () => {
    fakes.setScreen(hookMenu(2));
    fakes.emitActivity(REF, 'blocked', 'startup');
    const [card] = await pendingOf() as FeedQuestionCard[];
    const question = card!.questions[0]!;
    const answer = "Continue without trusting (hooks won't run)";
    const result = await service.decide(REF, card!.id, { kind: 'question', answers: { [question.question]: answer } });
    expect(result).toEqual({ applied: true, state: 'answered' });
    expect(fakes.writes).toEqual(['\x1b']);
  });

  it('discovers hook review following folder consent in the terminal under the same startup wait', async () => {
    blockedWith('trust-folder-80x24', 'startup');
    const [folder] = await pendingOf();
    fakes.setScreen(hookMenu());
    await advance(TERMINAL_PROMPT_WATCH_MS);
    const [hooks] = await pendingOf() as FeedQuestionCard[];
    expect(hooks?.questions[0]?.header).toBe('Hooks need review');
    expect(hooks?.id).not.toBe(folder?.id);
    expect(fakes.writes).toEqual([]);
  });

  it('discovers hook review after a long startup screen without a second activity event', async () => {
    blockedWith('idle-80x24', 'startup');
    await advance(FIND_WINDOW * 2);
    expect(await pendingOf()).toHaveLength(0);
    fakes.setScreen(hookMenu());
    await advance(TERMINAL_PROMPT_WATCH_MS);
    expect((await pendingOf())[0]).toMatchObject({ kind: 'question', toolName: 'codex_startup' });
  });

  it.each(['screen', 'process'])('does not confirm trust after a change of %s during selection', async change => {
    fakes.setScreen(hookMenu());
    fakes.emitActivity(REF, 'blocked', 'startup');
    const [card] = await pendingOf() as FeedQuestionCard[];
    expect(card).toBeDefined();
    expect(await service.decide(REF, card!.id, { kind: 'question', answers: {}, values: { answer: 'other' } })).toMatchObject({ applied: false });
    const response = service.decide(REF, card!.id, { kind: 'question', answers: {}, values: { answer: 'Trust all and continue' } });
    if (change === 'process') fakes.setProcess({ pid: 321 });
    fakes.setScreen(hookMenu(2, change === 'screen' ? '3 hooks are new or changed.' : undefined));
    await advance(2_000);
    expect(await response).toMatchObject({ applied: false });
    expect(fakes.writes).toEqual(['\x1b[B']);
  });

  it('первый сев журнала сохраняет уже показанную карточку и возможность ответить по её id', async () => {
    const client = fakeClient();
    service.subscribe(REF, client);
    blockedWith('command-approval-80x24');
    await advance(FEED_BATCH_MS);
    const [card] = await pendingOf();
    expect(card).toBeDefined();

    const file = path.join(await tempRoot(), 'codex.jsonl');
    await writeFile(file, `${JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'turn_context',
      payload: { model: 'gpt-6-astra' },
    })}\n`);
    fakes.setLogFile(file);
    const seeded = await service.snapshot(REF);
    expect(seeded.items).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'notice' }), card]));
    expect(seeded.decisions).toBe('window');
    expect(service.decide(REF, card!.cardId, { kind: 'permission', behavior: 'allow' })).toEqual({ applied: true, state: 'allowed' });
    expect(fakes.writes).toEqual(['1']);
    expect(await cardsOf()).toEqual([expect.objectContaining({ cardId: card!.cardId, state: 'allowed' })]);
  });

  it('повторные события активности и время не плодят карточек: одна на вопрос', async () => {
    fakes.setScreen(screenOf('command-approval-80x24'));
    for (let attempt = 0; attempt < 3; attempt += 1) fakes.emitActivity(REF, 'blocked', 'approval');
    await advance(FIND_WINDOW);
    fakes.emitActivity(REF, 'blocked', 'approval');
    await advance(TERMINAL_PROMPT_WATCH_MS * 3);
    expect(await cardsOf()).toHaveLength(1);
    expect(await pendingOf()).toHaveLength(1);
  });

  it('ждущая карточка хука уже есть — карточка по экрану не заводится', async () => {
    service.onHook(hookRequest({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } }));
    expect(await pendingOf()).toHaveLength(1);
    blockedWith('command-approval-80x24');
    await advance(FIND_WINDOW);
    const cards = await cardsOf();
    expect(cards).toHaveLength(1);
    expect('via' in cards[0]!).toBe(false);
  });

  it('карточка хука приходит, пока ждёт карточка по экрану: карточка экрана уступает, decisions остаётся window', async () => {
    blockedWith('command-approval-80x24');
    expect(await pendingOf()).toHaveLength(1);
    service.onHook(hookRequest({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } }));
    const cards = await cardsOf();
    expect(cards.filter((card) => card.state === 'pending').map((card) => 'via' in card)).toEqual([false]);
    expect(cards.filter((card) => card.state === 'elsewhere')).toHaveLength(1);
    expect((await service.snapshot(REF)).decisions).toBe('window');
  });

  it('экран не узнан за срок поиска — карточки нет, поиск снят: таймеров сверх уборки нет', async () => {
    blockedWith('idle-80x24');
    expect(vi.getTimerCount()).toBeGreaterThan(baseTimers);
    await advance(FIND_WINDOW);
    expect(vi.getTimerCount()).toBe(baseTimers);
    fakes.setScreen(screenOf('command-approval-80x24'));
    await advance(TERMINAL_PROMPT_WATCH_MS);
    expect(await cardsOf()).toHaveLength(0);
  });

  it.each([
    ['перестала быть blocked', (): void => fakes.emitActivity(REF, 'working')],
    ['ждёт входа', (): void => fakes.emitActivity(REF, 'blocked', 'sign-in')],
  ])('поиск идёт, вопрос ещё не узнан, сессия %s: поиск снят, экран с вопросом карточки не заводит', async (_name, stopWaiting) => {
    blockedWith('idle-80x24');
    expect(vi.getTimerCount()).toBeGreaterThan(baseTimers);
    stopWaiting();
    expect(vi.getTimerCount()).toBe(baseTimers);
    fakes.setScreen(screenOf('command-approval-80x24'));
    await advance(FIND_WINDOW);
    expect(await cardsOf()).toHaveLength(0);
    expect((await service.snapshot(REF)).decisions).toBeUndefined();
  });

  it('decide: allow → клавиша 1, карточка allowed, decisions возвращён, присмотр и поиск сняты', async () => {
    blockedWith('command-approval-80x24');
    const [card] = await pendingOf();
    expect(service.decide(REF, card!.cardId, { kind: 'permission', behavior: 'allow' })).toEqual({ applied: true, state: 'allowed' });
    expect(fakes.writes).toEqual(['1']);
    expect((await cardsOf())[0]).toMatchObject({ state: 'allowed' });
    expect((await service.snapshot(REF)).decisions).toBeUndefined();
    // Остался только таймер проверки после решения.
    expect(vi.getTimerCount()).toBe(baseTimers + 1);
  });

  it('decide: allow + always → клавиша 2; deny → клавиша 3', async () => {
    blockedWith('command-approval-80x24');
    const [first] = await pendingOf();
    service.decide(REF, first!.cardId, { kind: 'permission', behavior: 'allow', always: true });
    expect(fakes.writes).toEqual(['2']);
    fakes.writes.length = 0;
    // Codex показал одобрение правки; сессия всё ещё ждёт — после проверки поиск идёт заново.
    fakes.setScreen(screenOf('patch-approval-80x24'));
    await advance(TERMINAL_PROMPT_CONFIRM_MS);
    const [second] = await pendingOf();
    expect(second).toMatchObject({ toolName: 'apply_patch' });
    expect(service.decide(REF, second!.cardId, { kind: 'permission', behavior: 'deny' })).toEqual({ applied: true, state: 'denied' });
    expect(fakes.writes).toEqual(['3']);
  });

  it('вопрос с вариантами: ответ — подпись варианта → цифра варианта, карточка answered', async () => {
    blockedWith('question-options-80x24', 'question');
    const [card] = (await pendingOf()) as FeedQuestionCard[];
    expect(card!.questions[0]!.question).toBe(QUESTION);
    expect(service.decide(REF, card!.cardId, { kind: 'question', answers: { [QUESTION]: 'Blue' } })).toEqual({ applied: true, state: 'answered' });
    expect(fakes.writes).toEqual(['3']);
  });

  it('пустой ответ ни клавишей, ни своим текстом не выражается: applied false, записи нет, карточка ждёт', async () => {
    blockedWith('question-options-80x24', 'question');
    const [card] = await pendingOf();
    expect(service.decide(REF, card!.cardId, { kind: 'question', answers: { [QUESTION]: '  ' } })).toEqual({ applied: false, state: 'pending' });
    expect(fakes.writes).toEqual([]);
    expect(await pendingOf()).toHaveLength(1);
  });

  // Заменяет прежний случай задачи 3 («свой ответ → applied false»): с задачей 4 свой ответ печатает хост по шагам.
  it('свой ответ клавишей не выражается — его печатает хост по шагам (задача 4): карточка answered, первая клавиша — стрелка', async () => {
    blockedWith('question-options-80x24', 'question');
    const [card] = await pendingOf();
    expect(service.decide(REF, card!.cardId, { kind: 'question', answers: { [QUESTION]: 'purple' } })).toEqual({ applied: true, state: 'answered' });
    expect(fakes.writes).toEqual(['\u001b[B']);
    expect(await pendingOf()).toHaveLength(0);
  });

  it('экран сменился до решения: записи нет, карточка elsewhere, ответ applied false, decisions возвращён', async () => {
    blockedWith('command-approval-80x24');
    const [card] = await pendingOf();
    fakes.setScreen(screenOf('patch-approval-80x24'));
    expect(service.decide(REF, card!.cardId, { kind: 'permission', behavior: 'allow' })).toEqual({ applied: false, state: 'elsewhere' });
    expect(fakes.writes).toEqual([]);
    expect((await cardsOf())[0]).toMatchObject({ state: 'elsewhere' });
    expect((await service.snapshot(REF)).decisions).toBeUndefined();
    expect(vi.getTimerCount()).toBe(baseTimers);
  });

  it('перерисовка того же вопроса (метка › сместилась) решению не мешает', async () => {
    blockedWith('command-approval-80x24');
    const [card] = await pendingOf();
    fakes.setScreen(screenOf('command-approval-second-selected-80x24'));
    expect(service.decide(REF, card!.cardId, { kind: 'permission', behavior: 'allow' })).toMatchObject({ applied: true });
    expect(fakes.writes).toEqual(['1']);
  });

  it('вопрос исчез без решения — по присмотру карточка elsewhere, decisions возвращён, присмотр снят', async () => {
    blockedWith('command-approval-80x24');
    await pendingOf();
    expect(vi.getTimerCount()).toBe(baseTimers + 1);
    fakes.setScreen(screenOf('idle-80x24'));
    await advance(TERMINAL_PROMPT_WATCH_MS);
    expect((await cardsOf())[0]).toMatchObject({ state: 'elsewhere' });
    expect((await service.snapshot(REF)).decisions).toBeUndefined();
    expect(vi.getTimerCount()).toBe(baseTimers);
  });

  it('сессия перестала ждать — карточка elsewhere сразу, присмотр снят', async () => {
    blockedWith('command-approval-80x24');
    await pendingOf();
    fakes.emitActivity(REF, 'working');
    expect((await cardsOf())[0]).toMatchObject({ state: 'elsewhere' });
    expect(vi.getTimerCount()).toBe(baseTimers);
  });

  it('выход процесса — карточка stale, таймеров не осталось, новый экран карточки не заводит', async () => {
    blockedWith('command-approval-80x24');
    await pendingOf();
    fakes.emitExit(REF);
    expect((await cardsOf())[0]).toMatchObject({ state: 'stale' });
    expect(vi.getTimerCount()).toBe(baseTimers);
    fakes.setScreen(screenOf('patch-approval-80x24'));
    await advance(FIND_WINDOW + TERMINAL_PROMPT_WATCH_MS);
    expect(await cardsOf()).toHaveLength(1);
  });

  it('сессия Claude с тем же экраном и нужда startup — карточки нет', async () => {
    fakes.setSessions([{ ref: REF, provider: 'claude' }]);
    blockedWith('command-approval-80x24');
    await advance(FIND_WINDOW);
    expect(await cardsOf()).toHaveLength(0);
    fakes.setSessions([{ ref: REF, provider: 'codex' }]);
    blockedWith('command-approval-80x24', 'startup');
    await advance(FIND_WINDOW);
    expect(await cardsOf()).toHaveLength(0);
  });

  it('два экрана вопроса подряд — две карточки, по одной на экран', async () => {
    blockedWith('question-two-first-80x24', 'question');
    const [first] = await pendingOf();
    expect(first).toMatchObject({ kind: 'question' });
    expect(service.decide(REF, first!.cardId, { kind: 'question', answers: { [QUESTION]: 'Green' } })).toMatchObject({ applied: true });
    expect(fakes.writes).toEqual(['2']);
    // Codex показал второй вопрос; сессия всё ещё ждёт — после проверки поиск идёт заново.
    fakes.setScreen(screenOf('question-two-second-80x24'));
    await advance(TERMINAL_PROMPT_CONFIRM_MS);
    const [second] = (await pendingOf()) as FeedQuestionCard[];
    expect(second!.questions[0]!.question).toBe('Which size do you prefer?');
    expect(second!.cardId).not.toBe(first!.cardId);
    expect((await cardsOf()).filter((card) => card.kind === 'question')).toHaveLength(2);
  });

  it('клавиша не сработала (тот же вопрос на экране): запись в журнал без текста экрана и новая карточка', async () => {
    blockedWith('command-approval-80x24');
    const [card] = await pendingOf();
    service.decide(REF, card!.cardId, { kind: 'permission', behavior: 'allow' });
    await advance(TERMINAL_PROMPT_CONFIRM_MS);
    expect(fakes.log.info).toHaveBeenCalledWith('вопрос терминала не снят ответом', expect.objectContaining({ op: 'feed.terminalPrompt', outcome: 'not-applied' }));
    expect(await pendingOf()).toHaveLength(1);
    for (const call of [...fakes.log.info.mock.calls, ...fakes.log.warn.mock.calls]) expect(JSON.stringify(call)).not.toContain('touch created.txt');
  });

  it('подписчик видит возврат decisions: дельта с window, затем дельта с decisions null (поле есть и равно null)', async () => {
    const client = fakeClient();
    service.subscribe(REF, client);
    await service.snapshot(REF);
    blockedWith('command-approval-80x24');
    await advance(FEED_BATCH_MS);
    const opened = feedChanged(client).at(-1);
    expect(opened?.decisions).toBe('window');
    const [card] = await pendingOf();
    service.decide(REF, card!.cardId, { kind: 'permission', behavior: 'allow' });
    await advance(FEED_BATCH_MS);
    const closed = feedChanged(client).at(-1);
    expect(closed).toBeDefined();
    expect('decisions' in closed!).toBe(true);
    expect(closed?.decisions).toBeNull();
    // Ещё одна дельта без смены decisions его не повторяет.
    fakes.emitActivity(REF, 'working');
    service.noteMode(REF, 'plan');
    await advance(FEED_BATCH_MS);
    expect('decisions' in feedChanged(client).at(-1)!).toBe(false);
  });

  it('stop() снимает поиск, присмотр и проверку: таймеров службы не остаётся', async () => {
    blockedWith('command-approval-80x24');
    const [card] = await pendingOf();
    service.decide(REF, card!.cardId, { kind: 'permission', behavior: 'allow' });
    await service.stop();
    expect(vi.getTimerCount()).toBe(0);
    fakes.setScreen(screenOf('idle-80x24'));
    await advance(TERMINAL_PROMPT_CONFIRM_MS * 2);
    await expect(service.stop()).resolves.toBeUndefined();
  });
});

describe('свой ответ и отказ с текстом по вопросу терминала Codex (план слоя 2, задача 4)', () => {
  const screenOf = codexScreen;
  const QUESTION = 'Which color do you prefer?';
  const DOWN = '\u001b[B';
  const advance = async (ms: number): Promise<void> => {
    await vi.advanceTimersByTimeAsync(ms);
  };
  type Card = FeedPermissionCard | FeedQuestionCard;
  const cardsOf = async (): Promise<Card[]> =>
    (await service.snapshot(REF)).items.filter((item): item is Card => item.kind === 'permission' || item.kind === 'question');
  const pendingOf = async (): Promise<Card[]> => (await cardsOf()).filter((card) => card.state === 'pending');
  const sendMock = vi.fn<(params: { ref: SessionRef; text: string; submit: boolean }) => Promise<{ inserted: boolean; submitted: boolean; reason: null }>>(async () => ({ inserted: true, submitted: true, reason: null }));

  /** Экран вопроса с меткой › на варианте `at`: подписи прежние, сдвигается только метка. */
  const withSelected = (lines: readonly string[], at: number): string[] =>
    lines.map((line) => {
      const match = /^\s*›?\s*(\d)\. (.*)$/.exec(line);
      return match === null ? line : `  ${Number(match[1]) - 1 === at ? '› ' : '  '}${match[1]}. ${match[2]}`;
    });

  /** Codex отвечает на клавиши хоста: стрелки двигают метку, Tab открывает заметки, текст появляется, Enter снимает вопрос. */
  function liveQuestion(): void {
    let state: 'prompt' | 'notes' | 'typed' | 'answered' = 'prompt';
    let selected = 0;
    // Экраны одного прогона Codex: вопрос и поле заметок с теми же подписями вариантов.
    const base = screenOf('question-other-selected-80x24');
    const show = (): void =>
      fakes.setScreen(
        state === 'prompt'
          ? withSelected(base, selected)
          : state === 'notes'
            ? screenOf('question-notes-open-80x24')
            : state === 'typed'
              ? screenOf('question-notes-typed-80x24')
              : screenOf('question-answered-80x24'),
      );
    show();
    const pty = fakes.deps.pty as unknown as { write: (ref: SessionRef, data: string) => void };
    const original = pty.write;
    pty.write = (ref, data): void => {
      original(ref, data);
      if (state === 'prompt') {
        if (data === DOWN) selected += 1;
        else if (data === '\t' && selected === 3) state = 'notes';
      } else if (state === 'notes') {
        if (data !== '\r') state = 'typed';
      } else if (state === 'typed' && data === '\r') state = 'answered';
      show();
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    sendMock.mockClear();
    fakes.setSessions([{ ref: REF, provider: 'codex' }]);
    (fakes.deps as unknown as { send?: typeof sendMock }).send = sendMock;
    start();
  });
  afterEach(async () => {
    await service.stop();
    vi.useRealTimers();
  });

  it('свой ответ на вопрос: карточка answered сразу, в терминал уходит путь стрелки, Tab, текст, Enter', async () => {
    liveQuestion();
    fakes.emitActivity(REF, 'blocked', 'question');
    const [card] = await pendingOf();
    expect(service.decide(REF, card!.cardId, { kind: 'question', answers: { [QUESTION]: 'purple please' } })).toEqual({ applied: true, state: 'answered' });
    await advance(0);
    expect(fakes.writes).toEqual([DOWN, DOWN, DOWN, '\t', 'purple please', '\r']);
    expect((await cardsOf())[0]).toMatchObject({ state: 'answered' });
    // Пока печаталось, новой карточки по тому же вопросу не заводили.
    expect(await pendingOf()).toHaveLength(0);
    expect(fakes.log.info).not.toHaveBeenCalledWith('свой ответ на вопрос терминала не доведён', expect.anything());
  });

  it('шаг не показался: печать останавливается, запись в журнал с исходом и без текста ответа', async () => {
    fakes.setScreen(screenOf('question-options-80x24'));
    fakes.emitActivity(REF, 'blocked', 'question');
    const [card] = await pendingOf();
    expect(service.decide(REF, card!.cardId, { kind: 'question', answers: { [QUESTION]: 'purple please' } })).toMatchObject({ applied: true });
    await advance(2_000);
    expect(fakes.writes).toEqual([DOWN]);
    expect(fakes.log.info).toHaveBeenCalledWith('свой ответ на вопрос терминала не доведён', expect.objectContaining({ op: 'feed.terminalPrompt', outcome: 'own-answer-timeout' }));
    for (const call of [...fakes.log.info.mock.calls, ...fakes.log.warn.mock.calls]) expect(JSON.stringify(call)).not.toContain('purple');
  });

  it('экран сменился до решения — свой ответ не печатается, карточка elsewhere', async () => {
    fakes.setScreen(screenOf('question-options-80x24'));
    fakes.emitActivity(REF, 'blocked', 'question');
    const [card] = await pendingOf();
    fakes.setScreen(screenOf('command-approval-80x24'));
    expect(service.decide(REF, card!.cardId, { kind: 'question', answers: { [QUESTION]: 'purple please' } })).toEqual({ applied: false, state: 'elsewhere' });
    await advance(2_000);
    expect(fakes.writes).toEqual([]);
  });

  it('выход процесса посреди печати: ожидание снято, клавиш больше нет, таймеров нет, поиск не запускается', async () => {
    const baseline = vi.getTimerCount();
    fakes.setScreen(screenOf('question-options-80x24'));
    fakes.emitActivity(REF, 'blocked', 'question');
    const [card] = await pendingOf();
    expect(service.decide(REF, card!.cardId, { kind: 'question', answers: { [QUESTION]: 'purple please' } })).toMatchObject({ applied: true });
    expect(fakes.writes).toEqual([DOWN]);
    // Печать ждёт, пока метка сдвинется: идёт ожидание шага.
    expect(vi.getTimerCount()).toBeGreaterThan(baseline);
    fakes.emitExit(REF);
    await advance(0);
    // Тот же экран с вопросом после выхода: печать не продолжается, поиск не запускается.
    fakes.setScreen(screenOf('question-options-80x24'));
    await advance(10_000);
    expect(fakes.writes).toEqual([DOWN]);
    expect(await pendingOf()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(baseline);
    expect(fakes.log.info).not.toHaveBeenCalledWith('свой ответ на вопрос терминала не доведён', expect.anything());
  });

  it('stop() посреди печати: ожидание снято, таймеров службы не остаётся, клавиш больше нет', async () => {
    fakes.setScreen(screenOf('question-options-80x24'));
    fakes.emitActivity(REF, 'blocked', 'question');
    const [card] = await pendingOf();
    service.decide(REF, card!.cardId, { kind: 'question', answers: { [QUESTION]: 'purple please' } });
    expect(fakes.writes).toEqual([DOWN]);
    await service.stop();
    expect(vi.getTimerCount()).toBe(0);
    await advance(10_000);
    expect(fakes.writes).toEqual([DOWN]);
  });

  it('отказ с текстом: другая нужда при blocked (startup) не считается готовностью; текст уходит, когда blocked снят', async () => {
    fakes.setScreen(screenOf('command-approval-80x24'));
    fakes.emitActivity(REF, 'blocked', 'approval');
    const [card] = await pendingOf();
    service.decide(REF, card!.cardId, { kind: 'permission', behavior: 'deny', message: 'use another way' });
    fakes.emitActivity(REF, 'blocked', 'startup');
    await advance(TERMINAL_MESSAGE_POLL_MS * 3);
    expect(sendMock).not.toHaveBeenCalled();
    fakes.emitActivity(REF, 'idle');
    await advance(TERMINAL_MESSAGE_POLL_MS);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith({ ref: REF, text: 'use another way', submit: true });
  });

  it('отказ с текстом: клавиша 3, карточка denied; текст уходит сообщением человека, когда сессия перестала ждать', async () => {
    fakes.setScreen(screenOf('command-approval-80x24'));
    fakes.emitActivity(REF, 'blocked', 'approval');
    const [card] = await pendingOf();
    expect(service.decide(REF, card!.cardId, { kind: 'permission', behavior: 'deny', message: ' use another way ' })).toEqual({ applied: true, state: 'denied' });
    expect(fakes.writes).toEqual(['3']);
    await advance(TERMINAL_MESSAGE_POLL_MS * 3);
    expect(sendMock).not.toHaveBeenCalled();
    // Codex прервал ход и готов к вводу: заголовок Ready — сессия больше не ждёт.
    fakes.emitActivity(REF, 'working');
    await advance(TERMINAL_MESSAGE_POLL_MS);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith({ ref: REF, text: 'use another way', submit: true });
    expect(fakes.log.info).toHaveBeenCalledWith('отказ с текстом по вопросу терминала', expect.objectContaining({ outcome: 'denial-message-sent' }));
    for (const call of fakes.log.info.mock.calls) expect(JSON.stringify(call)).not.toContain('another way');
  });

  it('отказ с текстом, а сессия не перестала ждать за срок: текст не печатается, в журнале исход без текста', async () => {
    fakes.setScreen(screenOf('command-approval-80x24'));
    fakes.emitActivity(REF, 'blocked', 'approval');
    const [card] = await pendingOf();
    service.decide(REF, card!.cardId, { kind: 'permission', behavior: 'deny', message: 'use another way' });
    await advance(TERMINAL_MESSAGE_WAIT_MS + TERMINAL_MESSAGE_POLL_MS);
    expect(sendMock).not.toHaveBeenCalled();
    expect(fakes.log.info).toHaveBeenCalledWith('отказ с текстом по вопросу терминала', expect.objectContaining({ outcome: 'denial-message-timeout' }));
    for (const call of fakes.log.info.mock.calls) expect(JSON.stringify(call)).not.toContain('another way');
    // После срока сообщение не уходит и позже.
    fakes.emitActivity(REF, 'working');
    await advance(TERMINAL_MESSAGE_POLL_MS * 3);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('отказ без текста: только клавиша 3, сообщения нет', async () => {
    fakes.setScreen(screenOf('command-approval-80x24'));
    fakes.emitActivity(REF, 'blocked', 'approval');
    const [card] = await pendingOf();
    expect(service.decide(REF, card!.cardId, { kind: 'permission', behavior: 'deny' })).toEqual({ applied: true, state: 'denied' });
    fakes.emitActivity(REF, 'working');
    await advance(TERMINAL_MESSAGE_POLL_MS * 3);
    expect(fakes.writes).toEqual(['3']);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('у хоста нет отправителя: клавиша 3 уходит, текст нет, в журнале исход без текста', async () => {
    delete (fakes.deps as unknown as { send?: unknown }).send;
    fakes.setScreen(screenOf('command-approval-80x24'));
    fakes.emitActivity(REF, 'blocked', 'approval');
    const [card] = await pendingOf();
    service.decide(REF, card!.cardId, { kind: 'permission', behavior: 'deny', message: 'use another way' });
    expect(fakes.writes).toEqual(['3']);
    expect(fakes.log.info).toHaveBeenCalledWith('отказ с текстом по вопросу терминала', expect.objectContaining({ outcome: 'denial-message-unavailable' }));
  });

  it('выход процесса до отправки снимает ожидание текста', async () => {
    fakes.setScreen(screenOf('command-approval-80x24'));
    fakes.emitActivity(REF, 'blocked', 'approval');
    const [card] = await pendingOf();
    service.decide(REF, card!.cardId, { kind: 'permission', behavior: 'deny', message: 'use another way' });
    fakes.emitExit(REF);
    fakes.emitActivity(REF, 'working');
    await advance(TERMINAL_MESSAGE_POLL_MS * 3);
    expect(sendMock).not.toHaveBeenCalled();
  });
});

describe('Codex asynchronous question in the session feed', () => {
  const question = 'Which color?';
  const itemId = JSON.stringify(['request_user_input_async', 'call-color', 0]);
  const at = '2026-11-25T06:42:18.407Z';
  const request = JSON.stringify({ timestamp: at, type: 'response_item', payload: {
    type: 'function_call', call_id: 'call-color', name: 'request_user_input_async',
    arguments: JSON.stringify({ questions: [{ title: question, options: ['Blue', 'Green'] }] }),
  } }) + '\n';
  const reply = (answer: string) => JSON.stringify({ timestamp: at, type: 'response_item', payload: {
    type: 'message', role: 'user', content: [{ type: 'input_text', text: '<send_user_message_question_reply>\n' +
      JSON.stringify([{ question, questionItemId: itemId, answer }]) + '\n</send_user_message_question_reply>' }],
  } }) + '\n';
  const decision = { kind: 'question', answers: { [question]: 'Green' } } as const;

  async function open() {
    const dir = await tempRoot();
    const file = path.join(dir, 'rollout.jsonl');
    await writeFile(file, request);
    fakes.setSessions([{ ref: REF, provider: 'codex' }]);
    fakes.setLogFile(file);
    fakes.setProcess({ pid: 123 });
    start();
    const { items } = await service.snapshot(REF);
    expect(items).toContainEqual(expect.objectContaining({ id: itemId, kind: 'question', state: 'pending' }));
    return file;
  }

  it('routes a single answer through the native queue and confirms its exact transcript reply', async () => {
    const file = await open();
    fakes.setScreen(['• Queued follow-up inputs', '? 1 question · 13s', '⇧← to answer', '› Ask Codex to do anything']);
    const writes = vi.spyOn(fakes.deps.pty, 'write').mockImplementation((_ref, key) => {
      if (key === '\x1b[1;2D') fakes.setScreen(['• Queued follow-up inputs', '', question, '', '› 1. Blue', '2. Green', '3. Other', '', 'enter submit   ⌃] skip   ⇧→ main prompt']);
      if (key === '2') { fakes.setScreen(['› Ask Codex to do anything']); writeFileSync(file, reply('Green'), { flag: 'a' }); }
    });
    const submitted = service.decide(REF, itemId, decision);
    expect(await service.decide(REF, itemId, decision)).toMatchObject({ applied: false });
    expect(await submitted).toEqual({ applied: true, state: 'answered' });
    expect(writes.mock.calls.map(([, key]) => key)).toEqual(['\x1b[1;2D', '2']);
    expect((await service.snapshot(REF)).items.filter(item => item.kind === 'question')).toMatchObject([{ answers: decision.answers }]);
  });

  it('keeps a sent answer pending without writing it twice and settles it from a late reply', async () => {
    const file = await open();
    // Leave even the matching editor visible to prove deduplication is by card, not by screen repaint.
    fakes.setScreen(['• Queued follow-up inputs', '', question, '', '› 1. Blue', '2. Green', '3. Other', '', 'enter submit   ⌃] skip   ⇧→ main prompt']);
    const submitted = service.decide(REF, itemId, decision);
    await vi.waitFor(() => expect(fakes.writes).toEqual(['2']));
    expect((await service.snapshot(REF)).items).toContainEqual(expect.objectContaining({
      id: itemId, state: 'pending', codexAnswerPending: true,
    }));
    expect(await submitted).toEqual({ applied: false, state: 'pending', awaitingConfirmation: true });
    expect(await service.decide(REF, itemId, decision)).toEqual({ applied: false, state: 'pending', awaitingConfirmation: true });
    expect(fakes.writes).toEqual(['2']);

    await writeFile(file, reply('Green'), { flag: 'a' });
    fakes.emitLog();
    await vi.waitFor(async () => {
      const { items } = await service.snapshot(REF);
      const card = items.find(item => item.id === itemId);
      expect(card).toMatchObject({ state: 'answered', answers: decision.answers });
      expect(card).not.toHaveProperty('codexAnswerPending');
    });
  });

  it('expires replayed follow-ups when their process is gone, even without a turn-start record', async () => {
    const file = path.join(await tempRoot(), 'rollout.jsonl');
    await writeFile(file, request);
    fakes.setSessions([{ ref: REF, provider: 'codex' }]);
    fakes.setLogFile(file);
    fakes.setProcess(null);
    start();
    expect((await service.snapshot(REF)).items).toContainEqual(expect.objectContaining({ id: itemId, state: 'stale' }));
  });

  it('never sends to a main composer after a question closed in Terminal', async () => {
    const file = await open();
    writeFileSync(file, reply('Blue'), { flag: 'a' });
    fakes.setScreen(['› Ask Codex to do anything']);
    expect(await service.decide(REF, itemId, decision)).toEqual({ applied: false, state: 'answered' });
    expect(fakes.writes).toEqual([]);
  });
});
