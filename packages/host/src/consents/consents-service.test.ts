import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refKey } from '@parley/protocol';
import type { ConsentCard, FolderTrustCard, ProjectMcpCard, SessionRef } from '@parley/protocol';
import { createConsentsService } from './consents-service.js';
import type { ConsentsService, HeldLaunch } from './consents-service.js';

let home = '';
let services: ConsentsService[] = [];
let broadcasts: Array<{ event: string; data: unknown }> = [];

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-consents-'));
  broadcasts = [];
});

afterEach(async () => {
  for (const service of services) service.stop();
  services = [];
  await rm(home, { recursive: true, force: true });
});

const ref = (sessionId: string): SessionRef => ({ projectPath: '/p', workId: 'w-01', sessionId });
const hold = (sessionId: string, mode: HeldLaunch['mode'] = 'launch'): HeldLaunch => ({
  ref: ref(sessionId),
  mode,
  by: 'S01',
});
const requestedBy: FolderTrustCard['requestedBy'] = { source: 'agent', sessionId: 's-01', workId: 'w-01', label: 'Ruslan' };
const input = { projectPath: '/p', folder: '/real/p', requestedBy };

function build(overrides: Partial<Parameters<typeof createConsentsService>[0]> = {}) {
  const trust = { grant: vi.fn(async () => undefined) };
  const continueLaunch = vi.fn<(hold: HeldLaunch) => Promise<void>>(async () => {});
  const refuseLaunch = vi.fn<(hold: HeldLaunch) => Promise<void>>(async () => {});
  const isLive = vi.fn<(ref: SessionRef) => Promise<boolean>>(async () => false);
  const switchAgent = vi.fn<(ref: SessionRef, request: { requestId: string; provider: string; model: string | null; by: string }) => Promise<unknown>>(async () => ({ outcome: 'started' }));
  const tellRequester = vi.fn<(ref: SessionRef, to: string, text: string) => Promise<void>>(async () => {});
  const noticeFailure = vi.fn<(ref: SessionRef, text: string) => void>();
  const service = createConsentsService({
    home,
    host: {
      broadcast: (event, data) => broadcasts.push({ event, data }),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    },
    trust,
    continueLaunch,
    refuseLaunch,
    isLive,
    switchAgent,
    tellRequester,
    noticeFailure,
    ...overrides,
  });
  services.push(service);
  return { service, trust, continueLaunch, refuseLaunch, isLive, switchAgent, tellRequester, noticeFailure };
}

