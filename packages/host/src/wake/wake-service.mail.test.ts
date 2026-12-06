import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addRoom, addSession, createWork, HUMAN, readStoredMap, transitionSession, unreadLetters, updateMap } from '@parley/core';
import type { LetterJournal, Message } from '@parley/core';
import type { ActivityService } from '../activity/activity-service.js';
import type { HostContext } from '../context.js';
import type { WindowCounters } from '../health/window-counters.js';
import { fakePty } from '../../test/fake-pty.js';
import type { PtyManager } from '../pty/pty-manager.js';
import type { SessionsService } from '../sessions/sessions-service.js';
import type { MailNotice, WorksService } from '../works/works-service.js';
import { createWakeService } from './wake-service.js';

/**
 * Будильник и `onMail` (спека rooms.mail 6.7): запись писем пересчитывает только адресатов и читателей. Работа — заглушка
 * с настоящей картой на диске, а `recompute` считает счётчик окна: он растёт на каждый пересчёт сессии.
 */
let home = '';
let project = '';
let previous: string | undefined;
beforeEach(async () => {
  home = await mkdtemp('/private/tmp/parley-mail-wake-');
  previous = process.env['PARLEY_HOME'];
  process.env['PARLEY_HOME'] = home;
  project = path.join(home, 'project');
});
afterEach(async () => {
  if (previous === undefined) delete process.env['PARLEY_HOME'];
  else process.env['PARLEY_HOME'] = previous;
  await rm(home, { recursive: true, force: true });
});

/** Работа с тремя закрытыми сессиями и комнатой из них троих: закрытая сессия пересчитывается, но ничего не запускает. */
async function prepare(): Promise<{ workId: string; roomId: string }> {
  const { work } = await createWork(project, { title: 'Почта' });
  let roomId = '';
  await updateMap(project, work.id, (map) => {
    for (const label of ['A', 'B', 'C']) addSession(map, { provider: 'claude', label, task: 'x' });
    for (const id of ['s-01', 's-02', 's-03']) {
      transitionSession(map, id, 'active');
      transitionSession(map, id, 'closed');
    }
    roomId = addRoom(map, { title: 'R', creator: HUMAN, members: ['s-01', 's-02', 's-03'], lead: 's-01' }).id;
  });
  return { workId: work.id, roomId };
}

async function rig(workId: string) {
  const map = readStoredMap(project, workId);
  let onMail: (notice: MailNotice) => void = () => {};
  let onChange: () => void = () => {};
  const works = {
    snapshot: () => ({ entries: [{ projectPath: project, map }], branches: {} }),
    entry: (projectPath: string, id: string) => (projectPath === project && id === workId ? { projectPath: project, map } : undefined),
    onChange: (fn: () => void) => {
      onChange = fn;
      return () => {};
    },
    onMail: (fn: (notice: MailNotice) => void) => {
      onMail = fn;
      return () => {};
    },
  } as unknown as WorksService;
  const activity = { onChange: () => () => {}, mailWaiting: vi.fn() } as unknown as ActivityService;
  const pty = { get: () => undefined, on: () => () => {} } as unknown as PtyManager;
  const host = { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, broadcast: vi.fn() } as unknown as HostContext;
  const recompute = vi.fn();
  const windowCounters = { recompute } as unknown as WindowCounters;
  const wake = createWakeService(host, works, activity, pty, { launch: vi.fn<SessionsService['launch']>(async () => {}) }, { windowCounters });
  wake.start();
  recompute.mockClear();
  return { wake, recompute, mail: (notice: MailNotice) => onMail(notice), change: () => onChange() };
}

/** Один ход цикла событий: всё, что будильник отложил на «конец хода», к его концу выполнено. */
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const AT = '2026-10-27T10:00:00.000Z';
const letter = (id: string, from: string, to: string[], roomId: string | null = null): Message =>
  ({ id, roomId, from, to, at: AT, text: 'x', kind: 'note', readBy: {} }) as Message;
