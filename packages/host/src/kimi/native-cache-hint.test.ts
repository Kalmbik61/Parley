import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FeedDecision } from '@parley/core';
import type { KimiRequest, SessionRef } from '@parley/protocol';
import { expect, it, vi } from 'vitest';
import { fakePty } from '../../test/fake-pty.js';
import { cacheChoices, cacheCost, cacheDescriptions, cacheScreen, cacheTitle, cacheViewport } from '../../test/kimi-cache-hint.js';
import { kimiInteraction } from '../feed/kimi-interactions.js';
import { kimiCacheHintMenu } from './native-screen.js';
import { createKimiNativeSession } from './native-session.js';

const ref: SessionRef = { projectPath: '/tmp/project', workId: 'w-01', sessionId: 's-01' };
const sessionId = 'session_00000000-0000-4000-8000-000000000001';
const nextId = 'session_00000000-0000-4000-8000-000000000002';
const poll = { interval: 20, timeout: 2_000 };
// Rows of the stock Kimi Code 2.8.1 cache hint at a terminal width; a row longer than the width ends in `...`.
const captures: Record<string, string[]> = Object.fromEntries([48, 64, 80, 110].map(width => {
  const fit = (row: string) => row.length > width - 1 ? row.slice(0, width - 4) + '...' : row;
  const rule = ' ' + '─'.repeat(width - 2);
  const context = 'context: 1% (83/32k)';
  return [width, [
    ' ● Local reply.', '', rule,
    '  This session has been idle for 1m and is ~83 tokens.', '  ↑↓ navigate · Enter select · Esc cancel', ' ',
    `  ${cacheCost}`,
    ...cacheChoices.map((label, i) => `   ${i === 0 ? '❯' : ' '} ${label}` +
      (cacheDescriptions[i] ? ' '.repeat(24 - label.length) + cacheDescriptions[i] : '')),
    ' ', rule, ' '.repeat(width - 1 - context.length) + context,
  ].map(fit)];
}));

it.each([48, 64, 80, 110])('recognizes the stock %i-column cache hint with its visible title and full warning', width => {
  const title = width === 48 ? 'This session has been idle for 1m and is ~...'
    : 'This session has been idle for 1m and is ~83 tokens.';
  expect(kimiCacheHintMenu(captures[width]!)).toMatchObject({ title, detail: cacheCost, options: cacheChoices, selected: 0 });
});

it.each([
  'This session has been idle for 1m and is ~8...',
  'This session has been idle for 1m and is ~83 tok...',
  'This session has been idle for 1m and is ~12....',
  'This session has been idle for 1m and is ~12.5k t...',
  'This session has been idle for 12h 34m and is...',
  'This session has been idle for 12h 34m and...',
  'This session has been idle for 12h 34m...',
])('preserves a valid partial stock title: %s', title => {
  const screen = captures[48]!.map(line => line.includes('This session has been idle') ? title : line);
  expect(kimiCacheHintMenu(screen)).toMatchObject({ title, detail: cacheCost, options: cacheChoices, selected: 0 });
});

it.each([
  'This session has been idle for 0m and is ~8...',
  'This session has been idle for 12h 3...',
  'This session has been idle for 1m unrelated...',
  'This session has been idle for 1m and is ~8 nope...',
  'This session has been idle for 1m and is ~12.k...',
  'This session has been idle for 1m and is ~83 tokenz...',
  'This session has been idle for 1m and is ~83 tok',
])('rejects an invalid partial stock title: %s', title => {
  const screen = captures[48]!.map(line => line.includes('This session has been idle') ? title : line);
  expect(kimiCacheHintMenu(screen)).toBeUndefined();
});