describe('ConsentsService', () => {
  it('request: одна карточка на папку, второй запрос добавляет удержание', async () => {
    const { service, continueLaunch } = build();

    const first = service.request(input, hold('s-02'));
    const second = service.request({ ...input, requestedBy: { source: 'resume' } }, hold('s-03', 'resume'));

    expect(second.id).toBe(first.id);
    expect(first).toMatchObject({ id: 'c-01', kind: 'folder-trust', folder: '/real/p', state: 'pending', requestedBy });
    expect(service.list()).toHaveLength(1);

    await service.decide(first.id, 'allow');
    expect(continueLaunch).toHaveBeenCalledTimes(2);
    expect(continueLaunch.mock.calls.map(([launch]) => refKey(launch.ref))).toEqual([
      refKey(ref('s-02')),
      refKey(ref('s-03')),
    ]);
  });

  it('heldFor: true, пока ждущая карточка держит запуск этой сессии', async () => {
    const { service } = build();
    expect(service.heldFor(ref('s-02'))).toBe(false);
    const card = service.request(input, hold('s-02'));
    expect(service.heldFor(ref('s-02'))).toBe(true);
    expect(service.heldFor(ref('s-09'))).toBe(false);
    await service.decide(card.id, 'allow');
    expect(service.heldFor(ref('s-02'))).toBe(false);
  });

  it('request: тот же запуск дважды — одно удержание; другая папка — другая карточка', async () => {
    const { service, continueLaunch } = build();

    const card = service.request(input, hold('s-02'));
    service.request(input, hold('s-02'));
    const other = service.request({ ...input, projectPath: '/q', folder: '/real/q' }, hold('s-04'));

    expect(other.id).toBe('c-02');
    await service.decide(card.id, 'allow');
    expect(continueLaunch).toHaveBeenCalledTimes(1);
  });

  it('decide(allow): trust.grant один раз, continueLaunch по каждому удержанию, второе решение — applied: false', async () => {
    const { service, trust, continueLaunch, refuseLaunch } = build();
    const card = service.request(input, hold('s-02'));
    service.request(input, hold('s-03'));

    const result = await service.decide(card.id, 'allow', 'telegram');

    expect(result).toEqual({ applied: true, state: 'allowed' });
    expect(trust.grant).toHaveBeenCalledTimes(1);
    expect(trust.grant).toHaveBeenCalledWith('/real/p', 'telegram');
    expect(continueLaunch).toHaveBeenCalledTimes(2);
    expect(refuseLaunch).not.toHaveBeenCalled();
    expect(service.list()).toEqual([]);

    expect(await service.decide(card.id, 'deny')).toEqual({ applied: false, state: 'allowed' });
    expect(await service.decide(card.id, 'allow')).toEqual({ applied: false, state: 'allowed' });
    expect(trust.grant).toHaveBeenCalledTimes(1);
    expect(continueLaunch).toHaveBeenCalledTimes(2);
  });

  it('decide: по умолчанию доверие записывается от окна', async () => {
    const { service, trust } = build();
    const card = service.request(input, hold('s-02'));

    await service.decide(card.id, 'allow');

    expect(trust.grant).toHaveBeenCalledWith('/real/p', 'window');
  });

  it('decide(deny): refuseLaunch по каждому удержанию, доверие не пишется', async () => {
    const { service, trust, continueLaunch, refuseLaunch } = build();
    const card = service.request(input, hold('s-02'));
    service.request(input, hold('s-03'));

    expect(await service.decide(card.id, 'deny')).toEqual({ applied: true, state: 'denied' });

    expect(refuseLaunch).toHaveBeenCalledTimes(2);
    expect(trust.grant).not.toHaveBeenCalled();
    expect(continueLaunch).not.toHaveBeenCalled();
    expect(await service.decide(card.id, 'allow')).toEqual({ applied: false, state: 'denied' });
  });

  it('decide: два нажатия подряд, не дожидаясь первого, — доверие и запуски один раз', async () => {
    const { service, trust, continueLaunch } = build();
    const card = service.request(input, hold('s-02'));

    const [first, second] = await Promise.all([service.decide(card.id, 'allow'), service.decide(card.id, 'allow')]);

    expect([first.applied, second.applied].sort()).toEqual([false, true]);
    expect(trust.grant).toHaveBeenCalledTimes(1);
    expect(continueLaunch).toHaveBeenCalledTimes(1);
  });

  it('decide(allow): доверие не записалось — ошибка наружу, карточка остаётся ждать', async () => {
    const trust = { grant: vi.fn(async () => { throw new Error('диск полон'); }) };
    const { service, continueLaunch } = build({ trust });
    const card = service.request(input, hold('s-02'));

    await expect(service.decide(card.id, 'allow')).rejects.toThrow('диск полон');

    expect(service.list().map((item) => item.id)).toEqual([card.id]);
    expect(continueLaunch).not.toHaveBeenCalled();
  });

  it('сбой продолжения одного запуска не мешает остальным и не ломает ответ', async () => {
    const continueLaunch = vi.fn(async (launch: HeldLaunch) => {
      if (launch.ref.sessionId === 's-02') throw new Error('не поднялась');
    });
    const { service } = build({ continueLaunch });
    const card = service.request(input, hold('s-02'));
    service.request(input, hold('s-03'));

    expect(await service.decide(card.id, 'allow')).toEqual({ applied: true, state: 'allowed' });
    expect(continueLaunch).toHaveBeenCalledTimes(2);
  });

  it('незнакомая карточка — applied: false, а не ошибка', async () => {
    const { service } = build();

    expect((await service.decide('c-99', 'allow')).applied).toBe(false);
  });

  it('onChange: request даёт upsert, decide — removed; отписка работает', async () => {
    const { service } = build();
    const changes: Array<{ upsert: ConsentCard[]; removed: string[] }> = [];
    const off = service.onChange((change) => changes.push(change));

    const card = service.request(input, hold('s-02'));
    service.request(input, hold('s-03'));
    await service.decide(card.id, 'allow');
    off();
    service.request({ ...input, folder: '/real/q' }, hold('s-04'));

    expect(changes).toHaveLength(2);
    expect(changes[0]?.upsert.map((item) => item.id)).toEqual([card.id]);
    expect(changes[0]?.removed).toEqual([]);
    expect(changes[1]).toEqual({ upsert: [], removed: [card.id] });
    expect(broadcasts.map((item) => item.event)).toEqual(['consents.changed', 'consents.changed', 'consents.changed']);
  });

  it('consents.json: версия 1, права 0600, карточка и удержания переживают перезапуск сервиса', async () => {
    const first = build();
    const card = first.service.request(input, hold('s-02'));
    first.service.request(input, hold('s-03', 'resume'));
    first.service.stop();

    const file = path.join(home, 'consents.json');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const raw = JSON.parse(await readFile(file, 'utf8')) as { version: number; cards: ConsentCard[]; holds: Record<string, HeldLaunch[]> };
    expect(raw.version).toBe(1);
    expect(raw.holds[card.id]).toHaveLength(2);

    const second = build();
    expect(second.service.list()).toEqual([card]);
    await second.service.decide(card.id, 'allow');
    expect(second.continueLaunch.mock.calls.map(([launch]) => [launch.ref.sessionId, launch.mode])).toEqual([
      ['s-02', 'launch'],
      ['s-03', 'resume'],
    ]);
  });

  it('после перезапуска удержание живой или закрытой сессии (isLive → true) отброшено, карточка без удержаний — тоже', async () => {
    const first = build();
    const card = first.service.request(input, hold('s-02'));
    first.service.request(input, hold('s-03'));
    const lonely = first.service.request({ ...input, projectPath: '/q', folder: '/real/q' }, hold('s-04'));
    first.service.stop();

    const isLive = vi.fn(async (target: SessionRef) => target.sessionId !== 's-03');
    const second = build({ isLive });
    await vi.waitFor(() => expect(second.service.list().map((item) => item.id)).toEqual([card.id]));

    await second.service.decide(card.id, 'allow');
    expect(second.continueLaunch.mock.calls.map(([launch]) => launch.ref.sessionId)).toEqual(['s-03']);
    expect(lonely.id).not.toBe(card.id);
  });

  it('повреждённый файл — пустое состояние, запись нового запроса работает', async () => {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path.join(home, 'consents.json'), '{ не json', 'utf8');
    const { service } = build();

    expect(service.list()).toEqual([]);
    expect(service.request(input, hold('s-02')).id).toBe('c-01');
  });

  it('номера карточек сквозные и переживают перезапуск', async () => {
    const first = build();
    const card = first.service.request(input, hold('s-02'));
    await first.service.decide(card.id, 'deny');
    first.service.stop();

    const second = build();
    expect(second.service.request(input, hold('s-05')).id).toBe('c-02');
  });
});

