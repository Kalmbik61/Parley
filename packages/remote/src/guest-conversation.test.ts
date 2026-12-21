/** Настоящий Claude Code и полный локальный стек; только синтетические данные и loopback API. */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- Full-stack fixture uses the real temporary SQLite store.
import { closeWorkDb, createGuestStore, createWork, findGuestSession, findRunnerBinary, readMap, workPaths } from '@parley/core';
import { startHost, type RunningHost } from '@parley/host';
import { PROTOCOL_VERSION, type GuestOwnerResults, type Results, type SessionRef, type WorksSnapshot } from '@parley/protocol';
import { GUEST_CHUNK_MAX_BYTES, GUEST_PAYLOAD_MAX_BYTES, guestServerMessageSchema, type GuestClientMessage, type GuestServerMessage } from '@parley/protocol/remote';
import { connectGuest, consumeGuestInvitation, createGuestAttachments, type GuestChannel, type GuestKeyStore, type GuestRecord, type Platform, type WebSocketLike } from '@parley/remote-client';
import { createRelay, type Relay } from '../../relay/src/server.js';
import { Store } from '../../relay/src/store.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
// @ts-expect-error ws exports Receiver at runtime; @types/ws omits it.
import { Receiver } from 'ws';
import { prepareOwnSandboxRun, type OwnSandboxRun } from '../../host/src/own-sandbox/run.js';
import { guestClaudeVersionSupported } from '../../host/src/guest/claude-versions.js';
import { probeCliVersion } from '../../host/src/providers/versions.js';
import { FAKE_TOKEN, claudeOutputs, claudeShell, claudeTools, startClaudeLab, type ClaudeLab } from '../../host/test/claude-lab.js';
import { startBridge, type RunningBridge } from './bridge.js';

const exec = promisify(execFile);
const origin = 'https://guest.example.test';
const PRIVATE_PROMPT = 'SYNTHETIC_PRIVATE_OWNER_PROMPT';
const PRIVATE_REPLY = 'SYNTHETIC_PRIVATE_AGENT_REPLY';
const SHARED_TEXT = 'SYNTHETIC_SHARED: check the same text, "quote  spaces", \\ slash, Кириллица\n    second line';
const still = <T>(value: T) => ({ get: () => value, subscribe: () => () => {} });