it.each([48, 64])('rejects incomplete or altered controls in the %i-column capture', width => {
  const screen = captures[width]!;
  const title = screen.findIndex(line => line.includes('This session has been idle'));
  for (const label of cacheChoices) {
    const row = screen.findIndex(line => line.includes(label));
    expect(kimiCacheHintMenu(screen.toSpliced(row, 1))).toBeUndefined();
    expect(kimiCacheHintMenu(screen.map(line => line.replace(label, label.slice(0, -3) + '...')))).toBeUndefined();
  }
  for (const changed of [
    screen.map(line => line.replace('❯', ' ')),
    screen.map(line => line.replace('Esc cancel', 'Esc ...')),
    screen.map(line => line.replace('Cache expired — the next message re-sends', 'Cache expired — a different message')),
    screen.map(line => line.includes('Cache expired') ? 'Cache expired — the next message re-sends fake...' : line),
    screen.map(line => line.replace(/─/g, ' ')),
    screen.toSpliced(title, 1, 'This session has been idle for ...'),
    screen.toSpliced(title, 1, 'This session has been idle for 1m and is ~oops...'),
  ]) expect(kimiCacheHintMenu(changed)).toBeUndefined();
});

it.each([48, 64])('confirms all four exact choices from the %i-column capture after observing each repaint', async width => {
  for (const choice of cacheChoices) await fixture(async f => {
    const screen = captures[width]!;
    const first = screen.findIndex(line => line.includes(cacheChoices[0]!));
    const repaint = (selected: number) => screen.map((line, index) => {
      const unmarked = line.replace('❯', ' ');
      return index === first + selected ? unmarked.replace('     ', '   ❯ ') : unmarked;
    });
    f.pty.screen = repaint(0);
    await expect.poll(f.cards, poll).toHaveLength(1);
    const write = f.pty.manager.write;
    let selected = 0;
    f.pty.manager.write = (target, key) => {
      write(target, key);
      if (key === '\x1b[B') f.pty.screen = repaint(++selected);
      if (key === '\r') f.pty.screen = [];
    };
    expect(await f.answer(choice)).toEqual({ applied: true, state: 'answered' });
    expect(f.pty.writes).toEqual([...Array(cacheChoices.indexOf(choice)).fill('\x1b[B'), '\r']);
  });
});

it('keeps the visible truncated warning in the menu identity', () => {
  const screen = captures[64]!;
  const expanded = screen.map(line => line.includes('Cache expired') ? cacheCost : line);
  expect(kimiCacheHintMenu(screen)?.fingerprint).not.toBe(kimiCacheHintMenu(expanded)?.fingerprint);
});

it.each([48, 64])('projects the %i-column hint with one title and complete option descriptions', async width => {
  await fixture(async f => {
    f.pty.screen = [...captures[width]!];
    await expect.poll(f.cards, poll).toHaveLength(1);
    const interaction = kimiInteraction(f.card(), '2026-12-02T00:00:00Z');
    expect(interaction?.card).toMatchObject({ kind: 'question', formPrompt: cacheCost,
      questions: [{ question: width === 48 ? 'This session has been idle for 1m and is ~...'
        : 'This session has been idle for 1m and is ~83 tokens.',
      options: cacheChoices.map((label, i) => ({ value: label, label, description: cacheDescriptions[i] ?? null })),
      }],
    });
    expect(await f.answer('Compact and cont...')).toEqual({ applied: false, state: 'pending' });
    expect(f.pty.writes).toEqual([]);
    f.resize();
    expect(await f.answer(cacheChoices[0]!)).toEqual({ applied: false, state: 'stale' });
    expect(f.pty.writes).toEqual([]);
  });
});

it('recognizes only a complete stock cache dialog with one observed highlight', () => {
  const menu = kimiCacheHintMenu(cacheScreen(2));
  expect(menu).toMatchObject({ title: cacheTitle, detail: expect.stringContaining(cacheCost), options: cacheChoices, selected: 2 });
  expect(kimiCacheHintMenu(cacheScreen(0))?.fingerprint).toBe(menu?.fingerprint);
  for (const screen of [
    cacheScreen().slice(1), cacheScreen().slice(0, -1), cacheScreen(-1),
    cacheScreen().toSpliced(6, 1, '  ❯ Start a new session'),
    cacheScreen().toSpliced(5, 2, ...cacheScreen().slice(5, 7).reverse()),
    cacheScreen().toSpliced(4, 1, 'Cache expired'),
    [...cacheScreen(), 'a later prompt'],
    ['A message quotes:', ...cacheScreen()],
    cacheScreen().toSpliced(1, 1, 'Switch model?'),
  ]) expect(kimiCacheHintMenu(screen)).toBeUndefined();
});