const noticeOf = (workId: string, journal: Partial<LetterJournal>): MailNotice => ({
  projectPath: project,
  workId,
  version: 2,
  prevVersion: 1,
  journal: { added: [], reads: [], deleted: [], droppedRooms: [], rereadRooms: [], ...journal },
  foreign: false,
});

describe('будильник и onMail', () => {
  it('письмо в комнату из трёх пересчитывает ровно двух адресатов, не отправителя', async () => {
    const { workId, roomId } = await prepare();
    const { recompute, mail } = await rig(workId);
    mail(noticeOf(workId, { added: [letter('m-01', 's-01', [], roomId)] }));
    await tick();
    expect(recompute).toHaveBeenCalledTimes(2);
  });

  it('прямое письмо одной сессии пересчитывает одну, а письмо человеку — ни одной', async () => {
    const { workId } = await prepare();
    const { recompute, mail } = await rig(workId);
    mail(noticeOf(workId, { added: [letter('m-01', 's-01', ['s-02'])] }));
    await tick();
    expect(recompute).toHaveBeenCalledTimes(1);
    recompute.mockClear();
    mail(noticeOf(workId, { added: [letter('m-02', 's-01', [HUMAN])] }));
    await tick();
    expect(recompute).not.toHaveBeenCalled();
  });

  it('отметка прочтения пересчитывает читателя', async () => {
    const { workId } = await prepare();
    const { recompute, mail } = await rig(workId);
    mail(noticeOf(workId, { reads: [{ id: 'm-01', reader: 's-02', at: AT }] }));
    await tick();
    expect(recompute).toHaveBeenCalledTimes(1);
  });

  it('письмо в другую работу ничего не пересчитывает', async () => {
    const { workId, roomId } = await prepare();
    const { recompute, mail } = await rig(workId);
    mail({ ...noticeOf(workId, { added: [letter('m-01', 's-01', [], roomId)] }), workId: 'w-other' });
    await tick();
    expect(recompute).not.toHaveBeenCalled();
  });

  it('пачка из 60 писем подряд пересчитывает каждого адресата один раз', async () => {
    const { workId, roomId } = await prepare();
    const { recompute, mail } = await rig(workId);
    // Письма от s-01 в комнату из трёх: адресаты — s-02 и s-03. Раньше каждое уведомление пересчитывало обоих заново (120).
    for (let at = 1; at <= 60; at += 1) mail(noticeOf(workId, { added: [letter(`m-${at}`, 's-01', [], roomId)] }));
    expect(recompute).not.toHaveBeenCalled();
    await tick();
    expect(recompute).toHaveBeenCalledTimes(2);
  });

  it('разные адресаты пачки пересчитываются каждый по разу, а письма в разные ходы — без окна ожидания', async () => {
    const { workId, roomId } = await prepare();
    const { recompute, mail } = await rig(workId);
    mail(noticeOf(workId, { added: [letter('m-01', 's-01', ['s-02'])] }));
    mail(noticeOf(workId, { added: [letter('m-02', 's-01', ['s-03'])] }));
    mail(noticeOf(workId, { added: [letter('m-03', 's-02', ['s-03'])] }));
    mail(noticeOf(workId, { reads: [{ id: 'm-01', reader: 's-02', at: AT }] }));
    await tick();
    expect(recompute).toHaveBeenCalledTimes(2);

    // Следующее письмо — в следующем ходу: пересчёт сразу, а не по таймеру, как у отложенной на окно пачки.
    mail(noticeOf(workId, { added: [letter('m-04', 's-01', [], roomId)] }));
    await tick();
    expect(recompute).toHaveBeenCalledTimes(4);
  });

  it('stop сбрасывает отложенное: уведомление до остановки не пересчитывает ничего после нового запуска', async () => {
    const { workId, roomId } = await prepare();
    const { wake, recompute, mail } = await rig(workId);
    mail(noticeOf(workId, { added: [letter('m-01', 's-01', [], roomId)] }));
    wake.stop();
    wake.start();
    recompute.mockClear();
    await tick();
    expect(recompute).not.toHaveBeenCalled();
  });

  it('onChange по-прежнему пересчитывает все сессии', async () => {
    const { workId } = await prepare();
    const { recompute, change } = await rig(workId);
    change();
    expect(recompute).toHaveBeenCalledTimes(3);
  });
});