describe.runIf(process.env.PARLEY_GUEST_CLI_LIVE === '1')('guest conversation through real Claude, Host, Bridge, Relay and Noise', () => {
  let root: string;
  let host: RunningHost | undefined;
  let bridge: RunningBridge | undefined;
  let relay: Relay | undefined;
  let lab: ClaudeLab | undefined;
  let owner: Socket | undefined;
  let channel: GuestChannel | undefined;
  let releasePrivate: (() => void) | undefined;
  const runs: OwnSandboxRun[] = [];

  afterEach(async () => {
    releasePrivate?.(); releasePrivate = undefined;
    channel?.close(); channel = undefined;
    await bridge?.stop(); bridge = undefined;
    owner?.destroy(); owner = undefined;
    await host?.context.shutdown('guest-conversation-test'); host = undefined;
    await lab?.close(); lab = undefined;
    closeWorkDb();
    vi.unstubAllEnvs();
    runs.length = 0;
    if (root !== undefined) await rm(root, { recursive: true, force: true });
    await relay?.close(); relay = undefined;
  });

  it('creates the selected agent, shares verified material and edits, then revokes and returns one local branch', async () => {
    expect(process.platform).toBe('darwin');
    const cli = await realpath(await findRunnerBinary('claude'));
    root = await realpath(await mkdtemp('/tmp/guest-c-'));
    const home = path.join(root, 'parley-home');
    const userHome = path.join(root, 'user-home');
    for (const [name, value] of Object.entries({ HOME: userHome, PARLEY_HOME: home, CLAUDE_CONFIG_DIR: path.join(userHome, '.claude'),
      CODEX_HOME: path.join(userHome, '.codex'), XDG_CONFIG_HOME: path.join(userHome, '.config'),
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })) vi.stubEnv(name, value);
    for (const name of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) vi.stubEnv(name, undefined);
    await mkdir(userHome);
    const versionOutput = (await exec(cli, ['--version'])).stdout.trim();
    expect(versionOutput).toMatch(/^\d+\.\d+\.\d+ \(Claude Code\)$/);
    expect(guestClaudeVersionSupported(versionOutput.split(' ')[0]!)).toBe(true);
    const projectPath = path.join(root, 'project');
    await mkdir(projectPath);
    const git = (...args: string[]) => exec('git', ['-C', projectPath, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', ...args]);
    await git('init', '-q', '-b', 'main');
    await writeFile(path.join(projectPath, 'tracked.txt'), 'initial\n');
    await writeFile(path.join(projectPath, '.gitignore'), '.parley/\n');
    await git('add', 'tracked.txt', '.gitignore');
    await git('commit', '-q', '-m', 'Synthetic fixture');
    await writeFile(path.join(projectPath, 'untracked-private.txt'), 'SYNTHETIC_UNCOMMITTED_OWNER_FILE');
    await writeFile(path.join(projectPath, 'tracked.txt'), 'SYNTHETIC_OWNER_DIRTY\n');
    const ownerState = async () => ({
      head: (await git('rev-parse', 'HEAD')).stdout,
      branch: (await git('symbolic-ref', 'HEAD')).stdout,
      status: (await git('status', '--porcelain=v1', '--untracked-files=all')).stdout,
      tracked: await readFile(path.join(projectPath, 'tracked.txt'), 'utf8'),
      untracked: await readFile(path.join(projectPath, 'untracked-private.txt'), 'utf8'),
      ignore: await readFile(path.join(projectPath, '.gitignore'), 'utf8'),
    });
    const ownerBefore = await ownerState();
    expect((await git('for-each-ref', '--format=%(refname)', 'refs/heads/guest/')).stdout).toBe('');
    const work = await createWork(projectPath, { title: 'Synthetic guest conversation' });
    await mkdir(path.join(home, 'desktop'), { recursive: true });
    await mkdir(path.join(home, 'remote'), { recursive: true });
    await writeFile(path.join(home, 'desktop/ui.json'), JSON.stringify({ remoteAccess: true, remoteAccessEpoch: '' }));
    await writeFile(path.join(home, 'remote/devices.json'), '{"v":1,"devices":[]}\n');
    const observed: Buffer[] = [];
    relay = createRelay({ store: new Store(null), guest: { mode: 'external', origins: [origin] }, log: (...args) => { observed.push(Buffer.from(JSON.stringify(args))); } });
    relay.server.on('upgrade', (request, socket, head) => {
      observed.push(Buffer.from(request.url ?? ''));
      const receiver = new Receiver({ isServer: true });
      receiver.on('error', () => {});
      receiver.on('message', (bytes: Buffer) => { observed.push(Buffer.from(bytes)); });
      if (head.length) receiver.write(Buffer.from(head));
      socket.prependListener('data', bytes => { if (!receiver.destroyed) receiver.write(Buffer.from(bytes)); });
      socket.once('close', () => receiver.destroy());
    });
    await new Promise<void>((resolve, reject) => { relay!.server.once('error', reject); relay!.server.listen(0, '127.0.0.1', resolve); });
    const address = relay.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback Relay listener');
    await writeFile(path.join(home, 'remote/remote.json'), JSON.stringify({ v: 1, relay: `127.0.0.1:${address.port}` }));
    lab = await startClaudeLab(path.join(root, 'lab'));
    const privatePending = new Promise<void>(resolve => { releasePrivate = resolve; });
    const finals = ['SYNTHETIC_FIRST_SHARED_FINAL', 'SYNTHETIC_SECOND_SHARED_FINAL'];
    const material = Buffer.from('SYNTHETIC_GUEST_MATERIAL\n'.repeat(3000) + 'SYNTHETIC_MATERIAL_END\n');
    const digest = createHash('sha256').update(material).digest('hex');
    const attachmentId = 'synthetic-guest-material';
    const attachmentText = 'SYNTHETIC_ATTACHMENT_TURN';
    const attachmentFinal = 'SYNTHETIC_ATTACHMENT_VERIFIED';
    const editText = 'Add the comment # SYNTHETIC_GUEST_FIX to tracked.txt in your isolated copy.';
    const editCommand = "printf '# SYNTHETIC_GUEST_FIX\\n' >> tracked.txt";
    const editFinal = 'SYNTHETIC_GUEST_EDIT_DONE';
    const privateText = 'SYNTHETIC_PRIVATE_CONTINUATION';
    const privateFinal = 'SYNTHETIC_PRIVATE_CONTINUATION_REPLY';
    const fixed = 'initial\n# SYNTHETIC_GUEST_FIX\n';
    let materialPath: string | undefined;
    lab.script([async () => { await privatePending; return { text: PRIVATE_REPLY }; }, ...finals.map(text => ({ text })), async () => {
      const prompt = (await hookEvents()).filter(event => event.hook_event_name === 'UserPromptSubmit').at(-1)!;
      const frame = JSON.parse(prompt.prompt as string) as { materials: Array<{ path: string }> };
      materialPath = frame.materials[0]!.path;
      expect(path.dirname(materialPath)).toBe(path.join(runs[0]!.attempt, 'guest-input'));
      expect(path.basename(materialPath)).toMatch(/^[A-Za-z0-9_-]{32}\.txt$/);
      return claudeShell(`/usr/bin/wc -c < '${materialPath}' && /usr/bin/shasum -a 256 < '${materialPath}'`);
    }, { text: attachmentFinal }, claudeShell(editCommand), { text: editFinal }, { text: privateFinal }]);
    host = await startHost({ home, limits: { codexRoot: path.join(userHome, '.codex/sessions') },
      probeVersion: async command => command === 'claude' ? probeCliVersion(command) : null,
      ownSandbox: { userHome, gate: { reaperReady: async () => true, probesBlock: async () => null },
        prepare: async given => {
          const run = await prepareOwnSandboxRun({ ...given, startProxy: lab!.startProxy,
            planEnv: { ...given.planEnv, NODE_EXTRA_CA_CERTS: lab!.caFile }, extraRead: [lab!.caFile] });
          runs.push(run);
          return run;
        },
      },
    });
    owner = createConnection(host.paths.socket);
    const lines = createInterface({ input: owner });
    const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
    let id = 0;
    lines.on('line', line => {
      const message = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown; event?: string; data?: unknown };
      const pending = message.id === undefined ? undefined : waiting.get(message.id);
      if (!pending) return;
      waiting.delete(message.id!);
      if (message.error) pending.reject(new Error(JSON.stringify(message.error))); else pending.resolve(message.result);
    });
    const rpc = (method: string, params: unknown): Promise<unknown> => new Promise((resolve, reject) => {
      const requestId = ++id;
      const timer = setTimeout(() => { waiting.delete(requestId); reject(new Error(`RPC timeout: ${method}`)); }, 45_000);
      waiting.set(requestId, { resolve(value) { clearTimeout(timer); resolve(value); }, reject(error) { clearTimeout(timer); reject(error); } });
      owner!.write(`${JSON.stringify({ id: requestId, method, params })}\n`);
    });
    await once(owner, 'connect');
    await rpc('hello', { token: await readFile(host.paths.token, 'utf8'), protocol: PROTOCOL_VERSION, client: 'desktop' });
    expect((await rpc('works.list', {}) as WorksSnapshot).entries.some(entry => entry.projectPath === projectPath && entry.map.work.id === work.work.id)).toBe(true);
    expect(await rpc('providers.setAgentToken', { provider: 'claude', token: FAKE_TOKEN })).toMatchObject({ ok: true });
    bridge = await startBridge({ home, host: { socketPath: host.paths.socket, tokenPath: host.paths.token }, allowLoopbackRelay: true });
    await vi.waitFor(() => expect(relay!.registry.hostCount()).toBe(1), { timeout: 5000 });
    const choice = { projectPath, workId: work.work.id, provider: 'claude', role: { source: 'builtin', name: 'debugger' }, model: 'sonnet', effort: 'medium' };
    expect(await rpc('guest.sessions.availability', choice)).toEqual({ available: true, baseCommit: ownerBefore.head.trim() });
    const { ref } = await rpc('guest.sessions.create', { ...choice, label: 'Synthetic guest agent', prompt: PRIVATE_PROMPT }) as { ref: SessionRef };
    expect(runs).toHaveLength(1);
    const session = (await readMap(projectPath, ref.workId)).sessions.find(item => item.id === ref.sessionId)!;
    expect(session).toMatchObject({ provider: 'claude', role: choice.role, model: 'sonnet', effort: 'medium', task: PRIVATE_PROMPT, guest: { state: 'prepared' } });
    await expect(readFile(path.join(runs[0]!.cwd, 'untracked-private.txt'))).rejects.toThrow();
    expect(await readFile(path.join(runs[0]!.cwd, 'tracked.txt'), 'utf8')).toBe('initial\n');
    await expect.poll(() => lab!.requests.length, { timeout: 30_000 }).toBe(1);
    expect(JSON.stringify(lab.requests[0])).toContain('You are the debugger.');
    expect(JSON.stringify(lab.requests[0])).toContain(PRIVATE_PROMPT);
    const issued = await rpc('guest.invite.create', { ref, guestName: 'Synthetic guest', expiresAt: Date.now() + 120_000, webOrigin: origin }) as GuestOwnerResults['guest.invite.create'];
    const invitation = consumeGuestInvitation({ href: issued.url, origin, replaceUrl: url => { expect(url).toBe(`${origin}/`); } }, origin, Date.now());
    const records = new Map<string, GuestRecord>();
    const keys: GuestKeyStore = { get: async route => records.get(route) ?? null, put: async record => { records.set(record.routeId, record); }, remove: async route => { records.delete(route); } };
    const platform: Platform = {
      keyStore: { list: async () => [], put: async () => { throw new Error('Phone storage touched'); }, remove: async () => { throw new Error('Phone storage touched'); } },
      openSocket(url) { expect(new URL(url).hostname).toBe('127.0.0.1'); return new WebSocket(url.replace('wss:', 'ws:'), { origin }) as unknown as WebSocketLike; },
      random: n => randomBytes(n), now: Date.now, appState: still('active' as const), network: still({ online: true, kind: 'wifi' }),
      setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: timer => clearTimeout(timer as NodeJS.Timeout), allowLocalRelay: true,
    };
    channel = await connectGuest(platform, keys, invitation, origin);
    const guestBytes: string[] = [];
    const guestRequests: GuestClientMessage[] = [];
    const guest = async (message: GuestClientMessage): Promise<GuestServerMessage> => {
      const outgoing = JSON.stringify(message);
      expect(Buffer.byteLength(outgoing)).toBeLessThanOrEqual(GUEST_PAYLOAD_MAX_BYTES);
      guestRequests.push(message);
      guestBytes.push(outgoing);
      channel!.send(new TextEncoder().encode(outgoing));
      const text = new TextDecoder().decode(await channel!.receive(10_000));
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(GUEST_PAYLOAD_MAX_BYTES);
      guestBytes.push(text);
      return guestServerMessageSchema.parse(JSON.parse(text));
    };
    expect(await guest({ type: 'guest.hello', protocol: 1 })).toMatchObject({ type: 'guest.capabilities', features: ['chat', 'attachments'] });
    expect(await guest({ type: 'guest.enter' })).toMatchObject({ state: 'pending' });
    expect(await guest({ type: 'chat.history', afterSeq: 0, limit: 100 })).toMatchObject({ type: 'chat.history', messages: [] });
    const ownerChatBytes: string[] = [];
    const ownerChat = async (message: GuestClientMessage) => {
      const response = await rpc('guest.chat.request', { ref, message });
      ownerChatBytes.push(JSON.stringify(response));
      expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(GUEST_PAYLOAD_MAX_BYTES);
      return guestServerMessageSchema.parse(response);
    };
    const historyRequest = { type: 'chat.history', afterSeq: 0, limit: 100 } as const;
    const history = async (request: (message: GuestClientMessage) => Promise<GuestServerMessage>) => {
      const response = await request(historyRequest);
      expect(response.type).toBe('chat.history');
      if (response.type !== 'chat.history') throw new Error(`Expected history, received ${response.type}`);
      expect(response.hasMore).toBe(false);
      return response.messages;
    };
    const prepared = findGuestSession(ref)!;
    expect(prepared).toBeTruthy();
    const store = createGuestStore(prepared);
    const hookEvents = async () => (await readFile(path.join(workPaths(projectPath, ref.workId).events, `${ref.sessionId}.jsonl`), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
    const allowPendingCommand = async (command: string) => {
      const snapshot = await rpc('feed.snapshot', { ref }) as Results['feed.snapshot'];
      const pending = snapshot.items.filter(item => item.kind === 'permission' && item.state === 'pending');
      if (!pending.length) return;
      expect(pending).toHaveLength(1);
      const permission = pending[0]!;
      expect(permission).toMatchObject({ toolName: 'Bash', toolInput: { command } });
      if (permission.kind !== 'permission') throw new Error('Expected a permission card');
      expect(await rpc('feed.decide', { ref, cardId: permission.cardId, decision: { kind: 'permission', behavior: 'allow' } }))
        .toMatchObject({ applied: true });
    };
    expect(store.state().sharedSeq).toBeNull();
    expect(JSON.stringify(await history(ownerChat))).toContain(PRIVATE_PROMPT);
    releasePrivate!();
    await vi.waitFor(async () => {
      expect(await rpc('guest.invite.status', { ref })).toMatchObject({ state: 'active' });
    }, { timeout: 30_000, interval: 50 });
    const boundary = await history(guest);
    expect(boundary).toHaveLength(1);
    expect(boundary[0]).toMatchObject({ author: { kind: 'system' }, text: 'Synthetic guest joined' });
    const message = { type: 'chat.send', clientMsgId: 'same-id-two-authors', text: SHARED_TEXT, attachmentIds: [] } as const;
    const [ownerAck, guestAck] = await Promise.all([ownerChat({ ...message, attachmentIds: [] }), guest({ ...message, attachmentIds: [] })]);
    expect(ownerAck).toMatchObject({ type: 'chat.ack', clientMsgId: message.clientMsgId });
    expect(guestAck).toMatchObject({ type: 'chat.ack', clientMsgId: message.clientMsgId });
    if (ownerAck.type !== 'chat.ack' || guestAck.type !== 'chat.ack') throw new Error('Both authors must receive an acknowledgement');
    expect(ownerAck.id).not.toBe(guestAck.id);
    expect(ownerAck.seq).not.toBe(guestAck.seq);
    const ownerReceipt = { type: 'chat.ack', clientMsgId: message.clientMsgId, id: ownerAck.id, seq: ownerAck.seq };
    const guestReceipt = { type: 'chat.ack', clientMsgId: message.clientMsgId, id: guestAck.id, seq: guestAck.seq };
    expect(await ownerChat({ ...message, attachmentIds: [] })).toMatchObject(ownerReceipt);
    expect(await guest({ ...message, attachmentIds: [] })).toMatchObject(guestReceipt);
    await vi.waitFor(async () => {
      expect((await history(guest)).filter(item => item.author.kind === 'agent').map(item => item.text)).toEqual(finals);
    }, { timeout: 45_000, interval: 100 });
    const shared = await history(guest);
    expect(shared).toHaveLength(5);
    const ownerHistory = await history(ownerChat);
    expect(ownerHistory.filter(item => item.seq >= boundary[0]!.seq)).toEqual(shared);
    expect(JSON.stringify(ownerHistory)).toContain(PRIVATE_PROMPT);
    expect(JSON.stringify(ownerHistory)).toContain(PRIVATE_REPLY);
    const humans = shared.filter(item => item.author.kind === 'owner' || item.author.kind === 'guest');
    expect(humans).toHaveLength(2);
    expect(humans.find(item => item.id === ownerAck.id)).toMatchObject({ seq: ownerAck.seq, author: { kind: 'owner' }, text: SHARED_TEXT });
    expect(humans.find(item => item.id === guestAck.id)).toMatchObject({ seq: guestAck.seq, author: { kind: 'guest', name: 'Synthetic guest' }, text: SHARED_TEXT });
    expect(shared.filter(item => item.author.kind === 'agent').map(item => item.replyTo)).toEqual(humans.map(item => item.id));
    expect(new Set(shared.map(item => item.id)).size).toBe(shared.length);
    expect(shared.map(item => item.seq)).toEqual([...shared.map(item => item.seq)].sort((a, b) => a - b));
    // Повтор доставки не создаёт ещё одну реплику или новый ход CLI.
    expect(await ownerChat({ ...message, attachmentIds: [] })).toMatchObject({ ...ownerReceipt, delivery: 'done' });
    expect(await guest({ ...message, attachmentIds: [] })).toMatchObject({ ...guestReceipt, delivery: 'done' });
    expect(await history(guest)).toEqual(shared);
    expect(await guest({ type: 'guest.resume', afterSeq: 0 })).toMatchObject({ type: 'chat.history', messages: shared, hasMore: false });
    expect(await guest({ type: 'chat.history', afterSeq: boundary[0]!.seq, limit: 100 })).toMatchObject({ type: 'chat.history', messages: shared.slice(1), hasMore: false });
    expect(lab.requests).toHaveLength(3);
    await vi.waitFor(async () => expect((await hookEvents()).filter(event => event.hook_event_name === 'Stop')).toHaveLength(3), { timeout: 5000 });
    const events = await hookEvents();
    const prompts = events.filter(event => event.hook_event_name === 'UserPromptSubmit');
    const stops = events.filter(event => event.hook_event_name === 'Stop');
    expect(prompts).toHaveLength(3);
    expect(stops).toHaveLength(3);
    expect(prompts.every(event => typeof event.prompt_id === 'string' && event.prompt_id.length > 0)).toBe(true);
    expect(new Set(prompts.map(event => event.prompt_id)).size).toBe(3);
    expect(stops.map(event => event.prompt_id)).toEqual(prompts.map(event => event.prompt_id));
    const turns = store.turns().filter(turn => humans.some(item => item.seq === turn.seq));
    expect(turns).toHaveLength(2);
    for (const [index, human] of humans.entries()) {
      const turn = turns.find(item => item.seq === human.seq)!;
      expect(turn).toMatchObject({ outcome: 'done', promptId: prompts[index + 1]!.prompt_id });
      const prompt = JSON.parse(prompts[index + 1]!.prompt as string) as unknown;
      expect(prompt).toEqual({ type: 'parley.guest.turn', id: turn.id, author: human.author, text: SHARED_TEXT, attachmentIds: [] });
      expect(JSON.stringify(lab.requests[index + 1])).toContain(turn.id);
      expect(stops[index + 1]!.last_assistant_message).toBe(finals[index]);
    }
    // G11: тот же клиент загружает и получает материал больше одного кадра.
    expect(material.length).toBeGreaterThan(GUEST_PAYLOAD_MAX_BYTES);
    const attachments = createGuestAttachments(guest);
    expect(await attachments.upload({ attachmentId, mime: 'text/plain', data: material })).toBe(attachmentId);
    expect(await ownerChat({ type: 'attachment.get', attachmentId, index: 0 })).toEqual({ type: 'guest.error', code: 'unavailable' });
    const downloaded = await attachments.get(attachmentId);
    expect(downloaded).toMatchObject({ attachmentId, mime: 'text/plain' });
    expect(Buffer.from(downloaded.data)).toEqual(material);
    expect(createHash('sha256').update(downloaded.data).digest('hex')).toBe(digest);
    const chunks = guestRequests.filter(item => item.type === 'attachment.chunk');
    expect(chunks.map(item => item.index)).toEqual([0, 1, 2]);
    expect(chunks.map(item => Buffer.from(item.data, 'base64').length)).toEqual([
      GUEST_CHUNK_MAX_BYTES, GUEST_CHUNK_MAX_BYTES, material.length - 2 * GUEST_CHUNK_MAX_BYTES,
    ]);
    expect(guestRequests.filter(item => item.type === 'attachment.get').map(item => item.index)).toEqual([0, 1, 2]);
    const attachmentAck = await guest({ type: 'chat.send', clientMsgId: 'synthetic-attachment-turn', text: attachmentText, attachmentIds: [attachmentId] });
    expect(attachmentAck).toMatchObject({ type: 'chat.ack' });
    if (attachmentAck.type !== 'chat.ack') throw new Error('Attachment publication must be acknowledged');
    const ownerMaterial = await createGuestAttachments(ownerChat).get(attachmentId);
    expect(ownerMaterial).toMatchObject({ attachmentId, mime: 'text/plain' });
    expect(Buffer.from(ownerMaterial.data)).toEqual(material);
    expect(createHash('sha256').update(ownerMaterial.data).digest('hex')).toBe(digest);
    await vi.waitFor(async () => {
      expect(materialPath).toBeTruthy();
      await allowPendingCommand(`/usr/bin/wc -c < '${materialPath}' && /usr/bin/shasum -a 256 < '${materialPath}'`);
      expect((await history(guest)).filter(item => item.replyTo === attachmentAck.id)).toEqual([
        expect.objectContaining({ author: expect.objectContaining({ kind: 'agent' }), text: attachmentFinal }),
      ]);
    }, { timeout: 30_000, interval: 100 });
    const withMaterial = await history(guest);
    expect(withMaterial).toHaveLength(7);
    expect(withMaterial.slice(0, shared.length)).toEqual(shared);
    expect(withMaterial.find(item => item.id === attachmentAck.id)).toMatchObject({
      seq: attachmentAck.seq, author: { kind: 'guest', name: 'Synthetic guest' }, text: attachmentText, attachmentIds: [attachmentId], delivery: 'done',
    });
    expect((await history(ownerChat)).filter(item => item.seq >= boundary[0]!.seq)).toEqual(withMaterial);
    const attachmentTurn = store.turns().find(turn => turn.seq === attachmentAck.seq)!;
    expect(attachmentTurn).toMatchObject({ outcome: 'done' });
    await vi.waitFor(async () => expect((await hookEvents()).filter(event => event.hook_event_name === 'Stop')).toHaveLength(4), { timeout: 5000 });
    const attachmentEvents = await hookEvents();
    const attachmentPrompt = attachmentEvents.find(event => event.hook_event_name === 'UserPromptSubmit' && event.prompt_id === attachmentTurn.promptId)!;
    expect(JSON.parse(attachmentPrompt.prompt as string)).toEqual({
      type: 'parley.guest.turn', id: attachmentTurn.id, author: { kind: 'guest', name: 'Synthetic guest' }, text: attachmentText, attachmentIds: [attachmentId],
      materials: [{ attachmentId, mime: 'text/plain', size: material.length, path: materialPath }],
    });
    expect(materialPath).toBeTruthy();
    expect(await readFile(materialPath!)).toEqual(material);
    expect(lab.requests).toHaveLength(5);
    expect(JSON.stringify(lab.requests[3])).toContain(attachmentTurn.id);
    const agentRead = claudeOutputs(lab.requests.slice(3));
    expect(agentRead).toMatch(new RegExp(`\\b${material.length}\\b`));
    expect(agentRead).toContain(digest);
    expect(attachmentEvents.find(event => event.hook_event_name === 'Stop' && event.prompt_id === attachmentTurn.promptId)?.last_assistant_message).toBe(attachmentFinal);

    // G12: правка настоящим CLI по гостевому ходу, затем приватное продолжение и возврат результата.
    const editAck = await guest({ type: 'chat.send', clientMsgId: 'synthetic-edit-turn', text: editText, attachmentIds: [] });
    expect(editAck).toMatchObject({ type: 'chat.ack' });
    if (editAck.type !== 'chat.ack') throw new Error('Guest edit must be acknowledged');
    await vi.waitFor(async () => {
      await allowPendingCommand(editCommand);
      expect((await history(guest)).filter(item => item.replyTo === editAck.id)).toEqual([
        expect.objectContaining({ author: expect.objectContaining({ kind: 'agent' }), text: editFinal }),
      ]);
    }, { timeout: 30_000, interval: 100 });
    expect(await readFile(path.join(runs[0]!.cwd, 'tracked.txt'), 'utf8')).toBe(fixed);
    expect(await ownerState()).toEqual(ownerBefore);
    const withEdit = await history(guest);
    expect(withEdit).toHaveLength(9);
    expect(withEdit.slice(0, withMaterial.length)).toEqual(withMaterial);
    expect(withEdit.find(item => item.id === editAck.id)).toMatchObject({ author: { kind: 'guest', name: 'Synthetic guest' }, text: editText, delivery: 'done' });
    expect((await history(ownerChat)).filter(item => item.seq >= boundary[0]!.seq)).toEqual(withEdit);
    const editTurn = store.turns().find(turn => turn.seq === editAck.seq)!;
    expect(editTurn).toMatchObject({ outcome: 'done' });
    expect(JSON.stringify(lab.requests[5])).toContain(editTurn.id);
    expect(lab.requests).toHaveLength(7);

    const record = records.get(invitation.routeId)!;
    expect(record).not.toHaveProperty('psk');
    expect(await rpc('guest.invite.revoke', { ref })).toEqual({ ok: true });
    expect(await channel.receiveMessage(2000)).toEqual({ type: 'guest.error', code: 'revoked' });
    await expect(channel.receive(2000)).rejects.toThrow('guest');
    await expect(guest(historyRequest)).rejects.toThrow('guest');
    await expect(connectGuest(platform, keys, record, origin)).rejects.toThrow('guest');
    expect(await rpc('guest.invite.status', { ref })).toMatchObject({ state: 'revoked' });
    expect(await rpc('guest.sessions.status', { ref })).toMatchObject({ state: 'revoked', continuation: { available: true }, result: { state: 'none' } });
    const privateAck = await ownerChat({ type: 'chat.send', clientMsgId: 'synthetic-private-turn', text: privateText, attachmentIds: [] });
    expect(privateAck).toMatchObject({ type: 'chat.ack' });
    if (privateAck.type !== 'chat.ack') throw new Error('Private owner turn must be acknowledged');
    await vi.waitFor(async () => {
      expect((await history(ownerChat)).filter(item => item.replyTo === privateAck.id)).toEqual([
        expect.objectContaining({ author: expect.objectContaining({ kind: 'agent' }), text: privateFinal }),
      ]);
    }, { timeout: 30_000, interval: 100 });
    const privateHistory = await history(ownerChat);
    expect(privateHistory.find(item => item.id === privateAck.id)).toMatchObject({ author: { kind: 'owner' }, text: privateText, delivery: 'done' });
    expect(runs).toHaveLength(1);
    expect(lab.requests).toHaveLength(8);
    const privateTurn = store.turns().find(turn => turn.seq === privateAck.seq)!;
    expect(privateTurn).toMatchObject({ outcome: 'done' });
    expect(JSON.stringify(lab.requests[7])).toContain(privateTurn.id);
    await vi.waitFor(async () => expect((await hookEvents()).filter(event => event.hook_event_name === 'Stop')).toHaveLength(6), { timeout: 5000 });
    const completedEvents = await hookEvents();
    const completedPrompts = completedEvents.filter(event => event.hook_event_name === 'UserPromptSubmit');
    expect(completedPrompts).toHaveLength(6);
    expect(completedPrompts.every(event => typeof event.session_id === 'string' && event.session_id.length > 0)).toBe(true);
    expect(new Set(completedPrompts.map(event => event.session_id)).size).toBe(1);
    for (const [turn, text] of [[editTurn, editFinal], [privateTurn, privateFinal]] as const) {
      expect(completedEvents.find(event => event.hook_event_name === 'Stop' && event.prompt_id === turn.promptId)?.last_assistant_message).toBe(text);
    }

    const finished = await rpc('guest.sessions.finish', { ref }) as GuestOwnerResults['guest.sessions.finish'];
    const branch = `guest/${session.guestLaunch!.copyId.slice('guest-'.length)}`;
    expect(finished).toMatchObject({ state: 'closed', result: { state: 'published', branch, cleanup: 'done' }, continuation: { available: false } });
    expect(await rpc('guest.sessions.status', { ref })).toEqual(finished);
    expect((await readMap(projectPath, ref.workId)).sessions.find(item => item.id === ref.sessionId)?.lifecycle).toBe('closed');
    const branches = (await git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/guest/')).stdout;
    const commit = (await git('rev-parse', branch)).stdout.trim();
    expect(branches).toBe(`refs/heads/${branch} ${commit}\n`);
    expect((await git('rev-list', '--count', `${ownerBefore.head.trim()}..${branch}`)).stdout.trim()).toBe('1');
    expect((await git('rev-parse', `${branch}^`)).stdout).toBe(ownerBefore.head);
    expect((await git('ls-tree', '-r', '--name-only', branch)).stdout).toBe('.gitignore\ntracked.txt\n');
    expect((await git('show', `${branch}:tracked.txt`)).stdout).toBe(fixed);
    const resultPatch = (await git('diff', ownerBefore.head.trim(), branch)).stdout;
    expect(resultPatch).toContain('+# SYNTHETIC_GUEST_FIX');
    expect(resultPatch).not.toContain('SYNTHETIC_OWNER_DIRTY');
    expect(resultPatch).not.toContain('SYNTHETIC_UNCOMMITTED_OWNER_FILE');
    expect(resultPatch).not.toContain(material.toString());
    for (const removed of [runs[0]!.attempt, runs[0]!.cwd, runs[0]!.state, materialPath!]) {
      await expect(lstat(removed)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect(await ownerState()).toEqual(ownerBefore);
    expect(await rpc('guest.sessions.finish', { ref })).toEqual(finished);
    expect((await git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/guest/')).stdout).toBe(branches);
    expect((await git('rev-parse', branch)).stdout.trim()).toBe(commit);
    expect(await ownerState()).toEqual(ownerBefore);
    expect(await history(ownerChat)).toEqual(privateHistory);
    const retainedMaterial = await createGuestAttachments(ownerChat).get(attachmentId);
    expect(Buffer.from(retainedMaterial.data)).toEqual(material);
    expect(createHash('sha256').update(retainedMaterial.data).digest('hex')).toBe(digest);
    await expect(connectGuest(platform, keys, record, origin)).rejects.toThrow('guest');
    expect(lab.requests).toHaveLength(8);
    for (const localPath of [root, materialPath!, runs[0]!.attempt]) {
      expect(guestBytes.join('\n')).not.toContain(localPath);
      expect(ownerChatBytes.join('\n')).not.toContain(localPath);
      expect(JSON.stringify(finished)).not.toContain(localPath);
      expect(resultPatch).not.toContain(localPath);
    }
    expect(lab.requests.every(request => claudeTools(request).every(tool => !tool.startsWith('mcp__')))).toBe(true);
    expect(new Set(lab.hits.map(hit => hit.authorization).filter(Boolean))).toEqual(new Set([`Bearer ${FAKE_TOKEN}`]));
    const hostKeys = JSON.parse(await readFile(path.join(home, 'remote/keys.json'), 'utf8')) as { hsPriv: string };
    const guestPayloads = guestBytes.join('\n');
    const secrets = [PRIVATE_PROMPT, PRIVATE_REPLY, privateText, privateFinal, FAKE_TOKEN, hostKeys.hsPriv, invitation.psk, record.privateKey,
      await readFile(host.paths.token, 'utf8'), runs[0]!.env.PARLEY_HOOK_TOKEN!, projectPath, userHome, runs[0]!.state];
    for (const secret of secrets) {
      expect(secret).toBeTruthy();
      expect(guestPayloads).not.toContain(secret);
      expect(JSON.stringify(finished)).not.toContain(secret);
      expect(resultPatch).not.toContain(secret);
    }
    const relayPayloads = Buffer.concat(observed);
    expect(observed.some(bytes => bytes.includes(Buffer.from('guest.register')))).toBe(true);
    for (const secret of [...secrets, SHARED_TEXT, ...finals, attachmentText, attachmentFinal, editText, editFinal, materialPath!, digest, ...chunks.map(item => item.data)]) expect(relayPayloads.includes(Buffer.from(secret))).toBe(false);
    for (const secret of [hostKeys.hsPriv, invitation.psk, record.privateKey]) expect(relayPayloads.includes(Buffer.from(secret, 'base64url'))).toBe(false);
    expect(await readFile(path.join(home, 'remote/devices.json'), 'utf8')).toBe('{"v":1,"devices":[]}\n');
  }, 120_000);
});
