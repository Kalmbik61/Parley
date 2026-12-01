import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { feedDecision, feedItem, type SessionRef } from '@parley/protocol';
import type { FeedCard, FeedDecision } from '@parley/core';
import { expect, it, vi } from 'vitest';
import { fakeClient, fakeFeedDeps, REF } from '../../test/feed-fakes.js';
import type { GrokPlanDecision, GrokRequest, GrokSessionUpdate } from '../grok/transport.js';
import { createFeedService, type FeedService } from './feed-service.js';

const run = 'test-generation';
const sessionId = '<uuid-3>';
const fixture = new URL('../../../../tools/grok-mock-lab/fixtures/custom-model-macos-arm64.jsonl', import.meta.url);
const pending = async (feed: FeedService, ref: SessionRef) =>
  (await feed.snapshot(ref, undefined, 'attention')).items.filter((item): item is FeedCard =>
    'cardId' in item && item.state === 'pending');

function makePermission(onReply: (optionId: string) => boolean): GrokRequest {
  return {
    sessionId, requestId: 'req-0', rpcId: 0, method: 'session/request_permission',
    permission: { toolCall: { toolCallId: 'write-0', title: 'Write' }, options: [
      { kind: 'allow_once', optionId: 'allow-once', name: 'Yes' },
      { kind: 'reject_once', optionId: 'reject-once', name: 'No' },
    ] }, respond: onReply,
  };
}

async function withProject(test: (ref: SessionRef) => Promise<void>) {
  const projectPath = await mkdtemp(path.join(tmpdir(), 'parley-grok-feed-'));
  try {
    await test({ ...REF, projectPath });
  } finally {
    await rm(projectPath, { recursive: true, force: true });
  }
}

type WireFrame = {
  connection: string;
  direction: 'from-cli' | 'to-cli';
  message: {
    id?: number;
    method?: string;
    params?: Record<string, unknown>;
    result?: { stopReason?: string; outcome?: unknown; answers?: unknown; feedback?: string };
  };
};

it('projects one Terminal turn into the feed and ignores a repeated frame', async () => {
  await withProject(async ref => {
    const feed = createFeedService(fakeFeedDeps([{ ref, provider: 'grok', providerSessionId: sessionId }]).deps,
      { imagesDir: path.join(ref.projectPath, 'images') });
    expect(await feed.grokStart(ref, run)).toEqual({ replayHistory: true });
    feed.grokFinishHistory(ref, run, sessionId, 0);
    const frame = (update: GrokSessionUpdate['update'], eventId: string): GrokSessionUpdate => ({
      phase: 'live', sessionId, update, meta: { eventId },
    });
    const user = frame({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'from terminal' } }, 'user-1');
    feed.grokUpdate(ref, run, user);
    feed.grokUpdate(ref, run, user);
    feed.grokUpdate(ref, run, frame({
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Terminal answered: from terminal' },
    }, 'native-1'));
    feed.grokUpdate(ref, run, frame({
      sessionUpdate: 'turn_completed', prompt_id: 'native-1', stop_reason: 'end_turn',
    }, 'complete-1'));
    feed.grokUpdate(ref, run, user);
    const { items } = await feed.snapshot(ref);
    expect(items.filter(item => item.kind === 'prompt')).toEqual([
      expect.objectContaining({ text: 'from terminal' }),
    ]);
    expect(items.filter(item => item.kind === 'text')).toEqual([
      expect.objectContaining({ text: 'Terminal answered: from terminal', streaming: false }),
    ]);
  });
});

