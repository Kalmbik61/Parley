import { existsSync } from 'node:fs';
import { mkdir, appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as core from '@parley/core';
import {
  addSession,
  createWork,
  freezeUsage,
  hookedSince,
  readStoredMap,
  transitionSession,
  updateMap,
  workPaths,
  defaultSessionName,
  NEW_LABEL,
  UNTITLED_WORK,
} from '@parley/core';
import type { ProviderLimits, UsageSummary, WorkSession } from '@parley/core';
import type { EventData, EventName, LiveMetrics, SessionRef } from '@parley/protocol';
import { refKey } from '@parley/protocol';
import type { HostContext } from '../context.js';
import type { LimitsService } from '../limits/limits-service.js';
import { createWorksService } from '../works/works-service.js';
import type { WorksService } from '../works/works-service.js';
import { createActivityService, PENDING_LETTER_TEXT_MAX, wholeSessionUsage } from './activity-service.js';
import type { ActivityService, ActivityServiceOptions } from './activity-service.js';
import type { SubagentMeta } from './subagent-meta.js';
import { createWindowCounters } from '../health/window-counters.js';

let home = '';
let project = '';
let claudeRoot = '';
let codexRoot = '';
let broadcasts: Array<{ event: EventName; data: unknown }>;
let services: Array<{ stop: () => Promise<void> }> = [];

function fakeHost(): HostContext {
  return {
    version: '0.0.0',
    startedAt: new Date().toISOString(),
    paths: { dir: '', socket: '', token: '', pid: '', log: '' },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    clients: () => [],
    liveSessions: () => 0,
    broadcast: (event, data) => broadcasts.push({ event, data: data as EventData<EventName> }),
    onShutdown: () => {},
    shutdown: async () => {},
    busy: () => {},
  };
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-home-'));
  project = await mkdtemp(path.join(tmpdir(), 'parley-project-'));
  claudeRoot = await mkdtemp(path.join(tmpdir(), 'parley-claude-'));
  // Второй корень тоже временный: иначе индекс логов читал бы настоящий ~/.codex
  // (use-sessions.test.tsx, use-session-link.test.tsx — тот же приём).
  codexRoot = await mkdtemp(path.join(tmpdir(), 'parley-codex-'));
  process.env['PARLEY_HOME'] = home;
  broadcasts = [];
});