it('recognizes the editor replacement below the transcript and above the stock two-line footer', () => {
  expect(kimiCacheHintMenu(cacheViewport(3))).toMatchObject({ selected: 3, options: cacheChoices });
  const narrow = cacheScreen().map(line => /^─+$/.test(line) ? '─'.repeat(80) :
    line.length > 80 ? line.slice(0, 77) + '...' : line);
  expect(kimiCacheHintMenu(narrow)).toMatchObject({ selected: 0 });
  expect(kimiCacheHintMenu([...cacheViewport(), 'a later prompt'])).toBeUndefined();
  expect(kimiCacheHintMenu([...cacheScreen(), '╭──────────╮', '│ >       │', '╰──────────╯',
    ' Always Ask  kimi thinking  /tmp/project', ' context: 5% (12.5k/256k)'])).toBeUndefined();
});

async function fixture(check: (f: {
  pty: ReturnType<typeof fakePty>; native: ReturnType<typeof createKimiNativeSession>;
  bind: ReturnType<typeof vi.fn>;
  cards: () => KimiRequest[]; card: () => KimiRequest; answer: (choice: string, id?: string) => Promise<unknown>;
  raw: () => void; resize: () => void; replace: () => void; hook: (event: string, id?: string) => void;
}) => Promise<void>, id: string | null = sessionId) {
  const home = await mkdtemp(join(tmpdir(), 'parley-kimi-cache-hint-'));
  const pty = fakePty();
  pty.screen = cacheViewport();
  let revision = 0;
  let inputRevision = 0;
  let generation = 'cache-generation';
  let start: (ref: SessionRef) => void = () => {};
  const get = pty.manager.get;
  pty.manager.get = target => {
    const handle = get(target);
    return handle === undefined ? undefined : { ...handle, kimiNative: true, generation,
      inputRevision: () => inputRevision, rawInputRevision: () => revision };
  };
  const on = pty.manager.on;
  pty.manager.on = ((event: string, listener: never) => {
    if (event === 'start') start = listener;
    return on(event as 'draft', listener);
  }) as typeof on;
  const requests = vi.fn();
  const bind = vi.fn();
  const native = createKimiNativeSession({
    pty: pty.manager, log: { warn: vi.fn() }, bind, bootstrap: vi.fn(), event: vi.fn(),
    reset: vi.fn(), requests, activity: vi.fn(), startupFailed: vi.fn(), readyChanged: vi.fn(), fence: vi.fn(),
  });
  const cards = (): KimiRequest[] => requests.mock.lastCall?.[1] ?? [];
  const card = () => cards()[0]!;
  const hook = (event: string, hookId = sessionId) => { native.onHook(ref, {
    client_type: 'kimi_code_cli', cwd: home, session_id: hookId, hook_event_name: event,
  }); };
  const answer = (choice: string, requestId = card().id) => native.decide(ref, requestId, {
    kind: 'question', answers: { [cacheTitle]: choice }, values: { answer: choice },
  } satisfies FeedDecision);
  try {
    await native.prepare(ref, { cwd: home, home }, id, '');
    start(ref);
    await check({ pty, native, bind, cards, card, answer, hook,
      raw: () => { revision++; inputRevision++; pty.emitDraft(ref); }, resize: () => { inputRevision++; },
      replace: () => { generation = 'replacement-generation'; } });
  } finally {
    native.abort(ref);
    await rm(home, { recursive: true, force: true });
  }
}