it('projects the real Grok fixture through feedService and settles each reverse request once', async () => {
  await withProject(async ref => {
    const frames = (await readFile(fixture, 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as WireFrame).filter(row => row.connection === 'custom');
    const feed = createFeedService(fakeFeedDeps([{ ref, provider: 'grok', providerSessionId: sessionId }]).deps,
      { imagesDir: path.join(ref.projectPath, 'images') });
    const client = fakeClient();
    const outgoing = new Set<number>();
    const seen = new Set<string>();
    let turnCount = 0;
    let checkedStreaming = false;
    try {
      expect(await feed.grokStart(ref, run)).toEqual({ replayHistory: true });
      feed.grokFinishHistory(ref, run, sessionId, 0);
      feed.subscribe(ref, client);
      for (const { direction, message } of frames) {
        const { id, method, params, result } = message;
        if (direction === 'to-cli' && method === 'session/prompt') {
          outgoing.add(id!);
          feed.grokPrompt(ref, run, (params?.prompt as Array<{ text: string }>)[0]!.text);
        } else if (direction === 'from-cli' && method === undefined && id !== undefined && outgoing.delete(id)) {
          feed.grokTurnEnd(ref, run, { stopReason: result!.stopReason! });
          turnCount++;
        } else if (direction === 'from-cli' && method === 'session/update') {
          const event = { phase: 'live', sessionId: params?.sessionId, update: params?.update, meta: params?._meta } as GrokSessionUpdate;
          feed.grokUpdate(ref, run, event);
          if (event.meta?.eventId !== undefined) feed.grokUpdate(ref, run, event);
          if (event.update.sessionUpdate === 'agent_message_chunk' && !checkedStreaming) {
            const items = (await feed.snapshot(ref)).items;
            expect(items.at(-1)).toMatchObject({ kind: 'text', text: 'lab ', streaming: true });
            expect(client.sent.some(row => 'event' in row && row.event === 'feed.changed')).toBe(true);
            checkedStreaming = true;
          }
        } else if (direction === 'from-cli' && id !== undefined && method !== undefined &&
            (method === 'session/request_permission' || method === '_x.ai/ask_user_question' || method === '_x.ai/exit_plan_mode')) {
          const identity = { rpcId: id, sessionId: params!.sessionId as string, requestId: `reverse-${id}` };
          const sent = frames.find(other => other.direction === 'to-cli' && other.message.id === id &&
            other.message.method === undefined && other.message.result !== undefined)!.message.result!;
          const closed = () => {
            feed.grokRequestClosed(ref, run, { ...identity, method, reason: 'selected' });
            return true;
          };
          let decision: FeedDecision;
          let request: GrokRequest;
          let respond;
          if (method === 'session/request_permission') {
            const choice = (sent.outcome as { optionId: string }).optionId;
            respond = vi.fn((optionId: string) => { expect(optionId).toBe(choice); return closed(); });
            decision = { kind: 'permission', behavior: choice === 'reject-once' ? 'deny' : 'allow', optionId: choice };
            request = { ...identity, method, permission: { toolCall: params?.toolCall, options: params?.options } as
              Extract<GrokRequest, { method: typeof method }>['permission'], respond };
          } else if (method === '_x.ai/ask_user_question') {
            const chosen = sent.answers as Record<string, string>;
            respond = vi.fn((answers: Readonly<Record<string, string>>) => { expect(answers).toEqual(chosen); return closed(); });
            decision = { kind: 'question', answers: chosen };
            request = { ...identity, method, toolCallId: params!.toolCallId as string, mode: 'default',
              questions: params?.questions as Extract<GrokRequest, { method: typeof method }>['questions'], respond };
          } else {
            respond = vi.fn((answer: GrokPlanDecision) => { expect(answer).toEqual(sent); return closed(); });
            decision = sent.outcome === 'approved' ? { kind: 'plan-review', action: 'approve' }
              : { kind: 'plan-review', action: 'return', feedback: sent.feedback! };
            request = { ...identity, method, toolCallId: params!.toolCallId as string,
              planContent: params!.planContent as string, respond };
          }
          feed.grokRequest(ref, run, request);
          feed.grokRequest(ref, run, request);
          const cards = await pending(feed, ref);
          expect(cards).toHaveLength(1);
          const card = cards[0]!;
          expect(feedItem.parse(card)).toEqual(card);
          if (card.kind === 'plan') {
            expect(feed.decide(ref, card.cardId, { kind: 'plan', choice: 'manual' })).toEqual({ applied: false, state: 'pending' });
          }
          seen.add(card.cardId);
          const confirmed = feed.decide(ref, card.cardId, feedDecision.parse(decision));
          const duplicate = feed.decide(ref, card.cardId, decision);
          expect(confirmed).toMatchObject({ applied: true });
          expect(duplicate).toMatchObject({ applied: false });
          expect(respond).toHaveBeenCalledTimes(1);
        }
      }
      const { items } = await feed.snapshot(ref);
      expect(checkedStreaming).toBe(true);
      expect(turnCount).toBe(9);
      expect(seen.size).toBe(7);
      expect(items.filter(item => item.kind === 'turn')).toHaveLength(9);
      expect(items.filter(item => item.kind === 'text')).toEqual(
        expect.arrayContaining([expect.objectContaining({ text: 'lab reply', streaming: false })]));
      expect(items.filter(item => item.kind === 'tool')).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'lab_mcp__lab_ping', status: 'done',
          response: expect.objectContaining({ text: expect.stringContaining('lab-mcp-ok') }) }),
        expect.objectContaining({ name: 'Write `deny.txt`', status: 'rejected' }),
      ]));
      expect(items.filter(item => item.kind === 'plan')).toEqual([
        expect.objectContaining({ state: 'denied', review: { revision: 1, feedback: 'Add a test step.' } }),
        expect.objectContaining({ state: 'allowed', review: { revision: 2 } }),
      ]);
      expect(feedItem.array().parse(items)).toEqual(items);
    } finally {
      await feed.stop();
    }
  });
});

