import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionRef } from '@parley/protocol';
import type { ActivityService } from '../activity/activity-service.js';
import { HostError } from '../errors.js';
import { fakePty } from '../../test/fake-pty.js';
import type { FakePty } from '../../test/fake-pty.js';
import { createGuestSender, createSender, sanitizeForSend } from './send.js';
import { guestTurnText } from '../guest/turns.js';

const ref: SessionRef = { projectPath: '/tmp/project', workId: 'w-01', sessionId: 's-01' };

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof HostError ? error.code : 'not-host-error';
  }
}

describe('sanitizeForSend', () => {
  it('\\r\\n → \\n', () => {
    expect(sanitizeForSend('a\r\nb')).toBe('a\nb');
    expect(sanitizeForSend('a\rb')).toBe('a\nb');
  });

  it('ESC-последовательности вырезаны', () => {
    expect(sanitizeForSend('\x1b[31mred\x1b[0m')).toBe('red');
  });

  it('\\x07 и \\x7f вырезаны, \\t и \\n остались', () => {
    expect(sanitizeForSend('a\x07b\x7fc\td\ne')).toBe('abc\td\ne');
  });

  it('C1 (в том числе 0x9b — CSI восьмибитных терминалов) вырезан', () => {
    expect(sanitizeForSend('a\x9b31mb')).not.toContain('\x9b');
  });

  it('OSC 52 вырезается целиком, тело не остаётся мусором', () => {
    expect(sanitizeForSend('\x1b]52;c;aGVsbG8=\x07rest')).toBe('rest');
    expect(sanitizeForSend('a\x1b]0;title\x1b\\b')).toBe('ab');
  });

  it('только ESC — bad_request', () => {
    expect(codeOf(() => sanitizeForSend('\x1b[31m\x1b'))).toBe('bad_request');
    expect(() => sanitizeForSend('\x1b[31m\x1b')).toThrow(/^empty text$/);
  });

  it('64 КиБ ровно проходит, 64 КиБ + 1 байт (кириллица) — bad_request', () => {
    const half = 'я'.repeat(32 * 1024); // 2 байта UTF-8 на символ
    expect(codeOf(() => sanitizeForSend(half))).toBe(null);
    expect(codeOf(() => sanitizeForSend(`${half}a`))).toBe('bad_request');
    expect(() => sanitizeForSend(`${half}a`)).toThrow(/^text is longer than 64 KiB$/);
  });
});

