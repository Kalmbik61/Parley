import { expect, it } from 'vitest';
import { fakeClient, fakeFeedDeps, hookRequest, REF } from '../../test/feed-fakes.js';
import { createFeedService } from '../feed/feed-service.js';

it.each(['claude', 'codex', 'kimi', 'qwen', 'grok'])('%s retains an early guest permission when the works cache registers its session', async provider => {
  const fakes = fakeFeedDeps([]);
  const entry = fakes.deps.works.entry;
  fakes.deps.works.entry = (...args) => {
    const value = entry(...args);
    if (value !== undefined) for (const session of value.map.sessions) session.guest = { state: 'prepared' };
    return value;
  };
  const service = createFeedService(fakes.deps);
  const send = (body: Record<string, unknown>) => {
    const request = { ...hookRequest({ session_id: 'synthetic-conversation', ...body }), guest: true as const };
    service.onHook(request);
    return request;
  };
  try {
    send({ hook_event_name: 'UserPromptSubmit', prompt: 'synthetic owner turn' });
    const permission = send({ hook_event_name: 'PermissionRequest', tool_name: 'Edit', tool_input: { path: 'synthetic.txt' } });
    expect(permission.responses).toEqual([]);
    fakes.setSessions([{ ref: REF, provider, providerSessionId: 'synthetic-conversation' }]);
    const snapshot = await service.snapshot(REF);
    expect(permission.responses).toEqual([]);
    const card = snapshot.items.find(item => item.kind === 'permission');
    expect(card).toMatchObject({ state: 'pending' });
    expect(await service.decide(REF, (card as { cardId: string }).cardId, { kind: 'permission', behavior: 'allow' }, fakeClient())).toMatchObject({ applied: true });
    expect(permission.responses).toMatchObject([{ hookSpecificOutput: { decision: { behavior: 'allow' } } }]);
  } finally { await service.stop(); }
});