it('wakes an idle Grok room member with exactly one ACP pointer and without terminal input', async () => {
  const { work } = await createWork(project, { title: 'Active Grok room' });
  const workId = work.id;
  const ref = { projectPath: project, workId, sessionId: 's-01' };
  let roomId = '';
  await updateMap(project, workId, map => {
    addSession(map, { provider: 'grok', label: 'Grok', task: '' });
    transitionSession(map, ref.sessionId, 'active');
    roomId = addRoom(map, { title: 'Grok room', creator: HUMAN, members: [ref.sessionId], lead: ref.sessionId }).id;
  });
  const pty = fakePty();
  pty.provider = 'grok';
  const entry = () => ({ projectPath: project, map: readStoredMap(project, workId) });
  let mail: (notice: MailNotice) => void = () => {};
  const works = {
    snapshot: () => ({ entries: [entry()], branches: {} }),
    entry,
    onChange: () => () => {},
    onMail: (listener: typeof mail) => { mail = listener; return () => {}; },
  } as unknown as WorksService;
  const activity = {
    onChange: () => () => {},
    mailWaiting: vi.fn(),
    get: () => ({ activity: { activity: 'idle' } }),
  } as unknown as ActivityService;
  const submit = vi.fn().mockReturnValue('submitted');
  const host = { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, broadcast: vi.fn() } as unknown as HostContext;
  const wake = createWakeService(host, works, activity, pty.manager, {
    launch: vi.fn(),
  } as unknown as SessionsService, { grokReady: () => true, grokSubmit: submit, settleMs: 0, settleMaxMs: 0 });
  try {
    wake.start();
    await updateMap(project, workId, (_map, letters) => {
      letters.add({ roomId, kind: 'note', from: HUMAN, to: [ref.sessionId], text: 'A synthetic room message' });
    });
    mail(noticeOf(workId, { added: [letter('m-01', HUMAN, [ref.sessionId], roomId)] }));
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit).toHaveBeenCalledWith(ref, expect.stringContaining('Call check_inbox.'));
    wake.grokReadyChanged(ref);
    await tick();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(pty.writes).toEqual([]);
  } finally {
    wake.stop();
  }
});