describe('ConsentsService: карточка agent-switch', () => {
  const ask = {
    ref: ref('s-03'),
    provider: 'codex',
    providerLabel: 'Codex',
    model: 'gpt-6-astra',
    reason: 'the Claude limit is near',
    requestedBy: { sessionId: 's-01', label: 'Lead' },
  };

  it('refuses a scheduled caller’s switch before creating or reusing a consent card', () => {
    const refuseScheduledPrompt = vi.fn((caller: SessionRef) => refKey(caller) === refKey(ref('s-01')));
    const { service, switchAgent } = build({ refuseScheduledPrompt });
    const manualAsk = { ...ask, requestedBy: { sessionId: 's-02', label: 'Manual lead' } };
    const manualCard = service.requestSwitch(manualAsk);
    const scheduledTarget = service.requestSwitch({ ...manualAsk, ref: ref('s-01') });
    broadcasts.length = 0;

    expect(() => service.requestSwitch(ask)).toThrow(expect.objectContaining({
      code: 'conflict', message: expect.stringMatching(/scheduled agent.*permission request/i),
    }));
    expect(refuseScheduledPrompt).toHaveBeenLastCalledWith(ref('s-01'), 'approval');
    expect(service.list()).toEqual([manualCard, scheduledTarget]);
    expect(service.heldFor(ref('s-01'))).toBe(false);
    expect(switchAgent).not.toHaveBeenCalled();
    expect(broadcasts).toEqual([]);
  });

  it('requestSwitch: карточка ждёт, ничего не меняет; повтор той же просьбы — та же карточка', () => {
    const { service, switchAgent } = build();
    const first = service.requestSwitch(ask);
    expect(first).toMatchObject({ id: 'c-01', kind: 'agent-switch', state: 'pending', projectPath: '/p', ...ask });
    expect(service.requestSwitch({ ...ask, reason: 'again' }).id).toBe(first.id);
    expect(service.requestSwitch({ ...ask, provider: 'claude' }).id).not.toBe(first.id);
    expect(service.list()).toHaveLength(2);
    expect(switchAgent).not.toHaveBeenCalled();
    expect(broadcasts.filter((item) => item.event === 'consents.changed')).toHaveLength(2);
  });

  it('allow из любого канала: switchAgent с id карточки как requestId, от имени просившего', async () => {
    const { service, switchAgent, tellRequester } = build();
    const card = service.requestSwitch(ask);
    expect(await service.decide(card.id, 'allow', 'telegram')).toEqual({ applied: true, state: 'allowed' });
    await vi.waitFor(() => expect(switchAgent).toHaveBeenCalledTimes(1));
    expect(switchAgent).toHaveBeenCalledWith(ref('s-03'), { requestId: card.id, provider: 'codex', model: 'gpt-6-astra', force: true, by: 's-01' });
    expect(tellRequester).not.toHaveBeenCalled();
    expect(service.list()).toEqual([]);
    // Второе решение по той же карточке ничего не повторяет.
    expect((await service.decide(card.id, 'allow')).applied).toBe(false);
    expect(switchAgent).toHaveBeenCalledTimes(1);
  });

  it('карточка без модели: в switchAgent нет model (умолчание роли), force остаётся', async () => {
    const { service, switchAgent } = build();
    const card = service.requestSwitch({ ...ask, model: null });
    await service.decide(card.id, 'allow');
    await vi.waitFor(() => expect(switchAgent).toHaveBeenCalledTimes(1));
    const request = switchAgent.mock.calls[0]![1];
    expect(request).not.toHaveProperty('model');
    expect(request).toMatchObject({ force: true, provider: 'codex' });
  });

  it('deny: письмо просившему «@human declined», замены нет', async () => {
    const { service, switchAgent, tellRequester } = build();
    const card = service.requestSwitch(ask);
    expect(await service.decide(card.id, 'deny')).toEqual({ applied: true, state: 'denied' });
    await vi.waitFor(() => expect(tellRequester).toHaveBeenCalledTimes(1));
    expect(tellRequester).toHaveBeenCalledWith(ref('s-03'), 's-01', '@human declined to continue @s03 on Codex. Nothing changed.');
    expect(switchAgent).not.toHaveBeenCalled();
  });

  it('ошибка замены: письмо просившему и уведомление окну', async () => {
    const { service, tellRequester, noticeFailure } = build({
      switchAgent: async () => {
        throw new Error('Wait until the agent is idle');
      },
    });
    const card = service.requestSwitch(ask);
    await service.decide(card.id, 'allow');
    await vi.waitFor(() => expect(tellRequester).toHaveBeenCalledTimes(1));
    expect(tellRequester.mock.calls[0]?.[2]).toBe('@human allowed continuing @s03 on Codex, but the switch failed: Wait until the agent is idle');
    expect(noticeFailure).toHaveBeenCalledWith(ref('s-03'), 'continuing s-03 on Codex failed: Wait until the agent is idle');
  });

  it('карточка переживает перезапуск хоста, а карточка папки и карточка замены не смешиваются', async () => {
    const first = build();
    const card = first.service.requestSwitch(ask);
    first.service.request(input, hold('s-02'));
    first.service.stop();
    const second = build();
    expect(second.service.list().map((item) => [item.id, item.kind])).toEqual([[card.id, 'agent-switch'], ['c-02', 'folder-trust']]);
    await second.service.decide(card.id, 'allow');
    await vi.waitFor(() => expect(second.switchAgent).toHaveBeenCalledTimes(1));
    expect(second.continueLaunch).not.toHaveBeenCalled();
  });

  describe('смена роли на карточке (спека 2026-11-12, 2.4)', () => {
    const lost = {
      from: 'builtin:architect',
      to: null,
      readOnlyLost: true,
      text: 'Architect is a read-only role and does not run on Qwen Code. The session will continue without a role, and can edit files and run commands.',
    };
    const roleAsk = { ...ask, provider: 'qwen', providerLabel: 'Qwen Code', model: null, roleChange: lost };

    it('карточка несёт смену роли и переживает перезапуск хоста', () => {
      const first = build();
      const card = first.service.requestSwitch(roleAsk);
      expect(card).toMatchObject({ kind: 'agent-switch', roleChange: lost });
      first.service.stop();
      expect(build().service.list()).toEqual([expect.objectContaining({ id: card.id, roleChange: lost })]);
    });

    it('allow без подтверждения или с чужим — bad_request, карточка ждёт, замены нет', async () => {
      const { service, switchAgent } = build();
      const card = service.requestSwitch(roleAsk);
      const refusal = { code: 'bad_request', message: `${lost.text} Allow it in an updated Parley window.` };
      await expect(service.decide(card.id, 'allow')).rejects.toMatchObject(refusal);
      await expect(service.decide(card.id, 'allow', 'window', undefined, undefined, { from: 'builtin:architect', to: 'builtin:executor' })).rejects.toMatchObject(refusal);
      expect(service.list()).toEqual([expect.objectContaining({ id: card.id, state: 'pending' })]);
      expect(switchAgent).not.toHaveBeenCalled();
    });

    it('allow с подтверждением — switchAgent получает смену роли', async () => {
      const { service, switchAgent } = build();
      const card = service.requestSwitch(roleAsk);
      expect(await service.decide(card.id, 'allow', 'window', undefined, undefined, { from: 'builtin:architect', to: null })).toEqual({ applied: true, state: 'allowed' });
      await vi.waitFor(() => expect(switchAgent).toHaveBeenCalledTimes(1));
      expect(switchAgent).toHaveBeenCalledWith(ref('s-03'), {
        requestId: card.id, provider: 'qwen', force: true, by: 's-01', roleChange: { from: 'builtin:architect', to: null },
      });
    });

    it('deny без подтверждения — как всегда', async () => {
      const { service, switchAgent, tellRequester } = build();
      const card = service.requestSwitch(roleAsk);
      expect(await service.decide(card.id, 'deny')).toEqual({ applied: true, state: 'denied' });
      await vi.waitFor(() => expect(tellRequester).toHaveBeenCalledTimes(1));
      expect(switchAgent).not.toHaveBeenCalled();
    });

    it('смена без потери read-only: allow без подтверждения проходит, смена уходит в switchAgent', async () => {
      const { service, switchAgent } = build();
      const plain = { from: 'claude:reviewer', to: 'codex:reviewer', readOnlyLost: false, text: 'Role reviewer does not run on Codex. The session will continue as reviewer (codex).' };
      const card = service.requestSwitch({ ...ask, roleChange: plain });
      await service.decide(card.id, 'allow');
      await vi.waitFor(() => expect(switchAgent).toHaveBeenCalledTimes(1));
      expect(switchAgent.mock.calls[0]![1]).toMatchObject({ roleChange: { from: 'claude:reviewer', to: 'codex:reviewer' } });
    });

    it('карточка без смены роли — switchAgent без roleChange', async () => {
      const { service, switchAgent } = build();
      const card = service.requestSwitch(ask);
      expect(card).not.toHaveProperty('roleChange');
      await service.decide(card.id, 'allow');
      await vi.waitFor(() => expect(switchAgent).toHaveBeenCalledTimes(1));
      expect(switchAgent.mock.calls[0]![1]).not.toHaveProperty('roleChange');
    });
  });
});

