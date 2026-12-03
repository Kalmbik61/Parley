import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { addSession, createWork, readMap, startSession, updateMap, workVersion, type WorkSession } from '@parley/core';
import type { EventData, SessionRef } from '@parley/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeClient, fakeFeedDeps, hookRequest } from '../../test/feed-fakes.js';
import type { HostContext } from '../context.js';
import * as codexSource from '../feed/codex-source.js';
import { createFeedService } from '../feed/feed-service.js';
import { createPtyManager, type PtyManager } from '../pty/pty-manager.js';
import type { ExitInfo, PtyProcess } from '../pty/pty-process.js';
import { linkCodexConversation, writableLsofFiles } from './codex-conversation.js';
import { createLogIndex, type LogIndex } from './log-index.js';

const OLD = '019ce3d5-584a-7be2-922e-b8185a8d7c19';
const NEW = '019ce3d5-9999-7be2-922e-b8185a8d7c00';
const COLLISION = '019ce3d5-9999-7be2-922e-b8185a8d7c01';
const OTHER = '019ce3d5-aaaa-7be2-922e-b8185a8d0003';
const PID = 42;
const PROCESS_START = '2026-12-02T16:00:00.000Z';
const REVISION = '12345678-1234-1234-1234-123456789abc';
const settle = () => new Promise<void>(done => setImmediate(done));

const host: HostContext = {
  version: '0.0.0', startedAt: PROCESS_START,
  paths: { dir: '', socket: '', token: '', pid: '', log: '' },
  log: { info() {}, warn() {}, error() {} },
  clients: () => [], liveSessions: () => 0, broadcast() {}, onShutdown() {}, shutdown: async () => {}, busy() {},
};

