import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyCodexRecords, applyHookEvent, applyOpencodeMessages, applyQwenRecords, closeFeedTurn, emptyCodexCursor, emptyFeedState,
  emptyOpencodeCursor, emptyQwenCursor, type FeedState,
} from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { grokPrompt, newGrokJournalFold } from '../feed/grok-feed.js';
import { createHumanRequests, type HumanRequests } from './human-request.js';

const REF: SessionRef = { projectPath: '/tmp/project', workId: 'w-01', sessionId: 's-01' };
const POINTER = 'New messages (2) in r-01 "Lab". Call check_inbox.';
const iso = (at: number): string => new Date(at).toISOString();

interface Vendor {
  /** Промпт в ленте вендора: первый в покое начинает ход, посреди хода — вдогонку. */
  prompt(state: FeedState, text: string, at: number): FeedState;
  end(state: FeedState, at: number): FeedState;
}

const stop = (state: FeedState, at: number): FeedState => closeFeedTurn(state, iso(at)).state;
const claude: Vendor = {
  prompt: (state, text, at) => applyHookEvent(state, { hook_event_name: 'UserPromptSubmit', prompt: text }, iso(at)).state,
  end: (state, at) => applyHookEvent(state, { hook_event_name: 'Stop' }, iso(at)).state,
};
const codexEvent = (state: FeedState, at: number, payload: Record<string, unknown>): FeedState =>
  applyCodexRecords(state, [{ ordinal: null, at: iso(at), type: 'event_msg', payload }], emptyCodexCursor()).update.state;
const VENDORS: Record<string, Vendor> = {
  claude: {
    ...claude,
    // Так Claude Code 2.1.358 передаёт вставку; одна строка приходит как есть.
    prompt: (state, text, at) => claude.prompt(state, text.includes('\n')
      ? `\n\n<pasted_content id="7f0c">\n${text}\n</pasted_content id="7f0c">\n` : text, at),
  },
  codex: {
    prompt: (state, text, at) => codexEvent(state.turnStartedAt === null ? codexEvent(state, at, { type: 'task_started' }) : state, at,
      { type: 'item_completed', started_at_ms: at, item: { type: 'UserMessage', id: `u${at}`,
        content: [{ type: 'text', text: /^[/!$]/.test(text) ? `- ${text}` : text }] } }),
    end: (state, at) => codexEvent(state, at, { type: 'task_complete' }),
  },
  qwen: {
    prompt: (state, text, at) => applyQwenRecords(state, [{ uuid: `u${at}`, at: iso(at), type: 'user', provenance: 'real_user', subtype: null,
      parts: [{ text: text.replace(/\t/g, '  ') }], usageMetadata: null, toolCallResult: null }], emptyQwenCursor()).update.state,
    end: stop,
  },
  opencode: {
    prompt: (state, text, at) => applyOpencodeMessages(state, [{ id: `m${at}`, type: 'user', time: { created: at }, text }],
      emptyOpencodeCursor()).update.state,
    end: stop,
  },
  // Как `nativeKimiEvent` ленты: промпт в покое открывает ход, посреди хода встаёт рядом.
  kimi: {
    prompt: (state, text, at) => ({ ...state, turnStartedAt: state.turnStartedAt ?? iso(at),
      items: [...state.items, { kind: 'prompt', id: `prompt:${at}`, at: iso(at), text, images: 0 }] }),
    end: stop,
  },
  grok: { prompt: (state, text, at) => grokPrompt(state, newGrokJournalFold('g').run, text, iso(at)).state, end: stop },
};