it.each(cacheChoices)('projects and confirms %s without a model or wire request', async choice => {
  await fixture(async f => {
    await expect.poll(f.cards, poll).toHaveLength(1);
    const request = f.card();
    expect(request).toMatchObject({ kind: 'elicitation', message: expect.stringContaining(cacheCost), requestedSchema: {
      properties: { answer: { title: cacheTitle, oneOf: cacheChoices.map((label, i) => ({
        const: label, ...(cacheDescriptions[i] ? { description: cacheDescriptions[i] } : {}),
      })) } },
    } });
    let selected = 0;
    const write = f.pty.manager.write;
    f.pty.manager.write = (target, key) => {
      write(target, key);
      if (key === '\x1b[B') f.pty.screen = cacheScreen(++selected);
      if (key === '\x1b[A') f.pty.screen = cacheScreen(--selected);
      if (key === '\r') {
        f.pty.screen = [];
        if (choice === cacheChoices[1]) f.hook('SessionStart', nextId);
      }
    };
    expect(await f.answer(choice)).toEqual({ applied: true, state: 'answered' });
    expect(f.pty.writes).toEqual([...Array(cacheChoices.indexOf(choice)).fill('\x1b[B'), '\r']);
    await expect.poll(f.cards, poll).toEqual([]);
    if (choice === cacheChoices[1]) expect(f.bind).toHaveBeenCalledWith(ref, expect.anything(), nextId, f.pty.pid, undefined);
    expect(await f.answer(choice, request.id)).toEqual({ applied: false, state: 'stale' });
  });
});

it('navigates upward from the observed highlight and refuses an invented Escape answer', async () => {
  await fixture(async f => {
    f.pty.screen = cacheScreen(3);
    await expect.poll(f.cards, poll).toHaveLength(1);
    expect(await f.answer('Escape')).toEqual({ applied: false, state: 'pending' });
    expect(f.pty.writes).toEqual([]);
    let selected = 3;
    const write = f.pty.manager.write;
    f.pty.manager.write = (target, key) => {
      write(target, key);
      if (key === '\x1b[A') f.pty.screen = cacheScreen(--selected);
    };
    expect(await f.answer(cacheChoices[0]!)).toEqual({ applied: true, state: 'answered' });
    expect(f.pty.writes).toEqual(['\x1b[A', '\x1b[A', '\x1b[A', '\r']);
  });
});

it('allows one answer while awaiting a repaint and checks the row before Enter', async () => {
  await fixture(async f => {
    await expect.poll(f.cards, poll).toHaveLength(1);
    const write = f.pty.manager.write;
    f.pty.manager.write = (target, key) => {
      write(target, key);
      if (key === '\x1b[B') setTimeout(() => { f.pty.screen = cacheScreen(1); }, 10);
    };
    const first = f.answer(cacheChoices[1]!);
    expect(await f.answer(cacheChoices[1]!)).toEqual({ applied: false, state: 'pending' });
    expect(await first).toEqual({ applied: true, state: 'answered' });
    expect(f.pty.writes).toEqual(['\x1b[B', '\r']);
  });
});

it.each(['unexpected highlight', 'partial menu'])('stops navigation after an %s repaint', async change => {
  await fixture(async f => {
    await expect.poll(f.cards, poll).toHaveLength(1);
    const write = f.pty.manager.write;
    f.pty.manager.write = (target, key) => {
      write(target, key);
      f.pty.screen = change === 'partial menu' ? cacheScreen(1).slice(0, -1) : cacheScreen(2);
    };
    expect(await f.answer(cacheChoices[3]!)).toEqual({ applied: false, state: 'stale' });
    expect(f.pty.writes).toEqual(['\x1b[B']);
  });
});

it('leaves a stalled arrow to Terminal instead of sending an unverified Enter', async () => {
  await fixture(async f => {
    await expect.poll(f.cards, poll).toHaveLength(1);
    expect(await f.answer(cacheChoices[1]!)).toEqual({ applied: false, state: 'pending' });
    expect(f.pty.writes).toEqual(['\x1b[B']);
    await expect.poll(f.cards, poll).toEqual([]);
  });
});

it('does not resurrect an answered menu while Enter is waiting for a native repaint', async () => {
  await fixture(async f => {
    await expect.poll(f.cards, poll).toHaveLength(1);
    let selected = 0;
    const write = f.pty.manager.write;
    f.pty.manager.write = (target, key) => {
      write(target, key);
      if (key === '\x1b[B') f.pty.screen = cacheScreen(++selected);
    };
    expect(await f.answer(cacheChoices[3]!)).toEqual({ applied: true, state: 'answered' });
    await expect.poll(f.cards, poll).toEqual([]);
    await new Promise(resolve => setTimeout(resolve, 180));
    expect(f.cards()).toEqual([]);
  });
});