it('isolates parallel request IDs by ref, ignores an older run, and keeps stale cards after host reopen', async () => {
  await withProject(async ref => {
    const second = { ...ref, sessionId: 's-02' };
    const deps = fakeFeedDeps([ref, second].map(r => ({ ref: r, provider: 'grok', providerSessionId: sessionId }))).deps;
    const imagesDir = path.join(ref.projectPath, 'images');
    const feed = createFeedService(deps, { imagesDir });
    const replyA = vi.fn(() => true);
    const replyB = vi.fn(() => true);
    const allow = { kind: 'permission', behavior: 'allow', optionId: 'allow-once' } as const;
    try {
      await feed.grokStart(ref, run);
      await feed.grokStart(second, run);
      feed.grokFinishHistory(ref, run, sessionId, 0);
      feed.grokFinishHistory(second, run, sessionId, 0);
      feed.grokPrompt(ref, run, 'first');
      feed.grokPrompt(second, run, 'second');
      feed.grokRequest(ref, run, makePermission(replyA));
      feed.grokRequest(second, run, makePermission(replyB));
      const cardId = (await pending(feed, second))[0]!.cardId;
      expect(feed.decide(second, cardId, { ...allow, behavior: 'deny' })).toMatchObject({ applied: false, state: 'pending' });
      expect(feed.decide(second, cardId, allow)).toMatchObject({ applied: true, state: 'allowed' });
      expect(replyA).not.toHaveBeenCalled();
      expect(replyB).toHaveBeenCalledOnce();
      feed.grokDisconnect(ref, run);
      expect(feed.decide(ref, cardId, allow)).toMatchObject({ applied: false, state: 'stale' });
      expect(await feed.grokStart(ref, 'new-generation')).toEqual({ replayHistory: false });
      feed.grokPrompt(ref, 'new-generation', 'after reopen');
      feed.grokRequest(ref, run, makePermission(replyA));
      feed.grokTurnEnd(ref, run, { stopReason: 'cancelled' });
      expect(await pending(feed, ref)).toEqual([]);
      feed.grokTurnEnd(ref, 'new-generation', { stopReason: 'end_turn' });
    } finally {
      await feed.stop();
    }
    const reopened = createFeedService(deps, { imagesDir });
    try {
      const snapshot = await reopened.snapshot(ref);
      expect(snapshot.items.filter(item => item.kind === 'prompt').map(item => item.text)).toEqual(['first', 'after reopen']);
      expect(snapshot.items.filter(item => item.kind === 'turn')).toHaveLength(2);
      expect(reopened.decide(ref, (snapshot.items.find(item => item.kind === 'permission'))!.id, allow))
        .toMatchObject({ applied: false, state: 'stale' });
      expect(await reopened.grokStart(ref, 'fresh-host')).toEqual({ replayHistory: false });
      reopened.grokPrompt(ref, 'fresh-host', 'continue');
      reopened.grokTurnEnd(ref, 'fresh-host', { stopReason: 'end_turn' });
      const ids = (await reopened.snapshot(ref)).items.map(item => item.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(replyA).not.toHaveBeenCalled();
    } finally {
      await reopened.stop();
    }
  });
});

it('supports both legacy plans and validated native plan return feedback on the protocol', () => {
  expect(feedDecision.parse({ kind: 'plan', choice: 'manual' })).toEqual({ kind: 'plan', choice: 'manual' });
  expect(feedDecision.safeParse({ kind: 'plan-review', action: 'return', feedback: ' ' }).success).toBe(false);
  expect(feedDecision.parse({ kind: 'plan-review', action: 'return', feedback: ' revise ' }))
    .toEqual({ kind: 'plan-review', action: 'return', feedback: 'revise' });
});

it('falls back to cold ACP history once, rejects other session updates, and closes an abandoned request', async () => {
  await withProject(async ref => {
    const feed = createFeedService(fakeFeedDeps([{ ref, provider: 'grok', providerSessionId: sessionId }]).deps,
      { imagesDir: path.join(ref.projectPath, 'images') });
    try {
      expect(await feed.grokStart(ref, run)).toEqual({ replayHistory: true });
      const history: GrokSessionUpdate = {
        phase: 'history', sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'historical' } },
        meta: { eventId: 'history-prompt' },
      };
      feed.grokUpdate(ref, run, history);
      feed.grokUpdate(ref, run, history);
      const reply: GrokSessionUpdate = {
        phase: 'history', sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } },
        meta: { eventId: 'history-text' },
      };
      feed.grokUpdate(ref, run, reply);
      expect((await feed.snapshot(ref)).items).toEqual([]);
      feed.grokUpdate(ref, run, doneReplay('history-complete', 'history-turn'));
      feed.grokFinishHistory(ref, run, sessionId, 1);
      expect((await feed.snapshot(ref)).items.map(item => item.kind)).toEqual(['prompt', 'text', 'turn']);
      feed.grokPrompt(ref, run, 'another turn');
      feed.grokUpdate(ref, run, { ...reply, sessionId: 'foreign', phase: 'live', meta: { eventId: 'foreign-text' } });
      const answer = vi.fn(() => true);
      const request = makePermission(answer);
      feed.grokRequest(ref, run, request);
      const card = (await pending(feed, ref))[0]!;
      feed.grokRequestClosed(ref, run, {
        sessionId, requestId: request.requestId, rpcId: request.rpcId, method: request.method, reason: 'cancelled',
      });
      expect(feed.decide(ref, card.cardId, { kind: 'permission', behavior: 'allow', optionId: 'allow-once' }))
        .toEqual({ applied: false, state: 'stale' });
      expect(answer).not.toHaveBeenCalled();
      expect((await feed.snapshot(ref)).items.filter(item => item.kind === 'text')).toHaveLength(1);
    } finally {
      await feed.stop();
    }
  });
});

