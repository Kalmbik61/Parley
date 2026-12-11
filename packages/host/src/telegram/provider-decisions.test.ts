import { emptyFeedState, type FeedCard } from '@parley/core';
import { describe, expect, it, vi } from 'vitest';
import { grokAnswer, grokCard, type GrokFeedRun } from '../feed/grok-feed.js';
import { answerQwenPrompt, recogniseQwenPrompt } from '../feed/qwen-prompt.js';
import type { GrokPermissionRequest } from '../grok/transport.js';
import { feedCardMessage, feedDecisionFor, type CardMeta } from './cards.js';

const at = '2026-12-06T00:00:00.000Z';
const meta: CardMeta = { sessionName: 'S01', where: 'Parley · p', projectPath: '/p', shortId: 'sid', buttons: true };

/** Коды кнопок карточки, как их видит человек в Telegram. */
const codesOf = (card: FeedCard): string[] =>
  (feedCardMessage(card, meta).keyboard ?? []).flat().map((button) => button.callback_data.split(':')[2]!);

describe('решение из Telegram принимают настоящие функции провайдеров', () => {
  it('Grok: каждая кнопка варианта даёт respond с optionId этого варианта', () => {
    const run: GrokFeedRun = { id: 'run-1', sessionId: 'sess', seen: new Set(), pending: new Map(), textId: undefined, promptActive: false, turnSeq: 0 };
    const options = [
      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' as const },
      { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' as const },
      { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' as const },
    ];
    const respond = vi.fn(() => true);
    const request = {
      method: 'session/request_permission',
      sessionId: 'sess',
      requestId: 'req-1',
      rpcId: 1,
      permission: { toolCall: { toolCallId: 'call-1', title: 'Run ls', rawInput: { command: 'ls' } }, options },
      respond,
    } as unknown as GrokPermissionRequest;
    const card = grokCard(emptyFeedState(), run, request, at)!;
    const codes = codesOf(card);
    expect(codes).toEqual(['x0', 'x1', 'x2']);
    codes.forEach((code, index) => {
      respond.mockClear();
      const answer = grokAnswer(card, request, feedDecisionFor(card, code) as never, at);
      expect(answer).toBeDefined();
      expect(answer!.answer()).toBe(true);
      expect(respond).toHaveBeenCalledWith(options[index]!.optionId);
    });
  });

  it('Qwen: x0 на экране подтверждения shell пишет цифру первой строки', async () => {
    const wait = '⠏ Waiting for user confirmation...';
    const screen = [
      '? Shell touch /work/project/file (Create an empty file as requested.) ←',
      '   touch /work/project/file',
      " Allow execution of: 'touch'?",
      ' › 1. Yes, allow once',
      "   2. Always allow run 'touch *' commands in this project",
      "   3. Always allow run 'touch *' commands for this user",
      '   4. No, suggest changes (esc)',
      wait,
    ];
    const prompt = recogniseQwenPrompt(screen, 'permission', 'card', '')!;
    expect(codesOf(prompt.card)).toEqual(['x0', 'x1', 'x2', 'x3']);
    const write = vi.fn();
    const decision = feedDecisionFor(prompt.card, 'x0');
    expect(decision).toEqual({ kind: 'permission', behavior: 'allow', optionId: '1' });
    expect(await answerQwenPrompt(prompt, decision as never, { current: () => true, screen: () => screen, write })).toBe(true);
    expect(write.mock.calls).toEqual([['1']]);
  });
});
