import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { kimiArchiveDirectory, workPaths, type AgentBinding, type WorkSession } from '@parley/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeFeedDeps, hookRequest, REF } from '../../test/feed-fakes.js';
import { createFeedService, type FeedService, type FeedServiceDeps } from './feed-service.js';

const OLD = 'a3c01797-5ee3-4a2f-8a78-996ae6e1a841';
const NEW = 'ef05ea9a-f89b-4b14-8a1b-151990763d34';
const OTHER = 'ece75f21-d996-42d8-9e9f-dccdf0979e32';
const START = '2026-01-01T00:00:00.000Z';
const END = '2026-01-01T01:00:00.000Z';
const LATER = '2026-01-01T02:00:00.000Z';

const previous = (provider: string, providerSessionId: string | null, endedAt = END): AgentBinding => ({
  provider, providerSessionId, endedAt, startedAt: START, model: 'actual-model', effort: null,
  reason: 'manual', requestedBy: 'human', carried: 'handover',
});

function claudeMessage(sessionId: string, n: number, role: 'user' | 'assistant', text: string, timestamp = START) {
  return {
    sessionId, type: role, timestamp, uuid: String(n),
    message: { id: String(n), role, content: [{ type: 'text', text }] },
  };
}

const visibleText = (items: Awaited<ReturnType<FeedService['historyPage']>>['items']) =>
  items.flatMap(item => item.kind === 'prompt' || item.kind === 'text' ? [item.text] : []);