describe('createSender', () => {
  let pty: FakePty;
  let activityState: string;
  /** Последнее событие хуков; по умолчанию — после запуска процесса (fake: startedAt 0). */
  let lastEventAt: string | null;
  let wakeInFlight: boolean;
  /** The Qwen process reports OSC 7501 `blocked` (`ActivityService.qwenBlocked`). */
  let qwenBlocked = false;
  /** Замок смены модели и effort этой сессии занят (`SessionsService.exclusive.held`). */
  let switching: boolean;

  beforeEach(() => {
    vi.useFakeTimers();
    switching = false;
    pty = fakePty();
    activityState = 'idle';
    lastEventAt = new Date(1000).toISOString();
    wakeInFlight = false;
    qwenBlocked = false;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function sender() {
    const activity = {
      get: () => ({ activity: { activity: activityState, lastEventAt } }),
      qwenBlocked: () => qwenBlocked,
    } as unknown as ActivityService;
    return createSender({
      pty: pty.manager,
      activity,
      wake: { inFlight: () => wakeInFlight, enterDelayMs: 500 },
      switching: () => switching,
    });
  }

  it('guest bypass: ordinary sender refuses even a valid text before writing', async () => {
    const get = pty.manager.get;
    pty.manager.get = target => ({ ...get(target)!, guest: true });
    pty.provider = 'claude';
    pty.paste = true;
    const sending = sender()({ ref, text: '/compact @private', submit: true });
    await vi.advanceTimersByTimeAsync(500);
    const result = await sending;
    expect(result).toEqual({ inserted: false, submitted: false, reason: 'blocked' });
    expect(pty.writes).toEqual([]);
  });

  it('a sender built for trusted guests types into a guest; one that does not list it still refuses', async () => {
    const get = pty.manager.get;
    pty.manager.get = target => ({ ...get(target)!, guest: true });
    pty.provider = 'claude';
    pty.paste = true;
    const activity = { get: () => ({ activity: { activity: activityState, lastEventAt } }), qwenBlocked: () => qwenBlocked } as unknown as ActivityService;
    const build = (allowGuest: () => boolean) => createSender({ pty: pty.manager, activity, wake: { inFlight: () => false, enterDelayMs: 500 }, isGuest: () => true, allowGuest });
    expect(await build(() => false)({ ref, text: 'hi', submit: true })).toEqual({ inserted: false, submitted: false, reason: 'blocked' });
    expect(pty.writes).toEqual([]);
    const sending = build(() => true)({ ref, text: 'hi', submit: true });
    await vi.advanceTimersByTimeAsync(500);
    expect(await sending).toMatchObject({ inserted: true, submitted: true });
    expect(pty.writes).toEqual(['\x1b[200~hi\x1b[201~', '\r']);
  });

  it('proceed is asked again before Enter: a text it withdraws stays typed but is not submitted', async () => {
    pty.provider = 'claude';
    pty.paste = true;
    let go = true;
    const sending = sender()({ ref, text: 'hi', submit: true, proceed: () => go });
    go = false;
    await vi.advanceTimersByTimeAsync(500);
    const result = await sending;
    expect(result.submitted).toBe(false);
    expect(pty.writes).not.toContain('\r');
  });

  it('сессии без PTY — not_found', async () => {
    pty.live = false;
    await expect(sender()({ ref, text: 'hi', submit: true })).rejects.toMatchObject({
      code: 'not_found',
      message: 'session is not running',
    });
  });

  it('qwen: typed, not pasted, even with paragraphs and the paste mode on; a Tab becomes spaces', async () => {
    pty.provider = 'qwen';
    pty.paste = true;
    const sending = sender()({ ref, text: 'line one\n\tline two', submit: true });
    await vi.advanceTimersByTimeAsync(500);
    await expect(sending).resolves.toEqual({ inserted: true, submitted: true, reason: null });
    expect(pty.writes).toEqual(['line one\n  line two', '\r']);
  });

  it('qwen OSC blocked (a dialog in its terminal) — refused, nothing written; one opening before Enter withholds Enter', async () => {
    pty.provider = 'qwen';
    pty.paste = true;
    qwenBlocked = true;
    await expect(sender()({ ref, text: 'hi', submit: true })).resolves.toEqual({ inserted: false, submitted: false, reason: 'blocked' });
    expect(pty.writes).toEqual([]);
    qwenBlocked = false;
    const sending = sender()({ ref, text: 'hi', submit: true });
    qwenBlocked = true;
    await vi.advanceTimersByTimeAsync(500);
    await expect(sending).resolves.toEqual({ inserted: true, submitted: false, reason: 'blocked-before-enter' });
    expect(pty.writes).toEqual(['hi']);
  });

  it('Kimi uses its native gate before the first provider hook and rechecks before sending Return', async () => {
    const get = pty.manager.get;
    pty.manager.get = (target) => {
      const handle = get(target);
      return handle === undefined ? undefined : { ...handle, kimiNative: true, generation: 'g' };
    };
    pty.paste = true;
    let ready = false;
    const send = createSender({
      pty: pty.manager,
      activity: { get: () => undefined, qwenBlocked: () => false } as unknown as ActivityService,
      wake: { inFlight: () => false, enterDelayMs: 500 },
      kimiSendTarget: () => ready ? { id: null, mode: 'idle' } : undefined,
    });
    expect(await send({ ref, text: 'hello', submit: true })).toMatchObject({ inserted: false });
    ready = true;
    const pending = send({ ref, text: 'hello', submit: true });
    ready = false;
    await vi.advanceTimersByTimeAsync(150);
    expect(await pending).toMatchObject({ inserted: true, submitted: false, reason: 'blocked-before-enter' });
    expect(pty.writes).toEqual(['\x1b[200~hello\x1b[201~']);
    expect(pty.hostDraft).toBe(true);
  });

  describe('explicit Kimi send', () => {
    let id: string;
    let generation: string;
    let revision: number;
    let pendingDialog: boolean;
    let steerKey: '\x13' | '\x1b[13;5u' | '\r';
    let compaction: 'pending' | 'running' | null;

    beforeEach(() => {
      const get = pty.manager.get;
      pty.manager.get = (target) => {
        const handle = get(target);
        return handle === undefined ? undefined : {
          ...handle, kimiNative: true, generation, inputRevision: () => revision,
        };
      };
      pty.paste = true;
      id = 'session_a';
      generation = 'generation_a';
      revision = 0;
      pendingDialog = false;
      steerKey = '\x13';
      compaction = null;
      activityState = 'working';
    });

    function kimiSender() {
      return createSender({
        pty: pty.manager,
        activity: {
          get: () => ({ activity: { activity: activityState }, metrics: { compaction } }),
          qwenBlocked: () => false,
        } as unknown as ActivityService,
        wake: { inFlight: () => wakeInFlight, enterDelayMs: 500 },
        switching: () => switching,
        kimiSendTarget: (_ref, _draft, steer) => {
          if (pendingDialog) return;
          if (activityState === 'working') return steer ? { id, mode: 'steer', key: steerKey } : undefined;
          return { id, mode: 'idle' };
        },
      });
    }

    it('only the explicit action writes Ctrl+S while busy; idle sends Return', async () => {
      const send = kimiSender();
      const prompt = { ref, text: 'change direction', submit: true };
      expect(await send(prompt)).toMatchObject({ inserted: false, reason: 'blocked' });
      const explicit = send({ ...prompt, intent: 'steer' });
      await vi.advanceTimersByTimeAsync(150);
      expect(await explicit).toMatchObject({ submitted: true, steered: true });
      expect(pty.writes).toEqual(['\x1b[200~change direction\x1b[201~', '\x13']);
      expect(pty.hostDraft).toBe(false);
      activityState = 'idle';
      const idle = send({ ...prompt, intent: 'steer' });
      await vi.advanceTimersByTimeAsync(150);
      expect(await idle).toEqual({ inserted: true, submitted: true, reason: null });
      expect(pty.writes.at(-1)).toBe('\r');
    });

    it.each(['\x1b[13;5u', '\r'] as const)('submits only the native selective key %j', async (key) => {
      steerKey = key;
      const result = kimiSender()({ ref, text: 'selected', submit: true, intent: 'steer' });
      await vi.advanceTimersByTimeAsync(150);
      expect(await result).toMatchObject({ submitted: true, steered: true });
      expect(pty.writes).toEqual(['\x1b[200~selected\x1b[201~', key]);
    });

    it('does not add to a human draft or write during a pending compaction', async () => {
      const send = kimiSender();
      const prompt = { ref, text: 'change direction', submit: true, intent: 'steer' } as const;
      pty.humanDraft = true;
      expect(await send(prompt)).toMatchObject({ inserted: false, reason: 'blocked' });
      pty.humanDraft = false;
      compaction = 'pending';
      expect(await send(prompt)).toMatchObject({ inserted: false, reason: 'blocked' });
      expect(pty.writes).toEqual([]);
    });

    it.each([
      ['a native dialog opens', () => { pendingDialog = true; }, 'blocked-before-enter'],
      ['compaction starts', () => { compaction = 'running'; switching = true; }, 'blocked-before-enter'],
      ['the provider switches session in the same PTY', () => { id = 'session_b'; }, 'blocked-before-enter'],
      ['the human presses a key without changing draft presence', () => { revision++; }, 'input'],
      ['the PTY generation changes with the same PID', () => { generation = 'generation_b'; }, 'restarted'],
    ] as const)('does not send a second write when %s', async (_label, race, reason) => {
      const attempt = kimiSender()({ ref, text: 'change direction', submit: true, intent: 'steer' });
      race();
      await vi.advanceTimersByTimeAsync(150);
      expect(await attempt).toEqual({ inserted: true, submitted: false, reason });
      expect(pty.writes).toEqual(['\x1b[200~change direction\x1b[201~']);
    });
  });

  it('blocked — ни одной записи, текст не вставлен', async () => {
    activityState = 'blocked';
    await expect(sender()({ ref, text: 'hi', submit: true })).resolves.toEqual({
      inserted: false,
      submitted: false,
      reason: 'blocked',
    });
    expect(pty.writes).toEqual([]);
  });

  it('на экране открытый ползунок /effort (поздний, после Esc хоста) — blocked, ни одной записи: Enter сохранил бы уровень умолчанием', async () => {
    pty.screen = ['  ◐ Effort', '  ←/→ to adjust · Enter to confirm · s for this session only · Esc to cancel'];
    await expect(sender()({ ref, text: 'hi', submit: true })).resolves.toEqual({
      inserted: false,
      submitted: false,
      reason: 'blocked',
    });
    await expect(sender()({ ref, text: 'hi', submit: false })).resolves.toMatchObject({ reason: 'blocked' });
    expect(pty.writes).toEqual([]);
  });

  it('фраза ползунка в ответе агента выше поля ввода — не ползунок: отправка идёт', async () => {
    // Цитата подсказки стоит выше последних восьми непустых строк экрана.
    pty.screen = ['● В коде: s for this session only · Esc to cancel', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', '> ', '? for shortcuts'];
    await expect(sender()({ ref, text: 'hi', submit: false })).resolves.toEqual({ inserted: true, submitted: false, reason: null });
    expect(pty.writes).toEqual(['hi']);
  });

  it('замок смены модели и effort взят — blocked, ни одной записи: текст попал бы в открытый ползунок', async () => {
    switching = true;
    await expect(sender()({ ref, text: 'hi', submit: true })).resolves.toEqual({
      inserted: false,
      submitted: false,
      reason: 'blocked',
    });
    expect(pty.writes).toEqual([]);
  });

  it('без подсказки ползунка на экране и без замка отправка идёт как раньше', async () => {
    pty.screen = ['● Готово', '> '];
    const sent = sender()({ ref, text: 'hi', submit: false });
    await expect(sent).resolves.toEqual({ inserted: true, submitted: false, reason: null });
    expect(pty.writes).toEqual(['hi']);
  });

  it('ни одного хука с запуска процесса (вопрос доверия к папке) — blocked, ни одной записи (fix-final-b)', async () => {
    lastEventAt = null;
    await expect(sender()({ ref, text: 'hi', submit: true })).resolves.toEqual({
      inserted: false,
      submitted: false,
      reason: 'blocked',
    });
    // И без submit: вставленные символы прочитал бы сам диалог.
    await expect(sender()({ ref, text: 'hi', submit: false })).resolves.toMatchObject({ reason: 'blocked' });
    expect(pty.writes).toEqual([]);
  });

  it('хуки только прошлого процесса — blocked (fix-final-b)', async () => {
    pty.startedAt = 5000;
    lastEventAt = new Date(4999).toISOString();
    await expect(sender()({ ref, text: 'hi', submit: true })).resolves.toMatchObject({ reason: 'blocked' });
    expect(pty.writes).toEqual([]);
  });

  it('стал blocked в ожидании Enter — вставлен без Enter, blocked-before-enter, \\r нет (fix-final-b)', async () => {
    const result = sender()({ ref, text: 'hi', submit: true });
    await vi.advanceTimersByTimeAsync(300);
    activityState = 'blocked';
    await vi.advanceTimersByTimeAsync(200);
    await expect(result).resolves.toEqual({ inserted: true, submitted: false, reason: 'blocked-before-enter' });
    expect(pty.writes).toEqual(['hi']);
    // Текст остался в поле ввода — черновик хоста держит будильник.
    expect(pty.hostDraft).toBe(true);
  });

  it('будильник в полёте — busy, ни одной записи', async () => {
    wakeInFlight = true;
    await expect(sender()({ ref, text: 'hi', submit: true })).resolves.toEqual({
      inserted: false,
      submitted: false,
      reason: 'busy',
    });
    expect(pty.writes).toEqual([]);
  });

  it('многострочный текст без режима вставки — no-paste-mode, записей нет', async () => {
    await expect(sender()({ ref, text: 'a\nb', submit: true })).resolves.toEqual({
      inserted: false,
      submitted: false,
      reason: 'no-paste-mode',
    });
    expect(pty.writes).toEqual([]);
  });

  it('с режимом вставки — запись в маркерах ESC[200~…ESC[201~', async () => {
    pty.paste = true;
    const result = sender()({ ref, text: 'a\nb', submit: false });
    await expect(result).resolves.toEqual({ inserted: true, submitted: false, reason: null });
    expect(pty.writes).toEqual(['\x1b[200~a\nb\x1b[201~']);
  });

  it('submit: false — вставлен без \\r, черновик хоста стоит', async () => {
    await expect(sender()({ ref, text: 'hi', submit: false })).resolves.toEqual({
      inserted: true,
      submitted: false,
      reason: null,
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(pty.writes).toEqual(['hi']);
    expect(pty.hostDraft).toBe(true);
  });

  it('черновик человека до вставки — draft, без \\r', async () => {
    pty.humanDraft = true;
    await expect(sender()({ ref, text: 'hi', submit: true })).resolves.toEqual({
      inserted: true,
      submitted: false,
      reason: 'draft',
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(pty.writes).toEqual(['hi']);
  });

  it('ввод человека в ожидании Enter — input', async () => {
    const result = sender()({ ref, text: 'hi', submit: true });
    pty.emitDraft(ref);
    await vi.advanceTimersByTimeAsync(500);
    await expect(result).resolves.toEqual({ inserted: true, submitted: false, reason: 'input' });
    expect(pty.writes).toEqual(['hi']);
  });

  it('процесс сменился за ожидание — restarted', async () => {
    const result = sender()({ ref, text: 'hi', submit: true });
    pty.pid = 101;
    await vi.advanceTimersByTimeAsync(500);
    await expect(result).resolves.toEqual({ inserted: true, submitted: false, reason: 'restarted' });
  });

  it('запись Enter бросила — pty.send отклонён, следующий вызов не busy', async () => {
    const write = pty.manager.write;
    pty.manager.write = (target, data) => {
      if (data === '\r') throw new Error('PTY закрыт');
      write(target, data);
    };
    const send = sender();
    const settled = send({ ref, text: 'hi', submit: true }).then(
      (result) => ({ result }),
      (error: unknown) => ({ error: String(error) }),
    );
    await vi.advanceTimersByTimeAsync(500);
    await expect(settled).resolves.toEqual({ error: 'Error: PTY закрыт' });
    pty.hostDraft = false;
    await expect(send({ ref, text: 'x', submit: false })).resolves.toEqual({
      inserted: true,
      submitted: false,
      reason: null,
    });
  });

  it('всё чисто — submitted, последняя запись \\r, черновик хоста снят', async () => {
    const result = sender()({ ref, text: 'hi', submit: true });
    await vi.advanceTimersByTimeAsync(500);
    await expect(result).resolves.toEqual({ inserted: true, submitted: true, reason: null });
    expect(pty.writes).toEqual(['hi', '\r']);
    expect(pty.hostDraft).toBe(false);
  });

  it('после вставки без Enter следующая submit: true — draft без \\r (черновик хоста)', async () => {
    const send = sender();
    await send({ ref, text: 'path ', submit: false });
    const result = send({ ref, text: 'hi', submit: true });
    await vi.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toEqual({ inserted: true, submitted: false, reason: 'draft' });
    expect(pty.writes).toEqual(['path ', 'hi']);
  });

  for (const submit of [true, false]) {
    it(`второй вызов (submit: ${submit}) в ожидании Enter первого — busy, в PTY только первый и один \\r`, async () => {
      const send = sender();
      const first = send({ ref, text: 'first', submit: true });
      await expect(send({ ref, text: 'second', submit })).resolves.toEqual({
        inserted: false,
        submitted: false,
        reason: 'busy',
      });
      await vi.advanceTimersByTimeAsync(500);
      await expect(first).resolves.toEqual({ inserted: true, submitted: true, reason: null });
      expect(pty.writes).toEqual(['first', '\r']);

      // Enter первого ушёл — сессия снова свободна.
      const third = send({ ref, text: 'third', submit: true });
      await vi.advanceTimersByTimeAsync(500);
      await expect(third).resolves.toMatchObject({ submitted: true });
    });
  }

  it('вставка без await после проверок: запись видна сразу после вызова', () => {
    void sender()({ ref, text: 'hi', submit: true });
    expect(pty.writes).toEqual(['hi']);
    expect(pty.hostDraft).toBe(true);
  });

  it('пустой после очистки текст — bad_request, записей нет', async () => {
    await expect(sender()({ ref, text: '\x1b[31m', submit: true })).rejects.toMatchObject({ code: 'bad_request' });
    expect(pty.writes).toEqual([]);
  });

  describe('журнал задержек: op pty.send', () => {
    const makeLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });
    /** Данные единственной записи журнала; тест сам проверяет, что запись одна. */
    const record = (log: ReturnType<typeof makeLog>): Record<string, unknown> => {
      expect(log.info).toHaveBeenCalledTimes(1);
      const [message, data] = log.info.mock.calls[0] as [string, Record<string, unknown>];
      expect(message).toBe('сообщение в сессию');
      return data;
    };

    it('пишет op pty.send с queueMs, typeMs, enterMs и outcome submitted — без текста', async () => {
      vi.setSystemTime(10_000);
      const log = makeLog();
      const result = sender()({ ref, text: 'hello', submit: true, requestedAt: Date.now() - 1200 }, log);
      await vi.advanceTimersByTimeAsync(500);
      await result;
      const data = record(log);
      expect(data).toEqual({
        op: 'pty.send',
        ref,
        chars: 5,
        queueMs: 1200,
        typeMs: expect.any(Number),
        enterMs: expect.any(Number),
        outcome: 'submitted',
      });
      expect(data.typeMs as number).toBeGreaterThanOrEqual(0);
      expect(data.enterMs as number).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(data)).not.toContain('hello');
    });

    it('без requestedAt queueMs null; requestedAt в будущем даёт queueMs 0, а не отрицательное или NaN', async () => {
      vi.setSystemTime(10_000);
      const withoutLabel = makeLog();
      const first = sender()({ ref, text: 'hi', submit: true }, withoutLabel);
      await vi.advanceTimersByTimeAsync(500);
      await first;
      expect(record(withoutLabel).queueMs).toBeNull();

      const future = makeLog();
      const second = sender()({ ref, text: 'hi', submit: true, requestedAt: Date.now() + 5000 }, future);
      await vi.advanceTimersByTimeAsync(500);
      await second;
      expect(record(future).queueMs).toBe(0);
    });

    it('отказ busy пишется с outcome busy и enterMs null', async () => {
      vi.setSystemTime(10_000);
      wakeInFlight = true;
      const log = makeLog();
      await sender()({ ref, text: 'hi', submit: true, requestedAt: Date.now() - 300 }, log);
      expect(record(log)).toEqual({
        op: 'pty.send',
        ref,
        chars: 2,
        queueMs: 300,
        typeMs: expect.any(Number),
        enterMs: null,
        outcome: 'busy',
      });
    });

    it('отказы blocked и no-paste-mode тоже пишутся один раз с enterMs null', async () => {
      activityState = 'blocked';
      const blocked = makeLog();
      await sender()({ ref, text: 'hi', submit: true }, blocked);
      expect(record(blocked)).toMatchObject({ outcome: 'blocked', enterMs: null });

      activityState = 'idle';
      const noPaste = makeLog();
      await sender()({ ref, text: 'a\nb', submit: true }, noPaste);
      expect(record(noPaste)).toMatchObject({ outcome: 'no-paste-mode', chars: 3, enterMs: null });
    });

    it('без submit — outcome typed, при черновике человека — draft; enterMs у обоих null', async () => {
      const typed = makeLog();
      await sender()({ ref, text: 'hi', submit: false }, typed);
      expect(record(typed)).toMatchObject({ outcome: 'typed', enterMs: null });

      pty.humanDraft = true;
      const draft = makeLog();
      await sender()({ ref, text: 'hi', submit: true }, draft);
      expect(record(draft)).toMatchObject({ outcome: 'draft', enterMs: null });
    });

    it('ввод человека в паузе — outcome input, enterMs число', async () => {
      const log = makeLog();
      const result = sender()({ ref, text: 'hi', submit: true }, log);
      pty.emitDraft(ref);
      await vi.advanceTimersByTimeAsync(500);
      await result;
      expect(record(log)).toMatchObject({ outcome: 'input', enterMs: expect.any(Number) });
    });

    it('typeMs около нуля, enterMs равен паузе Enter', async () => {
      // send.ts берёт performance из node:perf_hooks — фальшивые таймеры vitest его не подменяют (трогают только
      // globalThis.performance), поэтому часы двигаем вместе с фальшивой Date шпионом на тот же объект.
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
      try {
        const log = makeLog();
        const result = sender()({ ref, text: 'hi', submit: true }, log);
        await vi.advanceTimersByTimeAsync(500);
        await result;
        expect(record(log)).toMatchObject({ outcome: 'submitted', typeMs: 0, enterMs: 500 });
      } finally {
        clock.mockRestore();
      }
    });

    it('отклонённый Enter пишет outcome failed и пробрасывает ошибку', async () => {
      const write = pty.manager.write;
      pty.manager.write = (target, data) => {
        if (data === '\r') throw new Error('PTY закрыт');
        write(target, data);
      };
      const log = makeLog();
      const settled = sender()({ ref, text: 'hi', submit: true }, log).then(
        () => ({ error: null }),
        (error: unknown) => ({ error: String(error) }),
      );
      await vi.advanceTimersByTimeAsync(500);
      await expect(settled).resolves.toEqual({ error: 'Error: PTY закрыт' });
      expect(record(log)).toEqual({
        op: 'pty.send',
        ref,
        chars: 2,
        queueMs: null,
        typeMs: expect.any(Number),
        enterMs: expect.any(Number),
        outcome: 'failed',
      });
    });

    it('без журнала вторым аргументом работает как прежде', async () => {
      const result = sender()({ ref, text: 'hi', submit: true });
      await vi.advanceTimersByTimeAsync(500);
      await expect(result).resolves.toEqual({ inserted: true, submitted: true, reason: null });
    });
  });
});

describe('createSender: codex (спека комнат Organic, 3.6, «Ввод»)', () => {
  let pty: FakePty;
  let activityState: string;
  let lastEventAt: string | null;

  beforeEach(() => {
    vi.useFakeTimers();
    pty = fakePty();
    pty.provider = 'codex';
    // Codex включает bracketed paste при старте TUI: без режима писать в него нечего.
    pty.paste = true;
    activityState = 'unseen';
    lastEventAt = new Date(1000).toISOString();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function sender() {
    const activity = {
      get: () => ({ activity: { activity: activityState, lastEventAt } }),
      qwenBlocked: () => false,
    } as unknown as ActivityService;
    return createSender({
      pty: pty.manager,
      activity,
      wake: { inFlight: () => false, enterDelayMs: 500 },
    });
  }

  const PASTE = (text: string): string => `\x1b[200~${text}\x1b[201~`;

  it('у приглашения: вставка в маркерах, пауза десятки миллисекунд, Enter', async () => {
    const result = sender()({ ref, text: 'привет', submit: true });
    expect(pty.writes).toEqual([PASTE('привет')]);
    await vi.advanceTimersByTimeAsync(59);
    expect(pty.writes).toEqual([PASTE('привет')]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({ inserted: true, submitted: true, reason: null });
    expect(pty.writes).toEqual([PASTE('привет'), '\r']);
    expect(pty.hostDraft).toBe(false);
  });

  it('и однострочный текст идёт вставкой (у Claude он шёл бы просто буквами)', async () => {
    void sender()({ ref, text: 'одна строка', submit: false });
    expect(pty.writes).toEqual([PASTE('одна строка')]);
  });

  it('агент работает — Tab (очередь), а не Enter (вмешательство в ход)', async () => {
    activityState = 'working';
    const result = sender()({ ref, text: 'письмо занятому', submit: true });
    await vi.advanceTimersByTimeAsync(100);
    await expect(result).resolves.toEqual({ inserted: true, submitted: true, reason: null });
    expect(pty.writes).toEqual([PASTE('письмо занятому'), '\t']);
    expect(pty.hostDraft).toBe(false);
  });

  it('explicit Send now steers with Enter only while Codex is working', async () => {
    const send = sender();
    activityState = 'working';
    const busy = send({ ref, text: 'first', submit: true, intent: 'steer' });
    await vi.advanceTimersByTimeAsync(100);
    expect(await busy).toEqual({ inserted: true, submitted: true, reason: null, steered: true });
    activityState = 'idle';
    const idle = send({ ref, text: 'second', submit: true, intent: 'steer' });
    await vi.advanceTimersByTimeAsync(100);
    expect(await idle).toEqual({ inserted: true, submitted: true, reason: null });
    expect(pty.writes).toEqual([PASTE('first'), '\r', PASTE('second'), '\r']);
  });

  it('клавиша решается на отправке: ход кончился за паузу — Enter, начался — Tab', async () => {
    activityState = 'working';
    const first = sender()({ ref, text: 'а', submit: true });
    activityState = 'unseen';
    await vi.advanceTimersByTimeAsync(100);
    await first;
    expect(pty.writes.at(-1)).toBe('\r');

    activityState = 'unseen';
    const second = sender()({ ref, text: 'б', submit: true });
    activityState = 'working';
    await vi.advanceTimersByTimeAsync(100);
    await second;
    expect(pty.writes.at(-1)).toBe('\t');
  });

  it('текст санитизируется: «/», «!», «$» в начале и токен меню на конце', async () => {
    const send = sender();
    void send({ ref, text: '/Users/me/a.png', submit: false });
    expect(pty.writes).toEqual([PASTE('- /Users/me/a.png ')]);
    pty.hostDraft = false;
    void send({ ref, text: 'посмотри @README.md', submit: false });
    expect(pty.writes.at(-1)).toBe(PASTE('посмотри @README.md '));
  });

  it('blocked («нужен ты») — ни вставки, ни клавиши: диалог отвечать нельзя', async () => {
    activityState = 'blocked';
    await expect(sender()({ ref, text: 'hi', submit: true })).resolves.toEqual({
      inserted: false,
      submitted: false,
      reason: 'blocked',
    });
    expect(pty.writes).toEqual([]);
  });

  it('ни одного известного сигнала с запуска (экран входа или доверия) — blocked, ни байта', async () => {
    lastEventAt = null;
    await expect(sender()({ ref, text: 'hi', submit: true })).resolves.toMatchObject({ reason: 'blocked' });
    expect(pty.writes).toEqual([]);
  });

  it('стал blocked за паузу — вставлен без клавиши, blocked-before-enter', async () => {
    const result = sender()({ ref, text: 'hi', submit: true });
    await vi.advanceTimersByTimeAsync(30);
    activityState = 'blocked';
    await vi.advanceTimersByTimeAsync(60);
    await expect(result).resolves.toEqual({ inserted: true, submitted: false, reason: 'blocked-before-enter' });
    expect(pty.writes).toEqual([PASTE('hi')]);
  });

  it('режима вставки нет (TUI не поднялся) — no-paste-mode, ни байта', async () => {
    pty.paste = false;
    await expect(sender()({ ref, text: 'hi', submit: true })).resolves.toEqual({
      inserted: false,
      submitted: false,
      reason: 'no-paste-mode',
    });
    expect(pty.writes).toEqual([]);
  });

  it('ввод человека в паузе — input, клавиши нет', async () => {
    const result = sender()({ ref, text: 'hi', submit: true });
    pty.emitDraft(ref);
    await vi.advanceTimersByTimeAsync(100);
    await expect(result).resolves.toEqual({ inserted: true, submitted: false, reason: 'input' });
    expect(pty.writes).toEqual([PASTE('hi')]);
  });

  it('не codex (claude) тем же отправителем — прежнее поведение: 500 мс и Enter, без вставки', async () => {
    pty.provider = 'claude';
    pty.paste = false;
    const result = sender()({ ref, text: 'hi', submit: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(pty.writes).toEqual(['hi']);
    await vi.advanceTimersByTimeAsync(400);
    await expect(result).resolves.toMatchObject({ submitted: true });
    expect(pty.writes).toEqual(['hi', '\r']);
  });

  it('не codex занятому: Enter, как и раньше (Tab — только у Codex)', async () => {
    pty.provider = 'claude';
    pty.paste = false;
    activityState = 'working';
    const result = sender()({ ref, text: 'hi', submit: true });
    await vi.advanceTimersByTimeAsync(500);
    await result;
    expect(pty.writes).toEqual(['hi', '\r']);
  });
});


it('uses Grok ACP for submitted Chat text and never types a draft, steer or busy message into PTY', async () => {
  const pty = fakePty();
  pty.provider = 'grok';
  const grokSubmit = vi.fn().mockReturnValueOnce('submitted').mockReturnValueOnce('busy');
  const send = createSender({
    pty: pty.manager,
    activity: {} as ActivityService,
    wake: { inFlight: () => false, enterDelayMs: 0 },
    grokSubmit,
  });
  expect(await send({ ref, text: 'draft', submit: false })).toMatchObject({ submitted: false, reason: 'blocked' });
  expect(await send({ ref, text: 'steer', submit: true, intent: 'steer' })).toMatchObject({ submitted: false, reason: 'blocked' });
  expect(await send({ ref, text: 'hello', submit: true })).toMatchObject({ submitted: true });
  expect(await send({ ref, text: 'next', submit: true })).toMatchObject({ submitted: false, reason: 'busy' });
  expect(grokSubmit.mock.calls).toEqual([[ref, 'hello'], [ref, 'next']]);
  expect(pty.writes).toEqual([]);
});


describe('createGuestSender', () => {
  const guestRef = { ...ref, instanceId: 'instance-synthetic' };
  const input = { id: 'host-id', author: { kind: 'guest' as const, name: 'Guest' }, text: '/exit\n@private\u001b[201~\r!echo command\t\u0085', attachmentIds: [] };
  let pty: FakePty;
  let state: string;
  let knownGuest: boolean;
  let switching: boolean;
  let wake: boolean;
  let lastEventAt: string | null;
  let need: unknown = null;
  let quietTurn = false;
  beforeEach(() => {
    vi.useFakeTimers();
    pty = fakePty();
    pty.provider = 'claude';
    pty.paste = true;
    const get = pty.manager.get;
    pty.manager.get = target => {
      const handle = get(target);
      return handle && { ...handle, guest: true };
    };
    state = 'idle'; knownGuest = true; switching = false; wake = false;
    lastEventAt = new Date(1000).toISOString();
    need = null; quietTurn = false;
  });
  afterEach(() => vi.useRealTimers());
  function sender(canDeliver?: (target: unknown, turn: unknown, pasted?: boolean) => boolean) {
    return createGuestSender({ pty: pty.manager,
      activity: { get: () => ({ activity: { activity: state, lastEventAt, need, ...(quietTurn ? { quietTurn: true } : {}) } }) } as unknown as ActivityService,
      wake: { inFlight: () => wake, enterDelayMs: 500 },
      switching: () => switching, isGuest: () => knownGuest, ...(canDeliver === undefined ? {} : { canDeliver }),
    });
  }
  it('checks the accepted turn again after paste and refuses Enter after revocation', async () => {
    let allowed = true;
    const send = sender(() => allowed);
    const pending = send(guestRef, input);
    expect(pty.writes).toHaveLength(1);
    allowed = false;
    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).resolves.toBe('unknown');
    expect(pty.writes).toHaveLength(1);
    await expect(send(guestRef, { ...input, id: 'new-turn' })).resolves.toBe('refused');
  });
  it('asks for the pasted check only before Enter and reports a blocked sender until a new process', async () => {
    const calls: boolean[] = [];
    const send = sender((_target, _input, pasted) => { calls.push(pasted === true); return !pasted; });
    expect(send.blocked(guestRef)).toBe(false);
    const pending = send(guestRef, input);
    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).resolves.toBe('unknown');
    expect(calls).toEqual([false, true]);
    expect(send.blocked(guestRef)).toBe(true);
    pty.pid++;
    expect(send.blocked(guestRef)).toBe(false);
  });
  it('refuses a stale turn before pasting any bytes', async () => {
    await expect(sender(() => false)(guestRef, input)).resolves.toBe('refused');
    expect(pty.writes).toHaveLength(0);
  });
  it('preserves nested indentation, repeated spaces and Unicode inside the framed paste', async () => {
    const exact = { ...input, text: '/exit @private \x1b[31mred\x1b[0m\nbefore\n  ```ts\n    const value =  1;\n  ```\nafter  spaces\n\u041f\u0440\u0438\u0432\u0435\u0442 \u96ea', author: { kind: 'guest' as const, name: '  Guest  \u96ea  ' } };
    const sending = sender()(guestRef, exact);
    expect(pty.writes).toHaveLength(1);
    const text = pty.writes[0]!.slice('\x1b[200~'.length, -'\x1b[201~'.length);
    // eslint-disable-next-line no-control-regex -- Verify terminal input escapes every control character.
    expect(text).not.toMatch(/[\x00-\x1f\x7f-\x9f/@]/);
    expect(text).toContain('\\u002fexit \\u0040private \\u001b[31mred\\u001b[0m');
    expect(JSON.parse(text)).toEqual({ type: 'parley.guest.turn', ...exact });
    await vi.advanceTimersByTimeAsync(500);
    await expect(sending).resolves.toBe('submitted');
    expect(pty.writes[1]).toBe('\r');
  });
  it.each(['working', 'blocked', 'unknown'])('refuses activity %s without typing', async activity => {
    state = activity;
    await expect(sender()(guestRef, input)).resolves.toBe('refused');
    expect(pty.writes).toEqual([]);
  });
  it.each(['glm', 'custom-mine'])('delivers a round to %s like to Claude: it passes the Claude Code check', async name => {
    pty.provider = name;
    const send = sender();
    expect(send.ready(guestRef)).toBe(true);
    const pending = send(guestRef, input);
    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).resolves.toBe('submitted');
    expect(pty.writes).toEqual([`\x1b[200~${guestTurnText(input)}\x1b[201~`, '\r']);
  });
  it('allows unseen only for a completed turn with no need or quiet-turn inference', () => {
    const send = sender();
    state = 'unseen';
    expect(send.ready(guestRef)).toBe(true);
    need = { kind: 'approval' };
    expect(send.ready(guestRef)).toBe(false);
    need = null; quietTurn = true;
    expect(send.ready(guestRef)).toBe(false);
    state = 'idle';
    expect(send.ready(guestRef)).toBe(false);
  });
  it('ready exposes transient busy state without creating a send attempt', () => {
    const send = sender();
    expect(send.ready(guestRef)).toBe(true);
    state = 'working';
    expect(send.ready(guestRef)).toBe(false);
    state = 'idle';
    expect(send.ready(guestRef)).toBe(true);
  });
  it.each(['no-paste', 'draft', 'switching', 'wake', 'unverified', 'no-hook', 'other-provider', 'missing'])('refuses %s before typing', async reason => {
    if (reason === 'no-paste') pty.paste = false;
    if (reason === 'draft') pty.humanDraft = true;
    if (reason === 'switching') switching = true;
    if (reason === 'wake') wake = true;
    if (reason === 'unverified') knownGuest = false;
    if (reason === 'no-hook') lastEventAt = null;
    if (reason === 'other-provider') pty.provider = 'codex';
    if (reason === 'missing') pty.live = false;
    await expect(sender()(guestRef, input)).resolves.toBe('refused');
    expect(pty.writes).toEqual([]);
  });
  it.each([
    { ...input, id: '/not-a-host-id' },
    { ...input, author: { kind: 'agent' as const, name: 'Agent' } },
    { ...input, text: 'x'.repeat(65536) },
  ])('refuses an invalid or oversized journal envelope before writing', async invalid => {
    await expect(sender()(guestRef, invalid)).resolves.toBe('refused');
    expect(pty.writes).toEqual([]);
  });
  it('does not type a second concurrent message, and identical text with different IDs keeps each author', async () => {
    const send = sender();
    const first = send(guestRef, input);
    await expect(send(guestRef, input)).resolves.toBe('refused');
    await vi.advanceTimersByTimeAsync(500);
    await expect(first).resolves.toBe('submitted');
    const other = { ...input, id: 'owner-id', author: { kind: 'owner' as const, name: 'Owner' } };
    const second = send(guestRef, other);
    await vi.advanceTimersByTimeAsync(500);
    await expect(second).resolves.toBe('submitted');
    expect(pty.writes.filter(text => text.startsWith('\x1b[200~')).map(text => JSON.parse(text.slice(6, -6))))
      .toEqual([{ type: 'parley.guest.turn', ...input }, { type: 'parley.guest.turn', ...other }]);
  });
  it.each(['exit', 'restart', 'input', 'permission', 'no-paste', 'write-error'])('reports %s after paste as unknown and never sends a blind Enter', async reason => {
    const send = sender();
    const sending = send(guestRef, input);
    if (reason === 'exit') pty.live = false;
    if (reason === 'restart') pty.pid++;
    if (reason === 'input') pty.emitDraft(ref);
    if (reason === 'permission') state = 'blocked';
    if (reason === 'no-paste') pty.paste = false;
    if (reason === 'write-error') pty.manager.write = () => { throw new Error('synthetic disconnection'); };
    await vi.advanceTimersByTimeAsync(500);
    await expect(sending).resolves.toBe('unknown');
    expect(pty.writes).toHaveLength(1);
    await expect(send(guestRef, { ...input, id: 'retry-id' })).resolves.toBe('refused');
  });
  it('fails closed if session verification throws after the paste', async () => {
    let fail = false;
    const send = createGuestSender({ pty: pty.manager,
      activity: { get: () => ({ activity: { activity: state, lastEventAt } }) } as unknown as ActivityService,
      wake: { inFlight: () => false, enterDelayMs: 500 },
      isGuest: () => { if (fail) throw new Error('synthetic corrupt record'); return true; },
    });
    const sending = send(guestRef, input);
    fail = true;
    await vi.advanceTimersByTimeAsync(500);
    await expect(sending).resolves.toBe('unknown');
    expect(pty.writes).toHaveLength(1);
  });
  it('a paste write may have partially reached the process when it throws: unknown, no automatic retry', async () => {
    pty.manager.write = () => { throw new Error('synthetic partial write'); };
    const send = sender();
    await expect(send(guestRef, input)).resolves.toBe('unknown');
    await expect(send(guestRef, input)).resolves.toBe('refused');
  });

  describe('live codex guest PTY (G37)', () => {
    // У Codex хуков нет: готовность — по активности, видимому чистому полю и bracketed paste.
    const PASTE = (text: string): string => `\x1b[200~${text}\x1b[201~`;
    beforeEach(() => {
      pty.provider = 'codex';
      pty.paste = true;
      pty.screen = ['› Ask Codex to do anything'];
      lastEventAt = null;
    });

    it('delivers the journal turn through the codex paste and submits with Enter after the codex delay', async () => {
      const send = sender();
      expect(send.ready(guestRef)).toBe(true);
      const pending = send(guestRef, input);
      const body = guestTurnText(input);
      expect(pty.writes).toEqual([PASTE(body)]);
      await vi.advanceTimersByTimeAsync(59);
      expect(pty.writes).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toBe('submitted');
      expect(pty.writes).toEqual([PASTE(body), '\r']);
    });

    it('submits even when the repaint shows the pasted text in the composer', async () => {
      // TUI перерисовал поле за паузу: чистое поле требуется только до вставки, Enter уходит,
      // пока активность готова и процесс тот же.
      const send = sender();
      const pending = send(guestRef, input);
      expect(pty.writes).toHaveLength(1);
      pty.screen = [`› ${guestTurnText(input).slice(0, 40)}`];
      await vi.advanceTimersByTimeAsync(60);
      await expect(pending).resolves.toBe('submitted');
      expect(pty.writes).toHaveLength(2);
      expect(pty.writes[1]).toBe('\r');
    });

    it('a dialog during the pause still withholds Enter (state change, not the field text)', async () => {
      const send = sender();
      const pending = send(guestRef, input);
      pty.screen = [`› ${guestTurnText(input).slice(0, 40)}`];
      state = 'blocked';
      await vi.advanceTimersByTimeAsync(60);
      await expect(pending).resolves.toBe('unknown');
      expect(pty.writes).toHaveLength(1);
    });

    it('releases the host draft after a cancelled attempt, but keeps the same turn retried refused', async () => {
      const send = sender();
      const pending = send(guestRef, input);
      pty.emitDraft(ref);
      await vi.advanceTimersByTimeAsync(60);
      await expect(pending).resolves.toBe('unknown');
      // Клавиатура владельца не навсегда: флаг черновика хоста снят тем же процессом.
      expect(pty.hostDraft).toBe(false);
      await expect(send(guestRef, { ...input, id: 'retry-id' })).resolves.toBe('refused');
    });

    it('does not touch the host draft flag when the process restarted during the pause', async () => {
      const send = sender();
      const pending = send(guestRef, input);
      pty.pid += 1;
      await vi.advanceTimersByTimeAsync(60);
      await expect(pending).resolves.toBe('unknown');
      // Снятие только тому же pid и поколению: чужой процесс флаг не трогает.
      expect(pty.hostDraftCalls).toEqual([true]);
    });

    it.each([
      ['typed text in the composer', ['› hello'], 'idle'],
      ['a question option at the composer mark', ['› 1. Yes, allow once'], 'idle'],
      ['no composer on screen (login)', ['Codex login:'], 'idle'],
      ['a clean composer but the agent is working', ['› Ask Codex to do anything'], 'working'],
      ['a clean composer but a permission request waits', ['› Ask Codex to do anything'], 'blocked'],
    ] as const)('refuses %s: no bytes, no Enter', async (_label, screen, activity) => {
      pty.screen = [...screen];
      state = activity;
      await expect(sender()(guestRef, input)).resolves.toBe('refused');
      expect(pty.writes).toEqual([]);
    });

    it('refuses a headless codex process and a missing paste mode', async () => {
      const get = pty.manager.get;
      pty.manager.get = target => {
        const handle = get(target);
        return handle && { ...handle, headless: true as const };
      };
      await expect(sender()(guestRef, input)).resolves.toBe('refused');
      pty.manager.get = get;
      pty.paste = false;
      await expect(sender()(guestRef, input)).resolves.toBe('refused');
      expect(pty.writes).toEqual([]);
    });

    it('rechecks readiness before Enter: a working signal during the pause withholds Enter', async () => {
      const send = sender();
      const pending = send(guestRef, input);
      expect(pty.writes).toHaveLength(1);
      state = 'working';
      await vi.advanceTimersByTimeAsync(60);
      await expect(pending).resolves.toBe('unknown');
      expect(pty.writes).toHaveLength(1);
      await expect(send(guestRef, { ...input, id: 'retry-id' })).resolves.toBe('refused');
    });

    it('owner keyboard in the pause cancels Enter (input, no blind Enter)', async () => {
      const send = sender();
      const pending = send(guestRef, input);
      pty.emitDraft(ref);
      await vi.advanceTimersByTimeAsync(60);
      await expect(pending).resolves.toBe('unknown');
      expect(pty.writes).toHaveLength(1);
    });

    it('checks the accepted turn again after paste and refuses Enter after revocation', async () => {
      let allowed = true;
      const send = sender(() => allowed);
      const pending = send(guestRef, input);
      expect(pty.writes).toHaveLength(1);
      allowed = false;
      await vi.advanceTimersByTimeAsync(60);
      await expect(pending).resolves.toBe('unknown');
      expect(pty.writes).toHaveLength(1);
      await expect(send(guestRef, { ...input, id: 'new-turn' })).resolves.toBe('refused');
    });
  });
});
