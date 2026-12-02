import { expect, it, vi } from 'vitest';
import type { KimiRequest } from '@parley/protocol';
import { REF, fakeFeedDeps } from '../../test/feed-fakes.js';
import { cacheChoices, cacheCost, cacheTitle } from '../../test/kimi-cache-hint.js';
import { createFeedService } from './feed-service.js';

const request: KimiRequest = {
  kind: 'elicitation', id: 'cache-hint:fixture', message: `${cacheTitle}\n${cacheCost}`,
  requestedSchema: { type: 'object', required: ['answer'], properties: {
    answer: { type: 'string', title: cacheTitle, enum: cacheChoices },
  } },
};

it('settles an answered cache hint through the existing Chat question card without a wire response', async () => {
  const nativeDecide = vi.fn(async () => ({ applied: true, state: 'answered' as const }));
  const respond = vi.fn();
  const service = createFeedService(fakeFeedDeps([{ ref: REF, provider: 'kimi' }]).deps, {
    kimiNativeDecide: nativeDecide, kimiRespond: respond,
  });
  try {
    await service.snapshot(REF);
    service.kimiNativeRequests(REF, [request], true);
    expect((await service.snapshot(REF)).items).toContainEqual(expect.objectContaining({
      kind: 'question', cardId: 'kimi:cache-hint:fixture', formPrompt: request.message,
      questions: [expect.objectContaining({ question: cacheTitle,
        options: cacheChoices.map(label => ({ value: label, label, description: null })),
      })],
    }));
    const decision = { kind: 'question' as const, answers: {}, values: { answer: cacheChoices[3]! } };
    expect(await service.decide(REF, 'kimi:cache-hint:fixture', decision)).toEqual({ applied: true, state: 'answered' });
    expect((await service.snapshot(REF)).items).toContainEqual(expect.objectContaining({
      cardId: 'kimi:cache-hint:fixture', state: 'answered', answers: { [cacheTitle]: cacheChoices[3] },
    }));
    service.kimiNativeRequests(REF, [], false);
    expect((await service.snapshot(REF)).items).toContainEqual(expect.objectContaining({ state: 'answered' }));
    expect(nativeDecide).toHaveBeenCalledWith(REF, request.id, decision);
    expect(respond).not.toHaveBeenCalled();
  } finally {
    await service.stop();
  }
});

it('settles a cache card removed by Terminal selection or Escape as stale', async () => {
  const service = createFeedService(fakeFeedDeps([{ ref: REF, provider: 'kimi' }]).deps);
  try {
    await service.snapshot(REF);
    service.kimiNativeRequests(REF, [request], true);
    service.kimiNativeRequests(REF, [], false);
    expect((await service.snapshot(REF)).items).toContainEqual(expect.objectContaining({
      cardId: 'kimi:cache-hint:fixture', state: 'stale',
    }));
  } finally {
    await service.stop();
  }
});

it('closes a replaced cache card even while another native request remains unresolved', async () => {
  const service = createFeedService(fakeFeedDeps([{ ref: REF, provider: 'kimi' }]).deps);
  try {
    service.kimiNativeRequests(REF, [request], true);
    service.kimiNativeRequests(REF, [{ ...request, id: 'cache-hint:replacement' }], true);
    expect((await service.snapshot(REF)).items).toContainEqual(expect.objectContaining({
      cardId: 'kimi:cache-hint:fixture', state: 'stale',
    }));
    expect((await service.snapshot(REF)).items).toContainEqual(expect.objectContaining({
      cardId: 'kimi:cache-hint:replacement', state: 'pending',
    }));
  } finally {
    await service.stop();
  }
});