describe('previous conversation reading', () => {
  let root: string;
  let ref: typeof REF;
  let session: WorkSession;
  let feed: FeedService;
  let fakes: ReturnType<typeof fakeFeedDeps>;
  const active = (extra: Partial<WorkSession> = {}) => ({
    id: REF.sessionId, provider: 'claude', providerSessionId: NEW, ...extra,
  }) as WorkSession;
  const historyLog = vi.fn<NonNullable<FeedServiceDeps['activity']['historyLog']>>();

  function start(provisional?: { thread: string | null; emit?: () => void }) {
    fakes = fakeFeedDeps([{ ref, provider: session.provider, providerSessionId: session.providerSessionId ?? undefined }]);
    const entry = fakes.deps.works.entry;
    fakes.deps.works.entry = (projectPath, workId) => {
      const found = entry(projectPath, workId);
      return found === undefined ? undefined : {
        ...found,
        map: { ...found.map, sessions: [session, active({ id: 's-02' })] },
      };
    };
    fakes.deps.activity.historyLog = historyLog;
    if (provisional !== undefined) {
      fakes.deps.codexForeground = {
        provisional: () => provisional.thread,
        onProvisionalChange: listener => {
          provisional.emit = () => listener(ref, provisional.thread);
          return () => {};
        },
      };
    }
    feed = createFeedService(fakes.deps, { codexHooks: async () => false, now: () => Date.parse(END), roots: () => [root] });
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'parley-feed-history-'));
    ref = { ...REF, projectPath: root };
    await mkdir(workPaths(ref.projectPath, ref.workId).dir, { recursive: true });
    session = active();
    historyLog.mockReset().mockResolvedValue(null);
  });
  afterEach(async () => {
    await feed?.stop();
    await rm(root, { recursive: true, force: true });
  });

  it('lists only the requested session’s bindings, oldest first, and refuses a foreign segment before opening a source', async () => {
    session = active({ previousAgents: [previous('claude', OLD), previous('codex', OTHER, LATER)] });
    start();
    const { segments } = await feed.history(ref);
    expect(segments).toMatchObject([
      { provider: 'claude', endedAt: END, model: 'actual-model' },
      { provider: 'codex', endedAt: LATER, model: 'actual-model' },
    ]);
    expect(Object.keys(segments[0]!).sort()).toEqual(['endedAt', 'id', 'model', 'provider']);
    const foreign = { ...ref, sessionId: 's-02' };
    expect(await feed.history(foreign)).toEqual({ segments: [] });
    await expect(feed.historyPage(foreign, segments[0]!.id)).rejects.toMatchObject({ code: 'not_found' });
    expect(historyLog).not.toHaveBeenCalled();
  });

  it('does not show the compaction summary of a previous conversation as a prompt', async () => {
    const file = path.join(root, OLD + '.jsonl');
    const summary = { ...claudeMessage(OLD, 2, 'user', 'Summary of the earlier conversation'),
      isCompactSummary: true, isVisibleInTranscriptOnly: true };
    const rows = [claudeMessage(OLD, 1, 'user', 'asked'), summary, claudeMessage(OLD, 3, 'assistant', 'answered')];
    await writeFile(file, rows.map(item => JSON.stringify(item)).join('\n') + '\n');
    historyLog.mockResolvedValue({ file, root });
    session = active({ previousAgents: [previous('claude', OLD)] });
    start();
    const { segments: [segment] } = await feed.history(ref);
    expect(visibleText((await feed.historyPage(ref, segment!.id)).items)).toEqual(['asked', 'answered']);
  });

  it('pages a long native transcript in chronological order and excludes foreign, live and post-boundary records', async () => {
    const file = path.join(root, OLD + '.jsonl');
    const rows = Array.from({ length: 121 }, (_, index) => {
      const n = index * 2;
      return [claudeMessage(OLD, n, 'user', 'prompt ' + index), claudeMessage(OLD, n + 1, 'assistant', 'answer ' + index)];
    }).flat();
    rows.push(claudeMessage(OTHER, 2000, 'user', 'foreign'), claudeMessage(OLD, 2001, 'user', 'later', LATER));
    await writeFile(file, rows.map(item => JSON.stringify(item)).join('\n') + '\n');
    historyLog.mockResolvedValue({ file, root });
    session = active({ previousAgents: [previous('claude', OLD), previous('claude', OTHER, LATER)] });
    start();
    const { segments: [segment, alternate] } = await feed.history(ref);
    const last = await feed.historyPage(ref, segment!.id);
    expect(last.before).toBeTypeOf('string');
    expect(visibleText(last.items).at(-1)).toBe('answer 120');
    await expect(feed.historyPage(ref, alternate!.id, last.before!)).rejects.toMatchObject({ code: 'bad_request' });
    let page = last;
    const text: string[] = [];
    while (true) {
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(2 * 1024 * 1024);
      text.unshift(...visibleText(page.items));
      if (page.before === null) break;
      page = await feed.historyPage(ref, segment!.id, page.before);
    }
    expect(text).toEqual(rows.slice(0, -2).map(row => row.message.content[0]!.text));
    expect((await feed.snapshot(ref)).items).toEqual([]);
  });

  it('lists immediately and waits for the first index only on a native page miss', async () => {
    const file = path.join(root, OLD + '.jsonl');
    await writeFile(file, JSON.stringify(claudeMessage(OLD, 1, 'user', 'indexed on startup')) + '\n');
    let publish!: (log: { file: string; root: string }) => void;
    const initial = new Promise<{ file: string; root: string }>(resolve => { publish = resolve; });
    historyLog.mockImplementation(async (_binding, wait) => wait ? initial : null);
    session = active({ previousAgents: [previous('claude', OLD)] });
    start();
    const { segments: [segment] } = await feed.history(ref);
    expect(historyLog).not.toHaveBeenCalled();
    const read = feed.historyPage(ref, segment!.id);
    await vi.waitFor(() => expect(historyLog).toHaveBeenLastCalledWith(expect.objectContaining({ id: segment!.id }), true));
    publish({ file, root });
    expect(visibleText((await read).items)).toEqual(['indexed on startup']);
  });

  it('keeps cursor order and item identities distinct across bounded native byte windows', async () => {
    const file = path.join(root, OLD + '.jsonl');
    const text = 'x'.repeat(180_000);
    const rows = Array.from({ length: 27 }, (_, n) => [
      claudeMessage(OLD, n * 2, 'user', 'prompt ' + n + text),
      claudeMessage(OLD, n * 2 + 1, 'assistant', 'answer ' + n + text),
    ]).flat();
    await writeFile(file, rows.map(item => JSON.stringify(item)).join('\n') + '\n');
    historyLog.mockResolvedValue({ file, root });
    session = active({ previousAgents: [previous('claude', OLD)] });
    start();
    const { segments: [segment] } = await feed.history(ref);
    let before: string | undefined;
    const ids = new Set<string>();
    const answers: string[] = [];
    for (let pages = 0; pages < 12; pages++) {
      const page = await feed.historyPage(ref, segment!.id, before);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(2 * 1024 * 1024);
      for (const item of page.items) {
        expect(ids.has(item.id)).toBe(false);
        ids.add(item.id);
      }
      answers.unshift(...visibleText(page.items).map(value => value.slice(0, value.indexOf('x'))));
      before = page.before ?? undefined;
      if (before === undefined) break;
    }
    expect(answers).toEqual(rows.map(row => row.message.content[0]!.text.slice(0, row.message.content[0]!.text.indexOf('x'))));
    expect(before).toBeUndefined();
  });

  it.each([5, 22])('pages complete neighboring rows around a %i MiB Claude screenshot once', async (mib) => {
    const file = path.join(root, OLD + '.jsonl');
    const screenshot = claudeMessage(OLD, 2, 'user', 'Screenshot prompt');
    const withImage = {
      ...screenshot,
      message: { ...screenshot.message, content: [...screenshot.message.content, {
        type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'a'.repeat(mib * 1024 * 1024) },
      }] },
    };
    await writeFile(file, [claudeMessage(OLD, 1, 'user', 'Earlier prompt'), withImage,
      claudeMessage(OLD, 3, 'user', 'Later prompt')].map(row => JSON.stringify(row) + '\n').join(''));
    historyLog.mockResolvedValue({ file, root });
    session = active({ previousAgents: [previous('claude', OLD)] });
    start();
    const { segments: [segment] } = await feed.history(ref);
    let before: string | undefined;
    const items: Awaited<ReturnType<FeedService['historyPage']>>['items'] = [];
    const cursors = new Set<string>();
    for (let n = 0; n < 10; n++) {
      const page = await feed.historyPage(ref, segment!.id, before);
      expect(page.unavailable).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(2 * 1024 * 1024);
      items.unshift(...page.items);
      before = page.before ?? undefined;
      if (before === undefined) break;
      expect(cursors.has(before)).toBe(false);
      cursors.add(before);
    }
    expect(before).toBeUndefined();
    const visible = items.filter(item => item.kind === 'prompt' || item.kind === 'error');
    expect(visible).toMatchObject([
      { kind: 'prompt', text: 'Earlier prompt' },
      mib === 5
        ? { kind: 'prompt', text: 'Screenshot prompt', images: 1 }
        : { kind: 'error', error: 'history-record-too-large', message: expect.stringContaining('too large') },
      { kind: 'prompt', text: 'Later prompt' },
    ]);
  });

  it('recovers an older Codex native turn and excludes copied dual-format and foreign records', async () => {
    const file = path.join(root, 'rollout-' + OLD + '.jsonl');
    await writeFile(file, [
      { type: 'session_meta', payload: { id: OLD } },
      { type: 'event_msg', payload: { type: 'task_started' } },
      { type: 'event_msg', payload: { type: 'user_message', message: 'legacy prompt' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: 'internal model input' } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: 'duplicate wire answer' } },
      { type: 'event_msg', payload: { type: 'agent_message', message: 'legacy answer' } },
      { type: 'event_msg', payload: { type: 'agent_message', thread_id: OTHER, message: 'foreign answer' } },
      { type: 'event_msg', payload: { type: 'task_complete' } },
    ].map(item => JSON.stringify({ ...item, timestamp: START })).join('\n') + '\n');
    historyLog.mockResolvedValue({ file, root });
    session = active({ previousAgents: [previous('codex', OLD)] });
    start();
    const { segments: [segment] } = await feed.history(ref);
    const page = await feed.historyPage(ref, segment!.id);
    expect(visibleText(page.items)).toEqual(['legacy prompt', 'legacy answer']);
  });

  it.each([true, false])('coalesces an explicitly carried live prefix only when the native rows prove the copy (%s)', async copied => {
    const oldFile = path.join(root, OLD + '.jsonl');
    const newFile = path.join(root, NEW + '.jsonl');
    const oldRows = [claudeMessage(OLD, 1, 'user', 'first prompt'), claudeMessage(OLD, 2, 'assistant', 'first answer')];
    const copiedRows = oldRows.map(row => ({ ...row, sessionId: NEW }));
    const newRows = [...(copied ? copiedRows : []), claudeMessage(NEW, 3, 'user', 'new prompt', LATER), claudeMessage(NEW, 4, 'assistant', 'new answer', LATER)];
    await Promise.all([[oldFile, oldRows], [newFile, newRows]].map(async ([file, rows]) => {
      await writeFile(file as string, (rows as typeof oldRows).map(row => JSON.stringify(row)).join('\n') + '\n');
    }));
    historyLog.mockResolvedValue({ file: oldFile, root });
    session = active({ previousAgents: [{ ...previous('claude', OLD), carried: 'transcript' }] });
    start();
    fakes.setLogFile(newFile);
    await feed.snapshot(ref);
    expect((await feed.history(ref)).segments.length).toBe(copied ? 0 : 1);
  });

  it('fails closed on an indexed file that resolves outside its provider root', async () => {
    const directory = path.join(root, 'native');
    await mkdir(directory);
    const file = path.join(directory, OLD + '.jsonl');
    const foreign = path.join(root, 'foreign.jsonl');
    await writeFile(foreign, JSON.stringify(claudeMessage(OLD, 1, 'user', 'private')) + '\n');
    await symlink(foreign, file);
    historyLog.mockResolvedValue({ file, root: directory });
    session = active({ previousAgents: [previous('claude', OLD)] });
    start();
    const { segments: [segment] } = await feed.history(ref);
    expect(await feed.historyPage(ref, segment!.id)).toEqual({ items: [], before: null, unavailable: true });
  });

  it('exposes and freezes the outgoing authoritative display during provisional Codex /new', async () => {
    session = active({ provider: 'codex', providerSessionId: OLD, codexHistoryThreadId: OLD });
    const provisional = { thread: null } as { thread: string | null; emit?: () => void };
    const file = path.join(root, 'rollout-' + OLD + '.jsonl');
    await writeFile(file, [
      { type: 'session_meta', payload: { id: OLD } },
      { type: 'turn_context', payload: { model: 'old-model' } },
      { type: 'event_msg', payload: { type: 'item_completed', item: { id: 'old', type: 'UserMessage', content: 'old native prompt' } } },
    ].map((item, ordinal) => JSON.stringify({ ...item, timestamp: START, ordinal })).join('\n') + '\n');
    start(provisional);
    fakes.setLogFile(file);
    expect(visibleText((await feed.snapshot(ref)).items)).toContain('old native prompt');
    // The persisted root is still OLD, but it is no longer the authoritative live display.
    provisional.thread = NEW;
    provisional.emit!();
    await rm(file);
    const transient = (await feed.history(ref)).segments[0]!;
    expect(transient).toMatchObject({ provider: 'codex', model: 'old-model' });
    expect(visibleText((await feed.historyPage(ref, transient.id)).items)).toContain('old native prompt');
    expect((await feed.snapshot(ref)).items).toEqual([]);
    session = active({ provider: 'codex', providerSessionId: NEW, previousAgents: [previous('codex', OLD)] });
    provisional.thread = null;
    provisional.emit!();
    const durable = (await feed.history(ref)).segments[0]!;
    expect(durable.id).toBe(transient.id);
    expect(visibleText((await feed.historyPage(ref, durable.id)).items)).toContain('old native prompt');
    await feed.stop();
    start();
    expect(visibleText((await feed.historyPage(ref, durable.id)).items)).toContain('old native prompt');
  });

  it.each(['work directory', 'archive directory', 'final archive file'])('does not write through a symlink at the %s', async target => {
    session = active({ providerSessionId: OLD });
    start();
    const directory = path.join(workPaths(ref.projectPath, ref.workId).dir, 'feed-history');
    const foreign = path.join(root, 'outside');
    await mkdir(foreign);
    const secret = path.join(foreign, 'untouched');
    await writeFile(secret, 'original');
    session = active({ providerSessionId: NEW, previousAgents: [previous('claude', OLD)] });
    const { segments: [binding] } = await feed.history(ref);
    if (target === 'work directory') {
      const work = path.dirname(directory);
      await rm(work, { recursive: true });
      await symlink(foreign, work, 'dir');
    } else if (target === 'archive directory') await symlink(foreign, directory, 'dir');
    else {
      await mkdir(directory);
      const name = createHash('sha256').update(JSON.stringify([ref.sessionId, binding!.id])).digest('hex') + '.json';
      await symlink(secret, path.join(directory, name));
    }
    session = active({ providerSessionId: OLD });
    feed.onHook(hookRequest({ hook_event_name: 'UserPromptSubmit', session_id: OLD, prompt: 'private display' }, ref));
    await feed.snapshot(ref);
    session = active({ provider: 'codex', agentRevision: 'new-agent', previousAgents: [previous('claude', OLD)] });
    await feed.snapshot(ref);
    expect(await feed.historyPage(ref, binding!.id)).toEqual({ items: [], before: null, unavailable: true });
    expect(await readdir(foreign)).toEqual(['untouched']);
    expect(await readFile(secret, 'utf8')).toBe('original');
  });

  it('materializes a closed Kimi Chat checkpoint before switching and can reopen the frozen display without its source', async () => {
    const archive = 'cb05ea9a-f89b-4b14-8a1b-151990763d34';
    const directory = await kimiArchiveDirectory(ref.projectPath, ref.workId, ref.sessionId, true);
    const file = path.join(directory!, archive + '.json');
    await writeFile(file, JSON.stringify([{ kind: 'prompt', id: 'old', at: START, images: 0, text: 'cold Kimi prompt' }]));
    session = active({ provider: 'kimi', providerSessionId: OLD, kimiChatCheckpoint: { archive, priorArchive: archive, cwd: root, home: root } });
    start();
    await feed.freezeHistoryForSwitch(ref, session, END);
    await rm(file);
    await feed.stop();
    session = active({ previousAgents: [previous('kimi', OLD)] });
    start();
    const { segments: [binding] } = await feed.history(ref);
    expect(visibleText((await feed.historyPage(ref, binding!.id)).items)).toEqual(['cold Kimi prompt']);
  });

  it('preserves an outgoing display even if the old provider has no readable native source', async () => {
    session = active({ providerSessionId: OLD });
    start();
    feed.onHook(hookRequest({ hook_event_name: 'UserPromptSubmit', session_id: OLD, prompt: 'captured' }, ref));
    expect(visibleText((await feed.snapshot(ref)).items)).toContain('captured');
    session = active({ provider: 'codex', agentRevision: 'new-agent', previousAgents: [previous('claude', OLD)] });
    expect((await feed.snapshot(ref)).items).toEqual([]);
    const segment = (await feed.history(ref)).segments[0]!;
    expect(visibleText((await feed.historyPage(ref, segment.id)).items)).toEqual(['captured']);
    await feed.stop();
    start();
    expect(visibleText((await feed.historyPage(ref, segment.id)).items)).toEqual(['captured']);
  });
});