afterEach(async () => {
  await Promise.all(services.map((service) => service.stop()));
  services = [];
  delete process.env['PARLEY_HOME'];
  await Promise.all(
    [home, project, claudeRoot, codexRoot].map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function works(): Promise<WorksService> {
  const service = createWorksService(fakeHost());
  services.push(service);
  await service.start();
  return service;
}

function activity(worksService: WorksService, options: ActivityServiceOptions = {}): ActivityService {
  const host = fakeHost();
  const service = createActivityService(host, worksService, {
    silenceThresholdMs: 30_000,
    claudeRoot,
    codexRoot,
    ...options,
  });
  services.push(service);
  return service;
}

const settle = (ms = 250): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Ждёт условие вместо фиксированной паузы: под полной сборкой пакетов файлы
 * тестов идут параллельно, и разовый `settle()` иногда не успевает застать
 * промежуточное состояние (use-sessions.test.tsx, use-session-link.test.tsx —
 * тот же приём).
 */
const waitFor = async (check: () => boolean, timeoutMs = 5000): Promise<void> => {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('не дождались условия');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/**
 * Метка сессии — с диска, а не из снимка works-сервиса: снимок обновляет fs-наблюдатель, и под нагрузкой
 * его событие приходит поздно или теряется, тогда как проверяется запись автозаголовка в карту.
 */
const labelOnDisk = async (workId: string, sessionId: string): Promise<string | undefined> =>
  (readStoredMap(project, workId)).sessions.find((s) => s.id === sessionId)?.label;

const hook = (name: string, extra: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ hook_event_name: name, ...extra })}\n`;

/**
 * Толчок пересчёта сессии правкой её же записи в карте: проход работ пересчитывает только сессии с изменившимся входом,
 * и работа, заведённая рядом (`createWork`), чужую сессию уже не толкает.
 */
const nudge = (ref: SessionRef, task: string): Promise<unknown> =>
  updateMap(project, ref.workId, (map) => {
    const session = map.sessions.find((item) => item.id === ref.sessionId);
    if (session !== undefined) session.task = task;
  });

/**
 * Заводит активную сессию `s-01` в новой работе и готовит каталог `events/`. `label: NEW_LABEL` — карта старой
 * сборки (метка на диске: `addSession` сама её уже не оставляет), `label: ''` — имя по умолчанию.
 */
async function activeSession(over: {
  provider?: string;
  launchedBy?: 'tui' | 'cli' | 'host';
  providerSessionId?: string | null;
  label?: string;
  workTitle?: string;
  createEventsDir?: boolean;
} = {}): Promise<{ workId: string; ref: SessionRef }> {
  const map = await createWork(project, { title: over.workTitle ?? 'Работа' });
  let sessionId = '';
  await updateMap(project, map.work.id, (current) => {
    const created = addSession(current, {
      provider: over.provider ?? 'claude',
      label: over.label ?? 'план',
      task: 'сделать',
    });
    if (over.label === NEW_LABEL) created.label = NEW_LABEL;
    sessionId = created.id;
    created.launchedBy = over.launchedBy ?? 'host';
    if (over.providerSessionId !== undefined) created.providerSessionId = over.providerSessionId;
    transitionSession(current, created.id, 'active');
  });

  if (over.createEventsDir !== false) {
    await mkdir(workPaths(project, map.work.id).events, { recursive: true });
  }

  return { workId: map.work.id, ref: { projectPath: project, workId: map.work.id, sessionId } };
}

function activityChanges(ref: SessionRef): Array<{ activity: string; metrics: unknown }> {
  return broadcasts
    .filter((entry) => entry.event === 'activity.changed')
    .map((entry) => entry.data as { ref: SessionRef; activity: { activity: string }; metrics: unknown })
    .filter((entry) => refKey(entry.ref) === refKey(ref))
    .map((entry) => ({ activity: entry.activity.activity, metrics: entry.metrics }));
}

describe('createActivityService', () => {
  it('native Grok follows the states of its journal past the silence threshold and sleeps clean', async () => {
    const { ref } = await activeSession({ provider: 'grok' });
    const w = await works();
    const a = activity(w, { silenceThresholdMs: 50 });
    await a.start();
    a.processStarted(ref);
    await settle();
    // Before the journal appears the host knows nothing of the TUI.
    expect(a.get(ref)?.activity.activity).toMatch(/^(idle|unseen)$/);
    a.grokActivity(ref, 'ready');
    expect(a.get(ref)?.activity.activity).toBe('idle');
    a.grokActivity(ref, 'working');
    await settle();
    expect(a.get(ref)?.activity.activity).toBe('working');
    a.grokActivity(ref, 'blocked');
    expect(a.get(ref)?.activity.activity).toBe('blocked');
    a.grokActivity(ref, 'working');
    expect(a.get(ref)?.activity.activity).toBe('working');
    a.grokActivity(ref, 'ended');
    expect(a.get(ref)?.activity.activity).toBe('unseen');
    a.terminalStopped(ref);
    await updateMap(project, ref.workId, map => transitionSession(map, ref.sessionId, 'sleeping'));
    await waitFor(() => w.entry(project, ref.workId)?.map.sessions.find(item => item.id === ref.sessionId)?.lifecycle === 'sleeping');
    expect(a.get(ref)?.activity.need).toBeNull();
    expect(a.get(ref)?.activity.activity).not.toBe('working');
  });

  it('1: UserPromptSubmit → working; Stop → unseen; markSeen → idle', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();

    await appendFile(
      path.join(workPaths(project, ref.workId).events, `${ref.sessionId}.jsonl`),
      hook('UserPromptSubmit'),
    );
    await settle();
    expect(a.get(ref)?.activity.activity).toBe('working');

    await appendFile(
      path.join(workPaths(project, ref.workId).events, `${ref.sessionId}.jsonl`),
      hook('Stop'),
    );
    await settle();
    expect(a.get(ref)?.activity.activity).toBe('unseen');

    a.markSeen(ref);
    await settle(50);
    expect(a.get(ref)?.activity.activity).toBe('idle');
  }, 20_000);

  it('2: PermissionRequest → blocked; Notification elicitation_complete → working', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();

    await appendFile(
      path.join(workPaths(project, ref.workId).events, `${ref.sessionId}.jsonl`),
      `${hook('UserPromptSubmit')}${hook('PermissionRequest')}`,
    );
    await settle();
    expect(a.get(ref)?.activity.activity).toBe('blocked');

    await appendFile(
      path.join(workPaths(project, ref.workId).events, `${ref.sessionId}.jsonl`),
      hook('Notification', { notification_type: 'elicitation_complete' }),
    );
    await settle();
    expect(a.get(ref)?.activity.activity).toBe('working');
  }, 20_000);

  it('2а: после Stop служебные записи журнала Claude Code (итоги хуков, длительность) не возвращают working', async () => {
    const { ref } = await activeSession({ providerSessionId: 's-tail' });
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();

    const journal = path.join(workPaths(project, ref.workId).events, `${ref.sessionId}.jsonl`);
    await appendFile(journal, hook('UserPromptSubmit'));
    await appendFile(journal, hook('Stop'));
    await waitFor(() => a.get(ref)?.activity.activity === 'unseen');

    // Как пишет Claude Code: ответ — до Stop, итоги хуков и длительность хода — после него (живая проверка
    // 2026-10-02: по этим записям сессия ещё 30 с числилась working, и письма ей ждали).
    const before = new Date(Date.now() - 5_000).toISOString();
    const after = new Date(Date.now() + 2_000).toISOString();
    const record = (value: Record<string, unknown>): string => JSON.stringify({ sessionId: 's-tail', ...value });
    await mkdir(path.join(claudeRoot, '-proj'), { recursive: true });
    await writeFile(
      path.join(claudeRoot, '-proj', 's-tail.jsonl'),
      `${[
        record({ type: 'user', timestamp: before, message: { role: 'user', content: 'привет' } }),
        record({ type: 'assistant', timestamp: before, message: { role: 'assistant', content: [{ type: 'text', text: 'ок' }] } }),
        record({ type: 'system', subtype: 'stop_hook_summary', timestamp: after }),
        record({ type: 'system', subtype: 'turn_duration', timestamp: after, durationMs: 1000 }),
      ].join('\n')}\n`,
    );

    await waitFor(() => a.logFile(ref) !== null, 15_000);
    await settle(400);
    expect(a.get(ref)?.activity).toMatchObject({ activity: 'unseen', source: 'hooks' });
  }, 30_000);

  it('2а-codex: codexLogFiles у сессии не Codex пуст, reindexLog не падает на отсутствующем файле', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();

    expect(a.codexLogFiles(ref)).toEqual([]);
    await expect(a.reindexLog(path.join(claudeRoot, 'нет-такого.jsonl'))).resolves.toBeUndefined();
  });

  it('2б: mailWaiting — причина ожидания писем уходит в метрики и рассылку, null её снимает', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();
    expect(a.get(ref)?.metrics?.mailWaiting ?? null).toBeNull();

    a.mailWaiting(ref, 'draft');
    expect(a.get(ref)?.metrics?.mailWaiting).toBe('draft');
    const sent = activityChanges(ref).length;
    // То же значение — ни пересчёта, ни рассылки.
    a.mailWaiting(ref, 'draft');
    expect(activityChanges(ref)).toHaveLength(sent);

    a.mailWaiting(ref, null);
    expect(a.get(ref)?.metrics?.mailWaiting).toBeNull();
  });

  it('2в: контекст — setContext уходит в метрики, setCompaction прячет старый процент до свежего наблюдения', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();
    expect(a.get(ref)?.metrics?.context ?? null).toBeNull();

    const fill = { usedPercent: 82, windowTokens: 200_000, usedTokens: 164_000, at: '2026-10-15T10:00:00.000Z' };
    a.setContext(ref, fill);
    expect(a.get(ref)?.metrics).toMatchObject({ context: fill, compaction: null });
    const sent = activityChanges(ref).length;
    // То же значение — ни пересчёта, ни рассылки.
    a.setContext(ref, { ...fill });
    expect(activityChanges(ref)).toHaveLength(sent);

    a.setCompaction(ref, { phase: 'pending', finishedAt: null });
    expect(a.get(ref)?.metrics).toMatchObject({ context: fill, compaction: 'pending' });
    a.setCompaction(ref, { phase: null, finishedAt: '2026-10-15T10:05:00.000Z' });
    expect(a.get(ref)?.metrics).toMatchObject({ context: null, compaction: 'compacted' });
    a.setContext(ref, { ...fill, usedPercent: 12, at: '2026-10-15T10:06:00.000Z' });
    expect(a.get(ref)?.metrics).toMatchObject({ context: { usedPercent: 12 }, compaction: null });
  });

  it('3: без хуков тишина лога дольше порога → idle, таймер срабатывает один раз', async () => {
    const startedAt = new Date().toISOString();
    const { ref } = await activeSession({ providerSessionId: 's-log', createEventsDir: false });

    await mkdir(path.join(claudeRoot, '-proj'), { recursive: true });
    await writeFile(
      path.join(claudeRoot, '-proj', 's-log.jsonl'),
      `${JSON.stringify({
        type: 'user',
        sessionId: 's-log',
        timestamp: startedAt,
        message: { role: 'user', content: 'привет' },
      })}\n`,
    );

    // Порог с запасом: индекс логов строится в фоне (не блокирует `start()`,
    // иначе гигабайты настоящей истории задержали бы старт хоста) и под общей
    // сборкой пакетов подключается позже, чем в одиночном прогоне. Пока индекс
    // ещё пуст, о сессии вообще ничего не известно — это `idle` (4.1), а не
    // `working`, поэтому ждём именно страховку по логу (`source: 'log'`), а не
    // первое появление записи.
    const w = await works();
    const a = activity(w, { silenceThresholdMs: 6000 });
    await a.start();
    await waitFor(() => a.get(ref)?.activity.source === 'log', 15_000);
    expect(a.get(ref)?.activity.activity).toBe('working');

    // Порог тишины истёк — таймер сам поднял состояние, без нового опроса.
    await waitFor(() => a.get(ref)?.activity.activity === 'unseen', 15_000);

    const changes = activityChanges(ref);
    expect(changes.length).toBeGreaterThanOrEqual(1);
    expect(changes[changes.length - 1]?.activity).toBe('unseen');
    // Ждём ещё: значение не колышется — второго срабатывания таймера не было.
    await settle(500);
    expect(activityChanges(ref)).toEqual(changes);
  }, 40_000);

  it('4: SubagentStart ×2 и SubagentStop ×1 того же id → subagents: 1', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();

    await appendFile(
      path.join(workPaths(project, ref.workId).events, `${ref.sessionId}.jsonl`),
      hook('UserPromptSubmit') +
        hook('SubagentStart', { agent_id: 'a1' }) +
        hook('SubagentStart', { agent_id: 'a2' }) +
        hook('SubagentStop', { agent_id: 'a1' }),
    );
    await settle();
    expect(a.get(ref)?.activity.subagents).toBe(1);
    expect(a.get(ref)?.metrics?.subagents).toBe(1);
  }, 20_000);

  it('5: unread считается по письмам работы', async () => {
    const { ref, workId } = await activeSession();
    await updateMap(project, workId, (_map, letters) => {
      letters.add({ roomId: null, from: 's-00', to: [ref.sessionId], text: 'привет', kind: 'note' });
      letters.add({ roomId: null, from: 's-00', to: [ref.sessionId], text: 'ещё', kind: 'note' });
      letters.add({ roomId: null, from: 's-00', to: [ref.sessionId], text: 'прочитано', kind: 'note', readBy: { [ref.sessionId]: new Date().toISOString() } });
    });

    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();

    expect(a.get(ref)?.metrics?.unread).toBe(2);
  }, 20_000);

  // Спека хранилища 6.2: метрики собираются для каждой сессии на каждое изменение; число читается по карте снимка хоста,
  // а не по карте из базы (кэш карт — 32 записи, при большем числе работ каждый проход грузил бы их заново).
  it('5а: unread считается по карте снимка хоста, карта из базы для этого не нужна', async () => {
    const { ref, workId } = await activeSession();
    await updateMap(project, workId, (_map, letters) => {
      letters.add({ roomId: null, from: 's-00', to: [ref.sessionId], text: 'привет', kind: 'note' });
    });

    const w = await works();
    const unread = vi.spyOn(core, 'unreadCount');
    try {
      const a = activity(w);
      await a.start();
      await settle();

      expect(a.get(ref)?.metrics?.unread).toBe(1);
      expect(unread).toHaveBeenCalled();
      for (const call of unread.mock.calls) {
        expect(call[3]?.map?.work.id).toBe(workId);
      }
    } finally {
      unread.mockRestore();
    }
  }, 20_000);

  // Спека rooms.mail 6.7: запись одних писем не зовёт `works.onChange`, и число непрочитанного адресата и читателя
  // обновляется по `onMail`.
  it('5б: новое письмо и отметка прочтения обновляют unread сессии без works.changed', async () => {
    const { ref, workId } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();
    expect(a.get(ref)?.metrics?.unread).toBe(0);
    const worksChanged = (): number => broadcasts.filter((item) => item.event === 'works.changed').length;
    const before = worksChanged();

    // `onMail` зовётся при коммите, до возврата `updateMap`: число уже новое, ждать индекс логов или опрос незачем (они
    // пересчитали бы сессию и без письма, и тест не отличил бы их от `onMail`).
    let letterId = '';
    await updateMap(project, workId, (_map, letters) => {
      letterId = letters.add({ roomId: null, from: 's-00', to: [ref.sessionId], text: 'привет', kind: 'note' }).id;
    });
    expect(a.get(ref)?.metrics?.unread).toBe(1);

    await updateMap(project, workId, (_map, letters) => {
      letters.markRead(ref.sessionId, [letterId], new Date().toISOString());
    });
    expect(a.get(ref)?.metrics?.unread).toBe(0);
    expect(worksChanged()).toBe(before);
  }, 20_000);

  // Очередь Chat: письма, которые сессия ещё не забрала, окно показывает серыми, пока будильник их держит (сжатие, ход).
  it('5г: недоставленные письма — в metrics.pendingLetters по порядку, текст сокращён; прочитанное оттуда уходит', async () => {
    const { ref, workId } = await activeSession();
    let first = '';
    await updateMap(project, workId, (_map, letters) => {
      first = letters.add({ roomId: null, from: 's-00', to: [ref.sessionId], text: 'привет', kind: 'note' }).id;
      letters.add({ roomId: null, from: 's-00', to: [ref.sessionId], text: 'прочитано', kind: 'note', readBy: { [ref.sessionId]: new Date().toISOString() } });
      letters.add({ roomId: null, from: 'human', to: [ref.sessionId], text: 'x'.repeat(PENDING_LETTER_TEXT_MAX + 50), kind: 'note' });
    });
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();

    const pending = (): Array<[string, string]> => (a.get(ref)?.metrics?.pendingLetters ?? []).map((letter) => [letter.from, letter.text]);
    expect(pending()).toEqual([
      ['s-00', 'привет'],
      ['human', `${'x'.repeat(PENDING_LETTER_TEXT_MAX)}…`],
    ]);

    await updateMap(project, workId, (_map, letters) => {
      letters.markRead(ref.sessionId, [first], new Date().toISOString());
    });
    expect(pending().map(([from]) => from)).toEqual(['human']);
  }, 20_000);

  // Метрики пересчитываются на каждый хук, а письма читаются из базы с текстом: без новых писем список берётся из памяти.
  it('5д: хуки без новых писем список незабранных писем заново не читают; новое письмо — читают', async () => {
    const { ref, workId } = await activeSession();
    await updateMap(project, workId, (_map, letters) => {
      letters.add({ roomId: null, from: 's-00', to: [ref.sessionId], text: 'привет', kind: 'note' });
    });
    const counters = createWindowCounters();
    const w = await works();
    const a = activity(w, { windowCounters: counters });
    await a.start();
    await settle();
    const base = counters.read().recomputes;
    const reads = vi.spyOn(core, 'unreadLetters');
    try {
      await appendFile(path.join(workPaths(project, ref.workId).events, `${ref.sessionId}.jsonl`), hook('UserPromptSubmit') + hook('Stop'));
      await settle();
      expect(counters.read().recomputes).toBeGreaterThan(base);
      expect(reads).not.toHaveBeenCalled();

      await updateMap(project, workId, (_map, letters) => {
        letters.add({ roomId: null, from: 's-00', to: [ref.sessionId], text: 'ещё', kind: 'note' });
      });
      expect(a.get(ref)?.metrics?.pendingLetters?.map((letter) => letter.text)).toEqual(['привет', 'ещё']);
      expect(reads).toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
  }, 20_000);

  // Тот же рисунок, что у будильника: каждое уведомление `onMail` пересчитывало адресата и перечитывало его журнал заново.
  it('5в: пачка из 60 писем подряд пересчитывает сессию и читает её журнал по разу, а не по разу на письмо', async () => {
    const { ref, workId } = await activeSession();
    const counters = createWindowCounters();
    const w = await works();
    const a = activity(w, { windowCounters: counters });
    await a.start();
    await settle();
    const base = counters.read().recomputes;

    // Записи подряд без `await`: уведомления `onMail` приходят в одном синхронном ходу.
    for (let at = 1; at <= 60; at += 1) {
      core.writeLetters(project, workId, (letters) => {
        letters.add({ roomId: null, from: 's-00', to: [ref.sessionId], text: `письмо ${at}`, kind: 'note' });
      });
    }
    await waitFor(() => a.get(ref)?.metrics?.unread === 60);
    await settle(100);

    // Один пересчёт сразу и один после чтения журнала; раньше — по два на каждое из 60 писем.
    expect(counters.read().recomputes - base).toBeLessThanOrEqual(4);
  }, 20_000);

  it('6: автозаголовок применяется один раз, переименованную вручную не трогает', async () => {
    const { ref, workId } = await activeSession({ label: NEW_LABEL, providerSessionId: 's-title' });
    await mkdir(path.join(claudeRoot, '-proj'), { recursive: true });
    await writeFile(
      path.join(claudeRoot, '-proj', 's-title.jsonl'),
      `${JSON.stringify({ type: 'custom-title', customTitle: 'первый заголовок', sessionId: 's-title' })}\n`,
    );

    const w = await works();
    const a = activity(w);
    await a.start();
    // Индекс логов строится в фоне (не блокирует старт) — под общей сборкой
    // пакетов подключается заметно медленнее, чем в одиночном прогоне.
    await vi.waitFor(
      async () => expect(await labelOnDisk(workId, ref.sessionId)).toBe('первый заголовок'),
      { timeout: 30_000, interval: 25 },
    );

    // Переименовали руками — метка больше не NEW_LABEL.
    await updateMap(project, workId, (map) => {
      const session = map.sessions.find((s) => s.id === ref.sessionId);
      if (session) session.label = 'своё имя';
    });

    // Заголовок в логе изменился — автозаголовок это уже не трогает. Ждём с
    // запасом сверх `watchSessions`'ного debounce (300мс по умолчанию в core):
    // если бы автозаголовок сработал повторно, за это время он бы успел.
    await appendFile(
      path.join(claudeRoot, '-proj', 's-title.jsonl'),
      `${JSON.stringify({ type: 'custom-title', customTitle: 'другой заголовок', sessionId: 's-title' })}\n`,
    );
    await settle(1500);

    expect(await labelOnDisk(workId, ref.sessionId)).toBe('своё имя');
  }, 60_000);

  it('6b: ярлык в прежней русской записи (карта сборки до перевода) тоже получает автозаголовок', async () => {
    const { ref, workId } = await activeSession({ label: 'новая сессия', providerSessionId: 's-legacy' });
    await mkdir(path.join(claudeRoot, '-proj'), { recursive: true });
    await writeFile(
      path.join(claudeRoot, '-proj', 's-legacy.jsonl'),
      `${JSON.stringify({ type: 'custom-title', customTitle: 'заголовок из лога', sessionId: 's-legacy' })}\n`,
    );

    const w = await works();
    await activity(w).start();
    await vi.waitFor(
      async () => expect(await labelOnDisk(workId, ref.sessionId)).toBe('заголовок из лога'),
      { timeout: 30_000, interval: 25 },
    );
  }, 60_000);

  // Агент комнаты без задачи: первым в его терминал пришёл указатель на письма, и автозаголовок сборок до 0.7.0
  // включительно делал его именем сессии (карта пользователя w-0043).
  const POINTER = 'New messages (1) in r-01 "Second". Call check_inbox.';
  const record = (value: Record<string, unknown>, id: string): string => `${JSON.stringify({ sessionId: id, ...value })}\n`;
  /** Лог агента, разбуженного почтой: первая реплика — указатель, `ai-title` Claude сгенерировал по нему. */
  const pointerLog = (id: string): string =>
    record({ type: 'user', timestamp: '2026-10-07T10:00:00.000Z', message: { role: 'user', content: POINTER } }, id) +
    record({ type: 'last-prompt', lastPrompt: POINTER }, id) +
    record({ type: 'ai-title', aiTitle: 'Проверка входящих сообщений' }, id) +
    record(
      {
        type: 'assistant',
        timestamp: '2026-10-07T10:00:05.000Z',
        message: { id: 'msg-1', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ок' }] },
      },
      id,
    );

  it('6c: разговор, начатый указателем на письма, автозаголовка не получает; ярлык-указатель — снова метка новой сессии', async () => {
    const { ref, workId } = await activeSession({ label: POINTER, providerSessionId: 's-pointer' });
    await mkdir(path.join(claudeRoot, '-proj'), { recursive: true });
    await writeFile(path.join(claudeRoot, '-proj', 's-pointer.jsonl'), pointerLog('s-pointer'));

    const w = await works();
    const a = activity(w);
    await a.start();
    await vi.waitFor(async () => expect(await labelOnDisk(workId, ref.sessionId)).toBe(NEW_LABEL), {
      timeout: 30_000,
      interval: 25,
    });
    // Индекс лога доехал (модель из него в метриках), а `ai-title` по указателю ярлыком так и не стал.
    await vi.waitFor(() => expect(a.get(ref)?.metrics?.model).toBe('claude-opus-5-5'), { timeout: 30_000, interval: 25 });
    await appendFile(
      path.join(claudeRoot, '-proj', 's-pointer.jsonl'),
      record({ type: 'ai-title', aiTitle: 'Сообщения в r-01 «Second»' }, 's-pointer'),
    );
    await settle(1500);
    expect(await labelOnDisk(workId, ref.sessionId)).toBe(NEW_LABEL);
  }, 60_000);

  it('6d: /rename человека (custom-title) в разговоре, начатом указателем, — имя', async () => {
    const { ref, workId } = await activeSession({ label: NEW_LABEL, providerSessionId: 's-renamed' });
    await mkdir(path.join(claudeRoot, '-proj'), { recursive: true });
    await writeFile(
      path.join(claudeRoot, '-proj', 's-renamed.jsonl'),
      pointerLog('s-renamed') + record({ type: 'custom-title', customTitle: 'ревьюер' }, 's-renamed'),
    );

    const w = await works();
    await activity(w).start();
    await vi.waitFor(async () => expect(await labelOnDisk(workId, ref.sessionId)).toBe('ревьюер'), {
      timeout: 30_000,
      interval: 25,
    });
  }, 60_000);

  /** Название работы — с диска, по той же причине, что и `labelOnDisk`. */
  const workTitleOnDisk = async (workId: string): Promise<string> => (readStoredMap(project, workId)).work.title;

  it('6e: сессия с именем по умолчанию в безымянной работе: ярлык не меняется, работа называется по заголовку лога', async () => {
    const { ref, workId } = await activeSession({ label: '', workTitle: UNTITLED_WORK, providerSessionId: 's-untitled' });
    expect(await labelOnDisk(workId, ref.sessionId)).toBe(defaultSessionName(ref.sessionId));
    await mkdir(path.join(claudeRoot, '-proj'), { recursive: true });
    await writeFile(
      path.join(claudeRoot, '-proj', 's-untitled.jsonl'),
      `${JSON.stringify({ type: 'custom-title', customTitle: 'Починить сборку', sessionId: 's-untitled' })}\n`,
    );

    const w = await works();
    const a = activity(w);
    await a.start();
    await vi.waitFor(async () => expect(await workTitleOnDisk(workId)).toBe('Починить сборку'), {
      timeout: 30_000,
      interval: 25,
    });
    // Имя постоянное: заголовок лога его не заменил.
    expect(await labelOnDisk(workId, ref.sessionId)).toBe(defaultSessionName(ref.sessionId));

    // Заголовок в логе изменился — ни ярлык, ни уже названная работа не меняются.
    await appendFile(
      path.join(claudeRoot, '-proj', 's-untitled.jsonl'),
      `${JSON.stringify({ type: 'custom-title', customTitle: 'Другой заголовок', sessionId: 's-untitled' })}\n`,
    );
    await settle(1500);
    expect(await workTitleOnDisk(workId)).toBe('Починить сборку');
    expect(await labelOnDisk(workId, ref.sessionId)).toBe(defaultSessionName(ref.sessionId));
  }, 60_000);

  it('6f: сессия с именем в работе с названием: заголовок лога не меняет ни ярлык, ни название', async () => {
    const { ref, workId } = await activeSession({ label: '', providerSessionId: 's-named' });
    await mkdir(path.join(claudeRoot, '-proj'), { recursive: true });
    await writeFile(
      path.join(claudeRoot, '-proj', 's-named.jsonl'),
      record({ type: 'custom-title', customTitle: 'Починить сборку' }, 's-named') +
        record(
          {
            type: 'assistant',
            timestamp: '2026-10-07T10:00:05.000Z',
            message: { id: 'msg-1', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ок' }] },
          },
          's-named',
        ),
    );

    const w = await works();
    const a = activity(w);
    await a.start();
    // Индекс лога доехал (модель из него в метриках): заголовок из него хост уже мог бы применить.
    await vi.waitFor(() => expect(a.get(ref)?.metrics?.model).toBe('claude-opus-5-5'), { timeout: 30_000, interval: 25 });
    await settle(1500);

    expect(await labelOnDisk(workId, ref.sessionId)).toBe(defaultSessionName(ref.sessionId));
    expect(await workTitleOnDisk(workId)).toBe('Работа');
  }, 60_000);

  it('7: hooks-missing приходит один раз для сессии хоста без журнала', async () => {
    const { ref } = await activeSession({ launchedBy: 'host', createEventsDir: false });
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle(200);

    const notices = broadcasts.filter(
      (entry) =>
        entry.event === 'host.notice' &&
        (entry.data as { kind: string }).kind === 'hooks-missing',
    );
    expect(notices).toHaveLength(1);
    expect((notices[0]?.data as { text: string }).text).toMatch(
      /^Claude Code hooks did not arrive for session s-\d+ — status comes from the log$/,
    );

    // Дальнейшие пересчёты (например, правка записи самой сессии) второго не дают.
    await nudge(ref, 'другая задача');
    await settle(200);
    expect(
      broadcasts.filter(
        (entry) =>
          entry.event === 'host.notice' &&
          (entry.data as { kind: string }).kind === 'hooks-missing',
      ),
    ).toHaveLength(1);
  }, 20_000);

  it('7б: чужая сессия (не host) без журнала предупреждения не даёт', async () => {
    await activeSession({ launchedBy: 'tui', createEventsDir: false });
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle(200);

    expect(
      broadcasts.some(
        (entry) =>
          entry.event === 'host.notice' &&
          (entry.data as { kind: string }).kind === 'hooks-missing',
      ),
    ).toBe(false);
  }, 20_000);

  it('trust-wait (план, кусок 4.2): сессия в worktree без единого хука за trustWaitMs — уведомление', async () => {
    const { ref } = await activeSession({ createEventsDir: false });
    // Стаб без `STUB_HOOKS` — журнала не будет вовсе (как хуки Claude Code,
    // застрявшего на диалоге доверия к незнакомой папке, спека 8.2).
    await updateMap(project, ref.workId, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
      if (session === undefined) return;
      session.worktree = {
        path: path.join(project, 'worktree'),
        branch: 'harnas/w-0001/s-01',
        base: 'main',
        createdAt: new Date().toISOString(),
      };
    });

    const w = await works();
    const a = activity(w, { trustWaitMs: 200 });
    await a.start();

    await waitFor(
      () =>
        broadcasts.some(
          (entry) => entry.event === 'host.notice' && (entry.data as { kind: string }).kind === 'trust-wait',
        ),
      5000,
    );

    const notice = broadcasts.find(
      (entry) => entry.event === 'host.notice' && (entry.data as { kind: string }).kind === 'trust-wait',
    );
    expect((notice?.data as { ref: SessionRef }).ref).toEqual(ref);
    expect((notice?.data as { text: string }).text).toMatch(
      /^S\d+ has not responded since launch — it may be waiting for folder trust$/,
    );
  }, 20_000);

  /** Сессия `ref` — в worktree: trust-wait ждут только такие (спека 8.2). */
  async function intoWorktree(ref: SessionRef): Promise<void> {
    await updateMap(project, ref.workId, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
      if (session === undefined) return;
      session.worktree = {
        path: path.join(project, 'worktree'),
        branch: 'harnas/w-0001/s-01',
        base: 'main',
        createdAt: new Date().toISOString(),
      };
    });
  }

  const trustWaitSent = (): boolean =>
    broadcasts.some(
      (entry) => entry.event === 'host.notice' && (entry.data as { kind: string }).kind === 'trust-wait',
    );

  // Раунд исправлений 1 куска 3.3 (ревью B, находка 2): каталог `events/` заводится при
  // старте сессии, и журнал без событий читается пустым массивом, а не `null`. Прежняя
  // проверка `!== null` считала пустой журнал «хук пришёл» — ⚠ не появлялся никогда.
  it('trust-wait: журнал есть, но пуст (каталог events/ уже заведён) — уведомление приходит', async () => {
    const { ref } = await activeSession();
    await intoWorktree(ref);
    const w = await works();
    const a = activity(w, { trustWaitMs: 200 });
    await a.start();

    await waitFor(trustWaitSent, 5000);
    const notice = broadcasts.find(
      (entry) => entry.event === 'host.notice' && (entry.data as { kind: string }).kind === 'trust-wait',
    );
    expect((notice?.data as { ref: SessionRef }).ref).toEqual(ref);
  }, 20_000);

  it('trust-wait: в журнале есть событие — уведомления нет', async () => {
    const { ref } = await activeSession();
    await intoWorktree(ref);
    await appendFile(
      path.join(workPaths(project, ref.workId).events, `${ref.sessionId}.jsonl`),
      hook('SessionStart'),
    );
    const w = await works();
    const a = activity(w, { trustWaitMs: 200 });
    await a.start();
    await settle(600);

    expect(trustWaitSent()).toBe(false);
  }, 20_000);

  it('trust-wait: сессия не в worktree — уведомления нет, даже без хуков', async () => {
    await activeSession({ createEventsDir: false });
    const w = await works();
    const a = activity(w, { trustWaitMs: 200 });
    await a.start();
    await settle(400);

    expect(
      broadcasts.some(
        (entry) => entry.event === 'host.notice' && (entry.data as { kind: string }).kind === 'trust-wait',
      ),
    ).toBe(false);
  }, 20_000);

  it('8: одинаковый повторный расчёт не даёт второго события', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();

    await appendFile(
      path.join(workPaths(project, ref.workId).events, `${ref.sessionId}.jsonl`),
      hook('UserPromptSubmit'),
    );
    await settle();
    const afterFirst = activityChanges(ref).length;
    expect(afterFirst).toBeGreaterThan(0);

    // Пересчёт от правки записи сессии без изменения её активности.
    await nudge(ref, 'другая задача');
    await settle(200);

    expect(activityChanges(ref).length).toBe(afterFirst);
  }, 20_000);
  it('9: работа без events/ на старте — первая сессия после запуска видна по хукам', async () => {
    // `createWork` каталога журналов не заводит: наблюдатель на старте ставить
    // не на что, и без повтора хуки первой сессии не были бы видны никогда.
    const map = await createWork(project, { title: 'Новая' });
    const workId = map.work.id;
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();

    // Запуск сессии: сначала каталог (`writeWorkSettings`), потом запись карты.
    await mkdir(workPaths(project, workId).events, { recursive: true });
    let sessionId = '';
    await updateMap(project, workId, (current) => {
      const created = addSession(current, { provider: 'claude', label: 'план', task: 'сделать' });
      sessionId = created.id;
      created.launchedBy = 'host';
      transitionSession(current, created.id, 'active');
    });
    const ref: SessionRef = { projectPath: project, workId, sessionId };
    await waitFor(() => a.get(ref) !== undefined);
    await settle();

    await appendFile(
      path.join(workPaths(project, workId).events, `${sessionId}.jsonl`),
      hook('UserPromptSubmit'),
    );
    await waitFor(() => a.get(ref)?.activity.activity === 'working');
  }, 20_000);

  it('13: current() отдаёт сессию после PermissionRequest с blocked', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();

    await appendFile(
      path.join(workPaths(project, ref.workId).events, `${ref.sessionId}.jsonl`),
      `${hook('UserPromptSubmit')}${hook('PermissionRequest')}`,
    );
    await waitFor(() => a.get(ref)?.activity.activity === 'blocked');

    const current = a.current();
    expect(current).toHaveLength(1);
    expect(current[0]?.ref).toEqual(ref);
    expect(current[0]?.activity.activity).toBe('blocked');
    expect(current[0]?.metrics).toEqual(a.get(ref)?.metrics);
  }, 20_000);

  it('turnBoundaryAt: границу двигают начало и конец хода, инструмент и ожидание — нет, новый ход её не сбрасывает', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();
    const journal = path.join(workPaths(project, ref.workId).events, `${ref.sessionId}.jsonl`);
    expect(a.get(ref)?.activity.turnBoundaryAt ?? null).toBeNull();

    await appendFile(journal, hook('UserPromptSubmit'));
    await waitFor(() => a.get(ref)?.activity.activity === 'working');
    const started = a.get(ref)?.activity.turnBoundaryAt;
    expect(started).toBe(a.get(ref)?.activity.lastEventAt);

    // Инструмент и ожидание `wait_for` идут позже начала хода, но границей не становятся.
    await appendFile(
      journal,
      hook('PreToolUse') + hook('ParleyWaitStart', { parley_wait_target: 'inbox', parley_wait_id: 'w1' }),
    );
    await waitFor(() => a.get(ref)?.activity.waitingFor === 'inbox');
    expect(a.get(ref)?.activity.turnBoundaryAt).toBe(started);

    await appendFile(journal, hook('Stop'));
    await waitFor(() => a.get(ref)?.activity.activity === 'unseen');
    const ended = a.get(ref)?.activity.turnEndedAt;
    expect(ended).not.toBeNull();
    expect(a.get(ref)?.activity.turnBoundaryAt).toBe(ended);

    // Новый ход сбрасывает `turnEndedAt`, а граница остаётся — это время начала хода.
    await appendFile(journal, hook('UserPromptSubmit'));
    await waitFor(() => a.get(ref)?.activity.activity === 'working');
    expect(a.get(ref)?.activity.turnEndedAt).toBeNull();
    expect(a.get(ref)?.activity.turnBoundaryAt).toBe(a.get(ref)?.activity.lastEventAt);
  }, 20_000);

  it('turnBoundaryAt: защёлка границы уходит вместе с сессией — вернувшаяся под тем же ключом начинает с чистого листа', async () => {
    const { workId, ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();
    const journal = path.join(workPaths(project, workId).events, `${ref.sessionId}.jsonl`);

    await appendFile(journal, hook('UserPromptSubmit'));
    await waitFor(() => a.get(ref)?.activity.turnBoundaryAt != null);

    // Сессия уходит из карты, её журнал переписан без границы (он короче прежнего — читается заново), сессия возвращается.
    let removed: WorkSession | undefined;
    await updateMap(project, workId, (map) => {
      removed = map.sessions.splice(0, 1)[0];
    });
    await waitFor(() => a.get(ref) === undefined);
    await writeFile(journal, hook('PreToolUse'));
    await updateMap(project, workId, (map) => {
      map.sessions.push(removed as WorkSession);
    });
    await waitFor(() => a.get(ref) !== undefined);

    expect(a.get(ref)?.activity.turnBoundaryAt).toBeNull();
  }, 20_000);
});

describe('createActivityService: субагенты и ожидание (Parley 0.2.0)', () => {
  const journalOf = (ref: SessionRef): string =>
    path.join(workPaths(project, ref.workId).events, `${ref.sessionId}.jsonl`);
  /** Транскрипт родителя во временном корне Claude: рядом с ним (без `.jsonl`) лежат субагенты. */
  const transcript = (): string => path.join(claudeRoot, '-proj', 'sess.jsonl');
  const metaFile = (id: string): string =>
    path.join(claudeRoot, '-proj', 'sess', 'subagents', `agent-${id}.meta.json`);
  /** Задача в снимке `background_tasks` хука. */
  const running = (id: string, description: string | null = `задача ${id}`) => ({
    id,
    type: 'subagent',
    status: 'running',
    agent_type: 'general-purpose',
    ...(description === null ? {} : { description }),
  });

  it('Stop при работающей фоновой задаче — сессия working, а LiveMetrics.tasks несёт описание из снимка', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();

    await appendFile(
      journalOf(ref),
      hook('UserPromptSubmit') +
        hook('SubagentStart', {
          agent_id: 'a1',
          agent_type: 'general-purpose',
          transcript_path: transcript(),
        }) +
        hook('Stop', { background_tasks: [running('a1', 'Orca mobile app research')] }),
    );
    await waitFor(() => a.get(ref)?.activity.subagents === 1);

    const live = a.get(ref);
    expect(live?.activity.activity).toBe('working');
    expect(live?.activity.turnEndedAt).toBeNull();
    const expected = [
      {
        id: 'a1',
        agentType: 'general-purpose',
        description: 'Orca mobile app research',
        background: true,
      },
    ];
    expect(live?.metrics?.tasks).toEqual(expected);
    expect(live?.metrics?.subagents).toBe(1);
    // То же самое получает окно событием.
    expect((activityChanges(ref).at(-1)?.metrics as LiveMetrics).tasks).toEqual(expected);

    // Задача закончилась, снимок опустел — ход окончен.
    await appendFile(
      journalOf(ref),
      hook('SubagentStop', { agent_id: 'a1', background_tasks: [] }),
    );
    await waitFor(() => a.get(ref)?.activity.activity === 'unseen');
    expect(a.get(ref)?.metrics?.tasks).toEqual([]);
  }, 20_000);

  it('описание — из meta.json субагента, когда снимок его не знает; файл появился позже — подхватывается', async () => {
    const { ref } = await activeSession();
    const w = await works();
    // Часы управляемые: после неудачного чтения повтор не раньше 10 с, и тест их перематывает.
    let clock = Date.now();
    const a = activity(w, { now: () => clock, silenceThresholdMs: 120_000 });
    await a.start();
    await settle();

    await appendFile(
      journalOf(ref),
      hook('UserPromptSubmit') +
        hook('SubagentStart', { agent_id: 'a2', agent_type: '', transcript_path: transcript() }),
    );
    await waitFor(() => a.get(ref)?.activity.subagents === 1);
    // Файла ещё нет: описания нет, но и сбоя тоже.
    expect(a.get(ref)?.metrics?.tasks).toEqual([
      { id: 'a2', agentType: null, description: null, background: false },
    ]);

    await mkdir(path.dirname(metaFile('a2')), { recursive: true });
    await writeFile(
      metaFile('a2'),
      JSON.stringify({ agentType: 'claude-code-guide', description: 'Docs lookup' }),
    );
    // Прошло больше срока повтора, а следующее событие журнала — следующее обновление: файл перечитывается.
    clock += 10_001;
    await appendFile(journalOf(ref), hook('PreToolUse'));
    await waitFor(() => a.get(ref)?.metrics?.tasks?.[0]?.description === 'Docs lookup');
    expect(a.get(ref)?.metrics?.tasks).toEqual([
      { id: 'a2', agentType: 'claude-code-guide', description: 'Docs lookup', background: false },
    ]);

    // Кэш по id: прочитанное не теряется, пока задача жива, — файл больше не читается.
    await rm(metaFile('a2'));
    await appendFile(journalOf(ref), hook('PreToolUse'));
    await settle(300);
    expect(a.get(ref)?.metrics?.tasks?.[0]?.description).toBe('Docs lookup');
  }, 20_000);

  it('корень своего провайдера, созданный после старта хоста, читается для meta.json субагента (спека 5.6)', async () => {
    const { ref } = await activeSession();
    const w = await works();
    // Без своего claudeRoot сервис берёт настоящие корни истории; дом подменён временным, настоящий не читается.
    const savedHome = process.env['HOME'];
    process.env['HOME'] = home;
    try {
      const a = activity(w, { claudeRoot: undefined as unknown as string, silenceThresholdMs: 120_000 });
      await a.start();
      await settle();
      // Провайдер заведён уже после старта: его папка появляется только сейчас.
      const customRoot = path.join(home, 'providers', 'custom-kimi', 'projects');
      const customTranscript = path.join(customRoot, '-proj', 'sess.jsonl');
      const customMeta = path.join(customRoot, '-proj', 'sess', 'subagents', 'agent-a9.meta.json');
      await mkdir(path.dirname(customMeta), { recursive: true });
      await writeFile(customMeta, JSON.stringify({ agentType: 'general-purpose', description: 'Custom research' }));
      await appendFile(
        journalOf(ref),
        hook('UserPromptSubmit') +
          hook('SubagentStart', { agent_id: 'a9', agent_type: '', transcript_path: customTranscript }),
      );
      await waitFor(() => a.get(ref)?.metrics?.tasks?.[0]?.description === 'Custom research');
    } finally {
      if (savedHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = savedHome;
    }
  }, 20_000);

  it('описание из снимка файла не требует: meta.json не читается — чтение наблюдаемо', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const reads: string[] = [];
    const a = activity(w, {
      // Читатель-счётчик: что запрошено, то и считано; файл он подменяет другим описанием.
      readSubagentMeta: async (_transcriptPath, id) => {
        reads.push(id);
        return { agentType: null, description: 'из файла' };
      },
    });
    await a.start();
    await settle();

    await appendFile(
      journalOf(ref),
      hook('UserPromptSubmit') +
        hook('SubagentStart', { agent_id: 'a3', transcript_path: transcript() }) +
        hook('Stop', { background_tasks: [running('a3', 'из снимка')] }),
    );
    await waitFor(() => a.get(ref)?.activity.subagents === 1);
    await settle(200);

    expect(reads).toEqual([]);
    expect(a.get(ref)?.metrics?.tasks?.[0]?.description).toBe('из снимка');

    // Контроль прибора: субагент без описания в снимке читателя зовёт, и описание берётся из файла.
    await appendFile(
      journalOf(ref),
      hook('SubagentStart', { agent_id: 'b3', transcript_path: transcript() }) +
        hook('Notification', {
          background_tasks: [running('a3', 'из снимка'), running('b3', null)],
        }),
    );
    await waitFor(() => reads.length > 0);
    expect(reads).toEqual(['b3']);
    await waitFor(() => a.get(ref)?.metrics?.tasks?.[1]?.description === 'из файла');
  }, 20_000);

  it('неудачное чтение запоминается: повтор не чаще раза в 10 с, а не на каждом пересчёте', async () => {
    const { ref } = await activeSession();
    const w = await works();
    let clock = Date.now();
    const reads: number[] = [];
    let result: SubagentMeta | null = null;
    const a = activity(w, {
      now: () => clock,
      silenceThresholdMs: 120_000,
      readSubagentMeta: async () => {
        reads.push(clock);
        return result;
      },
    });
    await a.start();
    await settle();

    await appendFile(
      journalOf(ref),
      hook('UserPromptSubmit') +
        hook('SubagentStart', { agent_id: 'a4', transcript_path: transcript() }),
    );
    await waitFor(() => reads.length === 1);

    // Пересчёты идут своим чередом (события журнала), а файла всё нет: читать заново рано.
    for (let count = 0; count < 3; count += 1) {
      await appendFile(journalOf(ref), hook('PreToolUse'));
      await settle(150);
    }
    expect(reads).toHaveLength(1);

    // Срок прошёл — одна новая попытка, а за ней снова пауза.
    clock += 10_000;
    await appendFile(journalOf(ref), hook('PreToolUse'));
    await waitFor(() => reads.length === 2);
    await appendFile(journalOf(ref), hook('PreToolUse'));
    await settle(150);
    expect(reads).toHaveLength(2);

    // Файл появился: следующая попытка берёт его, и больше о нём не спрашивают.
    result = { agentType: 'explorer', description: 'Docs lookup' };
    clock += 10_000;
    await appendFile(journalOf(ref), hook('PreToolUse'));
    await waitFor(() => a.get(ref)?.metrics?.tasks?.[0]?.description === 'Docs lookup');
    const total = reads.length;
    await appendFile(journalOf(ref), hook('PreToolUse'));
    await settle(150);
    expect(reads).toHaveLength(total);
  }, 30_000);

  it('ParleyWaitStart и ParleyWaitEnd: LiveMetrics.waitingFor', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();

    await appendFile(journalOf(ref), hook('UserPromptSubmit'));
    await waitFor(() => a.get(ref)?.activity.activity === 'working');
    expect(a.get(ref)?.metrics?.waitingFor).toBeNull();
    expect(a.get(ref)?.metrics?.tasks).toEqual([]);

    await appendFile(journalOf(ref), hook('ParleyWaitStart', { parley_wait_target: 's-02' }));
    await waitFor(() => a.get(ref)?.metrics?.waitingFor === 's-02');
    expect(a.get(ref)?.activity.waitingFor).toBe('s-02');
    expect(a.get(ref)?.activity.activity).toBe('working');

    await appendFile(journalOf(ref), hook('ParleyWaitEnd'));
    await waitFor(() => a.get(ref)?.metrics?.waitingFor === null);
  }, 20_000);

  it('просмотрел сессию, пока лид ждал фоновых, — когда они закончились, она снова unseen', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();

    await appendFile(
      journalOf(ref),
      hook('UserPromptSubmit') + hook('Stop', { background_tasks: [running('a1')] }),
    );
    await waitFor(() => a.get(ref)?.activity.heldByBackground === true);

    // Человек открыл сессию, пока лид ждал: просмотр позже Stop.
    await settle(50);
    a.markSeen(ref);
    await settle(50);
    expect(a.get(ref)?.activity.activity).toBe('working');

    // Последний фоновый закончился: ход окончен позже просмотра — человека ждёт новое, а не idle.
    await appendFile(
      journalOf(ref),
      hook('SubagentStop', { agent_id: 'a1', background_tasks: [] }),
    );
    await waitFor(() => a.get(ref)?.activity.activity === 'unseen');
  }, 20_000);

  it('предел удержания снимает сессию сам, без нового события: таймер ждёт предела, а не порога тишины', async () => {
    const { ref } = await activeSession();
    const w = await works();
    // Порог тишины короткий, предел удержания чуть длиннее: за порогом сессию держит фоновая задача.
    const a = activity(w, { silenceThresholdMs: 300, backgroundHoldMs: 1500 });
    await a.start();
    await settle();

    await appendFile(
      journalOf(ref),
      hook('UserPromptSubmit') + hook('Stop', { background_tasks: [running('a1')] }),
    );
    await waitFor(() => a.get(ref)?.activity.heldByBackground === true);
    await settle(600);
    // Порог тишины прошёл: сессию держит фоновая задача.
    expect(a.get(ref)?.activity.activity).toBe('working');

    // Событий больше нет — предел удержания снимет её сам.
    await waitFor(() => a.get(ref)?.activity.activity === 'unseen', 5000);
    expect(a.get(ref)?.activity.heldByBackground).toBe(false);
    expect(a.get(ref)?.activity.tasks).toEqual([]);
    expect(a.get(ref)?.metrics?.tasks).toEqual([]);
  }, 20_000);

  it('тишина открытого хода: get — сырое unseen, current и рассылка — working; по пределу одно unseen (false-done)', async () => {
    const { ref } = await activeSession();
    const w = await works();
    // Предел тишины открытого хода короче часового предела фоновых задач: таймер ждёт именно его.
    const a = activity(w, { silenceThresholdMs: 300, quietTurnHoldMs: 1500 });
    await a.start();
    await settle();

    await appendFile(journalOf(ref), hook('UserPromptSubmit'));
    await waitFor(() => a.get(ref)?.activity.activity === 'working');
    const base = activityChanges(ref).length;

    // Порог тишины прошёл, ход не закончен: сырое значение — unseen, клиентам — по-прежнему working.
    await waitFor(() => a.get(ref)?.activity.activity === 'unseen', 5000);
    expect(a.get(ref)?.activity.quietTurn).toBe(true);
    const shown = a.current().find((item) => item.ref.sessionId === ref.sessionId);
    expect(shown?.activity.activity).toBe('working');
    expect(shown?.activity.quietTurn).toBeUndefined();
    expect(activityChanges(ref).length).toBe(base);

    // Предел `quietTurnHoldMs`: ход считается законченным, одно широковещание unseen.
    await waitFor(() => activityChanges(ref).at(-1)?.activity === 'unseen', 5000);
    expect(activityChanges(ref).length).toBe(base + 1);
    expect(a.get(ref)?.activity.quietTurn).toBeUndefined();
  }, 20_000);

  it('порог тишины давно прошёл, а сессию держит фоновая задача: таймер тишины не крутится вхолостую', async () => {
    const { ref } = await activeSession();
    let calls = 0;
    const later = Date.now() + 10 * 60_000;
    const w = await works();
    const a = activity(w, {
      now: () => {
        calls += 1;
        return later;
      },
    });
    await a.start();
    await settle();

    await appendFile(
      journalOf(ref),
      hook('UserPromptSubmit') + hook('Stop', { background_tasks: [running('a1')] }),
    );
    await waitFor(() => a.get(ref)?.activity.activity === 'working');

    const before = calls;
    await settle(500);
    // Без защиты таймер с нулевой задержкой пересчитывал бы сессию сотни раз за полсекунды.
    expect(calls - before).toBeLessThan(50);
    expect(a.get(ref)?.activity.activity).toBe('working');
  }, 20_000);
});

describe('permissionAnswered: отметка «на запрос ответили»', () => {
  it('дописывает ровно одну строку в журнал сессии, если каталог events/ есть', async () => {
    const { ref } = await activeSession();
    const a = activity(await works());
    const file = path.join(workPaths(project, ref.workId).events, `${ref.sessionId}.jsonl`);
    await appendFile(file, hook('PermissionRequest'));

    a.permissionAnswered(ref);

    await new Promise((resolve) => setTimeout(resolve, 100));
    const lines = (await readFile(file, 'utf8')).split('\n').filter((line) => line !== '');
    expect(lines.filter((line) => line.includes('ParleyPermissionAnswered'))).toEqual([
      '{"hook_event_name":"ParleyPermissionAnswered"}',
    ]);
  });

  it('каталога events/ нет — не создаёт его', async () => {
    const { ref } = await activeSession({ createEventsDir: false });
    const a = activity(await works());

    a.permissionAnswered(ref);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(existsSync(workPaths(project, ref.workId).events)).toBe(false);
  });
});

describe('удержанный вопрос агента (план 2026-10-01, кусок 4a, решение О)', () => {
  const journal = (ref: SessionRef): string =>
    path.join(workPaths(project, ref.workId).events, `${ref.sessionId}.jsonl`);

  it('questionHeld(true) у working-сессии публикует blocked, questionHeld(false) возвращает working', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    const seen: string[] = [];
    a.onChange((changed, value) => {
      if (refKey(changed) === refKey(ref)) seen.push(value.activity.activity);
    });
    await a.start();
    await settle();

    await appendFile(journal(ref), hook('UserPromptSubmit'));
    await waitFor(() => a.get(ref)?.activity.activity === 'working');

    a.questionHeld(ref, true);
    expect(a.get(ref)?.activity.activity).toBe('blocked');
    expect(activityChanges(ref).at(-1)?.activity).toBe('blocked');
    expect(seen.at(-1)).toBe('blocked');

    a.questionHeld(ref, false);
    expect(a.get(ref)?.activity.activity).toBe('working');
    expect(activityChanges(ref).at(-1)?.activity).toBe('working');
  }, 20_000);

  it('тишина дольше порога при удержании — по-прежнему blocked; после отпускания — по журналу', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w, { silenceThresholdMs: 300 });
    await a.start();
    await settle();

    await appendFile(journal(ref), hook('UserPromptSubmit'));
    await waitFor(() => a.get(ref)?.activity.activity === 'working');
    a.questionHeld(ref, true);

    await settle(900);
    expect(a.get(ref)?.activity.activity).toBe('blocked');

    a.questionHeld(ref, false);
    expect(a.get(ref)?.activity.activity).toMatch(/^(unseen|idle)$/);
  }, 20_000);

  it('повторный questionHeld с тем же значением ничего не публикует; неизвестная сессия — без исключения', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();

    await appendFile(journal(ref), hook('UserPromptSubmit'));
    await waitFor(() => a.get(ref)?.activity.activity === 'working');

    a.questionHeld(ref, false);
    const base = activityChanges(ref).length;
    a.questionHeld(ref, true);
    expect(activityChanges(ref).length).toBe(base + 1);
    a.questionHeld(ref, true);
    expect(activityChanges(ref).length).toBe(base + 1);

    const unknown: SessionRef = { projectPath: project, workId: 'w-нет', sessionId: 's-99' };
    expect(() => a.questionHeld(unknown, true)).not.toThrow();
    expect(() => a.questionHeld(unknown, false)).not.toThrow();
  }, 20_000);
});

describe('need: потребность сессии (спека «Застрявшие сессии», 3.2, 3.4, 4.3)', () => {
  const journal = (ref: SessionRef): string =>
    path.join(workPaths(project, ref.workId).events, `${ref.sessionId}.jsonl`);

  /** Дата с годом: время сброса не зависит ни от часов машины, ни от года, в котором идёт тест. */
  const SESSION_LIMIT = "You've hit your session limit · resets Jan 5 2031 at 4pm (Europe/Moscow)";
  const SESSION_LIMIT_AT = '2031-01-05T13:00:00.000Z';
  const GLM_LIMIT = 'Usage limit reached for 5 hour. Your limit will reset at 2031-01-05 19:03:01';
  /** Тексты ошибки без времени сброса: его неоткуда взять, кроме данных провайдера. */
  const LIMIT_NO_TIME = "You've hit your limit";
  const GLM_LIMIT_NO_TIME = 'Usage limit reached for 5 hour.';

  const failure = (text: string): string =>
    hook('StopFailure', { error: 'rate_limit', last_assistant_message: text });

  /** Служба лимитов с подменным ответом `get` и счётчиком `refresh`; `onRefresh` вносит квоту, как настоящее чтение. */
  function fakeLimits(onRefresh?: () => ProviderLimits | null) {
    let current: ProviderLimits | null = null;
    const refresh = vi.fn<LimitsService['refresh']>(async () => {
      if (onRefresh !== undefined) current = onRefresh();
    });
    const get = vi.fn<LimitsService['get']>(() => current);
    const limits: Pick<LimitsService, 'get' | 'refresh'> = { get, refresh };
    return {
      limits,
      get,
      refresh,
      set: (next: ProviderLimits | null) => {
        current = next;
      },
    };
  }

  const exhausted = (resetsAt: string): ProviderLimits => ({
    fiveHour: { usedPercent: 100, resetsAt },
    week: { usedPercent: 10, resetsAt: null },
    at: new Date().toISOString(),
  });

  it('StopFailure rate_limit в журнале — limit: текст ошибки, окно и время сброса из текста', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();

    await appendFile(journal(ref), hook('UserPromptSubmit') + failure(SESSION_LIMIT));
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'limit');

    expect(a.get(ref)?.activity.activity).toBe('unseen');
    expect(a.get(ref)?.activity.need).toMatchObject({
      kind: 'limit',
      detail: SESSION_LIMIT,
      resetsAt: SESSION_LIMIT_AT,
      window: 'session',
      account: null,
    });
  }, 20_000);

  it('окно провайдера на 100 % с будущим сбросом главнее времени из текста; службе лимитов — провайдер сессии', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const fake = fakeLimits();
    fake.set(exhausted('2031-01-04T20:00:00.000Z'));
    const a = activity(w, { limits: fake.limits });
    await a.start();
    await settle();

    await appendFile(journal(ref), hook('UserPromptSubmit') + failure(SESSION_LIMIT));
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'limit');

    expect(a.get(ref)?.activity.need).toMatchObject({
      resetsAt: '2031-01-04T20:00:00.000Z',
      window: 'session',
    });
    expect(fake.get).toHaveBeenCalledWith('claude');
    // Не GLM: квоту Z.ai никто не перечитывает.
    expect(fake.refresh).not.toHaveBeenCalled();
  }, 20_000);

  it('GLM без окна провайдера: refresh(true) ровно один раз за эпизод, по готовности время сброса из квоты', async () => {
    const { ref } = await activeSession({ provider: 'glm' });
    const w = await works();
    const fake = fakeLimits(() => exhausted('2031-01-05T11:00:00.000Z'));
    const a = activity(w, { limits: fake.limits });
    await a.start();
    await settle();

    await appendFile(journal(ref), hook('UserPromptSubmit') + failure(GLM_LIMIT_NO_TIME));
    // В тексте времени нет: пока квота не перечитана, `resetsAt` пуст, а окно, которое отдала служба лимитов, его задаёт.
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'limit');
    await waitFor(() => a.get(ref)?.activity.need?.resetsAt === '2031-01-05T11:00:00.000Z');
    expect(fake.refresh).toHaveBeenCalledTimes(1);
    expect(fake.refresh).toHaveBeenCalledWith(true);
    expect(a.get(ref)?.activity.need).toMatchObject({ kind: 'limit', window: 'session' });
  }, 20_000);

  it('GLM, квота окна не дала: пересчёты внутри эпизода refresh не повторяют, новый эпизод — перечитывает снова', async () => {
    const { ref } = await activeSession({ provider: 'glm' });
    const w = await works();
    const fake = fakeLimits();
    const a = activity(w, { limits: fake.limits });
    await a.start();
    await settle();

    await appendFile(journal(ref), hook('UserPromptSubmit') + failure(GLM_LIMIT));
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'limit');
    await waitFor(() => fake.refresh.mock.calls.length === 1);

    // Пересчёты того же эпизода: просмотр и пассивное событие журнала.
    a.markSeen(ref);
    await appendFile(journal(ref), hook('Notification', { notification_type: 'idle_prompt' }));
    await settle(400);
    a.markSeen(ref);
    expect(a.get(ref)?.activity.need?.kind).toBe('limit');
    expect(fake.refresh).toHaveBeenCalledTimes(1);

    // Человек написал — эпизод кончился; следующий лимит — новый эпизод.
    await appendFile(journal(ref), hook('UserPromptSubmit'));
    await waitFor(() => a.get(ref)?.activity.need === null);
    await appendFile(journal(ref), failure(GLM_LIMIT));
    await waitFor(() => fake.refresh.mock.calls.length === 2);
    expect(a.get(ref)?.activity.need?.kind).toBe('limit');
  }, 20_000);

  it('GLM: окно провайдера уже дало время — квоту не перечитывают', async () => {
    const { ref } = await activeSession({ provider: 'glm' });
    const w = await works();
    const fake = fakeLimits();
    fake.set(exhausted('2031-01-05T11:00:00.000Z'));
    const a = activity(w, { limits: fake.limits });
    await a.start();
    await settle();

    await appendFile(journal(ref), hook('UserPromptSubmit') + failure(GLM_LIMIT));
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'limit');
    await settle(200);

    expect(a.get(ref)?.activity.need?.resetsAt).toBe('2031-01-05T11:00:00.000Z');
    expect(fake.refresh).not.toHaveBeenCalled();
  }, 20_000);

  it('время сброса держится весь эпизод: «уже сброшен» не уезжает на пересчётах и не рассылается заново', async () => {
    const { ref } = await activeSession();
    const w = await works();
    let clock = Date.now();
    const fake = fakeLimits();
    // Данные провайдера новее удара, все окна ниже 100 %, а в тексте времени нет: лимит «уже сброшен», `resetsAt` — сейчас.
    fake.set({
      fiveHour: { usedPercent: 40, resetsAt: new Date(clock + 3_600_000).toISOString() },
      week: { usedPercent: 10, resetsAt: null },
      at: new Date(clock + 600_000).toISOString(),
    });
    const a = activity(w, { limits: fake.limits, now: () => clock });
    await a.start();
    await settle();

    await appendFile(journal(ref), hook('UserPromptSubmit') + failure(LIMIT_NO_TIME));
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'limit');
    const first = a.get(ref)?.activity.need?.resetsAt;
    expect(first).toBe(new Date(clock).toISOString());

    // Пересчёт через 30 с: правило «сейчас» дало бы новое время, а эпизод держит первое.
    const broadcast = activityChanges(ref).length;
    clock += 30_000;
    await nudge(ref, 'другая задача');
    await settle(300);
    expect(a.get(ref)?.activity.need?.resetsAt).toBe(first);
    expect(activityChanges(ref).length).toBe(broadcast);
  }, 20_000);

  it('окно провайдера пропало после сброса — время эпизода не откатывается; после снятия need выбирается заново', async () => {
    const { ref } = await activeSession();
    const w = await works();
    let clock = Date.now();
    const fake = fakeLimits();
    const firstReset = new Date(clock + 60_000).toISOString();
    fake.set(exhausted(firstReset));
    const a = activity(w, { limits: fake.limits, now: () => clock });
    await a.start();
    await settle();

    await appendFile(journal(ref), hook('UserPromptSubmit') + failure(LIMIT_NO_TIME));
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'limit');
    expect(a.get(ref)?.activity.need).toMatchObject({ resetsAt: firstReset, window: 'session' });

    // Сброс прошёл: служба лимитов окно уже не отдаёт (`dropExpiredWindows`), а эпизод всё ещё идёт.
    clock = Date.parse(firstReset) + 1000;
    fake.set(null);
    await nudge(ref, 'другая задача');
    await settle(300);
    expect(a.get(ref)?.activity.need).toMatchObject({ resetsAt: firstReset, window: 'session' });

    // Человек написал — эпизод кончился; следующий лимит выбирает время заново, по новому окну.
    const secondReset = new Date(clock + 3_600_000).toISOString();
    fake.set(exhausted(secondReset));
    await appendFile(journal(ref), hook('UserPromptSubmit'));
    await waitFor(() => a.get(ref)?.activity.need === null);
    await appendFile(journal(ref), failure(LIMIT_NO_TIME));
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'limit');
    expect(a.get(ref)?.activity.need).toMatchObject({ resetsAt: secondReset, window: 'session' });
  }, 20_000);

  // Служба лимитов не уведомляет: окно провайдера, пришедшее позже удара, доезжает проходом списка работ.
  it('лимит без времени сброса досчитывается на проходе работ', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const fake = fakeLimits();
    const a = activity(w, { limits: fake.limits });
    await a.start();
    await settle();

    await appendFile(journal(ref), hook('UserPromptSubmit') + failure(LIMIT_NO_TIME));
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'limit');
    expect(a.get(ref)?.activity.need?.resetsAt).toBeNull();

    const reset = new Date(Date.now() + 3_600_000).toISOString();
    fake.set(exhausted(reset));
    await createWork(project, { title: 'Ещё одна' });
    await waitFor(() => a.get(ref)?.activity.need?.resetsAt === reset);
  }, 20_000);

  it('спящая сессия с ошибкой лимита в журнале — need: null; пока она жива, он есть', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();

    await appendFile(journal(ref), hook('UserPromptSubmit') + failure(SESSION_LIMIT));
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'limit');

    await updateMap(project, ref.workId, (map) => {
      transitionSession(map, ref.sessionId, 'sleeping');
    });
    await waitFor(() => a.get(ref)?.activity.need === null);
    // Журнал не менялся: ход всё так же окончен ошибкой, но процесса, который ждал бы человека, нет.
    expect(a.get(ref)?.activity.activity).toBe('unseen');
    expect(a.current().find((entry) => refKey(entry.ref) === refKey(ref))?.activity.need).toBeNull();
  }, 20_000);

  it('Claude, запущенный хостом, молчит срок после старта — blocked и startup; первое событие журнала снимает', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w, { trustWaitMs: 300 });
    const launched = Date.now();
    await a.start();

    // Срок наступает сам, без события: пересчёт на нём заводит таймер.
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'startup');
    expect(a.get(ref)?.activity.activity).toBe('blocked');
    expect(a.get(ref)?.activity.need).toMatchObject({ kind: 'startup', detail: null });
    // Экран старта — не хук: «хост в курсе» и «сессия стартовала» (вид Chat) от него не наступают.
    expect(a.get(ref)?.activity.lastEventAt).toBeNull();
    expect(hookedSince(a.get(ref)?.activity, launched)).toBe(false);

    await appendFile(journal(ref), hook('SessionStart', { source: 'startup' }));
    await waitFor(() => a.get(ref)?.activity.need === null);
    // Событие настоящее: экран старта не превращается в «закончил ход».
    expect(a.get(ref)?.activity.activity).toBe('idle');
    expect(a.get(ref)?.activity.lastEventAt).not.toBeNull();
    expect(activityChanges(ref).map((change) => change.activity)).not.toContain('unseen');
  }, 20_000);

  it('экран старта наступает ровно на сроке (20 с по умолчанию) после запуска; since — момент истечения срока', async () => {
    const { ref } = await activeSession();
    const startedAt = Date.parse(
      (readStoredMap(project, ref.workId)).sessions.find((s) => s.id === ref.sessionId)?.startedAt ?? '',
    );
    let clock = startedAt + 1000;
    const w = await works();
    const a = activity(w, { now: () => clock });
    await a.start();
    await settle();
    expect(a.get(ref)?.activity.need).toBeNull();

    clock = startedAt + 19_999;
    a.markSeen(ref);
    expect(a.get(ref)?.activity.need).toBeNull();

    clock = startedAt + 20_000;
    a.markSeen(ref);
    expect(a.get(ref)?.activity.activity).toBe('blocked');
    expect(a.get(ref)?.activity.need).toMatchObject({
      kind: 'startup',
      since: new Date(startedAt + 20_000).toISOString(),
    });
  }, 20_000);

  /**
   * Сессия возобновлена: процесс прошлого запуска ушёл, в журнале остались его строки (`oldRun`), а `startedAt` — первый
   * запуск. По умолчанию прошлый запуск кончился чисто.
   */
  async function resumedSession(
    oldRun: string = hook('SessionStart', { source: 'startup' }) +
      hook('UserPromptSubmit') +
      hook('Stop') +
      hook('SessionEnd'),
    over: { providerSessionId?: string } = {},
  ): Promise<{ ref: SessionRef }> {
    const { ref } = await activeSession(over);
    await appendFile(journal(ref), oldRun);
    await updateMap(project, ref.workId, (map) => {
      transitionSession(map, ref.sessionId, 'sleeping');
    });
    await updateMap(project, ref.workId, (map) => {
      transitionSession(map, ref.sessionId, 'active');
    });
    return { ref };
  }

  it('возобновлённая сессия: журнал прошлого запуска не пуст, новый процесс молчит срок — startup; первая новая строка снимает', async () => {
    const { ref } = await resumedSession();
    const w = await works();
    let clock = Date.now();
    const a = activity(w, { now: () => clock });
    await a.start();
    // Журнал прошлого запуска прочитан: у активности есть время последнего события.
    await waitFor(() => a.get(ref)?.activity.lastEventAt != null);

    // Хост поднял новый процесс: журнал на этот миг — прошлое, считаются только строки после него; срок — от запуска.
    const launched = clock;
    a.processStarted(ref);
    clock = launched + 19_999;
    a.markSeen(ref);
    expect(a.get(ref)?.activity.need).toBeNull();

    clock = launched + 20_000;
    a.markSeen(ref);
    expect(a.get(ref)?.activity.activity).toBe('blocked');
    expect(a.get(ref)?.activity.need).toMatchObject({
      kind: 'startup',
      since: new Date(launched + 20_000).toISOString(),
    });
    // События прошлого запуска — не хуки нового процесса: «хост в курсе» и «сессия стартовала» не наступили.
    expect(a.get(ref)?.activity.lastEventAt).toBeNull();
    expect(hookedSince(a.get(ref)?.activity, launched)).toBe(false);

    await appendFile(journal(ref), hook('SessionStart', { source: 'resume' }));
    await waitFor(() => a.get(ref)?.activity.need === null);
    expect(a.get(ref)?.activity.activity).not.toBe('blocked');
    expect(a.get(ref)?.activity.lastEventAt).not.toBeNull();
  }, 20_000);

  it('возобновлённая сессия: новый процесс успел написать строку до срока — экрана старта нет', async () => {
    const { ref } = await resumedSession();
    const w = await works();
    let clock = Date.now();
    const a = activity(w, { now: () => clock });
    await a.start();
    await waitFor(() => a.get(ref)?.activity.lastEventAt != null);
    const before = a.get(ref)?.activity.lastEventAt;

    const launched = clock;
    a.processStarted(ref);
    await appendFile(journal(ref), hook('SessionStart', { source: 'resume' }));
    await waitFor(() => a.get(ref)?.activity.lastEventAt !== before);

    clock = launched + 60_000;
    a.markSeen(ref);
    expect(a.get(ref)?.activity.need).toBeNull();
    expect(a.get(ref)?.activity.activity).not.toBe('blocked');
  }, 20_000);

  it('возобновление: журнал оканчивается одобрением — новый процесс начинает с чистого, экран старта по сроку', async () => {
    const { ref } = await resumedSession(
      hook('SessionStart', { source: 'startup' }) +
        hook('UserPromptSubmit') +
        hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } }),
    );
    const w = await works();
    let clock = Date.now() + 5_000;
    const a = activity(w, { now: () => clock });
    await a.start();
    // Пока хост нового процесса не видел, хвост журнала для свёртки — живое ожидание.
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'approval');
    const lastEventAt = a.get(ref)?.activity.lastEventAt;

    const launched = clock;
    a.processStarted(ref);
    // Одобрение просил прошлый процесс: граница нового снимает его и кончает оборванный ход, не дожидаясь хука.
    expect(a.get(ref)?.activity.need).toBeNull();
    expect(a.get(ref)?.activity.activity).not.toBe('blocked');
    // Граница — не хук нового процесса: время последнего события прежнее, «хост в курсе» не наступило.
    expect(a.get(ref)?.activity.lastEventAt).toBe(lastEventAt);
    expect(hookedSince(a.get(ref)?.activity, launched)).toBe(false);

    // Процесс молчит срок — экран старта (а не старое одобрение), и он встаёт после границы.
    clock = launched + 20_000;
    a.markSeen(ref);
    expect(a.get(ref)?.activity.activity).toBe('blocked');
    expect(a.get(ref)?.activity.need).toMatchObject({
      kind: 'startup',
      since: new Date(launched + 20_000).toISOString(),
    });
    expect(a.get(ref)?.activity.lastEventAt).toBeNull();

    // Первая настоящая строка нового процесса — как и раньше: `SessionStart` повторяет переход границы.
    await appendFile(journal(ref), hook('SessionStart', { source: 'resume' }));
    await waitFor(() => a.get(ref)?.activity.need === null);
    expect(a.get(ref)?.activity.activity).not.toBe('blocked');
    expect(a.get(ref)?.activity.lastEventAt).not.toBeNull();
  }, 20_000);

  it('возобновление: журнал оканчивается лимитом — новый процесс начинает с чистого; свой лимит нового процесса — новый эпизод', async () => {
    const { ref } = await resumedSession(hook('UserPromptSubmit') + failure(SESSION_LIMIT));
    const w = await works();
    const clock = Date.now() + 5_000;
    const a = activity(w, { now: () => clock });
    await a.start();
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'limit');
    const stale = a.get(ref)?.activity.need;

    a.processStarted(ref);
    expect(a.get(ref)?.activity.need).toBeNull();
    expect(a.get(ref)?.activity.activity).toBe('unseen');

    // Строки после границы — настоящие: лимит, в который новый процесс упёрся сам, — другой эпизод.
    await appendFile(
      journal(ref),
      hook('SessionStart', { source: 'resume' }) + hook('UserPromptSubmit') + failure(SESSION_LIMIT),
    );
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'limit');
    expect(Date.parse(a.get(ref)?.activity.need?.since ?? '')).toBeGreaterThan(Date.parse(stale?.since ?? ''));
  }, 20_000);

  it('возобновление: ошибка API в логе прошлого запуска (запасной путь лимита) новым процессом не наследуется', async () => {
    // Хуки `StopFailure` не дошли: лимит прошлого запуска виден одному логу. Граница стоит по времени запуска —
    // новее записи об ошибке, и запасной путь ход, закончившийся на ней, больше не считает текущим.
    const { ref } = await resumedSession(hook('UserPromptSubmit'), { providerSessionId: 's-api' });
    const w = await works();
    const clock = Date.now() + 5_000;
    const a = activity(w, { now: () => clock });
    await a.start();
    await settle();

    const record = (value: Record<string, unknown>): string => JSON.stringify({ sessionId: 's-api', ...value });
    await mkdir(path.join(claudeRoot, '-proj'), { recursive: true });
    await writeFile(
      path.join(claudeRoot, '-proj', 's-api.jsonl'),
      `${[
        record({
          type: 'user',
          timestamp: new Date(Date.now() - 1_000).toISOString(),
          message: { role: 'user', content: 'продолжай' },
        }),
        record({
          type: 'assistant',
          timestamp: new Date(Date.now() + 2_000).toISOString(),
          isApiErrorMessage: true,
          error: 'rate_limit',
          apiErrorStatus: 429,
          message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: SESSION_LIMIT }] },
        }),
      ].join('\n')}\n`,
    );
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'limit', 15_000);

    a.processStarted(ref);
    expect(a.get(ref)?.activity.need).toBeNull();
  }, 30_000);

  /** Служба активности со своим журналом хоста: тест видит, что и с чем она записала. */
  function activityWithLog(
    worksService: WorksService,
    log: { warn?: ReturnType<typeof vi.fn>; error?: ReturnType<typeof vi.fn> },
    options: ActivityServiceOptions = {},
  ): ActivityService {
    const service = createActivityService(
      { ...fakeHost(), log: { info: () => {}, warn: log.warn ?? (() => {}), error: log.error ?? (() => {}) } },
      worksService,
      { silenceThresholdMs: 30_000, claudeRoot, codexRoot, ...options },
    );
    services.push(service);
    return service;
  }

  it('запуск процесса: сбой пересчёта не уходит в слушатель start менеджера PTY, а пишется в журнал хоста', async () => {
    const { ref } = await activeSession();
    const { ref: codexRef } = await activeSession({ provider: 'codex' });
    const w = await works();
    // Слушатели `start` у менеджера PTY идут без защиты: бросок оборвал бы `pty.start` уже после запуска процесса.
    let broken = false;
    const flaky: WorksService = {
      ...w,
      entry: (projectPath, workId) => {
        if (broken) throw new Error('сбой');
        return w.entry(projectPath, workId);
      },
    };
    const error = vi.fn();
    const a = activityWithLog(flaky, { error });
    await a.start();
    await settle();

    broken = true;
    expect(() => a.processStarted(ref)).not.toThrow();
    expect(() => a.terminalStarted(codexRef)).not.toThrow();
    broken = false;

    expect(error).toHaveBeenCalledTimes(2);
    expect(error.mock.calls.map((call) => (call[1] as { ref: SessionRef }).ref)).toEqual([ref, codexRef]);
  }, 20_000);

  it('процесс вышел — запись о запуске забыта: прежний счёт строк больше не держит экран старта и границу', async () => {
    const { ref } = await resumedSession();
    const w = await works();
    let clock = Date.now();
    const a = activity(w, { now: () => clock });
    await a.start();
    await waitFor(() => a.get(ref)?.activity.lastEventAt != null);

    const launched = clock;
    a.processStarted(ref);
    clock = launched + 20_000;
    a.markSeen(ref);
    expect(a.get(ref)?.activity.need?.kind).toBe('startup');

    a.terminalStopped(ref);
    a.markSeen(ref);
    expect(a.get(ref)?.activity.need).toBeNull();
  }, 20_000);

  /** Начало работы сессии `ref` по карте: от него считается срок экрана старта, когда хост запуска не видел. */
  const startedAtOf = async (ref: SessionRef): Promise<number> =>
    Date.parse(
      (readStoredMap(project, ref.workId)).sessions.find((session) => session.id === ref.sessionId)?.startedAt ?? '',
    );

  it('Claude без хуков: запись транскрипта после запуска — экрана старта нет (экран входа транскрипт не пишет)', async () => {
    const { ref } = await activeSession({ providerSessionId: 's-hookless' });
    const startedAt = await startedAtOf(ref);
    let clock = startedAt + 1_000;
    const w = await works();
    const a = activity(w, { now: () => clock });
    await a.start();
    await settle();

    // Журнал молчит и транскрипта нет: срок вышел — экран старта.
    clock = startedAt + 20_000;
    a.markSeen(ref);
    expect(a.get(ref)?.activity.need?.kind).toBe('startup');

    // Транскрипт показал работу после запуска: человек экран прошёл, хуки просто не доходят — «ждёт на старте» залипло бы.
    const record = (value: Record<string, unknown>): string => JSON.stringify({ sessionId: 's-hookless', ...value });
    await mkdir(path.join(claudeRoot, '-proj'), { recursive: true });
    await writeFile(
      path.join(claudeRoot, '-proj', 's-hookless.jsonl'),
      `${[
        record({
          type: 'user',
          timestamp: new Date(startedAt + 5_000).toISOString(),
          message: { role: 'user', content: 'привет' },
        }),
        record({
          type: 'assistant',
          timestamp: new Date(startedAt + 6_000).toISOString(),
          message: { role: 'assistant', content: [{ type: 'text', text: 'ок' }] },
        }),
      ].join('\n')}\n`,
    );
    await waitFor(() => a.get(ref)?.activity.need === null, 15_000);
  }, 30_000);

  it('сессия без каталога events/: экран старта не прячет hooksMissing — он считается по настоящему журналу', async () => {
    const { ref } = await activeSession({ createEventsDir: false });
    const startedAt = await startedAtOf(ref);
    let clock = startedAt + 1_000;
    const w = await works();
    const a = activity(w, { now: () => clock });
    await a.start();
    await waitFor(() => a.get(ref) !== undefined);
    expect(a.get(ref)?.activity.hooksMissing).toBe(true);

    clock = startedAt + 20_000;
    a.markSeen(ref);
    expect(a.get(ref)?.activity.need?.kind).toBe('startup');
    expect(a.get(ref)?.activity.hooksMissing).toBe(true);
  }, 20_000);

  it('GLM: перечитывание квоты отказало — одна строка в журнале хоста, время сброса остаётся из текста', async () => {
    const { ref } = await activeSession({ provider: 'glm' });
    const w = await works();
    const warn = vi.fn();
    const refresh = vi.fn<LimitsService['refresh']>(async () => {
      throw new Error('нет ключа Z.ai');
    });
    const a = activityWithLog(w, { warn }, { limits: { get: () => null, refresh } });
    await a.start();
    await settle();

    await appendFile(journal(ref), hook('UserPromptSubmit') + failure(GLM_LIMIT));
    await waitFor(() => refresh.mock.calls.length === 1);
    const quotaWarnings = (): unknown[][] =>
      warn.mock.calls.filter((call) => String(call[0]).includes('квота Z.ai'));
    await waitFor(() => quotaWarnings().length === 1);

    expect(quotaWarnings()[0]?.[1]).toEqual({ ref, error: 'Error: нет ключа Z.ai' });
    expect(a.get(ref)?.activity.need).toMatchObject({ kind: 'limit', resetsAt: '2031-01-05T11:03:01.000Z' });
  }, 20_000);

  it('экран старта ждут только от запущенных хостом: сессия чужого запуска молчит без need', async () => {
    const { ref } = await activeSession({ launchedBy: 'cli' });
    const w = await works();
    const a = activity(w, { trustWaitMs: 150 });
    await a.start();
    await settle(600);

    expect(a.get(ref)?.activity.need).toBeNull();
    expect(a.get(ref)?.activity.activity).toBe('idle');
  }, 20_000);

  it('questionHeld(ref, true, текст) — blocked с need вопроса: detail из текста, since — момент удержания', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();
    await appendFile(journal(ref), hook('UserPromptSubmit'));
    await waitFor(() => a.get(ref)?.activity.activity === 'working');

    const before = Date.now();
    a.questionHeld(ref, true, 'Which DB?');
    const need = a.get(ref)?.activity.need;
    expect(a.get(ref)?.activity.activity).toBe('blocked');
    expect(need).toMatchObject({
      kind: 'question',
      detail: 'Which DB?',
      resetsAt: null,
      window: null,
      account: null,
    });
    expect(Date.parse(need?.since ?? '')).toBeGreaterThanOrEqual(before);
    expect(Date.parse(need?.since ?? '')).toBeLessThanOrEqual(Date.now());

    a.questionHeld(ref, false);
    expect(a.get(ref)?.activity.need).toBeNull();
    expect(a.get(ref)?.activity.activity).toBe('working');
  }, 20_000);

  it('удержанный вопрос при свёртке, которая и так blocked, её need не заменяет', async () => {
    const { ref } = await activeSession();
    const w = await works();
    const a = activity(w);
    await a.start();
    await settle();
    await appendFile(
      journal(ref),
      hook('UserPromptSubmit') +
        hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } }),
    );
    await waitFor(() => a.get(ref)?.activity.need?.kind === 'approval');

    a.questionHeld(ref, true, 'Which DB?');
    expect(a.get(ref)?.activity.need).toMatchObject({ kind: 'approval', detail: 'ls' });
  }, 20_000);
});

describe('токены сессии: свежесть и учёт кэша (P36)', () => {
  const LAUNCH = '2026-10-04T12:00:00.000Z';
  const AFTER_LAUNCH = '2026-10-04T12:00:01.000Z';
  const BEFORE_LAUNCH = '2026-10-04T11:00:00.000Z';
  const NATIVE = 'native-thread-1';

  /** Снимок, который `report` или усыпление ставят в карту: вход 100, выход 20, кэш не наблюдался. */
  const snapshot = (binding = NATIVE, closed = false, epoch: string | null = LAUNCH) => ({
    durationMs: 100,
    tokens: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
    toolCalls: {},
    usage: freezeUsage(
      {
        input: 100,
        output: 20,
        cacheRead: null,
        cacheWrite: null,
        totalInput: null,
        source: 'native-index',
        observedAt: BEFORE_LAUNCH,
        stale: false,
        completeness: 'partial',
        coverage: 'conversation',
      },
      { binding, epoch, closed },
    ),
  });

  /** Идущая (или спящая) сессия `claude` со снимком в карте и запуском процесса `LAUNCH`. */
  async function session(
    over: {
      lifecycle?: 'active' | 'sleeping' | 'closed';
      metrics?: 'snapshot' | 'legacy' | 'other-binding' | null;
      provider?: string;
      /** Снимок снят в момент ухода процесса (сон), а не `report` посреди работы. */
      closedSnapshot?: boolean;
      snapshotEpoch?: string | null;
    } = {},
  ) {
    const { ref } = await activeSession({ providerSessionId: NATIVE });
    await updateMap(project, ref.workId, (map) => {
      const found = map.sessions.find((item) => item.id === ref.sessionId)!;
      found.startedAtProcess = LAUNCH;
      if (over.provider !== undefined) found.provider = over.provider;
      if (over.lifecycle === 'sleeping' || over.lifecycle === 'closed') found.lifecycle = over.lifecycle;
      const metrics = over.metrics === undefined ? 'snapshot' : over.metrics;
      if (metrics === 'snapshot') {
        found.metrics = snapshot(NATIVE, over.closedSnapshot ?? false, over.snapshotEpoch === undefined ? LAUNCH : over.snapshotEpoch);
      }
      if (metrics === 'other-binding') found.metrics = snapshot('другой-разговор');
      if (metrics === 'legacy') {
        found.metrics = { durationMs: 100, tokens: { input: 100, output: 20, cacheRead: 7, cacheWrite: 0 }, toolCalls: {} };
      }
    });
    return ref;
  }

  async function writeClaudeLog(at: string, usage: Record<string, number>): Promise<void> {
    await mkdir(path.join(claudeRoot, '-proj'), { recursive: true });
    await writeFile(
      path.join(claudeRoot, '-proj', `${NATIVE}.jsonl`),
      `${JSON.stringify({
        type: 'assistant',
        sessionId: NATIVE,
        cwd: project,
        timestamp: at,
        message: { role: 'assistant', id: 'msg_native_1', model: 'claude-opus-5', usage },
      })}\n`,
    );
  }

  /** Запускает сервис и ждёт, пока индекс лога дойдёт до метрик (модель берётся только из индекса). */
  async function started(ref: SessionRef): Promise<ActivityService> {
    const a = activity(await works());
    await a.start();
    await waitFor(() => a.get(ref)?.metrics?.model === 'claude-opus-5', 15_000);
    return a;
  }

  const FULL = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 300, cache_creation_input_tokens: 50 };

  it('снимок идущей сессии 100/20 и свежий живой индекс 1000/200 дают 1000/200', async () => {
    const ref = await session();
    await writeClaudeLog(AFTER_LAUNCH, FULL);

    const metrics = (await started(ref)).get(ref)?.metrics;
    expect(metrics).toMatchObject({
      tokensIn: 1000,
      tokensOut: 200,
      usage: {
        source: 'native-index',
        stale: false,
        observedAt: AFTER_LAUNCH,
        input: 1000,
        output: 200,
        cacheRead: 300,
        cacheWrite: 50,
        totalInput: 1350,
        completeness: 'complete',
        attribution: { workId: ref.workId, sessionId: ref.sessionId, roomId: null, runId: null },
      },
    });
  });

  it('индекс с записью до запуска процесса (чужая эпоха) не побеждает: снимок помечен устаревшим', async () => {
    const ref = await session();
    await writeClaudeLog(BEFORE_LAUNCH, FULL);

    const metrics = (await started(ref)).get(ref)?.metrics;
    expect(metrics).toMatchObject({
      tokensIn: 100,
      tokensOut: 20,
      usage: { source: 'frozen-snapshot', stale: true, cacheRead: null, cacheWrite: null, observedAt: BEFORE_LAUNCH },
    });
  });

  it('остановленная сессия — закрытый период: снимок сохраняется, перечитанный лог его не подменяет', async () => {
    const ref = await session({ lifecycle: 'sleeping', closedSnapshot: true });
    await writeClaudeLog(AFTER_LAUNCH, FULL);

    const metrics = (await started(ref)).get(ref)?.metrics;
    expect(metrics).toMatchObject({ tokensIn: 100, tokensOut: 20, usage: { source: 'frozen-snapshot', stale: false } });
  });

  it('закрытая без finishSession: снимок report 100/20 снят посреди работы, живой индекс 1000/200 его не теряет', async () => {
    const ref = await session({ lifecycle: 'closed', closedSnapshot: false });
    await writeClaudeLog(AFTER_LAUNCH, FULL);

    const metrics = (await started(ref)).get(ref)?.metrics;
    expect(metrics).toMatchObject({
      tokensIn: 1000,
      tokensOut: 200,
      usage: { source: 'native-index', stale: false, input: 1000, output: 200 },
    });
  });

  it('закрытый период чужой эпохи (снимок сна до возобновления) не прячет записи нового запуска', async () => {
    const ref = await session({ lifecycle: 'closed', closedSnapshot: true, snapshotEpoch: BEFORE_LAUNCH });
    await writeClaudeLog(AFTER_LAUNCH, FULL);

    const metrics = (await started(ref)).get(ref)?.metrics;
    expect(metrics).toMatchObject({ tokensIn: 1000, usage: { source: 'native-index', stale: false } });
  });

  it('закрытая сессия без лога: снимок report — нижняя граница, помечен устаревшим', async () => {
    const ref = await session({ lifecycle: 'closed', closedSnapshot: false });
    const a = activity(await works());
    await a.start();
    await waitFor(() => a.get(ref) !== undefined);

    expect(a.get(ref)?.metrics).toMatchObject({ tokensIn: 100, usage: { source: 'frozen-snapshot', stale: true } });
  });

  it('одна нить в двух видах (две сессии с одним нативным id) показывает цифры нити один раз в каждой', async () => {
    const first = await session();
    const second = await session();
    await writeClaudeLog(AFTER_LAUNCH, FULL);

    const a = await started(first);
    await waitFor(() => a.get(second)?.metrics?.model === 'claude-opus-5', 15_000);
    expect(a.get(first)?.metrics?.usage).toMatchObject({ input: 1000, output: 200, completeness: 'complete' });
    expect(a.get(second)?.metrics?.usage).toMatchObject({ input: 1000, output: 200, completeness: 'complete' });
  });

  it('снимок до P36 показывает вход и выход, а кэш неизвестен; без живого индекса он устаревший', async () => {
    const ref = await session({ metrics: 'legacy' });
    const a = activity(await works());
    await a.start();
    await waitFor(() => a.get(ref) !== undefined);

    expect(a.get(ref)?.metrics).toMatchObject({
      tokensIn: 100,
      tokensOut: 20,
      usage: { source: 'legacy-snapshot', stale: true, cacheRead: null, cacheWrite: null, totalInput: null, completeness: 'unknown' },
    });
  });

  it('снимок другого разговора (сессию перепривязали) за свой не принимается', async () => {
    const ref = await session({ metrics: 'other-binding' });
    const a = activity(await works());
    await a.start();
    await waitFor(() => a.get(ref) !== undefined);

    expect(a.get(ref)?.metrics).toMatchObject({ tokensIn: null, tokensOut: null, usage: { source: 'unavailable', input: null } });
  });

  it('возобновление: новая эпоха процесса — запись между старым и новым запуском не свежая, после нового запуска свежая', async () => {
    const ref = await session();
    await updateMap(project, ref.workId, (map) => {
      map.sessions.find((item) => item.id === ref.sessionId)!.startedAtProcess = '2026-10-04T13:00:00.000Z';
    });
    await writeClaudeLog(AFTER_LAUNCH, FULL);
    const a = await started(ref);
    expect(a.get(ref)?.metrics).toMatchObject({ tokensIn: 100, usage: { source: 'frozen-snapshot', stale: true } });

    await writeClaudeLog('2026-10-04T13:00:05.000Z', { ...FULL, input_tokens: 2000 });
    await waitFor(() => a.get(ref)?.metrics?.tokensIn === 2000, 15_000);
    expect(a.get(ref)?.metrics?.usage).toMatchObject({ source: 'native-index', stale: false });
  }, 30_000);

  it('сессия с двумя заменами: три отрезка, итог — сумма, копии форка и их стоимость второй раз не считаются (5.9)', async () => {
    const T0 = '2026-10-04T12:00:00.000Z';
    const T1 = '2026-10-04T12:10:00.000Z';
    const T2 = '2026-10-04T12:20:00.000Z';
    const reply = (id: string, at: string, input: number, output: number, thread = NATIVE) =>
      JSON.stringify({
        type: 'assistant',
        sessionId: thread,
        cwd: project,
        timestamp: at,
        message: {
          role: 'assistant',
          id,
          model: 'claude-opus-5',
          usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      });
    const cost = (total: number) => JSON.stringify({ type: 'cost-state', sessionId: NATIVE, totalCostUSD: total, hasUnknownModelCost: false });
    await mkdir(path.join(claudeRoot, '-proj'), { recursive: true });
    // Разговор первого агента (другой аккаунт): два ответа в окне первого отрезка.
    await writeFile(
      path.join(claudeRoot, '-proj', 'old-thread.jsonl'),
      `${reply('mm1', '2026-10-04T12:01:00.000Z', 100, 10, 'old-thread')}\n${reply('mm2', '2026-10-04T12:05:00.000Z', 200, 20, 'old-thread')}\n`,
    );
    // Форк: копия первого ответа со своим временем, копия второго с переписанным временем (внутри окна), затем новые
    // ответы второго и третьего отрезков; `cost-state` — накопитель, копия несёт старый итог.
    await writeFile(
      path.join(claudeRoot, '-proj', `${NATIVE}.jsonl`),
      [
        reply('mm1', '2026-10-04T12:01:00.000Z', 100, 10),
        cost(3),
        reply('mm2', '2026-10-04T12:15:00.000Z', 200, 20),
        reply('mm3', '2026-10-04T12:12:00.000Z', 300, 30),
        cost(3.5),
        reply('mm4', '2026-10-04T12:25:00.000Z', 400, 40),
        cost(4.25),
      ].join('\n') + '\n',
    );
    const ref = await session({ metrics: null });
    const w = await works();
    const a = activity(w);
    await a.start();
    await waitFor(() => a.get(ref)?.metrics?.model === 'claude-opus-5', 15_000);
    const resolver = a.usageResolver();
    const frozen = (input: number, output: number) =>
      freezeUsage(
        { input, output, cacheRead: 0, cacheWrite: 0, totalInput: input, source: 'native-index', observedAt: T1, stale: false, completeness: 'complete', coverage: 'conversation' },
        { binding: 'old-thread', epoch: null, closed: true },
      );
    const first = {
      provider: 'custom-claude-2', model: 'opus', effort: null, providerSessionId: 'old-thread', startedAt: T0, endedAt: T1,
      reason: 'limit' as const, requestedBy: 'human', carried: 'transcript' as const, usage: frozen(300, 30), costUsd: 1,
    };
    // Второй отрезок закрывает `setModel`: срез форка за [T1, T2) без копий и стоимость по накопителю.
    const base = (await core.readMap(project, ref.workId)).sessions.find((item) => item.id === ref.sessionId)!;
    const closing = await core.currentSegmentUsage({ ...base, previousAgents: [first] }, resolver, [{ from: T1, to: T2 }]);
    const secondCost = (await resolver.cost?.(base, { from: T1, to: T2 })) ?? null;
    expect(closing).toMatchObject({ input: 300, output: 30 });
    expect(secondCost).toBeCloseTo(0.5);
    const second = {
      provider: 'claude', model: 'opus', effort: null, providerSessionId: NATIVE, startedAt: T1, endedAt: T2,
      reason: 'model' as const, requestedBy: 'human', carried: 'transcript' as const,
      usage: freezeUsage(closing!, { binding: NATIVE, epoch: null, closed: true }), costUsd: secondCost,
    };
    await updateMap(project, ref.workId, (map) => {
      const found = map.sessions.find((item) => item.id === ref.sessionId)!;
      found.previousAgents = [first, second];
      found.model = 'sonnet';
    });
    await w.refresh?.();
    await waitFor(() => (a.get(ref)?.metrics?.usageSegments?.length ?? 0) === 3, 15_000);
    await waitFor(() => a.get(ref)?.metrics?.usageSegments?.[2]?.costUsd != null, 15_000);

    const metrics = a.get(ref)?.metrics;
    const segments = metrics?.usageSegments ?? [];
    expect(segments.map((segment) => [segment.provider, segment.model, segment.from, segment.to])).toEqual([
      ['custom-claude-2', 'opus', T0, T1],
      ['claude', 'opus', T1, T2],
      ['claude', 'sonnet', T2, null],
    ]);
    expect(segments.map((segment) => [segment.usage.input, segment.usage.output])).toEqual([[300, 30], [300, 30], [400, 40]]);
    expect(segments[0]!.costUsd).toBe(1);
    expect(segments[1]!.costUsd).toBeCloseTo(0.5);
    expect(segments[2]!.costUsd).toBeCloseTo(0.75);
    expect(metrics?.usage).toMatchObject({ input: 1000, output: 100, completeness: 'complete' });
  }, 40_000);

  it('Codex: ненаблюдаемая запись в кэш — null, а не измеренный ноль', async () => {
    const ref = await session({ provider: 'codex', metrics: null });
    const dir = path.join(codexRoot, '2026', '10', '04');
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, `rollout-2026-10-04T12-00-00-${NATIVE}.jsonl`),
      [
        { timestamp: AFTER_LAUNCH, type: 'session_meta', payload: { id: NATIVE, cwd: project, source: 'cli' } },
        {
          timestamp: AFTER_LAUNCH,
          type: 'turn_context',
          payload: { type: 'turn_context', cwd: project, model: 'gpt-5.1-codex' },
        },
        {
          timestamp: AFTER_LAUNCH,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 200 } },
          },
        },
      ]
        .map((record) => JSON.stringify(record))
        .join('\n'),
    );
    const a = activity(await works());
    await a.start();
    await waitFor(() => a.get(ref)?.metrics?.model === 'gpt-5.1-codex', 15_000);

    expect(a.get(ref)?.metrics).toMatchObject({
      tokensIn: 800,
      tokensOut: 200,
      usage: { source: 'native-index', input: 800, cacheRead: 200, cacheWrite: null, totalInput: 1000 },
    });
  });

  describe('потомки (P36c)', () => {
    const SUB = 'agent-native-sub';
    const answer = (id: string | null, at: string, input: number, extra: Record<string, unknown> = {}) =>
      JSON.stringify({
        type: 'assistant',
        sessionId: NATIVE,
        timestamp: at,
        ...extra,
        message: {
          role: 'assistant',
          ...(id === null ? {} : { id }),
          model: 'claude-opus-5',
          usage: { input_tokens: input, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      });

    /** Родитель и подагент Claude рядом: `<id>.jsonl` и `<id>/subagents/agent-<id>.jsonl`. */
    async function writeClaudeFamily(parent: string[], sub: string[]): Promise<void> {
      const dir = path.join(claudeRoot, '-proj');
      await mkdir(path.join(dir, NATIVE, 'subagents'), { recursive: true });
      await writeFile(path.join(dir, `${NATIVE}.jsonl`), `${parent.join('\n')}\n`);
      await writeFile(path.join(dir, NATIVE, 'subagents', `agent-${SUB}.jsonl`), `${sub.join('\n')}\n`);
    }

    it('Claude: родитель плюс подагент дают сумму, охват — с потомками', async () => {
      const ref = await session();
      await writeClaudeFamily(
        [answer('msg_parent', AFTER_LAUNCH, 1000)],
        [answer('msg_sub', '2026-10-04T12:00:02.000Z', 400)],
      );

      const metrics = (await started(ref)).get(ref)?.metrics;
      expect(metrics).toMatchObject({
        tokensIn: 1400,
        tokensOut: 20,
        usage: {
          source: 'native-index',
          input: 1400,
          output: 20,
          coverage: 'conversation-and-descendants',
          completeness: 'complete',
          observedAt: '2026-10-04T12:00:02.000Z',
        },
      });
    });

    it('Claude: подагент, увиденный из двух видов родителя, учтён один раз в каждом', async () => {
      const first = await session();
      const second = await session();
      await writeClaudeFamily([answer('msg_parent', AFTER_LAUNCH, 1000)], [answer('msg_sub', AFTER_LAUNCH, 400)]);

      const a = await started(first);
      await waitFor(() => a.get(second)?.metrics?.model === 'claude-opus-5', 15_000);
      for (const ref of [first, second]) {
        expect(a.get(ref)?.metrics?.usage).toMatchObject({
          input: 1400,
          output: 20,
          coverage: 'conversation-and-descendants',
          completeness: 'complete',
        });
      }
    });

    it('Claude: запись агента у родителя и в файле агента без общего id — не удваивается, итог неполный', async () => {
      const ref = await session();
      await writeClaudeFamily(
        [answer('msg_parent', AFTER_LAUNCH, 1000), answer(null, AFTER_LAUNCH, 400, { isSidechain: true, agentId: SUB })],
        [answer(null, AFTER_LAUNCH, 400)],
      );

      const metrics = (await started(ref)).get(ref)?.metrics;
      expect(metrics?.usage).toMatchObject({ input: 1400, completeness: 'partial' });
    });

    const SPAWNED = 'codex-thread-child';

    /** Rollout Codex: тред `id` (с родителем и форком, если заданы) и его накопленный итог. */
    async function writeCodexThread(
      id: string,
      total: { input_tokens: number; cached_input_tokens: number; output_tokens: number },
      payload: Record<string, unknown> = {},
    ): Promise<void> {
      const dir = path.join(codexRoot, '2026', '10', '04');
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, `rollout-2026-10-04T12-00-00-${id}.jsonl`),
        [
          { timestamp: AFTER_LAUNCH, type: 'session_meta', payload: { id, cwd: project, source: 'cli', ...payload } },
          { timestamp: AFTER_LAUNCH, type: 'turn_context', payload: { type: 'turn_context', cwd: project, model: 'gpt-5.1-codex' } },
          {
            timestamp: AFTER_LAUNCH,
            type: 'event_msg',
            payload: { type: 'token_count', info: { total_token_usage: total } },
          },
        ]
          .map((record) => JSON.stringify(record))
          .join('\n'),
      );
    }

    const codexUsage = (input: number, cached = 200, output = 200) => ({
      input_tokens: input,
      cached_input_tokens: cached,
      output_tokens: output,
    });
    const child = { source: { subagent: { thread_spawn: { parent_thread_id: NATIVE, depth: 1 } } }, parent_thread_id: NATIVE };

    async function startedCodex(ref: SessionRef): Promise<ActivityService> {
      const a = activity(await works());
      await a.start();
      await waitFor(() => a.get(ref)?.metrics?.model === 'gpt-5.1-codex', 15_000);
      return a;
    }

    it('Codex: порождённый тред находится по parent_thread_id и входит в итог родителя один раз в каждом виде', async () => {
      const first = await session({ provider: 'codex', metrics: null });
      const second = await session({ provider: 'codex', metrics: null });
      await writeCodexThread(NATIVE, codexUsage(1000));
      await writeCodexThread(SPAWNED, codexUsage(500, 100, 50), child);

      const a = await startedCodex(first);
      await waitFor(() => a.get(first)?.metrics?.usage?.coverage === 'conversation-and-descendants', 15_000);
      await waitFor(() => a.get(second)?.metrics?.usage?.coverage === 'conversation-and-descendants', 15_000);
      for (const ref of [first, second]) {
        expect(a.get(ref)?.metrics?.usage).toMatchObject({
          source: 'native-index',
          // 800 + 400 без кэша, 200 + 100 из кэша, полный вход 1000 + 500: запись в кэш у Codex не наблюдается.
          input: 1200,
          output: 250,
          cacheRead: 300,
          cacheWrite: null,
          totalInput: 1500,
          coverage: 'conversation-and-descendants',
          completeness: 'complete',
        });
      }
    });

    it('Codex: тред с чужим parent_thread_id и обычный тред в том же cwd потомками не считаются — по времени и cwd не угадываем', async () => {
      const ref = await session({ provider: 'codex', metrics: null });
      await writeCodexThread(NATIVE, codexUsage(1000));
      await writeCodexThread('codex-other-child', codexUsage(500), { parent_thread_id: 'another-parent' });
      await writeCodexThread('codex-plain', codexUsage(700));

      const metrics = (await startedCodex(ref)).get(ref)?.metrics;
      expect(metrics?.usage).toMatchObject({ input: 800, coverage: 'conversation', completeness: 'complete' });
    });

    it('Codex: форк унаследовал историю — перекрытие без доказательства: итог неполный, цифры форка не прибавлены', async () => {
      const ref = await session({ provider: 'codex', metrics: null });
      await writeCodexThread(NATIVE, codexUsage(1000));
      await writeCodexThread(SPAWNED, codexUsage(5000, 100, 50), { ...child, forked_from_id: NATIVE });

      const a = await startedCodex(ref);
      await waitFor(() => a.get(ref)?.metrics?.usage?.completeness === 'partial', 15_000);
      expect(a.get(ref)?.metrics?.usage).toMatchObject({ input: 800, totalInput: 1000, coverage: 'conversation', completeness: 'partial' });
    });

    it('Codex: запись потомка после старта доезжает до метрик родителя', async () => {
      const ref = await session({ provider: 'codex', metrics: null });
      await writeCodexThread(NATIVE, codexUsage(1000));
      const a = await startedCodex(ref);
      expect(a.get(ref)?.metrics?.usage).toMatchObject({ input: 800, coverage: 'conversation' });

      await writeCodexThread(SPAWNED, codexUsage(500, 100, 50), child);
      await waitFor(() => a.get(ref)?.metrics?.usage?.coverage === 'conversation-and-descendants', 15_000);
      expect(a.get(ref)?.metrics?.usage).toMatchObject({ input: 1200, totalInput: 1500 });
    }, 30_000);

    it('в публичных метриках нет нативных id потомков, путей их логов и корней истории', async () => {
      const claude = await session();
      await writeClaudeFamily([answer('msg_parent', AFTER_LAUNCH, 1000)], [answer('msg_sub', AFTER_LAUNCH, 400)]);
      const a = await started(claude);
      const json = JSON.stringify(a.get(claude)?.metrics);
      expect(json).not.toContain(SUB);
      expect(json).not.toContain('msg_sub');
      expect(json).not.toMatch(/agent-|\.jsonl|binding|epoch/);
      expect(json).not.toContain(claudeRoot);
    });

    it('в публичных метриках Codex нет нативного id порождённого треда', async () => {
      const ref = await session({ provider: 'codex', metrics: null });
      await writeCodexThread(NATIVE, codexUsage(1000));
      await writeCodexThread(SPAWNED, codexUsage(500, 100, 50), child);
      const a = await startedCodex(ref);
      await waitFor(() => a.get(ref)?.metrics?.usage?.coverage === 'conversation-and-descendants', 15_000);
      const json = JSON.stringify(a.get(ref)?.metrics);
      expect(json).not.toContain(SPAWNED);
      expect(json).not.toContain(codexRoot);
    });
  });

  it('публичные метрики не раскрывают нативный id, путь лога и корень истории', async () => {
    const ref = await session();
    await writeClaudeLog(AFTER_LAUNCH, FULL);

    const a = await started(ref);
    const json = JSON.stringify(a.get(ref)?.metrics);
    expect(json).not.toContain(NATIVE);
    expect(json).not.toContain('msg_native_1');
    expect(json).not.toContain(claudeRoot);
    expect(json).not.toMatch(/\.jsonl|binding|epoch/);
    // Уходящее окну событие устроено так же, как и снимок.
    expect(JSON.stringify(activityChanges(ref).at(-1)?.metrics)).not.toContain(NATIVE);
  });
});

describe('wholeSessionUsage (спека расхода токенов, 5.2)', () => {
  const unavailable: UsageSummary = {
    input: null,
    output: null,
    cacheRead: null,
    cacheWrite: null,
    totalInput: null,
    source: 'unavailable',
    observedAt: null,
    stale: false,
    completeness: 'unknown',
    coverage: 'conversation',
  };

  it('выбранный итог отдаётся как есть', () => {
    const live = { ...unavailable, input: 5, output: 1, source: 'native-index' as const, completeness: 'complete' as const };
    expect(wholeSessionUsage(live, true, 'claude')).toBe(live);
  });

  it('лог есть, ответов модели ещё нет — ноль; у Codex запись в кэш неизвестна', () => {
    expect(wholeSessionUsage(unavailable, true, 'claude')).toMatchObject({ input: 0, output: 0, cacheWrite: 0, completeness: 'complete' });
    expect(wholeSessionUsage(unavailable, true, 'codex')).toMatchObject({ input: 0, cacheWrite: null });
  });

  it('ни лога, ни снимка — посчитать нечем', () => {
    expect(wholeSessionUsage(unavailable, false, 'claude')).toBeNull();
  });
});

describe('изменение лога пересчитывает только свою сессию', () => {
  it('дозапись лога одной из четырёх сессий — один пересчёт, а не четыре', async () => {
    const map = await createWork(project, { title: 'Работа' });
    await updateMap(project, map.work.id, (current) => {
      for (let i = 1; i <= 4; i += 1) {
        const created = addSession(current, { provider: 'claude', label: `s${i}`, task: 'сделать' });
        created.providerSessionId = `s-log-${i}`;
        created.launchedBy = 'host';
        transitionSession(current, created.id, 'active');
      }
    });
    await mkdir(path.join(claudeRoot, '-proj'), { recursive: true });
    const logFile = (i: number): string => path.join(claudeRoot, '-proj', `s-log-${i}.jsonl`);
    const line = (i: number, title: string): string =>
      `${JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: `s-log-${i}` })}\n`;
    for (let i = 1; i <= 4; i += 1) await writeFile(logFile(i), line(i, `заголовок ${i}`));

    const counters = createWindowCounters();
    const w = await works();
    const a = activity(w, { windowCounters: counters });
    await a.start();
    // Индекс логов строится в фоне, его первый список пересчитывает всех: ждём тишины, потом считаем.
    await settle(1500);
    const base = counters.read().recomputes;

    // Рекурсивный fs.watch включается не мгновенно: повторяем запись, пока пересчёт не случился.
    // Пересчёт после изменения лога синхронный — смотрим счётчик сразу после первого прироста, пока чужие
    // пересчёты (журналы, таймеры) не успели его разбавить.
    for (let attempt = 0; counters.read().recomputes === base; attempt += 1) {
      if (attempt > 8) throw new Error('изменение лога не доехало до activity');
      await appendFile(logFile(2), line(2, `правка ${attempt}`));
      for (let waited = 0; waited < (attempt === 0 ? 1500 : 2500) && counters.read().recomputes === base; waited += 5) await settle(5);
    }
    await settle(20);
    const delta = counters.read().recomputes - base;
    // Раньше изменение любого лога пересчитывало все четыре сессии.
    expect(delta).toBeLessThanOrEqual(2);
  }, 60_000);
});


describe('план в живых метриках', () => {
  const at = '2026-10-18T10:00:00.000Z';
  const nativeId = 'codex-plan';
  const records = (values: unknown[]): string => values.map((value) => JSON.stringify(value)).join('\n') + '\n';
  const planCall = (id: string, subject: string) => [
    { timestamp: at, type: 'response_item', payload: { type: 'function_call', call_id: id, name: 'update_plan', arguments: JSON.stringify({ plan: [{ step: subject, status: 'in_progress' }] }) } },
    { timestamp: at, type: 'response_item', payload: { type: 'function_call_output', call_id: id, output: 'Plan updated' } },
  ];

  async function setup(lifecycle: 'active' | 'sleeping' = 'active', withPlan = true) {
    const { ref } = await activeSession({ providerSessionId: nativeId });
    await updateMap(project, ref.workId, (map) => {
      const session = map.sessions.find((item) => item.id === ref.sessionId)!;
      session.provider = 'codex';
      session.lifecycle = lifecycle;
    });
    const dir = path.join(codexRoot, '2026', '10', '18');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `rollout-2026-10-18T10-00-00-${nativeId}.jsonl`);
    await writeFile(file, records([
      { timestamp: at, type: 'session_meta', payload: { id: nativeId, cwd: project, source: 'cli' } },
      { timestamp: at, type: 'turn_context', payload: { model: 'gpt-5.1-codex', cwd: project } },
      ...(withPlan ? planCall('plan-1', 'A') : []),
    ]));
    const a = activity(await works(), { now: () => Date.parse(at) });
    await a.start();
    await waitFor(() => a.get(ref)?.metrics?.model === 'gpt-5.1-codex', 15_000);
    return { a, ref, file };
  }

  it('метрики и activity.changed несут plan из индекса лога', async () => {
    const { a, ref } = await setup();
    expect(a.get(ref)?.metrics?.plan?.items[0]?.subject).toBe('A');
    expect(activityChanges(ref).at(-1)?.metrics).toMatchObject({ plan: { items: [{ subject: 'A' }] } });
  });

  it('смена плана снова шлёт activity.changed, тот же индекс — нет', async () => {
    const { a, ref, file } = await setup();
    const before = activityChanges(ref).length;
    await appendFile(file, records(planCall('plan-2', 'B')));
    await a.reindexLog(file);
    expect(a.get(ref)?.metrics?.plan?.items[0]?.subject).toBe('B');
    expect(activityChanges(ref).length).toBe(before + 1);
    expect(activityChanges(ref).at(-1)?.metrics).toMatchObject({ plan: { items: [{ subject: 'B' }] } });
    await a.reindexLog(file);
    expect(activityChanges(ref).length).toBe(before + 1);
  });

  it('спящая сессия тоже несёт plan', async () => {
    const { a, ref } = await setup('sleeping');
    expect(a.get(ref)?.metrics?.plan?.items[0]?.subject).toBe('A');
  });

  it('сессия без плановых вызовов несёт null', async () => {
    const { a, ref } = await setup('active', false);
    expect(a.get(ref)?.metrics?.plan).toBeNull();
  });
});


it('publishes personal plans from map changes without a native log or Chat support', async () => {
  const { workId, ref } = await activeSession();
  const w = await works();
  const a = activity(w);
  await a.start();
  await waitFor(() => a.get(ref) !== undefined);
  const messages = (readStoredMap(project, workId)).messages;
  await updateMap(project, workId, map => {
    map.sessions[0]!.agentPlan = {
      items: [{ id: '1', subject: 'Implement', status: 'in_progress', description: 'Bounded flow', activeForm: null }],
      explanation: null, partial: false, updatedAt: new Date().toISOString(),
    };
  });
  await waitFor(() => a.get(ref)?.metrics?.plan?.summary.current?.subject === 'Implement');
  expect(a.get(ref)?.metrics?.plan?.items[0]?.description).toBe('Bounded flow');
  expect((activityChanges(ref).at(-1)?.metrics as LiveMetrics).plan?.summary.total).toBe(1);
  await updateMap(project, workId, map => { map.sessions[0]!.agentPlan!.items[0]!.status = 'completed'; });
  await waitFor(() => a.get(ref)?.metrics?.plan?.summary.done === 1);
  expect((readStoredMap(project, workId)).messages).toEqual(messages);
});

it('clears advisory terminal status explicitly, without notifying onChange', async () => {
  const { ref } = await activeSession();
  const w = await works();
  const a = activity(w);
  await a.start();
  await waitFor(() => a.get(ref) !== undefined);
  const original = a.get(ref);
  const onChange = vi.fn();
  const off = a.onChange(onChange);
  broadcasts.length = 0;

  a.setTerminalStatus(ref, { state: 'working' });
  a.setTerminalStatus(ref, null);
  a.setTerminalStatus(ref, null);
  const updates = broadcasts.filter(({ event }) => event === 'activity.changed').map(({ data }) => data);
  expect(updates).toHaveLength(2);
  expect(updates[0]).toMatchObject({ terminalStatus: { state: 'working' } });
  expect((updates[1] as EventData<'activity.changed'>).terminalStatus ?? null).toBeNull();
  expect(a.current()).toContainEqual(updates[1]);
  expect(a.get(ref)).toBe(original);
  expect(onChange).not.toHaveBeenCalled();
  off();
});