describe('ConsentsService: серверы MCP проекта (спека 2026-11-02, 7)', () => {
  const servers = [
    { name: 'a', fingerprint: 'fa', command: 'node a.js' },
    { name: 'b', fingerprint: 'fb', command: 'node b.js' },
  ];
  const mcpInput = { projectPath: '/p', repo: '/real/p', servers, requestedBy };
  const mcpBuild = () => {
    const projectMcp = { record: vi.fn(), lookup: vi.fn<(repo: string, name: string, fingerprint: string) => { enabled: boolean } | undefined>(() => undefined) };
    return { ...build({ projectMcp }), projectMcp };
  };

  it('requestProjectMcp: карточка project-mcp со списком, запуск удержан; повтор по тому же репозиторию — то же удержание', () => {
    const { service, continueLaunch } = mcpBuild();
    const first = service.requestProjectMcp(mcpInput, hold('s-02'));
    expect(first).toMatchObject({ id: 'c-01', kind: 'project-mcp', version: 1, repo: '/real/p', servers, state: 'pending', requestedBy });
    expect(service.requestProjectMcp(mcpInput, hold('s-03')).id).toBe(first.id);
    expect(service.list()).toHaveLength(1);
    expect(continueLaunch).not.toHaveBeenCalled();
    expect(broadcasts.filter((item) => item.event === 'consents.changed')).toHaveLength(1);
    // Другой репозиторий — другая карточка.
    expect(service.requestProjectMcp({ ...mcpInput, repo: '/real/q' }, hold('s-04')).id).not.toBe(first.id);
  });

  it('requestProjectMcp: новый сервер от второго запуска добавляется в карточку, изменённый отпечаток заменяет строку', () => {
    const { service } = mcpBuild();
    const first = service.requestProjectMcp(mcpInput, hold('s-02'));
    const second = service.requestProjectMcp({ ...mcpInput, servers: [{ name: 'c', fingerprint: 'fc', command: 'c' }, { name: 'a', fingerprint: 'fa2', command: 'node a2.js' }] }, hold('s-03'));
    expect(second.id).toBe(first.id);
    expect((second as { servers: Array<{ name: string; fingerprint: string }> }).servers.map((server) => `${server.name}:${server.fingerprint}`).sort()).toEqual(['a:fa2', 'b:fb', 'c:fc']);
  });

  it('decide allow с enabled: записаны все серверы карточки (a включён, b выключен), все удержанные запуски продолжены', async () => {
    const { service, continueLaunch, refuseLaunch, projectMcp, trust } = mcpBuild();
    const card = service.requestProjectMcp(mcpInput, hold('s-02'));
    service.requestProjectMcp(mcpInput, hold('s-03', 'resume'));
    expect(await service.decide(card.id, 'allow', 'island', [{ name: 'a', fingerprint: 'fa' }], 1)).toEqual({ applied: true, state: 'allowed' });
    expect(projectMcp.record).toHaveBeenCalledWith(
      '/real/p',
      [{ name: 'a', fingerprint: 'fa', enabled: true }, { name: 'b', fingerprint: 'fb', enabled: false }],
      'island',
    );
    expect(continueLaunch).toHaveBeenCalledTimes(2);
    expect(refuseLaunch).not.toHaveBeenCalled();
    expect(trust.grant).not.toHaveBeenCalled();
    expect(service.list()).toEqual([]);
    // Второе решение по той же карточке — уже решено.
    expect(await service.decide(card.id, 'allow', 'window', [{ name: 'b', fingerprint: 'fb' }], 1)).toEqual({ applied: false, state: 'allowed' });
    expect(projectMcp.record).toHaveBeenCalledTimes(1);
  });

  it('deny и allow без списка — все выключены, запуск при этом идёт', async () => {
    for (const answer of [() => ['deny', undefined], () => ['allow', undefined], () => ['deny', [{ name: 'a', fingerprint: 'fa' }]]] as const) {
      const { service, continueLaunch, refuseLaunch, projectMcp } = mcpBuild();
      const card = service.requestProjectMcp(mcpInput, hold('s-02'));
      const [decision, enabled] = answer() as ['allow' | 'deny', Array<{ name: string; fingerprint: string }> | undefined];
      await service.decide(card.id, decision, 'window', enabled, 1);
      expect(projectMcp.record.mock.calls[0]![1]).toEqual([
        { name: 'a', fingerprint: 'fa', enabled: false },
        { name: 'b', fingerprint: 'fb', enabled: false },
      ]);
      expect(continueLaunch).toHaveBeenCalledTimes(1);
      expect(refuseLaunch).not.toHaveBeenCalled();
    }
  });

  it('имя, которого нет в карточке, — bad_request до любого изменения: карточка ждёт, ничего не записано и не запущено', async () => {
    const { service, continueLaunch, projectMcp } = mcpBuild();
    const card = service.requestProjectMcp(mcpInput, hold('s-02'));
    await expect(service.decide(card.id, 'allow', 'window', [{ name: 'a', fingerprint: 'fa' }, { name: 'evil', fingerprint: 'fe' }], 1)).rejects.toMatchObject({ code: 'bad_request' });
    expect(projectMcp.record).not.toHaveBeenCalled();
    expect(continueLaunch).not.toHaveBeenCalled();
    expect(service.list()).toHaveLength(1);
    expect(service.list()[0]!.state).toBe('pending');
  });

  it('устаревший отпечаток (список карточки сменился, пока человек смотрел) — bad_request, карточка ждёт, ничего не записано', async () => {
    const { service, continueLaunch, projectMcp } = mcpBuild();
    const card = service.requestProjectMcp(mcpInput, hold('s-02'));
    // Второй запуск принёс другой отпечаток для `a`: карточка теперь про него.
    service.requestProjectMcp({ ...mcpInput, servers: [{ name: 'a', fingerprint: 'fa-new', command: 'node a2.js' }] }, hold('s-03'));
    await expect(service.decide(card.id, 'allow', 'window', [{ name: 'a', fingerprint: 'fa' }], 2)).rejects.toMatchObject({ code: 'bad_request' });
    expect(projectMcp.record).not.toHaveBeenCalled();
    expect(continueLaunch).not.toHaveBeenCalled();
    expect(service.list()).toHaveLength(1);
    expect(service.list()[0]!.state).toBe('pending');
  });

  it('подходящая пара включает сервер, всё остальное в карточке записывается выключенным', async () => {
    const { service, projectMcp } = mcpBuild();
    const card = service.requestProjectMcp(mcpInput, hold('s-02'));
    service.requestProjectMcp({ ...mcpInput, servers: [{ name: 'a', fingerprint: 'fa-new', command: 'node a2.js' }] }, hold('s-03'));
    await service.decide(card.id, 'allow', 'window', [{ name: 'a', fingerprint: 'fa-new' }], 2);
    expect(projectMcp.record.mock.calls[0]![1]).toEqual([
      { name: 'b', fingerprint: 'fb', enabled: false },
      { name: 'a', fingerprint: 'fa-new', enabled: true },
    ]);
  });

  it('имя из карточки с чужим отпечатком отвергается так же, как незнакомое имя', async () => {
    const { service, projectMcp } = mcpBuild();
    const card = service.requestProjectMcp(mcpInput, hold('s-02'));
    await expect(service.decide(card.id, 'allow', 'window', [{ name: 'b', fingerprint: 'fa' }], 1)).rejects.toMatchObject({ code: 'bad_request' });
    expect(projectMcp.record).not.toHaveBeenCalled();
  });

  it('сохранённая карточка без version 1 при загрузке отбрасывается как недействительная, вместе с удержанием', async () => {
    const first = mcpBuild();
    const card = first.service.requestProjectMcp(mcpInput, hold('s-02'));
    first.service.stop();
    const file = path.join(home, 'consents.json');
    const saved = JSON.parse(await readFile(file, 'utf8')) as { cards: Array<Record<string, unknown>> };
    expect(saved.cards[0]!['version']).toBe(1);
    for (const version of [undefined, 2, '1']) {
      const copy = { ...saved, cards: [{ ...saved.cards[0], ...(version === undefined ? { version: undefined } : { version }) }] };
      await writeFile(file, JSON.stringify(copy));
      expect(mcpBuild().service.list()).toEqual([]);
    }
    // Старая форма: поле summary вместо command — тоже недействительна.
    const old = { ...saved, cards: [{ ...saved.cards[0], servers: [{ name: 'a', fingerprint: 'fa', summary: 'node a.js' }] }] };
    await writeFile(file, JSON.stringify(old));
    expect(mcpBuild().service.list()).toEqual([]);
    expect(card.id).toBe('c-01');
  });

  it('revision: 1 у новой карточки, +1 при каждом изменении списка серверов; новое удержание и повтор того же списка — нет', () => {
    const { service } = mcpBuild();
    const first = service.requestProjectMcp(mcpInput, hold('s-02')) as ProjectMcpCard;
    expect(first.revision).toBe(1);
    expect((service.requestProjectMcp(mcpInput, hold('s-03')) as ProjectMcpCard).revision).toBe(1);
    expect((service.requestProjectMcp({ ...mcpInput, servers: [{ name: 'c', fingerprint: 'fc', command: 'c' }] }, hold('s-04')) as ProjectMcpCard).revision).toBe(2);
    expect((service.requestProjectMcp({ ...mcpInput, servers: [{ name: 'a', fingerprint: 'fa-new', command: 'x' }] }, hold('s-05')) as ProjectMcpCard).revision).toBe(3);
    expect((service.list()[0] as ProjectMcpCard).revision).toBe(3);
  });

  it('другая revision (список сменился, пока человек смотрел) — bad_request до любого изменения: карточка ждёт, ничего не записано и не запущено', async () => {
    const { service, continueLaunch, projectMcp } = mcpBuild();
    const card = service.requestProjectMcp(mcpInput, hold('s-02')) as ProjectMcpCard;
    // Добавился сервер, пары старых серверов всё ещё совпадают — но человек этого списка не видел.
    service.requestProjectMcp({ ...mcpInput, servers: [{ name: 'c', fingerprint: 'fc', command: 'c' }] }, hold('s-03'));
    for (const decision of ['allow', 'deny'] as const) {
      await expect(service.decide(card.id, decision, 'window', decision === 'allow' ? [{ name: 'a', fingerprint: 'fa' }] : undefined, card.revision)).rejects.toMatchObject({ code: 'bad_request' });
    }
    expect(projectMcp.record).not.toHaveBeenCalled();
    expect(continueLaunch).not.toHaveBeenCalled();
    expect(service.list()[0]!.state).toBe('pending');
  });

  it('без revision решение по project-mcp — bad_request', async () => {
    const { service, projectMcp } = mcpBuild();
    const card = service.requestProjectMcp(mcpInput, hold('s-02'));
    await expect(service.decide(card!.id, 'allow', 'window', [{ name: 'a', fingerprint: 'fa' }])).rejects.toMatchObject({ code: 'bad_request' });
    await expect(service.decide(card!.id, 'deny', 'window')).rejects.toMatchObject({ code: 'bad_request' });
    expect(projectMcp.record).not.toHaveBeenCalled();
  });

  it('подходящая revision — решение записано о всех серверах карточки', async () => {
    const { service, projectMcp } = mcpBuild();
    const card = service.requestProjectMcp(mcpInput, hold('s-02')) as ProjectMcpCard;
    await service.decide(card.id, 'allow', 'window', [{ name: 'a', fingerprint: 'fa' }], card.revision);
    expect(projectMcp.record).toHaveBeenCalledTimes(1);
  });

  it('гонка: по серверам уже есть решение — запрос не заводит карточку и не держит запуск (null)', async () => {
    const { service, projectMcp, continueLaunch } = mcpBuild();
    const card = service.requestProjectMcp(mcpInput, hold('s-02')) as ProjectMcpCard;
    await service.decide(card.id, 'allow', 'window', [{ name: 'a', fingerprint: 'fa' }], card.revision);
    // Хранилище теперь знает оба сервера; запоздавший запуск (inspect вышел раньше записи) приходит с тем же списком.
    projectMcp.lookup.mockImplementation((_repo, name, fingerprint) => ({ a: 'fa', b: 'fb' }[name] === fingerprint ? { enabled: name === 'a' } : undefined));
    expect(service.requestProjectMcp(mcpInput, hold('s-03'))).toBeNull();
    expect(service.list()).toEqual([]);
    expect(continueLaunch).toHaveBeenCalledTimes(1);
  });

  it('частично решённый список: в карточку попадают только серверы без решения', () => {
    const { service, projectMcp } = mcpBuild();
    projectMcp.lookup.mockImplementation((_repo, name) => (name === 'a' ? { enabled: true } : undefined));
    const card = service.requestProjectMcp(mcpInput, hold('s-02')) as ProjectMcpCard;
    expect(card.servers.map((server) => server.name)).toEqual(['b']);
  });

  it('карточка без revision при загрузке отбрасывается', async () => {
    const first = mcpBuild();
    first.service.requestProjectMcp(mcpInput, hold('s-02'));
    first.service.stop();
    const file = path.join(home, 'consents.json');
    const saved = JSON.parse(await readFile(file, 'utf8')) as { cards: Array<Record<string, unknown>> };
    for (const revision of [undefined, 0, 1.5, '1']) {
      await writeFile(file, JSON.stringify({ ...saved, cards: [{ ...saved.cards[0], ...(revision === undefined ? { revision: undefined } : { revision }) }] }));
      expect(mcpBuild().service.list()).toEqual([]);
    }
  });

  it('карточка и удержание переживают перезапуск хоста', async () => {
    const first = mcpBuild();
    const card = first.service.requestProjectMcp(mcpInput, hold('s-02'));
    first.service.stop();
    const second = mcpBuild();
    expect(second.service.list()).toEqual([expect.objectContaining({ id: card.id, kind: 'project-mcp', repo: '/real/p', servers })]);
    await second.service.decide(card.id, 'allow', 'window', [{ name: 'a', fingerprint: 'fa' }], 1);
    expect(second.continueLaunch).toHaveBeenCalledTimes(1);
  });
});
