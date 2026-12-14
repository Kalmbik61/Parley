/** Удержание первого хука запуска общей песочницы до инструментов (задача 12.5г). Часы — подставные часы vitest. */

import { request as httpRequest } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpContext } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { silentLog } from '../../test/feed-fakes.js';
import type { HookResponse } from './decisions.js';
import { createFirstTurnHold, FIRST_TURN_LIMIT_MS, FIRST_TURN_SETTLE_MS } from './first-turn-hold.js';
import { createHookServer, type HookRequest } from './hook-server.js';
import { createInlineMail, hookWithInlineMail } from './inline-mail.js';

const ref: SessionRef = { projectPath: '/p', workId: 'w-01', sessionId: 's-01' };
const REPLY: HookResponse = { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'x' } };

const hook = (over: Partial<HookRequest> = {}, event = 'UserPromptSubmit') => {
  const replies: HookResponse[] = [];
  let abandon: (() => void) | undefined;
  const request: HookRequest = {
    ref,
    body: { hook_event_name: event },
    journal: true,
    respond: (json) => { replies.push(json); },
    answered: () => replies.length > 0,
    onAbandon: (listener) => { abandon = listener; },
    ...over,
  };
  return { request, replies, abandon: () => abandon?.() };
};

const make = () => {
  const log = { ...silentLog(), warn: vi.fn() };
  return { gate: createFirstTurnHold({ log }), warn: log.warn };
};

