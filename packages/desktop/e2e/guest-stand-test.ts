import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import { test } from 'node:test';
import { createServer } from 'node:tls';
import { promisify } from 'node:util';
import type { GuestClientMessage } from '@parley/protocol/remote';
import { connectGuest, consumeGuestInvitation, type GuestChannel, type GuestRecord, type Platform, type WebSocketLike } from '@parley/remote-client';
import { startGuestStand } from './guest-stand.js';

const exec = promisify(execFile);

// Отдельный Node runner; имя без .test/.spec не попадает в автосбор Playwright.
// Run with: node --import tsx --test packages/desktop/e2e/guest-stand-test.ts
test('manual Russian scenario localizes only disposable UI and honestly handles reports, denial and a fixed edit', { timeout: 180_000 }, async () => {
  const before = { ...process.env };
  const stand = await startGuestStand({ manualDemo: true });
  try {
    assert.deepEqual({ ...process.env }, before);
    assert.equal(JSON.parse(await readFile(stand.home + '/desktop/ui.json', 'utf8')).locale, 'ru');
    const ref = await stand.prepare();
    const chat = (message: GuestClientMessage) => stand.rpc('guest.chat.request', { ref, message });
    const history = async () => {
      const result = await chat({ type: 'chat.history', afterSeq: 0, limit: 100 });
      if (result.type !== 'chat.history') throw new Error('history missing');
      return result.messages;
    };
    await until(async () => (await history()).some(m => m.author.kind === 'agent' && m.text.includes('Подготовка учебной пробы завершена')));
    assert.equal(JSON.stringify(await history()).includes('SYNTHETIC_PRIVATE'), false);
    const attachmentIds = ['manual-report-one', 'manual-report-two'];
    for (const attachmentId of attachmentIds) {
      const bytes = Buffer.from('Учебный отчёт: ошибка сохранения');
      assert.equal((await chat({ type: 'attachment.start', attachmentId, mime: 'text/plain', size: bytes.length })).type, 'attachment.ack');
      assert.equal((await chat({ type: 'attachment.chunk', attachmentId, index: 0, data: bytes.toString('base64') })).type, 'attachment.ack');
      assert.equal((await chat({ type: 'attachment.complete', attachmentId })).type, 'attachment.ack');
    }
    await chat({ type: 'chat.send', clientMsgId: 'manual-report', text: 'Кнопка Сохранить показывает ошибку', attachmentIds });
    await until(async () => (await history()).some(m => m.author.kind === 'agent' && m.text.includes('описание и 2 вложения') && m.text.includes('Модель материалы не анализировала')));
    assert.equal(await readFile(stand.projectPath + '/tracked.txt', 'utf8'), 'initial\n');
    for (const behavior of ['deny', 'allow'] as const) {
      await chat({ type: 'chat.send', clientMsgId: `manual-${behavior}`, text: 'исправь', attachmentIds: [] });
      let cardId = '';
      await until(async () => {
        const feed = await stand.rpc('feed.snapshot', { ref });
        const card = feed.items.find(item => item.kind === 'permission' && item.state === 'pending');
        if (card?.kind !== 'permission') return false;
        assert.equal((card.toolInput as { command: string }).command, "printf '# SYNTHETIC_GUEST_FIX\\n' >> tracked.txt");
        cardId = card.cardId;
        return true;
      });
      assert.equal((await stand.rpc('feed.decide', { ref, cardId, decision: { kind: 'permission', behavior } })).applied, true);
      const expected = behavior === 'deny' ? 'Владелец отклонил разрешение' : 'Учебная правка выполнена';
      await until(async () => {
        const last = (await history()).at(-1);
        if (last?.author.kind !== 'agent') return false;
        assert.ok(last.text.includes(expected), `Unexpected ${behavior} reply: ${last.text}`);
        return true;
      });
    }
    const finished = await stand.rpc('guest.sessions.finish', { ref });
    assert.equal(finished.result.state, 'published');
    const fixed = await exec('/usr/bin/git', ['-C', stand.projectPath, 'show', `${finished.result.branch}:tracked.txt`], { env: stand.electronEnv });
    assert.equal(fixed.stdout, 'initial\n# SYNTHETIC_GUEST_FIX\n');
    assert.equal(await readFile(stand.projectPath + '/tracked.txt', 'utf8'), 'initial\n');
  } finally { await stand.close(); }
  await assert.rejects(access(stand.root));
});