it.each([
  { sleeping: false, terminalOnly: true, outcome: 'started', later: false },
  { sleeping: true, terminalOnly: true, outcome: 'started', later: false },
  { sleeping: true, terminalOnly: true, outcome: 'started', later: true },
  { sleeping: true, terminalOnly: true, outcome: 'held', later: false },
  { sleeping: true, terminalOnly: true, outcome: 'queued', later: false },
  { sleeping: true, terminalOnly: true, outcome: 'failed', later: false },
  { sleeping: true, terminalOnly: false, outcome: 'started', later: false },
] as const)('Grok mail: sleeping=$sleeping, terminalOnly=$terminalOnly, outcome=$outcome, later=$later', async ({ sleeping, terminalOnly, outcome, later }) => {
  const { work } = await createWork(project, { title: 'Terminal-only Grok' });
  const workId = work.id;
  const ref = { projectPath: project, workId, sessionId: 's-01' };
  await updateMap(project, workId, map => {
    const session = addSession(map, { provider: 'grok', label: 'Grok', task: '' });
    transitionSession(map, session.id, 'active');
    session.providerSessionId = 'saved-grok-id';
    if (sleeping) transitionSession(map, session.id, 'sleeping');
  });
  const pty = fakePty();
  pty.provider = 'grok';
  pty.grokTerminal = terminalOnly;
  pty.paste = true;
  pty.live = !sleeping;
  const entry = () => ({ projectPath: project, map: readStoredMap(project, workId) });
  let mail: (notice: MailNotice) => void = () => {};
  const works = {
    snapshot: () => ({ entries: [entry()], branches: {} }), entry,
    onChange: () => () => {},
    onMail: (listener: typeof mail) => { mail = listener; return () => {}; },
  } as unknown as WorksService;
  const activity = {
    onChange: () => () => {}, mailWaiting: vi.fn(),
    get: () => ({ activity: { activity: 'idle' } }),
  } as unknown as ActivityService;
  const launch = vi.fn<SessionsService['launch']>(async () => {
    expect(unreadLetters(project, workId, ref.sessionId)).toHaveLength(1);
    if (outcome === 'failed') throw new Error('synthetic spawn failure');
    if (later) await updateMap(project, workId, (_map, letters) => {
      letters.add({ roomId: null, kind: 'note', from: HUMAN, to: [ref.sessionId], text: 'Arrived during launch' });
    });
    // As the real launch: the session is active once its process runs.
    if (outcome === 'started') await updateMap(project, workId, map => { transitionSession(map, ref.sessionId, 'active'); });
    pty.live = outcome === 'started';
    return outcome;
  });
  const submit = vi.fn();
  const host = { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, broadcast: vi.fn() } as unknown as HostContext;
  const wake = createWakeService(host, works, activity, pty.manager, { launch }, {
    grokTerminalOnly: () => terminalOnly, grokOwnedByTerminal: () => false, grokReady: () => false, grokSubmit: submit,
    settleMs: 0, settleMaxMs: 0,
  });
  try {
    wake.start();
    await updateMap(project, workId, (_map, letters) => {
      letters.add({ roomId: null, kind: 'note', from: HUMAN, to: [ref.sessionId], text: 'Resume with this letter' });
    });
    mail(noticeOf(workId, { added: [letter('m-01', HUMAN, [ref.sessionId])] }));
    if (sleeping) {
      await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
      if (terminalOnly) {
        expect(launch).toHaveBeenCalledWith(ref, 'resume', expect.objectContaining({ prompt: expect.stringContaining('Resume with this letter') }));
        const prompt = launch.mock.calls[0]![2]!.prompt!;
        expect(JSON.parse(prompt.slice(prompt.indexOf('\n') + 1))).toMatchObject({
          messages: [{ id: 'm-01', from: HUMAN, kind: 'note', to: [ref.sessionId], text: 'Resume with this letter' }],
        });
      } else {
        expect(launch).toHaveBeenCalledWith(ref, 'resume', expect.objectContaining({ prompt: 'New messages (1). Call check_inbox.' }));
      }
      await tick();
      if (terminalOnly && outcome === 'started') {
        await vi.waitFor(() => expect(unreadLetters(project, workId, ref.sessionId).map(message => message.text)).toEqual(later ? ['Arrived during launch'] : []));
        expect(activity.mailWaiting).toHaveBeenLastCalledWith(ref, later ? 'busy' : null);
      } else {
        expect(unreadLetters(project, workId, ref.sessionId)).toHaveLength(1);
      }
    } else {
      await vi.waitFor(() => expect(activity.mailWaiting).toHaveBeenLastCalledWith(ref, 'busy'));
      expect(unreadLetters(project, workId, ref.sessionId)).toHaveLength(1);
      expect(launch).not.toHaveBeenCalled();
    }
    expect(submit).not.toHaveBeenCalled();
    expect(pty.writes).toEqual([]);
  } finally {
    wake.stop();
  }
});