/** Отправляет хук через обёртку и сразу отвечает, как лента. */
const send = (gate: ReturnType<typeof make>['gate'], probe = hook()) => {
  gate.wrap(probe.request).respond(REPLY);
  return probe;
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('createFirstTurnHold', () => {
  it('Qwen (12.9): ответ ждёт возврата файла проекта, и при готовых инструментах; второй ход не ждёт', async () => {
    let done!: () => void;
    const before = vi.fn(() => new Promise<void>((resolve) => { done = resolve; }));
    const blocked = vi.fn();
    const gate = createFirstTurnHold({ log: silentLog(), gate: () => ({ before, blocked }) });
    gate.toolsListed(ref);
    await vi.advanceTimersByTimeAsync(FIRST_TURN_SETTLE_MS);
    const probe = send(gate);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(probe.replies).toEqual([]);
    done();
    await vi.advanceTimersByTimeAsync(0);
    expect(probe.replies).toEqual([REPLY]);
    expect(send(gate).replies).toEqual([REPLY]);
    expect(before).toHaveBeenCalledTimes(1);
    expect(blocked).not.toHaveBeenCalled();
  });

  it('Qwen (12.9): инструментов нет к пределу — ход не начат; сбой возврата файла ответу не мешает', async () => {
    const blocked = vi.fn();
    const gate = createFirstTurnHold({ log: silentLog(), gate: () => ({ before: async () => { throw new Error('fake'); }, blocked }) });
    const probe = send(gate);
    await vi.advanceTimersByTimeAsync(FIRST_TURN_LIMIT_MS);
    expect(probe.replies).toEqual([{ decision: 'block', reason: 'the Parley tools did not start' }]);
    expect(blocked).toHaveBeenCalledTimes(1);
  });

  it('инструменты получены до хука — ответ сразу', () => {
    const { gate } = make();
    gate.toolsListed(ref);
    vi.advanceTimersByTime(FIRST_TURN_SETTLE_MS);
    expect(send(gate).replies).toEqual([REPLY]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('инструменты получены во время ожидания — ответ после паузы', () => {
    const { gate, warn } = make();
    const probe = send(gate);
    vi.advanceTimersByTime(1000);
    gate.toolsListed(ref);
    vi.advanceTimersByTime(FIRST_TURN_SETTLE_MS - 1);
    expect(probe.replies).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(probe.replies).toEqual([REPLY]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('пауза не кончилась к приходу хука — ждём остаток', () => {
    const { gate } = make();
    gate.toolsListed(ref);
    vi.advanceTimersByTime(100);
    const probe = send(gate);
    vi.advanceTimersByTime(FIRST_TURN_SETTLE_MS - 101);
    expect(probe.replies).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(probe.replies).toEqual([REPLY]);
  });

  it('истёк предел — обычный ответ и предупреждение', () => {
    const { gate, warn } = make();
    const probe = send(gate);
    vi.advanceTimersByTime(FIRST_TURN_LIMIT_MS - 1);
    expect(probe.replies).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(probe.replies).toEqual([REPLY]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('ответ, пришедший после предела, уходит сразу', () => {
    const { gate } = make();
    const probe = hook();
    const wrapped = gate.wrap(probe.request);
    vi.advanceTimersByTime(FIRST_TURN_LIMIT_MS);
    wrapped.respond(REPLY);
    expect(probe.replies).toEqual([REPLY]);
  });

  it('второй хук не ждёт — ни во время удержания первого, ни после', () => {
    const { gate } = make();
    send(gate);
    expect(send(gate).replies).toEqual([REPLY]);
    vi.advanceTimersByTime(FIRST_TURN_LIMIT_MS);
    expect(send(gate).replies).toEqual([REPLY]);
  });

  it('новый запуск той же сессии ждёт снова', () => {
    const { gate } = make();
    gate.toolsListed(ref);
    vi.advanceTimersByTime(FIRST_TURN_SETTLE_MS);
    send(gate);
    gate.forget(ref);
    expect(send(gate).replies).toEqual([]);
  });

  it('обычная сессия и другое событие не ждут', () => {
    const { gate } = make();
    const plain = hook();
    delete plain.request.journal;
    expect(send(gate, plain).replies).toEqual([REPLY]);
    expect(send(gate, hook({}, 'SessionStart')).replies).toEqual([REPLY]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('оборванный хук не оставляет таймера, слушатель обрыва зовётся, следующий хук ждёт', () => {
    const { gate, warn } = make();
    const probe = hook();
    const listener = vi.fn();
    gate.wrap(probe.request).onAbandon(listener);
    probe.abandon();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
    expect(send(gate).replies).toEqual([]);
  });

  it('остановка отдаёт придержанный ответ, не оставляет таймеров, новые не ждут', () => {
    const { gate } = make();
    const probe = send(gate);
    gate.stop();
    expect(probe.replies).toEqual([REPLY]);
    expect(vi.getTimerCount()).toBe(0);
    gate.forget(ref);
    expect(send(gate).replies).toEqual([REPLY]);
  });

  it('конец процесса во время ожидания не оставляет таймера', () => {
    const { gate } = make();
    send(gate);
    gate.forget(ref);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('лента получает событие сразу, ответ CLI ждёт инструментов', () => {
    const { gate } = make();
    const probe = hook();
    const feed = vi.fn((request: HookRequest) => request.respond(REPLY));
    hookWithInlineMail({ handle: () => false }, feed)(gate.wrap(probe.request));
    expect(feed).toHaveBeenCalledTimes(1);
    expect(probe.replies).toEqual([]);
    gate.toolsListed(ref);
    vi.advanceTimersByTime(FIRST_TURN_SETTLE_MS);
    expect(probe.replies).toEqual([REPLY]);
  });
});

describe('toolsUpFront без журнала own', () => {
  const endpointHook = () => {
    const probe = hook({ holdFirstTurn: true });
    delete probe.request.journal;
    return probe;
  };

  it('первый ответ ждёт tools/list и паузы; второй не ждёт; новый запуск ждёт снова', () => {
    const { gate, warn } = make();
    const first = send(gate, endpointHook());
    expect(first.replies).toEqual([]);
    expect(send(gate, endpointHook()).replies).toEqual([REPLY]);
    gate.toolsListed(ref);
    vi.advanceTimersByTime(FIRST_TURN_SETTLE_MS - 1);
    expect(first.replies).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(first.replies).toEqual([REPLY]);
    expect(warn).not.toHaveBeenCalled();
    gate.forget(ref);
    expect(send(gate, endpointHook()).replies).toEqual([]);
    gate.stop();
  });

  it('инструменты уже получены — сразу, без таймера', () => {
    const { gate } = make();
    gate.toolsListed(ref);
    vi.advanceTimersByTime(FIRST_TURN_SETTLE_MS);
    expect(send(gate, endpointHook()).replies).toEqual([REPLY]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('нет инструментов 5 секунд — обычный ответ и предупреждение; следующее сообщение не ждёт', () => {
    const { gate, warn } = make();
    const first = send(gate, endpointHook());
    vi.advanceTimersByTime(FIRST_TURN_LIMIT_MS - 1);
    expect(first.replies).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(first.replies).toEqual([REPLY]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(send(gate, endpointHook()).replies).toEqual([REPLY]);
  });

  it('другое событие не ждёт даже с признаком', () => {
    const { gate } = make();
    const probe = endpointHook();
    probe.request.body.hook_event_name = 'SessionStart';
    expect(send(gate, probe).replies).toEqual([REPLY]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('лента и письма обрабатываются сразу, письма остаются в придержанном ответе', async () => {
    const { gate } = make();
    const probe = endpointHook();
    probe.request.body.prompt = 'New messages (1). Call check_inbox.';
    const take = vi.fn(() => ({ letters: 1, text: 'A test letter' }));
    const delivered = vi.fn();
    const inline = createInlineMail({
      log: silentLog(), provider: () => 'custom-test', context: async () => ({} as McpContext),
      take, journal: vi.fn(), delivered,
    });
    const feed = vi.fn((request: HookRequest) => request.respond({}));
    hookWithInlineMail(inline, feed)(gate.wrap(probe.request));
    expect(feed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(take).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(probe.replies).toEqual([]);
    gate.toolsListed(ref);
    await vi.advanceTimersByTimeAsync(FIRST_TURN_SETTLE_MS);
    expect(probe.replies).toEqual([{ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'A test letter' } }]);
    expect(take).toHaveBeenCalledTimes(1);
  });
});

describe('на настоящем приёмнике хуков', () => {
  it.each([{ journal: true }, { holdFirstTurn: true }] as const)('CLI получает ответ только после инструментов: %j', async (options) => {
    vi.useRealTimers();
    const gate = createFirstTurnHold({ log: silentLog() });
    const seen: string[] = [];
    const server = createHookServer({
      log: silentLog(),
      onHook: (request) => {
        seen.push('hook');
        gate.wrap(request).respond(REPLY);
      },
    });
    const url = await server.listen();
    const token = server.register(ref, null, 'claude', undefined, options);
    try {
      const answer = new Promise<string>((resolve, reject) => {
        const req = httpRequest(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-parley-session': ref.sessionId } }, (res) => {
          let body = '';
          res.on('data', (chunk: Buffer) => { body += chunk.toString(); });
          res.on('end', () => { seen.push('answer'); resolve(body); });
        });
        req.on('error', reject);
        req.end(JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'go' }));
      });
      await vi.waitFor(() => expect(seen).toEqual(['hook']));
      gate.toolsListed(ref);
      expect(JSON.parse(await answer)).toEqual(REPLY);
      expect(seen).toEqual(['hook', 'answer']);
    } finally {
      gate.stop();
      await server.close();
    }
  });
});