describe.each(Object.entries(VENDORS))('кто начал ход: %s', (vendorName, vendor) => {
  let time = 0;
  let state: FeedState;
  let live: { activity: string; heldByBackground: boolean } | undefined;
  let requests: HumanRequests;
  /** Промпт доходит через 200 мс после отправки. */
  const arrives = (text: string): void => { time += 200; state = vendor.prompt(state, text, time); live = { activity: 'working', heldByBackground: false }; };
  const ends = (): void => { time += 200; state = vendor.end(state, time); live = { activity: 'idle', heldByBackground: false }; };
  const human = (text: string): void => { time += 5000; requests.sending(REF, text)(true); arrives(text); };
  const host = (text: string): void => { time += 5000; arrives(text); };
  const current = async (): Promise<string | null> => (await requests.begin(REF)())?.text ?? null;

  beforeEach(() => {
    time = Date.UTC(2030, 0, 1);
    state = emptyFeedState();
    live = { activity: 'idle', heldByBackground: false };
    requests = createHumanRequests({
      activity: { get: () => (live === undefined ? undefined : { activity: live }) as never },
      feed: { openTurn: async () => (state.turnStartedAt === null ? null : { startedAt: state.turnStartedAt, items: state.items }) },
      now: () => time,
    });
  });

  it('сообщение окна подтверждает ход до его конца, указатель — никогда', async () => {
    human('Create an agent');
    expect(await requests.begin(REF)()).toEqual({ text: 'Create an agent', at: iso(time - 200) });
    ends();
    expect(await current()).toBeNull();
    host(POINTER);
    expect(await current()).toBeNull();
    ends();
    human('Create another one');
    expect(await current()).toBe('Create another one');
  });

  it('ход, начатый указателем, подтверждён, только пока все полученные в нём письма — просьбы человека', async () => {
    const ask = { text: 'Create an agent', at: iso(time) };
    host(POINTER);
    expect(await current()).toBeNull();
    requests.asked(REF, ask);
    expect(await requests.begin(REF)()).toEqual(ask);
    // Первое чужое письмо снимает подтверждение до конца хода.
    time += 100; requests.foreign(REF);
    time += 100; requests.asked(REF, ask);
    expect(await current()).toBeNull();
    ends();
    // Следующий ход по указателю без новой просьбы прежней не наследует.
    host(POINTER);
    expect(await current()).toBeNull();
  });

  it('начало хода вытеснено из ленты — указатель посреди него ничего не подтверждает', async () => {
    host('Scheduled task');
    state = { ...state, items: [...state.items, { kind: 'text', id: 'work', at: iso(time), text: 'Working' } as never] };
    time += 60_000;
    host(POINTER);
    const first = state.items.findIndex((item) => item.kind === 'prompt');
    state = { ...state, items: state.items.slice(first + 1) };
    requests.asked(REF, { text: 'Delete the agent', at: iso(time) });
    expect(await current()).toBeNull();
  });

  it('письмо человека посреди хода, который начал не указатель и не человек, ничего не подтверждает', async () => {
    host('background task finished');
    requests.asked(REF, { text: 'Create an agent', at: iso(time) });
    expect(await current()).toBeNull();
    host(POINTER);
    expect(await current()).toBeNull();
  });

  it('до начала хода и после отмены отправки подтверждения нет', async () => {
    const settle = requests.sending(REF, 'Create an agent');
    settle(false);
    expect(await current()).toBeNull();
    arrives('Create an agent');
    expect(await current()).toBeNull();
  });

  it('до исхода отправки подтверждения нет: проверка ждёт его', async () => {
    for (const submitted of [true, false]) {
      time += 5000;
      const settle = requests.sending(REF, 'Create an agent');
      arrives('Create an agent');
      const checking = current();
      settle(submitted);
      expect(await checking).toBe(submitted ? 'Create an agent' : null);
      // Отказ окончательный.
      expect(await current()).toBe(submitted ? 'Create an agent' : null);
      ends();
    }
  });

  it('исход не пришёл вовремя — подтверждения нет; чужое письмо не вернёт и поздний успех', async () => {
    vi.useFakeTimers();
    try {
      time += 5000;
      const settle = requests.sending(REF, 'Create an agent');
      arrives('Create an agent');
      const late = current();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await late).toBeNull();
      const checking = current();
      requests.foreign(REF);
      settle(true);
      expect(await checking).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('вызов прежнего хода не подтверждается сообщением, которое человек отправил позже', async () => {
    human('Create an agent');
    // Ход сменился, пока ждали подтверждения.
    const checking = requests.begin(REF);
    ends();
    human('Delete agent a');
    expect(await checking()).toBeNull();
    // Исход прежней отправки ещё неизвестен, а человек уже пишет дальше.
    ends();
    time += 5000;
    const settle = requests.sending(REF, 'Create an agent');
    arrives('Create an agent');
    const waiting = requests.begin(REF)();
    ends();
    human('Create an agent');
    settle(true);
    expect(await waiting).toBeNull();
    // Ход кончился, нового нет.
    const over = requests.begin(REF);
    ends();
    expect(await over()).toBeNull();
    // Вызов сделан между ходами: следующий ход ему не свой.
    time += 5000;
    requests.sending(REF, 'Create another one')(true);
    const between = requests.begin(REF);
    arrives('Create another one');
    expect(await between()).toBeNull();
    expect(await current()).toBe('Create another one');
  });

  it('чужое письмо между вызовом и подтверждением снимает его, даже если человек написал снова', async () => {
    human('Create an agent');
    const checking = requests.begin(REF);
    requests.foreign(REF);
    human('Go on');
    expect(await checking()).toBeNull();
  });

  it('дополнение человека в том же ходе вызов не отменяет, но и не становится его просьбой', async () => {
    human('Create an agent');
    const checking = requests.begin(REF);
    human('And pause the schedule');
    // Qwen, OpenCode и Grok начинают на дополнение новый ход.
    expect((await checking())?.text ?? null).toBe(['qwen', 'opencode', 'grok'].includes(vendorName) ? null : 'Create an agent');
  });

  it('вставка из нескольких строк подтверждается, другой текст — нет', async () => {
    human('Create an agent:\r\n\n  `name`\tlab\x07 ');
    expect(await current()).not.toBeNull();
    ends();
    time += 5000;
    requests.sending(REF, 'Delete agent a')(true);
    arrives('Delete agent b');
    expect(await current()).toBeNull();
  });

  it('текст с `/`, `!` или `$` в начале подтверждается', async () => {
    human('$HOME agent: create it');
    expect(await current()).toBe('$HOME agent: create it');
  });

  it('указатель посреди хода человека снимает подтверждение, дополнение человека его не возвращает', async () => {
    human('Create an agent');
    arrives(POINTER);
    expect(await current()).toBeNull();
    human('Go on');
    expect(await current()).toBeNull();
  });

  it('сообщение вдогонку оставляет подтверждённый ход подтверждённым, но следующего хода не подтверждает', async () => {
    human('Create an agent');
    human('And pause the schedule');
    expect(await current()).toBe('And pause the schedule');
    time += 100;
    requests.sending(REF, 'One more thing')(true);
    ends();
    arrives('One more thing');
    expect(await current()).toBeNull();
  });

  it('сообщение занятому агенту не делает чужой ход просьбой человека', async () => {
    host(POINTER);
    human('Create an agent');
    expect(await current()).toBeNull();
  });

  it('чужое письмо снимает подтверждение до конца хода, даже если пришло во время проверки', async () => {
    human('Create an agent');
    const checking = current();
    requests.foreign(REF);
    expect(await checking).toBeNull();
    human('Go on');
    expect(await current()).toBeNull();
    ends();
    human('Create an agent');
    expect(await current()).toBe('Create an agent');
  });

  it('тот же текст позже — уже не отправка окна', async () => {
    human('Check the deploy');
    ends();
    host('Check the deploy');
    expect(await current()).toBeNull();
    ends();
    time += 5000;
    requests.sending(REF, 'Check the logs')(true);
    time += 31_000;
    arrives('Check the logs');
    expect(await current()).toBeNull();
  });

  it('состояние агента неизвестно или он ждёт ответа — подтверждения нет', async () => {
    for (const unknown of [undefined, { activity: 'blocked', heldByBackground: false }]) {
      live = unknown;
      human('Create an agent');
      expect(await current()).toBeNull();
      ends();
    }
  });

  it('фоновые субагенты не мешают: сам ход уже окончен', async () => {
    live = { activity: 'working', heldByBackground: true };
    human('Create an agent');
    expect(await current()).toBe('Create an agent');
  });
});

describe('кто начал ход: сбои', () => {
  const idle = { get: () => ({ activity: { activity: 'idle', heldByBackground: false } }) as never };

  it('журнал не прочитан — подтверждения нет', async () => {
    const requests = createHumanRequests({ activity: idle, feed: { openTurn: async () => { throw new Error('unreadable'); } } });
    requests.sending(REF, 'Create an agent')(true);
    expect(await requests.begin(REF)()).toBeNull();
  });

  it('ход, начатый концом фоновой задачи Claude Code, не подтверждён прежней просьбой', async () => {
    const at = Date.now();
    let state = claude.prompt(emptyFeedState(), 'Create an agent', at);
    const requests = createHumanRequests({ activity: idle, now: () => at,
      feed: { openTurn: async () => ({ startedAt: state.turnStartedAt!, items: state.items }) } });
    requests.sending(REF, 'Create an agent')(true);
    expect(await requests.begin(REF)()).not.toBeNull();
    state = claude.prompt(claude.end(state, at + 10), '<task-notification><task-id>t1</task-id><status>completed</status></task-notification>', at + 20);
    expect(await requests.begin(REF)()).toBeNull();
  });

  it('ход, начатый во время первого чтения ленты, вызову не свой', async () => {
    let at = Date.now();
    let read = (): void => undefined;
    let state = emptyFeedState();
    const requests = createHumanRequests({ activity: idle, now: () => at, feed: { openTurn: async () => {
      await new Promise<void>((resolve) => { read = resolve; });
      return { startedAt: state.turnStartedAt!, items: state.items };
    } } });
    requests.sending(REF, 'Create an agent')(true);
    const checking = requests.begin(REF)();
    at += 50;
    state = claude.prompt(state, 'Create an agent', at);
    read();
    expect(await checking).toBeNull();
  });
});
