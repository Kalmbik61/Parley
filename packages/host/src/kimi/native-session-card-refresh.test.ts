import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { FeedDecision } from '@parley/core';
import type { KimiRequest, SessionRef } from '@parley/protocol';
import { expect, it, vi } from 'vitest';
import { fakePty } from '../../test/fake-pty.js';
import { workspaceKey } from './date-provenance.js';
import { createKimiNativeSession } from './native-session.js';

const ref: SessionRef = { projectPath: '/tmp/project', workId: 'w-01', sessionId: 's-01' };
const id = 'session_00000000-0000-4000-8000-000000000001';
const poll = { interval: 20, timeout: 2_000 };
const settle = () => new Promise(resolve => setTimeout(resolve, 400));

const approval = (selected: number) => [
  '   ▶ Approve fixture?',
  '   Approve fixture',
  ...['Approve once', 'Approve for this session', 'Reject', 'Reject with feedback']
    .map((name, index) => `${index === selected ? '   ▶ ' : '     '}${index + 1}. ${name}`),
];
const question = ['? Which marker?', '→ [1] Alpha', '[2] Beta'];
const review = ['Q  Which marker?', '→ Beta', 'Ready to submit your answers?', '→ [1] Submit'];

async function fixture(
  interaction: 'approval' | 'question',
  check: (f: {
    pty: ReturnType<typeof fakePty>; cards: () => KimiRequest[];
    resize: () => void; raw: () => void;
    decide: (decision: FeedDecision) => Promise<unknown>;
  }) => Promise<void>,
) {
  const home = await mkdtemp(join(tmpdir(), 'parley-kimi-card-refresh-'));
  const file = join(home, 'sessions', workspaceKey(home), id, 'agents', 'main', 'wire.jsonl');
  const pty = fakePty();
  pty.startedAt = Date.now();
  let inputRevision = 0;
  let rawRevision = 0;
  let start: (ref: SessionRef) => void = () => {};
  const get = pty.manager.get;
  pty.manager.get = target => {
    const handle = get(target);
    return handle === undefined ? undefined : { ...handle, kimiNative: true, generation: 'refresh-generation',
      inputRevision: () => inputRevision, rawInputRevision: () => rawRevision };
  };
  const on = pty.manager.on;
  pty.manager.on = ((event: string, listener: never) => {
    if (event === 'start') start = listener;
    return on(event as 'draft', listener);
  }) as typeof on;
  const requests = vi.fn();
  const native = createKimiNativeSession({
    pty: pty.manager, log: { warn: vi.fn() }, bind: vi.fn(), bootstrap: vi.fn(), event: vi.fn(),
    reset: vi.fn(), requests, activity: vi.fn(), startupFailed: vi.fn(), readyChanged: vi.fn(), fence: vi.fn(),
  });
  const cards = (): KimiRequest[] => requests.mock.lastCall?.[1] ?? [];
  const row = (type: string, data = {}) => JSON.stringify({ type, agentId: 'main', time: Date.now(), ...data }) + '\n';
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ type: 'metadata', protocol_version: '1.5', min_protocol_version: '1.5' }) + '\n');
    await native.prepare(ref, { cwd: home, home }, id, '');
    pty.screen = interaction === 'approval' ? approval(0) : question;
    start(ref);
    await appendFile(file, row('interaction.request', interaction === 'approval'
      ? { id: 'req-1', kind: 'approval', request: { action: 'Approve fixture', toolCallId: 'call-1' } }
      : { id: 'req-1', kind: 'question', request: { toolCallId: 'call-1',
        questions: [{ question: 'Which marker?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }] } }));
    await expect.poll(cards, poll).toHaveLength(1);
    await check({ pty, cards, resize: () => { inputRevision++; }, raw: () => { inputRevision++; rawRevision++; },
      decide: decision => native.decide(ref, 'req-1', decision) });
  } finally {
    native.abort(ref);
    await rm(home, { recursive: true, force: true });
  }
}

const allow = { kind: 'permission', behavior: 'allow', optionId: '2' } satisfies FeedDecision;
const pick = { kind: 'question', answers: { 'Which marker?': 'Beta' }, values: { answer: 'Beta' } } satisfies FeedDecision;

it('applies an approval after a resize and a repaint of the same menu', async () => {
  await fixture('approval', async f => {
    f.resize();
    f.pty.screen = [...approval(0)];
    await settle();
    expect(await f.decide(allow)).toEqual({ applied: true, state: 'pending' });
    expect(f.pty.writes).toEqual(['2']);
  });
});

it('applies an approval after the Terminal moved the selection and the screen was re-read', async () => {
  await fixture('approval', async f => {
    f.raw();
    f.pty.screen = approval(2);
    await settle();
    expect(await f.decide(allow)).toEqual({ applied: true, state: 'pending' });
    expect(f.pty.writes).toEqual(['2']);
  });
});

it('applies a question after a resize and a repaint of the same menu', async () => {
  await fixture('question', async f => {
    f.resize();
    f.pty.screen = [...question];
    await settle();
    const write = f.pty.manager.write;
    f.pty.manager.write = (target, key) => {
      write(target, key);
      if (key === '2') f.pty.screen = review;
    };
    expect(await f.decide(pick)).toEqual({ applied: true, state: 'pending' });
    expect(f.pty.writes).toEqual(['2', '\r']);
  });
});

it('still refuses a click when input arrived after the last screen read', async () => {
  await fixture('approval', async f => {
    f.resize();
    expect(await f.decide(allow)).toEqual({ applied: false, state: 'stale' });
    expect(f.pty.writes).toEqual([]);
  });
});

it('does not publish or refresh a request that was already acted on', async () => {
  await fixture('approval', async f => {
    expect(await f.decide(allow)).toEqual({ applied: true, state: 'pending' });
    f.resize();
    f.pty.screen = [...approval(0)];
    await settle();
    await expect.poll(f.cards, poll).toEqual([]);
    expect(await f.decide(allow)).toEqual({ applied: false, state: 'pending' });
    expect(f.pty.writes).toEqual(['2']);
  });
});