/** A live native Grok TUI with one letter on the way: `tui` is what its journal and screen say. */
async function nativeGrok(tui: { ready: boolean; activity: 'idle' | 'working' }) {
  const { work } = await createWork(project, { title: 'Native Grok' });
  const workId = work.id;
  const ref = { projectPath: project, workId, sessionId: 's-01' };
  await updateMap(project, workId, map => {
    addSession(map, { provider: 'grok', label: 'Grok', task: '' });
    transitionSession(map, ref.sessionId, 'active');
  });
  const pty = fakePty();
  pty.provider = 'grok';
  pty.grokTerminal = true;
  pty.paste = true;
  const entry = () => ({ projectPath: project, map: readStoredMap(project, workId) });
  let mail: (notice: MailNotice) => void = () => {};
  let changed: () => void = () => {};
  const works = {
    snapshot: () => ({ entries: [entry()], branches: {} }), entry,
    onChange: (listener: () => void) => { changed = listener; return () => {}; },
    onMail: (listener: typeof mail) => { mail = listener; return () => {}; },
  } as unknown as WorksService;
  const activity = {
    onChange: () => () => {}, mailWaiting: vi.fn(),
    get: () => ({ activity: { activity: tui.activity } }),
  } as unknown as ActivityService;
  // As the journal readiness: asked about its own typed text, the composer holds exactly that.
  const grokReady = vi.fn((_ref: unknown, draft?: boolean) => tui.ready && (draft === true) === pty.hostDraft);
  const submit = vi.fn();
  const host = { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, broadcast: vi.fn() } as unknown as HostContext;
  const wake = createWakeService(host, works, activity, pty.manager, { launch: vi.fn() } as unknown as SessionsService,
    { grokReady, grokOwnedByTerminal: () => false, grokSubmit: submit, settleMs: 0, settleMaxMs: 0 });
  wake.start();
  await updateMap(project, workId, (_map, letters) => {
    letters.add({ roomId: null, kind: 'note', from: HUMAN, to: [ref.sessionId], text: 'A synthetic letter' });
  });
  mail(noticeOf(workId, { added: [letter('m-01', HUMAN, [ref.sessionId])] }));
  return { wake, ref, pty, activity, grokReady, submit, change: () => changed() };
}

const pointer = ['\x1b[200~New messages (1). Call check_inbox.\x1b[201~', '\r'];
const enter = () => new Promise(resolve => setTimeout(resolve, 300));

it('types one mail pointer into a free native Grok TUI as a paste and Enter', async () => {
  const h = await nativeGrok({ ready: true, activity: 'idle' });
  try {
    await vi.waitFor(() => expect(h.pty.writes).toEqual(pointer));
    h.wake.grokReadyChanged(h.ref);
    h.change();
    await enter();
    expect(h.pty.writes).toEqual(pointer);
    expect(h.grokReady).toHaveBeenCalledWith(h.ref, false, 'inbox');
    expect(h.grokReady).toHaveBeenCalledWith(h.ref, true, 'inbox');
    expect(h.submit).not.toHaveBeenCalled();
  } finally {
    h.wake.stop();
  }
});

it('holds the mail of a busy native Grok TUI and types the pointer once after its turn', async () => {
  const tui: { ready: boolean; activity: 'idle' | 'working' } = { ready: false, activity: 'working' };
  const h = await nativeGrok(tui);
  try {
    await vi.waitFor(() => expect(h.activity.mailWaiting).toHaveBeenLastCalledWith(h.ref, 'busy'));
    await enter();
    expect(h.pty.writes).toEqual([]);
    tui.ready = true;
    tui.activity = 'idle';
    h.wake.grokReadyChanged(h.ref);
    await vi.waitFor(() => expect(h.pty.writes).toEqual(pointer));
    h.wake.grokReadyChanged(h.ref);
    await enter();
    expect(h.pty.writes).toEqual(pointer);
  } finally {
    h.wake.stop();
  }
});

it('types no pointer into an idle native Grok TUI that is not ready, and names the draft of the human', async () => {
  const tui: { ready: boolean; activity: 'idle' | 'working' } = { ready: false, activity: 'idle' };
  const h = await nativeGrok(tui);
  try {
    await vi.waitFor(() => expect(h.activity.mailWaiting).toHaveBeenLastCalledWith(h.ref, 'busy'));
    h.pty.humanDraft = true;
    h.pty.emitDraft(h.ref);
    await vi.waitFor(() => expect(h.activity.mailWaiting).toHaveBeenLastCalledWith(h.ref, 'draft'));
    expect(h.pty.writes).toEqual([]);
  } finally {
    h.wake.stop();
  }
});