const recordedLoad = new URL('./fixtures/grok-load-macos-arm64.jsonl', import.meta.url);
const firstContext = 'private FirstContext marker';
function doneReplay(eventId: string, promptId: string): GrokSessionUpdate {
  return { phase: 'history', sessionId, meta: { eventId, isReplay: true },
    update: { sessionUpdate: 'turn_completed', prompt_id: promptId, stop_reason: 'end_turn' } };
}

function syntheticReplay(prompt: string, text: string, index: number): GrokSessionUpdate[] {
  const sourceId = `recorded-prompt-${index}`;
  return [
    { phase: 'history', sessionId, meta: { eventId: `user-${index}` },
      update: { sessionUpdate: 'user_message_chunk', _meta: { promptIndex: index }, content: { type: 'text', text: prompt } } },
    { phase: 'history', sessionId, meta: { eventId: `agent-${index}`, promptId: sourceId },
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
    doneReplay(`done-${index}`, sourceId),
  ];
}

// Signed Grok 1.0.92 session/load capture against the mock model. The two archived
// prompts and the first external prompt intentionally have identical words.
async function replayCapture() {
  const rows = (await readFile(recordedLoad, 'utf8')).trim().split('\n')
    .map(line => JSON.parse(line) as WireFrame);
  const updates = rows.flatMap(({ message }) => message.params?.update === undefined ? [] : [{
    phase: 'history', sessionId: message.params.sessionId, update: message.params.update, meta: message.params._meta,
  } as GrokSessionUpdate]);
  const result = rows.find(row => row.message.result !== undefined)?.message.result as
    { _meta?: { 'x.ai/session/turnCount': number } } | undefined;
  return { updates, count: result!._meta!['x.ai/session/turnCount'] };
}

it.each(['explicit', 'indexed'] as const)('merges only the external suffix and preserves rich Chat rows across restart (%s)', async shape => {
  await withProject(async ref => {
    const { updates: recorded, count } = await replayCapture();
    const updates = shape === 'explicit' ? recorded : recorded.filter(update => update.update.sessionUpdate !== 'turn_completed');
    const registration = { ref, provider: 'grok', providerSessionId: sessionId };
    const fakes = fakeFeedDeps([{ ref, provider: 'grok' }]);
    const options = { imagesDir: path.join(ref.projectPath, 'images') };
    const feed = createFeedService(fakes.deps, options);
    let original: Awaited<ReturnType<FeedService['snapshot']>>['items'];
    try {
      expect(await feed.grokStart(ref, run, { firstContext })).toEqual({ replayHistory: false });
      fakes.setSessions([registration]);
      const agentChunks = updates.filter(update => update.update.sessionUpdate === 'agent_message_chunk');
      for (let index = 0; index < 2; index++) {
        feed.grokPrompt(ref, run, 'lab:repeat');
        if (index === 0) {
          const request = { ...makePermission(() => true), toolCallId: 'plan-wire' };
          const plan: GrokRequest = { sessionId, rpcId: request.rpcId, requestId: request.requestId,
            method: '_x.ai/exit_plan_mode', toolCallId: request.toolCallId, planContent: '# Prior plan', respond: () => true };
          feed.grokRequest(ref, run, plan);
          const card = (await pending(feed, ref))[0]!;
          feed.decide(ref, card.id, { kind: 'plan-review', action: 'return', feedback: 'Retain this note' });
        }
        feed.grokUpdate(ref, run, { ...agentChunks[index]!, phase: 'live', meta: {
          eventId: `archived-${index}`, promptId: agentChunks[index]!.meta?.promptId,
        } });
        feed.grokTurnEnd(ref, run, { stopReason: 'end_turn' });
      }
      original = (await feed.snapshot(ref)).items;
      feed.grokDisconnect(ref, run);
    } finally {
      await feed.stop();
    }

    const reopened = createFeedService(fakes.deps, options);
    try {
      expect(await reopened.grokStart(ref, 'returning', { mergeHistory: true })).toEqual({ replayHistory: true });
      for (const update of updates) {
        reopened.grokUpdate(ref, run, update); // stale connection
        reopened.grokUpdate(ref, 'returning', { ...update, sessionId: 'wrong' });
        reopened.grokUpdate(ref, 'returning', update);
        reopened.grokUpdate(ref, 'returning', update); // exact replay retransmission
      }
      expect((await reopened.snapshot(ref)).items).toEqual(original);
      expect(() => reopened.grokFinishHistory(ref, run, sessionId, count)).toThrow(/does not belong/);
      expect(() => reopened.grokFinishHistory(ref, 'returning', 'wrong', count)).toThrow(/does not belong/);
      fakes.setSessions([{ ...registration, providerSessionId: 'rebound-elsewhere' }]);
      expect(() => reopened.grokFinishHistory(ref, 'returning', sessionId, count)).toThrow(/does not belong/);
      expect((await reopened.snapshot(ref)).items).toEqual(original);
      fakes.setSessions([registration]);
      reopened.grokFinishHistory(ref, 'returning', sessionId, count);
      const all = (await reopened.snapshot(ref)).items;
      expect(all.slice(0, original.length)).toEqual(original);
      expect(all.filter(row => row.kind === 'prompt').map(row => row.text))
        .toEqual(['lab:repeat', 'lab:repeat', 'lab:repeat', 'lab:after-terminal']);
      expect(all.filter(row => row.kind === 'plan')).toEqual([
        expect.objectContaining({ state: 'denied', review: { revision: 1, feedback: 'Retain this note' } }),
      ]);
      expect(new Set(all.map(row => row.id)).size).toBe(all.length);
      const externalTurns = all.slice(original.length).filter(row => row.kind === 'turn');
      expect(externalTurns).toHaveLength(2);
      expect(externalTurns.every(turn => turn.interrupted === undefined)).toBe(true);
      expect(JSON.stringify(all)).not.toContain(firstContext);
    } finally {
      await reopened.stop();
    }
    const reread = createFeedService(fakes.deps, options);
    try {
      const before = (await reread.snapshot(ref)).items;
      expect(before.filter(item => item.kind === 'prompt')).toHaveLength(4);
      await reread.grokStart(ref, 'return-again', { mergeHistory: true });
      for (const update of updates) reread.grokUpdate(ref, 'return-again', update);
      reread.grokFinishHistory(ref, 'return-again', sessionId, count);
      expect((await reread.snapshot(ref)).items).toEqual(before);
    } finally {
      await reread.stop();
    }
  });
});

it('rolls back ambiguous or incomplete replay and discards outstanding replay on disconnect', async () => {
  await withProject(async ref => {
    const deps = fakeFeedDeps([{ ref, provider: 'grok', providerSessionId: sessionId }]).deps;
    const feed = createFeedService(deps, { imagesDir: path.join(ref.projectPath, 'images') });
    try {
      await feed.grokStart(ref, run);
      feed.grokFinishHistory(ref, run, sessionId, 0);
      feed.grokPrompt(ref, run, 'same');
      feed.grokUpdate(ref, run, { sessionId, phase: 'live',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } } });
      feed.grokTurnEnd(ref, run, { stopReason: 'end_turn' });
      const before = (await feed.snapshot(ref)).items;
      const ambiguous = [...syntheticReplay('same', 'answer', 0), ...syntheticReplay('same', 'answer', 1)];
      for (const scenario of ['partial-turn', 'missing-count', 'short-replay', 'ambiguous', 'refused'] as const) {
        await feed.grokStart(ref, scenario, { mergeHistory: true });
        const frames = scenario === 'partial-turn' ? ambiguous.slice(0, 2)
          : scenario === 'short-replay' ? ambiguous.slice(0, 3) : ambiguous;
        for (const update of frames) feed.grokUpdate(ref, scenario, update);
        if (scenario === 'refused') feed.grokDisconnect(ref, scenario);
        else expect(() => feed.grokFinishHistory(ref, scenario, sessionId, scenario === 'missing-count' ? undefined : 2))
          .toThrow(expect.objectContaining({ data: { reason: scenario === 'ambiguous' ? 'ambiguous' : 'incomplete' } }));
        expect((await feed.snapshot(ref)).items).toEqual(before);
      }
      expect(await feed.grokStart(ref, 'restored')).toEqual({ replayHistory: false });
    } finally {
      await feed.stop();
    }
  });
});