it('does not attach the previous session cache screen to a new native session before repaint', async () => {
  await fixture(async f => {
    await expect.poll(f.cards, poll).toHaveLength(1);
    f.hook('SessionStart', nextId);
    await expect.poll(f.cards, poll).toEqual([]);
    await new Promise(resolve => setTimeout(resolve, 180));
    expect(f.cards()).toEqual([]);
    f.pty.screen = [];
    await new Promise(resolve => setTimeout(resolve, 180));
    f.pty.screen = cacheScreen();
    await expect.poll(f.cards, poll).toHaveLength(1);
  });
});

it.each(['raw', 'resize', 'highlight', 'screen', 'generation', 'pid', 'session', 'exit'] as const)('rejects a stale click after %s changes', async change => {
  await fixture(async f => {
    await expect.poll(f.cards, poll).toHaveLength(1);
    const request = f.card();
    if (change === 'raw') f.raw();
    if (change === 'resize') f.resize();
    if (change === 'highlight') f.pty.screen = cacheScreen(1);
    if (change === 'screen') f.pty.screen = cacheScreen(0, cacheTitle.replace('2h 3m', '3h'));
    if (change === 'generation') f.replace();
    if (change === 'pid') f.pty.pid++;
    if (change === 'session') f.hook('SessionStart', nextId);
    if (change === 'exit') f.pty.emitExit(ref);
    expect(await f.answer(cacheChoices[0]!, request.id)).toEqual({ applied: false, state: 'stale' });
    expect(f.pty.writes).toEqual([]);
  });
});

it('does not confirm after a resize while waiting for the selected row', async () => {
  await fixture(async f => {
    await expect.poll(f.cards, poll).toHaveLength(1);
    const write = f.pty.manager.write;
    f.pty.manager.write = (target, key) => {
      write(target, key);
      setTimeout(() => { f.resize(); f.pty.screen = cacheScreen(1); }, 10);
    };
    expect(await f.answer(cacheChoices[1]!)).toEqual({ applied: false, state: 'stale' });
    expect(f.pty.writes).toEqual(['\x1b[B']);
  });
});

it('rechecks raw input during navigation and never sends Enter after a Terminal choice', async () => {
  await fixture(async f => {
    await expect.poll(f.cards, poll).toHaveLength(1);
    const write = f.pty.manager.write;
    f.pty.manager.write = (target, key) => {
      write(target, key);
      // Terminal chooses/cancels while the host waits for the first arrow repaint.
      setTimeout(() => { f.raw(); f.pty.screen = []; }, 10);
    };
    expect(await f.answer(cacheChoices[3]!)).toEqual({ applied: false, state: 'stale' });
    expect(f.pty.writes).toEqual(['\x1b[B']);
    await expect.poll(f.cards, poll).toEqual([]);
  });
});

it.each(['Enter', 'Escape', 'interrupted screen'])('closes an obsolete card after Terminal %s and gives a new instance a fresh id', async () => {
  await fixture(async f => {
    await expect.poll(f.cards, poll).toHaveLength(1);
    const old = f.card().id;
    f.raw();
    f.pty.screen = [];
    await expect.poll(f.cards, poll).toEqual([]);
    f.pty.screen = cacheScreen();
    await expect.poll(() => f.cards()[0]?.id, poll).not.toBeUndefined();
    expect(f.card().id).not.toBe(old);
    expect(await f.answer(cacheChoices[0]!, old)).toEqual({ applied: false, state: 'stale' });
    expect(f.pty.writes).toEqual([]);
  });
});

it('requires a bound native session and does not publish startup cache lookalikes', async () => {
  await fixture(async f => {
    await new Promise(resolve => setTimeout(resolve, 180));
    expect(f.cards()).toEqual([]);
  }, null);
});
