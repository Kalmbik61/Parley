import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  closeWorkDb, createGuestStore, createWork, findGuestSession, isGuestSession, LINK_NO_EXPIRY, readMap, updateMap, workPaths,
} from '@parley/core';
import type { WorkSession } from '@parley/core';
import { GUEST_FEATURE, PROTOCOL_VERSION, type GuestSessionCreate, type SessionRef } from '@parley/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { connectRaw, hello, removeHome, tempHome, waitConnected, type TestClient } from '../../test/helpers.js';
import { startHost, type RunningHost } from '../host.js';
import { createGuestLifecycle, guestCopyPath } from './lifecycle.js';
import { createGuestSession } from './session.js';

const exec = promisify(execFile);
const ORIGIN = 'https://guest.example.test';
let root = '';
let home = '';
let projectPath = '';
let workId = '';
let running: RunningHost | undefined;
const clients: TestClient[] = [];

const git = (cwd: string, ...args: string[]) => exec('git', ['-C', cwd, '-c', 'user.name=Synthetic', '-c', 'user.email=test@example.test',
  '-c', 'commit.gpgsign=false', ...args]);

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'guest-retire-')));
  projectPath = path.join(root, 'folder');
  await mkdir(projectPath);
  await git(projectPath, 'init', '-q');
  await writeFile(path.join(projectPath, 'note.txt'), 'original\n');
  await git(projectPath, 'add', 'note.txt');
  await git(projectPath, 'commit', '-qm', 'Synthetic base');
  home = await tempHome();
  await mkdir(path.join(home, 'desktop'), { recursive: true });
  await writeFile(path.join(home, 'desktop', 'ui.json'), JSON.stringify({ remoteAccess: true, remoteAccessEpoch: 'one' }));
  // The agent only records how it was started: any line here is a process the Host brought up.
  const agent = path.join(root, 'agent');
  await writeFile(agent, `#!${process.execPath}
if (!process.argv.includes('--version')) require('node:fs').appendFileSync(${JSON.stringify(path.join(root, 'launched.jsonl'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  vi.stubEnv('PARLEY_HOME', home);
  vi.stubEnv('PARLEY_CLAUDE_BIN', agent);
  vi.stubEnv('PARLEY_SKILL_NAVIGATOR', '0');
  workId = (await createWork(projectPath, { title: 'Synthetic' })).work.id;
});

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await running?.context.shutdown('test-cleanup');
  running = undefined;
  closeWorkDb();
  vi.unstubAllEnvs();
  await removeHome(home);
  await rm(root, { recursive: true, force: true });
});

const launched = async (): Promise<string[][]> => (await readFile(path.join(root, 'launched.jsonl'), 'utf8').catch(() => ''))
  .split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]);
const card = async (ref: SessionRef): Promise<WorkSession> => (await readMap(projectPath, workId)).sessions.find(s => s.id === ref.sessionId)!;
const change = (ref: SessionRef, body: (session: WorkSession) => void) =>
  updateMap(projectPath, workId, map => { body(map.sessions.find(s => s.id === ref.sessionId)!); });
const attemptOf = (session: WorkSession) => path.join(workPaths(projectPath, workId).dir, 'agent-copies', session.guestLaunch!.copyId, '1');

/** A guest session of the old version: real preparation and copy, without an agent behind it. */
async function guest(label: string, choice: Partial<GuestSessionCreate>): Promise<SessionRef> {
  const ref = await createGuestSession({ projectPath, workId, provider: 'claude', label, prompt: '', ...choice } as GuestSessionCreate, {
    check: async () => {}, live: () => true, ready: () => true, stop: async () => {}, reapFailure: () => null, waitUntilReady: async () => {},
    launch: async ref => { await change(ref, session => { session.lifecycle = 'active'; session.providerSessionId = randomUUID(); }); return 'started'; },
  });
  // The sandbox run of a real launch leaves these; a trusted one has them already.
  if (choice.trusted !== true) {
    const attempt = attemptOf(await card(ref));
    await mkdir(path.join(attempt, 'state'), { recursive: true });
    await writeFile(path.join(attempt, 'own-secrets'), '');
  }
  await change(ref, session => { session.lifecycle = 'sleeping'; });
  return ref;
}

const finishOld = (ref: SessionRef) => createGuestLifecycle({
  refs: () => [], copyPath: guestCopyPath, cleanup: () => {}, stopWriters: async () => {}, interrupt: () => 'not-active', canContinue: () => false,
}).finish(ref);

type Frame = Awaited<ReturnType<TestClient['next']>>;
async function connect(message: (frame: Frame) => void = () => {}) {
  const client = connectRaw(running!.paths.socket);
  clients.push(client);
  await waitConnected(client.socket);
  const replies = new Map<number, (frame: Frame) => void>();
  let next = 1;
  return {
    client,
    async start() {
      void (async () => {
        for (;;) {
          const frame = await client.next();
          const resolve = typeof frame.id === 'number' ? replies.get(frame.id) : undefined;
          if (resolve) resolve(frame); else message(frame);
        }
      })().catch(() => {});
    },
    async call<T>(method: string, params: unknown): Promise<T> {
      const id = ++next;
      const reply = await new Promise<Frame>(resolve => { replies.set(id, resolve); client.send({ id, method, params }); });
      if (reply.error) throw new Error(`${method}: ${JSON.stringify(reply.error)}`);
      return reply.result as T;
    },
  };
}

it('turns only a trusted guest of the project folder into an ordinary session, starts nothing and loses no edit', async () => {
  const refs: Record<string, SessionRef> = {};
  const branches: string[] = [];
  for (const where of ['copy', 'here'] as const) for (const trusted of [false, true]) for (const state of ['open', 'finished']) {
    const label = `${trusted ? 'trusted' : 'sandboxed'} ${where} ${state}`;
    const ref = refs[label] = await guest(label, { mode: where, ...(trusted ? { trusted: true } : {}) });
    const folder = where === 'copy' ? (await card(ref)).workspace!.path : projectPath;
    await writeFile(path.join(folder, where === 'copy' ? 'note.txt' : `${label}.txt`), `${label}\n`);
    if (state === 'finished') {
      const { result } = await finishOld(ref);
      if (result.branch !== undefined) branches.push(result.branch);
    }
  }
  refs['never started'] = await guest('never started', { mode: 'here', trusted: true });
  await change(refs['never started'], session => { session.lifecycle = 'pending'; });
  const former = refs['trusted here open']!;
  createGuestStore(findGuestSession(former)!).issue({ guestName: 'Guest', expiresAt: Date.now() + 60_000, webOrigin: ORIGIN, accessEpoch: 'one' });
  // Both would bring a sleeping session up by itself: a launch waiting for a slot and an unread letter.
  await updateMap(projectPath, workId, (map, letters) => {
    map.sessions.find(s => s.id === former.sessionId)!.queued = {
      class: 'human', mode: 'resume', by: 'human', at: new Date().toISOString(), reason: 'machine-limit', live: 1, limit: 1,
    };
    letters.add({ roomId: null, from: map.sessions[0]!.id, to: [former.sessionId], text: 'Synthetic letter', kind: 'question' });
  });
  closeWorkDb();

  const view = async () => Object.fromEntries(await Promise.all(Object.entries(refs).map(async ([label, ref]) => {
    const session = await card(ref);
    return [label, { guest: session.guest?.state ?? null, launch: session.guestLaunch?.copyId ?? null, lifecycle: session.lifecycle,
      workspace: session.workspace?.path ?? null, queued: session.queued != null, known: findGuestSession(ref) !== null }] as const;
  })));
  running = await startHost({ home });
  const upgraded = await view();
  for (const label of ['trusted here open', 'trusted here finished']) {
    expect(upgraded[label]).toEqual({ guest: null, launch: null, lifecycle: 'sleeping', workspace: null, queued: false, known: false });
  }
  for (const label of Object.keys(refs).filter(label => !label.startsWith('trusted here'))) {
    expect(upgraded[label], label).toMatchObject({ guest: label.endsWith('finished') ? 'closed' : 'revoked', launch: expect.any(String), known: true });
  }
  // Only the ones that became ordinary are marked: their panel still holds what the guest left.
  for (const [label, ref] of Object.entries(refs)) {
    const session = await card(ref);
    expect(session.formerGuest, label).toBe(label.startsWith('trusted here') ? true : undefined);
    expect(isGuestSession(session), label).toBe(!label.startsWith('trusted here'));
  }
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect(await launched()).toEqual([]);

  await running.context.shutdown('test-restart');
  running = await startHost({ home });
  expect(await view()).toEqual(upgraded);
  for (const branch of branches) expect((await git(projectPath, 'branch', '--list', branch)).stdout).toContain(branch);
  expect(branches).toHaveLength(2);

  const token = (await readFile(running.paths.token, 'utf8')).trim();
  const owner = await connect();
  await hello(owner.client, token, { client: 'desktop' });
  await owner.start();
  // Edits made before the upgrade come out of «Finish» after it.
  for (const label of ['sandboxed copy open', 'trusted copy open']) {
    const { result } = await owner.call<{ result: { state: string; branch: string } }>('guest.sessions.finish', { ref: refs[label] });
    expect(result.state).toBe('published');
    expect((await git(projectPath, 'show', `${result.branch}:note.txt`)).stdout).toBe(`${label}\n`);
  }
  expect(await owner.call('guest.sessions.finish', { ref: refs['sandboxed here open'] })).toMatchObject({ result: { state: 'in-place' } });
  expect(await readFile(path.join(projectPath, 'sandboxed here open.txt'), 'utf8')).toBe('sandboxed here open\n');
  expect(await launched()).toEqual([]);

  // The former guest resumes its own conversation without the bypass flags, and can be shared by a link.
  const { providerSessionId } = await card(former);
  await owner.call('sessions.resume', { ref: former });
  await vi.waitFor(async () => expect(await launched()).toHaveLength(1), { timeout: 20_000 });
  const args = (await launched())[0]!;
  expect(args).toContain(providerSessionId);
  expect(args).not.toContain('bypassPermissions');
  expect(args).not.toContain('dontAsk');

  const bridge = await connect(frame => {
    if (frame.event !== 'link.route.open') return;
    const { requestId, linkId } = frame.data as { requestId: string; linkId: string };
    void bridge.call('link.route.opened', { requestId, linkId, url: `${ORIGIN}/#synthetic-${linkId}` });
  });
  bridge.client.send({ id: 1, method: 'hello', params: { client: 'guest', token, protocol: PROTOCOL_VERSION, features: [GUEST_FEATURE] } });
  await bridge.client.next();
  await bridge.start();
  await bridge.call('link.bridge.status', { available: true });
  expect(await owner.call('link.create', { ref: former, rights: 'write', maxPeople: 1, expiresAt: LINK_NO_EXPIRY, showHistory: false, webOrigin: ORIGIN }))
    .toMatchObject({ linkId: expect.any(String) });
}, 120_000);