describe('native Codex ownership', () => {
  let home: string;
  let projectPath: string;
  let ref: SessionRef;
  let codexHome: string;
  let pty: PtyManager;
  let index: LogIndex;
  let foreground: ReturnType<typeof linkCodexConversation>;
  let emit: (chunk: string) => void;
  let files: string[];
  let readFiles: ReturnType<typeof vi.fn<(pid: number) => Promise<string[]>>>;
  let processStart: ReturnType<typeof vi.fn<(pid: number) => Promise<string>>>;
  let reindexOpenRollout: ReturnType<typeof vi.fn<LogIndex['reindexOpenCodexRollout']>>;

  const rollout = (id: string) => path.join(codexHome, 'sessions', `rollout-2026-12-02T19-14-11-${id}.jsonl`);
  const lock = (id: string) => path.join(codexHome, 'thread-writer-locks', `${id}.lock`);
  async function writeLog(id: string, extra: Record<string, unknown> = {}) {
    await writeFile(rollout(id), JSON.stringify({ type: 'session_meta', payload: { id, source: 'cli', thread_source: 'user', ...extra } }) + '\n');
  }
  async function addLog(id: string, extra: Record<string, unknown> = {}) {
    await writeLog(id, extra);
    await index.reindex(rollout(id));
  }
  async function writePrompt(id: string, body: string) {
    const records = [
      { type: 'task_started', turn_id: 'turn' },
      { type: 'item_completed', turn_id: 'turn', thread_id: id,
        item: { type: 'UserMessage', id: 'prompt', content: [{ type: 'text', text: body }] } },
    ];
    await appendFile(rollout(id), records.map((payload, ordinal) => JSON.stringify({
      type: 'event_msg', timestamp: PROCESS_START, ordinal, payload,
    })).join('\n') + '\n');
  }
  async function addPrompt(id: string, body: string) {
    await writePrompt(id, body);
    await index.reindex(rollout(id));
  }
  function chat(current: () => WorkSession) {
    const fakes = fakeFeedDeps([{ ref, provider: 'codex', providerSessionId: OLD }]);
    const feed = createFeedService({
      ...fakes.deps,
      pty,
      codexForeground: foreground,
      activity: { ...fakes.deps.activity, onLogChange: index.onChange, logFile: () => index.index(current())?.file ?? null },
    });
    return { feed, fakes };
  }

  function start(ref: SessionRef, pid = PID) {
    let output!: (chunk: string) => void;
    let exit!: (exit: ExitInfo) => void;
    const process: PtyProcess = {
      pid, onData(listener) { output = listener; return () => {}; },
      onExit(listener) { exit = listener; return () => {}; },
      write() {}, resize() {}, kill() { exit({ exitCode: 0, signal: null }); },
    };
    pty.start(ref, { command: 'codex', args: [], cwd: projectPath, env: { CODEX_HOME: codexHome }, provider: 'codex', process });
    return output;
  }

  beforeEach(async () => {
    home = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-codex-home-')));
    vi.stubEnv('PARLEY_HOME', home);
    projectPath = await mkdtemp(path.join(tmpdir(), 'parley-codex-project-'));
    const workId = (await createWork(projectPath, { title: 'Native Codex', goal: '' })).work.id;
    ref = { projectPath, workId, sessionId: 's-01' };
    await updateMap(projectPath, workId, map => { addSession(map, { provider: 'codex', label: 'Codex', task: '' }); });
    await startSession(projectPath, workId, ref.sessionId, OLD, { pid: PID, startedAtProcess: PROCESS_START, launchedBy: 'host' }, REVISION);
    codexHome = path.join(home, 'codex');
    await mkdir(path.dirname(rollout(OLD)), { recursive: true });
    index = createLogIndex({ claudeRoot: path.join(home, 'claude'), codexRoot: path.dirname(rollout(OLD)) });
    await addLog(OLD);
    pty = createPtyManager(host);
    readFiles = vi.fn(async () => files);
    processStart = vi.fn(async () => PROCESS_START);
    reindexOpenRollout = vi.fn(index.reindexOpenCodexRollout);
    files = [rollout(OLD)];
    foreground = linkCodexConversation({
      pty,
      activity: { onLogChange: index.onChange, openCodexRoot: index.openCodexRoot,
        codexThreadKind: index.codexThreadKind, reindexOpenCodexRollout: reindexOpenRollout },
      readFiles,
      processStart,
    });
    emit = start(ref);
  });

  afterEach(async () => {
    foreground?.stop();
    index?.stop();
    if (pty !== undefined) await Promise.all(pty.list().map(handle => pty.stop(handle.ref)));
    await Promise.all([home, projectPath].map(dir => rm(dir, { recursive: true, force: true })));
    vi.unstubAllEnvs();
  });

  const session = async () => (await readMap(projectPath, ref.workId)).sessions[0]!;
  const bound = async () => (await session()).providerSessionId;
  const title = (id: string, status = 'Ready') => `\x1b]0;${status} | ${id.slice(0, 29)}...\x07`;
  const version = () => workVersion(projectPath, ref.workId);

  it('switches to the PTY foreground when both writable roots remain open, once for repeated spinner frames', async () => {
    await addLog(NEW);
    files = [rollout(OLD), rollout(NEW)];
    const before = version();
    const signal = title(NEW, '⠋ Thinking');
    emit(signal.slice(0, 13));
    emit(signal.slice(13));
    emit(title(NEW, '⠙ Working'));
    await vi.waitFor(async () => expect(await bound()).toBe(NEW));
    expect(readFiles).toHaveBeenCalledOnce();
    expect(readFiles).toHaveBeenCalledWith(PID);
    expect(version()).not.toBe(before);
    const after = version();
    emit(title(NEW));
    await settle();
    expect(readFiles).toHaveBeenCalledTimes(1);
    expect(version()).toBe(after);
  });

  it('accepts an indexed root from the legacy full UUID title', async () => {
    await addLog(NEW);
    files = [rollout(OLD), rollout(NEW)];
    emit(`\x1b]0;Ready | ${NEW}\x07`);
    await vi.waitFor(async () => expect(await bound()).toBe(NEW));
    expect(readFiles).toHaveBeenCalledOnce();
  });

  it.each(['Starting title', 'Chat submit'])(
    'clears on the empty lock and seeds the native prompt if the watcher misses creation (%s)', async wakeup => {
    await addPrompt(OLD, 'old prompt');
    let current = await session();
    const { feed, fakes } = chat(() => current);
    try {
      const client = fakeClient();
      feed.subscribe(ref, client);
      const before = await feed.snapshot(ref);
      const oldPrompt = before.items.find(item => item.kind === 'prompt');
      expect(oldPrompt).toMatchObject({ text: 'old prompt' });

      const beforeVersion = version();
      files = [rollout(OLD), lock(OLD), lock(NEW), lock(NEW)];
      emit(title(NEW));
      await vi.waitFor(() => expect(foreground.provisional(ref)).toBe(NEW));
      expect(await bound()).toBe(OLD);
      expect(version()).toBe(beforeVersion);
      expect(index.codexThreadKind(NEW)).toBe('unknown');
      const deltas = client.sent.flatMap(message => 'event' in message && message.event === 'feed.changed'
        ? [message.data as EventData<'feed.changed'>] : []);
      expect(deltas.at(-1)).toMatchObject({
        conversation: { provider: 'codex', providerSessionId: NEW },
        removed: [oldPrompt!.id], upsert: [],
      });
      expect(await feed.snapshot(ref)).toMatchObject({ conversation: { providerSessionId: NEW }, items: [] });

      // A long idle wait does not require background retries. A native Starting edge wakes only this PTY.
      start({ ...ref, sessionId: 's-02' }, PID + 1);
      expect(readFiles).toHaveBeenCalledTimes(1);
      let releaseProbe!: (value: string[]) => void;
      const probeBeforeMaterialization = [...files];
      readFiles.mockReturnValueOnce(new Promise(done => { releaseProbe = done; }));
      if (wakeup === 'Starting title') emit(title(NEW, '⠋ Starting'));
      else {
        pty.setHostDraft(ref, true);
        pty.setHostDraft(ref, false);
      }
      await vi.waitFor(() => expect(readFiles).toHaveBeenCalledTimes(2));
      if (wakeup === 'Starting title') emit(title(NEW, '⠙ Starting'));
      // The first working probe can still precede materialization. Supply the file without notifying the index.
      await writeLog(NEW);
      await writePrompt(NEW, 'new prompt');
      files.push(rollout(NEW));
      releaseProbe(probeBeforeMaterialization);
      await vi.waitFor(async () => expect(await bound()).toBe(NEW));
      // Even when the index beats the works snapshot, the visible empty thread cannot seed from OLD.
      expect(await feed.snapshot(ref)).toMatchObject({ conversation: { providerSessionId: NEW }, items: [] });
      current = await session();
      expect(current.codexThreadBinding?.threadId).toBe(NEW);
      expect(index.index(current)?.file).toBe(rollout(NEW));
      fakes.setSessions([{ ref, provider: 'codex', providerSessionId: NEW }]);
      await vi.waitFor(async () => {
        const seeded = await feed.snapshot(ref);
        expect(seeded.items.flatMap(item => item.kind === 'prompt' ? [item.text] : [])).toEqual(['new prompt']);
      }, { timeout: 3500 });
      expect(readFiles).toHaveBeenCalledTimes(3);
      expect(readFiles.mock.calls.every(([pid]) => pid === PID)).toBe(true);
      expect(reindexOpenRollout).toHaveBeenCalledOnce();
      expect(reindexOpenRollout).toHaveBeenCalledWith(rollout(NEW));
    } finally {
      await feed.stop();
    }
  });

  it('does not publish an older delayed read or hold an old permission while the new view is provisional', async () => {
    await addPrompt(OLD, 'old prompt');
    const current = await session();
    const { feed } = chat(() => current);
    let entered!: () => void;
    let release!: () => void;
    const reading = new Promise<void>(done => { entered = done; });
    const gate = new Promise<void>(done => { release = done; });
    const original = codexSource.createRolloutTail;
    const tail = vi.spyOn(codexSource, 'createRolloutTail').mockImplementation(file => {
      const created = original(file);
      return { ...created, read: async () => {
        entered();
        await gate;
        return created.read();
      } };
    });
    try {
      const delayed = feed.snapshot(ref);
      await reading;
      files = [rollout(OLD), lock(NEW)];
      emit(title(NEW));
      await vi.waitFor(() => expect(foreground.provisional(ref)).toBe(NEW));
      const request = hookRequest({
        hook_event_name: 'PermissionRequest', session_id: OLD, tool_name: 'Bash', tool_input: { command: 'true' },
      }, ref);
      feed.onHook(request);
      expect(request.responses).toEqual([{}]);
      const empty = { conversation: { providerSessionId: NEW }, items: [] };
      expect(await feed.snapshot(ref)).toMatchObject(empty);
      release();
      expect(await delayed).toMatchObject(empty);
    } finally {
      release();
      tail.mockRestore();
      await feed.stop();
    }
  });

  it('ignores unrelated log events, foreign paths and titles outside the observed grammar', async () => {
    const neighbor = { ...ref, sessionId: 's-02' };
    start(neighbor, PID + 1);
    const before = version();
    await addLog(NEW);
    await settle();
    expect(readFiles).not.toHaveBeenCalled();
    files = [rollout(OLD), path.join(home, 'elsewhere', 'thread-writer-locks', `${NEW}.lock`)];
    emit(title(NEW, 'tool says Ready'));
    emit(title(NEW).replace('...', '…'));
    emit(title(NEW).replace('0;', '9;'));
    await settle();
    expect(readFiles).not.toHaveBeenCalled();
    emit(title(NEW));
    await vi.waitFor(() => expect(readFiles).toHaveBeenCalledOnce());
    expect(readFiles).toHaveBeenCalledWith(PID);
    expect(await bound()).toBe(OLD);
    expect(version()).toBe(before);
  });

  it('does not claim either candidate when two process-owned UUIDs share a prefix', async () => {
    files = [rollout(OLD), lock(NEW), lock(COLLISION)];
    emit(title(NEW));
    await vi.waitFor(() => expect(readFiles).toHaveBeenCalledOnce());
    expect(await bound()).toBe(OLD);
  });

  it.each([{ thread_source: 'guardian_review' }, { parent_thread_id: OLD }])(
    'does not claim a known non-root even when the process holds its writer-lock (%j)', async (meta) => {
      await addLog(NEW, meta);
      files = [rollout(OLD), lock(NEW)];
      emit(title(NEW));
      await vi.waitFor(() => expect(readFiles).toHaveBeenCalledOnce());
      expect(await bound()).toBe(OLD);
    },
  );

  it.each([{ thread_source: 'guardian_review' }, { parent_thread_id: OLD }])(
    'never saves an unknown lock when its first rollout identifies a non-root (%j)', async (meta) => {
      const before = version();
      await addPrompt(OLD, 'old prompt');
      const current = await session();
      const { feed, fakes } = chat(() => current);
      fakes.setChildLogFile('old-child', rollout(OLD));
      try {
        files = [rollout(OLD), lock(NEW)];
        emit(title(NEW));
        await vi.waitFor(() => expect(foreground.provisional(ref)).toBe(NEW));
        expect(await bound()).toBe(OLD);
        expect(await feed.snapshot(ref)).toMatchObject({ conversation: { providerSessionId: NEW }, items: [] });
        await expect(feed.snapshot(ref, 'old-child')).rejects.toMatchObject({ code: 'not_found' });

        files.push(rollout(NEW));
        await addLog(NEW, meta);
        await addPrompt(NEW, 'child prompt');
        await vi.waitFor(() => expect(foreground.provisional(ref)).toBeNull());
        expect(readFiles).toHaveBeenCalledTimes(2);
        expect(await bound()).toBe(OLD);
        expect(version()).toBe(before);
        expect(await feed.snapshot(ref)).toMatchObject({
          conversation: { providerSessionId: OLD },
          items: [{ kind: 'prompt', text: 'old prompt' }],
        });
      } finally {
        await feed.stop();
      }
    },
  );

  it('retries a verified foreground after startSession publishes the launch tuple', async () => {
    await startSession(projectPath, ref.workId, ref.sessionId, OLD,
      { pid: PID + 1, startedAtProcess: 'previous-process', launchedBy: 'host' }, REVISION);
    await addLog(NEW);
    files = [rollout(NEW)];
    emit(title(NEW));
    await vi.waitFor(() => expect(processStart).toHaveBeenCalledTimes(2));
    expect(await bound()).toBe(OLD);
    await startSession(projectPath, ref.workId, ref.sessionId, OLD,
      { pid: PID, startedAtProcess: PROCESS_START, launchedBy: 'host' }, '22345678-1234-1234-1234-123456789abc');
    await vi.waitFor(async () => expect(await bound()).toBe(NEW));
    expect(readFiles).toHaveBeenCalledTimes(2);
  });

  it('retries a pending foreground only when its own rollout becomes indexed', async () => {
    files = [rollout(OLD), rollout(NEW), lock(NEW)];
    emit(title(NEW));
    await vi.waitFor(() => expect(readFiles).toHaveBeenCalledOnce());
    expect(await bound()).toBe(OLD);
    await addLog(OTHER);
    await settle();
    expect(readFiles).toHaveBeenCalledOnce();
    await addLog(NEW);
    await vi.waitFor(async () => expect(await bound()).toBe(NEW));
    expect(readFiles).toHaveBeenCalledTimes(2);
  });

  it('does not accept a recycled PID', async () => {
    processStart.mockResolvedValue('2026-12-02T16:01:00.000Z');
    files = [lock(NEW)];
    emit(title(NEW));
    await vi.waitFor(() => expect(readFiles).toHaveBeenCalledOnce());
    expect(await bound()).toBe(OLD);
  });

  it('discards descriptor evidence if the process changed during inspection', async () => {
    processStart.mockResolvedValueOnce(PROCESS_START).mockResolvedValue('2026-12-02T16:01:00.000Z');
    files = [lock(NEW)];
    emit(title(NEW));
    await vi.waitFor(() => expect(processStart).toHaveBeenCalledTimes(2));
    expect(await bound()).toBe(OLD);
  });

  it('discards a late probe from the previous foreground even before its successor has proof', async () => {
    let release!: (value: string[]) => void;
    readFiles.mockReturnValueOnce(new Promise(done => { release = done; }));
    emit(title(NEW));
    await vi.waitFor(() => expect(readFiles).toHaveBeenCalledOnce());
    files = [];
    emit(title(OTHER));
    release([lock(NEW)]);
    await vi.waitFor(() => expect(readFiles).toHaveBeenCalledTimes(2));
    expect(await bound()).toBe(OLD);
  });

  it('discards data and a late probe from a replaced PTY', async () => {
    let release!: (value: string[]) => void;
    readFiles.mockReturnValueOnce(new Promise(done => { release = done; }));
    emit(title(NEW));
    await vi.waitFor(() => expect(readFiles).toHaveBeenCalledOnce());
    const obsolete = emit;
    emit = start(ref);
    release([lock(NEW)]);
    obsolete(title(OTHER));
    await settle();
    expect(await bound()).toBe(OLD);
    expect(readFiles).toHaveBeenCalledTimes(1);
  });
});

it('extracts only writable regular descriptors belonging to the requested lsof PID', () => {
  const fields = ['p42', '\nf28', 'au', 'tREG', 'n/root\nrollout.jsonl', '\nf29', 'ar', 'tREG',
    'n/read-only.jsonl', '\nf30', 'aw', 'tFIFO', 'n/not-regular.jsonl', '\nf31', 'aw', 'tREG',
    'n/another.jsonl', '\np43', '\nf31', 'aw', 'tREG', 'n/other-process.jsonl', ''];
  expect(writableLsofFiles(fields.join('\0'), 42)).toEqual(['/root\nrollout.jsonl', '/another.jsonl']);
});