test('isolated real Host, Bridge and CLI accept free text and require owner approval for a fixed edit', { timeout: 180_000 }, async () => {
  const before = { ...process.env };
  const stand = await startGuestStand();
  try {
    assert.deepEqual({ ...process.env }, before);
    assert.equal(JSON.parse(await readFile(stand.home + '/desktop/ui.json', 'utf8')).locale, 'en');
    assert.equal(stand.electronEnv.PARLEY_HOME, stand.home);
    assert.equal(stand.electronEnv.HOME, stand.userHome);
    assert.equal(stand.electronEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(stand.electronEnv.SSH_AUTH_SOCK, undefined);
    const works = await stand.rpc('works.list', {});
    assert.equal(works.entries.length, 1);
    assert.equal(works.entries[0]?.map.work.id, stand.workId);
    const ref = await stand.prepare();
    const chat = (message: GuestClientMessage) => stand.rpc('guest.chat.request', { ref, message });
    const history = async () => {
      const result = await chat({ type: 'chat.history', afterSeq: 0, limit: 100 });
      assert.equal(result.type, 'chat.history');
      if (result.type !== 'chat.history') throw new Error('history missing');
      return result.messages;
    };
    await until(async () => (await history()).some(m => m.author.kind === 'agent' && m.text.includes('Private preparation ready')));
    assert.equal((await stand.rpc('guest.sessions.status', { ref })).state, 'prepared');
    await chat({ type: 'chat.send', clientMsgId: 'free-text', text: 'Почему кнопка синяя?', attachmentIds: [] });
    await until(async () => (await history()).some(m => m.author.kind === 'agent' && m.text.includes('Почему кнопка синяя?')));
    assert.equal(await readFile(stand.projectPath + '/tracked.txt', 'utf8'), 'initial\n');
    await chat({ type: 'chat.send', clientMsgId: 'fix-text', text: 'исправь; touch SHOULD_NEVER_EXIST', attachmentIds: [] });
    let cardId = '';
    await until(async () => {
      const feed = await stand.rpc('feed.snapshot', { ref });
      const pending = feed.items.find(item => item.kind === 'permission' && item.state === 'pending');
      if (pending?.kind !== 'permission') return false;
      assert.deepEqual(pending.toolInput, { command: "printf '# SYNTHETIC_GUEST_FIX\\n' >> tracked.txt", description: 'Lab step' });
      cardId = pending.cardId;
      return true;
    });
    assert.equal(await readFile(stand.projectPath + '/tracked.txt', 'utf8'), 'initial\n');
    assert.equal((await stand.rpc('feed.decide', { ref, cardId, decision: { kind: 'permission', behavior: 'allow' } })).applied, true);
    await until(async () => (await history()).some(m => m.author.kind === 'agent' && m.text.includes('Fixed tracked.txt')));
    const finished = await stand.rpc('guest.sessions.finish', { ref });
    assert.equal(finished.result.state, 'published');
    const fixed = await exec('/usr/bin/git', ['-C', stand.projectPath, 'show', `${finished.result.branch}:tracked.txt`], { env: stand.electronEnv });
    assert.equal(fixed.stdout, 'initial\n# SYNTHETIC_GUEST_FIX\n');
    const files = await exec('/usr/bin/git', ['-C', stand.projectPath, 'ls-tree', '-r', '--name-only', finished.result.branch!], { env: stand.electronEnv });
    assert.equal(files.stdout, '.gitignore\ntracked.txt\n');
    assert.equal(await readFile(stand.projectPath + '/tracked.txt', 'utf8'), 'initial\n');
    const planner = await stand.prepare({ role: 'planner', label: 'Synthetic planner' });
    await stand.rpc('guest.chat.request', { ref: planner, message: { type: 'chat.send', clientMsgId: 'read-only', text: 'fix tracked.txt', attachmentIds: [] } });
    await until(async () => {
      const result = await stand.rpc('guest.chat.request', { ref: planner, message: { type: 'chat.history', afterSeq: 0, limit: 100 } });
      return result.type === 'chat.history' && result.messages.some(m => m.author.kind === 'agent' && m.text.includes('Read-only'));
    });
    const feed = await stand.rpc('feed.snapshot', { ref: planner });
    assert.equal(feed.items.some(item => item.kind === 'permission' && item.state === 'pending'), false);
    assert.equal((await stand.rpc('guest.sessions.finish', { ref: planner })).result.state, 'empty');
  } finally {
    await stand.close();
    await stand.close();
  }
  await assert.rejects(access(stand.root));
});

test('TLS frontRelay carries a named guest over real WSS/Noise without changing global trust', { timeout: 120_000 }, async () => {
  const tlsRoot = await mkdtemp('/tmp/gs-tls-');
  const before = process.env.NODE_EXTRA_CA_CERTS;
  const sockets = new Set<import('node:net').Socket>();
  let front: ReturnType<typeof createServer> | undefined;
  let channel: GuestChannel | undefined;
  let stand: Awaited<ReturnType<typeof startGuestStand>> | undefined;
  try {
    await exec('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=Guest stand test',
      '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', tlsRoot + '/key.pem', '-out', tlsRoot + '/ca.pem']);
    stand = await startGuestStand({ frontRelay: async targetPort => {
      front = createServer({ key: await readFile(tlsRoot + '/key.pem'), cert: await readFile(tlsRoot + '/ca.pem') }, socket => {
        const target = createConnection(targetPort, '127.0.0.1');
        sockets.add(socket); sockets.add(target);
        socket.on('error', () => target.destroy()); target.on('error', () => socket.destroy());
        socket.on('close', () => { sockets.delete(socket); target.destroy(); });
        target.on('close', () => { sockets.delete(target); socket.destroy(); });
        socket.pipe(target).pipe(socket);
      });
      await new Promise<void>(resolve => front!.listen(0, '127.0.0.1', resolve));
      const address = front.address();
      if (!address || typeof address === 'string') throw new Error('TLS forwarder missing');
      return { relay: `wss://127.0.0.1:${address.port}`, caFile: tlsRoot + '/ca.pem' };
    } });
    assert.equal(process.env.NODE_EXTRA_CA_CERTS, before);
    const ref = await stand.prepare();
    const origin = 'https://guest.example.test';
    const issued = await stand.rpc('guest.invite.create', { ref, guestName: 'Synthetic visitor', expiresAt: Date.now() + 120_000, webOrigin: origin });
    const invitation = consumeGuestInvitation({ href: issued.url, origin, replaceUrl: url => assert.equal(url, origin + '/') }, origin, Date.now());
    const records = new Map<string, GuestRecord>();
    const { WebSocket } = createRequire(new URL('../../remote/package.json', import.meta.url))('ws') as {
      WebSocket: new (url: string, options: { origin: string; ca: Buffer }) => WebSocketLike;
    };
    const ca = await readFile(tlsRoot + '/ca.pem');
    const still = <T>(value: T) => ({ get: () => value, subscribe: () => () => {} });
    const platform: Platform = {
      keyStore: { list: async () => [], put: async () => { throw new Error('Phone storage touched'); }, remove: async () => { throw new Error('Phone storage touched'); } },
      openSocket(url) { assert.equal(new URL(url).protocol, 'wss:'); assert.equal(new URL(url).host, stand!.relay); return new WebSocket(url, { origin, ca }); },
      random: n => randomBytes(n), now: Date.now, appState: still('active' as const), network: still({ online: true, kind: 'wifi' }),
      setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: timer => clearTimeout(timer as NodeJS.Timeout), allowLocalRelay: true,
    };
    channel = await connectGuest(platform, { get: async id => records.get(id) ?? null, put: async record => { records.set(record.routeId, record); }, remove: async id => { records.delete(id); } }, invitation, origin);
    const guest = async (message: GuestClientMessage) => {
      channel!.send(new TextEncoder().encode(JSON.stringify(message)));
      return JSON.parse(new TextDecoder().decode(await channel!.receive(10_000))) as { type: string; state?: string; messages?: Array<{ author: { kind: string; name: string }; text: string }> };
    };
    assert.equal((await guest({ type: 'guest.hello', protocol: 1 })).type, 'guest.capabilities');
    await guest({ type: 'guest.enter' });
    await until(async () => (await stand!.rpc('guest.invite.status', { ref })).state === 'active');
    const initial = await guest({ type: 'chat.history', afterSeq: 0, limit: 100 });
    assert.equal(JSON.stringify(initial).includes('SYNTHETIC_PRIVATE'), false);
    assert.equal((await guest({ type: 'chat.send', clientMsgId: 'guest-free-text', text: 'Свободная реплика гостя', attachmentIds: [] })).type, 'chat.ack');
    await until(async () => {
      const history = await guest({ type: 'chat.history', afterSeq: 0, limit: 100 });
      assert.equal(JSON.stringify(history).includes('SYNTHETIC_PRIVATE'), false);
      const visitor = history.messages?.find(m => m.author.kind === 'guest');
      if (visitor) assert.equal(visitor.author.name, 'Synthetic visitor');
      return history.messages?.some(m => m.author.kind === 'agent' && m.text.includes('Synthetic visitor: Свободная реплика гостя')) === true;
    });
    assert.equal((await guest({ type: 'chat.send', clientMsgId: 'guest-fix', text: 'fix tracked.txt; touch SHOULD_NEVER_EXIST', attachmentIds: [] })).type, 'chat.ack');
    await until(async () => {
      const feed = await stand!.rpc('feed.snapshot', { ref });
      const pending = feed.items.find(item => item.kind === 'permission' && item.state === 'pending');
      if (pending?.kind !== 'permission') return false;
      assert.equal((pending.toolInput as { command: string }).command, "printf '# SYNTHETIC_GUEST_FIX\\n' >> tracked.txt");
      assert.equal(await readFile(stand!.projectPath + '/tracked.txt', 'utf8'), 'initial\n');
      assert.equal((await stand!.rpc('feed.decide', { ref, cardId: pending.cardId, decision: { kind: 'permission', behavior: 'allow' } })).applied, true);
      return true;
    });
    await until(async () => {
      const history = await guest({ type: 'chat.history', afterSeq: 0, limit: 100 });
      return history.messages?.some(m => m.author.kind === 'agent' && m.text.includes('Fixed tracked.txt')) === true;
    });
    const finished = await stand.rpc('guest.sessions.finish', { ref });
    assert.equal(finished.result.state, 'published');
    const fixed = await exec('/usr/bin/git', ['-C', stand.projectPath, 'show', `${finished.result.branch}:tracked.txt`], { env: stand.electronEnv });
    assert.equal(fixed.stdout, 'initial\n# SYNTHETIC_GUEST_FIX\n');
    const files = await exec('/usr/bin/git', ['-C', stand.projectPath, 'ls-tree', '-r', '--name-only', finished.result.branch!], { env: stand.electronEnv });
    assert.equal(files.stdout, '.gitignore\ntracked.txt\n');
  } finally {
    channel?.close();
    await stand?.close();
    for (const socket of sockets) socket.destroy();
    if (front) await new Promise<void>(resolve => front!.close(() => resolve()));
    await rm(tlsRoot, { recursive: true, force: true });
  }
});

async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 40_000;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error('Stand condition did not become true');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