it('refuses fragmented or misnumbered replay instead of guessing indexed turn boundaries', async () => {
  await withProject(async ref => {
    const feed = createFeedService(fakeFeedDeps([{ ref, provider: 'grok', providerSessionId: sessionId }]).deps,
      { imagesDir: path.join(ref.projectPath, 'images') });
    try {
      const first = syntheticReplay('first', 'answer', 0);
      const second = syntheticReplay('second', 'answer', 1);
      const [user, answer] = second as [GrokSessionUpdate, GrokSessionUpdate, GrokSessionUpdate];
      const indexedFirst = first.slice(0, 2);
      const cases = [
        { label: 'mixed rails', frames: [...first, ...second.slice(0, 2)] },
        { label: 'missing index', frames: [...indexedFirst, { ...user, update: { ...user.update, _meta: {} } }, answer] },
        { label: 'skipped index', frames: [...indexedFirst, { ...user, update: { ...user.update, _meta: { promptIndex: 2 } } }, answer] },
        { label: 'reused prompt ID', frames: [...indexedFirst, user, { ...answer, meta: { ...answer.meta, promptId: 'recorded-prompt-0' } }] },
      ];
      for (const { label, frames } of cases) {
        await feed.grokStart(ref, label, { mergeHistory: true });
        for (const update of frames) feed.grokUpdate(ref, label, update);
        expect(() => feed.grokFinishHistory(ref, label, sessionId, 2))
          .toThrow(expect.objectContaining({ data: { reason: 'incomplete' } }));
        expect((await feed.snapshot(ref)).items).toEqual([]);
      }
    } finally {
      await feed.stop();
    }
  });
});

it('does not publish an unverified legacy guidance prefix on cold restore', async () => {
  await withProject(async ref => {
    const feed = createFeedService(fakeFeedDeps([{ ref, provider: 'grok', providerSessionId: sessionId }]).deps,
      { imagesDir: path.join(ref.projectPath, 'images') });
    try {
      await feed.grokStart(ref, run);
      const hidden = 'You are inside Parley; coordinate through the tools of the parley MCP server.\n\nprivate\n\nuser';
      for (const update of syntheticReplay(hidden, 'answer', 0)) feed.grokUpdate(ref, run, update);
      expect(() => feed.grokFinishHistory(ref, run, sessionId, 1))
        .toThrow(expect.objectContaining({ data: { reason: 'unverified-context' } }));
      expect((await feed.snapshot(ref)).items).toEqual([]);
    } finally {
      await feed.stop();
    }
  });
});
