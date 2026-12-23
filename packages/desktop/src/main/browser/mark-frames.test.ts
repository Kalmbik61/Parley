// packages/desktop/src/main/browser/mark-frames.test.ts
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAnnotate } from './annotate.js';
import { PICK_LIMITS, PICK_WORLD_ID } from './design-mode.js';
import { createFrameDocs, type FrameDoc } from './frame-docs.js';
import { PASS_MS } from './mark-frames.js';
import { MARK_CALL_FN, MARK_INSTALL_FN } from './page-fns.js';

const VIEWPORT = { width: 300, height: 200, dpr: 2 };
const NOW = 1_000_000;

function frame(frameId: string, extra: Partial<FrameDoc> = {}): FrameDoc {
  return { session: `s-${frameId}`, frameId, loaderId: `l-${frameId}`, ownerSession: null, url: `http://localhost/${frameId}`, ...extra };
}

function rawMark(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'element',
    key: 'a1',
    selector: 'button#go',
    text: 'Go',
    html: '<button id="go">Go</button>',
    styles: {},
    point: { x: 3, y: 4 },
    scroll: { x: 0, y: 0 },
    anchor: { fx: 0.5, fy: 0.5 },
    viewport: VIEWPORT,
    ...extra,
  };
}

interface Deferred {
  promise: Promise<unknown>;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

function deferred(): Deferred {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<unknown>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** Шаги установки, которые тест может задержать: первый такой вызов после `gate` ждёт его. */
type Step = 'frames' | 'world' | 'install';

/** Вызов скрипта меток в документе фрейма: `frame` — по миру, `op` и `arg` — из аргументов `MARK_CALL_FN`. */
interface ScriptCall {
  frame: string;
  op: string;
  arg: unknown;
  session: string | null;
}

interface Pick extends ScriptCall, Deferred {
  params: Record<string, unknown>;
}

function setup(initial: FrameDoc[] = [frame('one'), frame('two')]) {
  let docs = initial;
  const gates = new Map<Step, Deferred>();
  const worlds: Array<{ frame: string; session: string | null; worldName: string }> = [];
  const installs: Array<{ frame: string; session: string | null }> = [];
  const calls: ScriptCall[] = [];
  const picks: Pick[] = [];
  /** Что сейчас за числом мира: `фрейм:загрузчик:число`. Тест может повторить число у нового документа. */
  const contexts = new Map<number, string>();
  let lastContext = 0;
  const contextOf = new Map<string, number>();
  /** Номер, который хранит скрипт меток в мире; мира нет в таблице — скрипта в нём нет. */
  const scripts = new Map<string, number>();
  /** Настоящий загрузчик фрейма, когда список от него отстал. */
  const real = new Map<string, string>();
  const nameOf = (context: unknown): string => contexts.get(context as number)?.split(':')[0] ?? '?';
  /** `MARK_CALL_FN`: скрипт мира хранит названный номер. */
  const here = (params: Record<string, unknown>): boolean => {
    const number = (params.arguments as Array<{ value?: unknown }>)[2]?.value;
    return scripts.get(contexts.get(params.executionContextId as number) ?? '') === number;
  };
  const answers: { sync: (call: ScriptCall) => unknown; hang: Set<string>; install: object } = { sync: () => null, hang: new Set(), install: {} };

  const passGate = async (step: Step): Promise<void> => {
    const gate = gates.get(step);
    if (gate === undefined) return;
    gates.delete(step);
    await gate.promise;
  };
  const frames = vi.fn(async () => {
    const list = docs;
    await passGate('frames');
    return list;
  });
  const send = vi.fn(async (_id: number, method: string, params: Record<string, unknown> = {}, session: string | null = null): Promise<unknown> => {
    if (method === 'Page.createIsolatedWorld') {
      const frameId = String(params.frameId);
      const loader = real.get(frameId) ?? docs.find((item) => item.frameId === frameId)?.loaderId ?? '';
      worlds.push({ frame: frameId, session, worldName: String(params.worldName) });
      let context = contextOf.get(`${frameId}:${loader}`);
      if (context === undefined) {
        context = lastContext += 1;
        contextOf.set(`${frameId}:${loader}`, context);
      }
      contexts.set(context, `${frameId}:${loader}:${context}`);
      await passGate('world');
      return { executionContextId: context };
    }
    if (method !== 'Runtime.callFunctionOn') return {};
    const name = nameOf(params.executionContextId);
    if (params.functionDeclaration === MARK_INSTALL_FN) {
      installs.push({ frame: name, session });
      const world = contexts.get(params.executionContextId as number) ?? '';
      await passGate('install');
      // Ответ, заданный тестом, заменяет поведение скрипта.
      if (Object.keys(answers.install).length > 0) return answers.install;
      const proposed = (params.arguments as Array<{ value?: number }>)[0]?.value ?? 0;
      if (!scripts.has(world)) scripts.set(world, proposed);
      return { result: { value: scripts.get(world) } };
    }
    expect(params.functionDeclaration).toBe(MARK_CALL_FN);
    const [op, arg] = params.arguments as Array<{ value?: unknown }>;
    const call: ScriptCall = { frame: name, op: String(op?.value), arg: arg?.value, session };
    calls.push(call);
    if (answers.hang.has(name)) return new Promise<never>(() => undefined);
    if (!here(params)) return { result: { value: { kind: 'gone' } } };
    return { result: { value: call.op === 'sync' ? answers.sync(call) : null } };
  });
  /** Слушатели `onFrames`: есть, пока режим включён. */
  const listeners = new Set<() => void>();
  const onFrames = vi.fn((_id: number, listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  });
  const sendAwait = vi.fn((_id: number, params: Record<string, unknown>, session: string | null = null) => {
    const [op, arg] = params.arguments as Array<{ value?: unknown }>;
    const entry: Pick = { ...deferred(), params, frame: nameOf(params.executionContextId), op: String(op?.value), arg: arg?.value, session };
    picks.push(entry);
    return here(params) ? entry.promise : Promise.resolve({ result: { value: { kind: 'gone' } } });
  });

  /** Скрипты главного кадра: `pick()` ждёт теста, служебные отвечают сразу. */
  const main: Deferred[] = [];
  const codes: string[] = [];
  let mainSync: unknown = null;
  const host = new EventEmitter();
  const guest = Object.assign(new EventEmitter(), {
    id: 7,
    hostWebContents: host,
    isDestroyed: vi.fn().mockReturnValue(false),
    isCrashed: vi.fn().mockReturnValue(false),
    executeJavaScriptInIsolatedWorld: vi.fn((world: number, sources: Array<{ code: string }>) => {
      expect(world).toBe(PICK_WORLD_ID);
      const code = sources[0]?.code ?? '';
      codes.push(code);
      if (code !== 'GUEST_SCRIPT') return Promise.resolve(code.includes('.sync(') ? mainSync : undefined);
      const entry = deferred();
      main.push(entry);
      return entry.promise;
    }),
  });
  const annotate = createAnnotate({
    fromId: (id) => (id === 7 ? (guest as unknown as WebContents) : null),
    saveImage: async () => null,
    guestScript: 'GUEST_SCRIPT',
    inspector: { send, sendAwait, frames, onFrames } as never,
  });

  const flush = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);
  /** Начать ожидание метки; исход виден без `await`. */
  const start = async (): Promise<{ settled: boolean; value: unknown }> => {
    const state: { settled: boolean; value: unknown } = { settled: false, value: undefined };
    void annotate.start(7).then((value) => Object.assign(state, { settled: true, value }));
    await flush();
    return state;
  };
  return {
    annotate,
    guest,
    host,
    frames,
    main,
    codes,
    worlds,
    installs,
    calls,
    picks,
    answers,
    flush,
    start,
    listeners,
    /** Сигнал «фреймы изменились»; проход идёт через `PASS_MS` (`pass`). */
    signal: (): void => {
      for (const listener of listeners) listener();
    },
    pass: (): Promise<unknown> => vi.advanceTimersByTimeAsync(PASS_MS),
    send,
    setDocs: (next: FrameDoc[]) => {
      docs = next;
    },
    /** Число мира нового документа — как у прежнего (у нового процесса счёт начинается заново). */
    reuseContext: (frameId: string, loaderId: string, context: number): void => {
      contextOf.set(`${frameId}:${loaderId}`, context);
    },
    /** Настоящий загрузчик фрейма расходится со списком. С `context` прежнее число уже принадлежит новому миру. */
    navigate: (frameId: string, loaderId: string, context?: number): void => {
      real.set(frameId, loaderId);
      if (context === undefined) return;
      contextOf.set(`${frameId}:${loaderId}`, context);
      contexts.set(context, `${frameId}:${loaderId}:${context}`);
    },
    setMainSync: (value: unknown) => {
      mainSync = value;
    },
    gate: (step: Step): Deferred => {
      const entry = deferred();
      gates.set(step, entry);
      return entry;
    },
    /** Ответить на ожидание документа так, как отвечает `Runtime.callFunctionOn`. */
    answer: async (entry: Pick | undefined, value: unknown): Promise<void> => {
      entry?.resolve({ result: { value } });
      await flush();
    },
    pickOf: (name: string): Pick | undefined => picks.filter((entry) => entry.frame === name).at(-1),
    ops: (name: string, op?: string): ScriptCall[] => calls.filter((call) => call.frame === name && (op === undefined || call.op === op)),
    mainHolds: (): number => codes.filter((code) => code === 'globalThis.__parleyAnnotate?.hold()').length,
  };
}

const startNavigation = (t: ReturnType<typeof setup>): void => void t.guest.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
/** Переход главного кадра до коммита нового документа. */
const commit = (t: ReturnType<typeof setup>): void => {
  startNavigation(t);
  t.guest.emit('did-navigate');
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('взвод документов фреймов (спека фреймов 3.4)', () => {
  it('start: в каждый документ — мир parley-mark в своём сеансе, установка и pick со сроком; главный кадр — прежний вызов без срока', async () => {
    const t = setup();
    await t.start();
    expect(t.worlds).toEqual([
      { frame: 'one', session: 's-one', worldName: 'parley-mark' },
      { frame: 'two', session: 's-two', worldName: 'parley-mark' },
    ]);
    expect(t.installs).toEqual([
      { frame: 'one', session: 's-one' },
      { frame: 'two', session: 's-two' },
    ]);
    expect(t.picks.map((entry) => [entry.frame, entry.op, entry.arg, entry.session])).toEqual([
      ['one', 'pick', NOW + PICK_LIMITS.leaseMs, 's-one'],
      ['two', 'pick', NOW + PICK_LIMITS.leaseMs, 's-two'],
    ]);
    expect(t.picks[0]?.params).toMatchObject({ functionDeclaration: MARK_CALL_FN, awaitPromise: true, returnByValue: true });
    expect(t.codes).toEqual(['GUEST_SCRIPT']);
  });

  it('frames отдаёт []: в госте только прежние вызовы главного кадра', async () => {
    const t = setup([]);
    const state = await t.start();
    t.main[0]?.resolve(rawMark());
    await t.flush();
    await t.annotate.cancel(7);
    expect(state.value).toMatchObject({ kind: 'element', key: 'a1' });
    expect(t.codes).toEqual(['GUEST_SCRIPT', 'globalThis.__parleyAnnotate?.cancel()']);
    expect(t.picks).toEqual([]);
    expect(t.calls).toEqual([]);
  });

  it('установка упала исключением (скрипт не встал): pick не шлётся — его null выглядел бы как Esc; start ждёт остальных', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const t = setup([frame('one')]);
    t.answers.install = { exceptionDetails: { text: 'Uncaught' } };
    const state = await t.start();
    expect(t.picks).toEqual([]);
    expect(state.settled).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    await t.annotate.sync(7, []);
    expect(t.calls).toEqual([]);
    // Записи нет: следующий проход ставит заново.
    t.answers.install = {};
    await t.start();
    expect(t.installs).toHaveLength(2);
    expect(t.pickOf('one')).toBeDefined();
  });
});

describe('одна метка из многих документов', () => {
  it('метка из фрейма: ключ f<номер>a1 без точки и прокрутки; главному кадру и второму документу — hold, победителю — нет', async () => {
    const t = setup();
    const state = await t.start();
    await t.answer(t.pickOf('one'), rawMark({ frame: 'http://evil/' }));
    expect(state.value).toEqual({
      kind: 'element',
      key: 'f1a1',
      selector: 'button#go',
      text: 'Go',
      html: '<button id="go">Go</button>',
      styles: {},
      anchor: { fx: 0.5, fy: 0.5 },
      viewport: VIEWPORT,
    });
    expect(t.mainHolds()).toBe(1);
    expect(t.ops('two')).toEqual([{ frame: 'two', op: 'hold', arg: NOW + PICK_LIMITS.leaseMs, session: 's-two' }]);
    expect(t.ops('one')).toEqual([]);
    // `null` главного кадра от этого hold метку не отменяет.
    t.main[0]?.resolve(null);
    await t.flush();
    expect(state.value).toMatchObject({ key: 'f1a1' });
  });

  it('рамка и правка из фрейма: у рамки ключ с номером документа, правка — как есть', async () => {
    const t = setup();
    const region = await t.start();
    await t.answer(t.pickOf('two'), { kind: 'region', key: 'a4', rect: { x: 1, y: 2, width: 3, height: 4 }, elements: [], anchor: { fx: 0, fy: 0 }, viewport: VIEWPORT });
    expect(region.value).toMatchObject({ kind: 'region', key: 'f2a4', rect: { x: 1, y: 2, width: 3, height: 4 } });
    const edit = await t.start();
    await t.answer(t.pickOf('one'), { kind: 'edit', n: 1 });
    expect(edit.value).toEqual({ kind: 'edit', n: 1 });
  });

  it('метка из главного кадра: документам фреймов — hold, главному — нет', async () => {
    const t = setup();
    const state = await t.start();
    t.main[0]?.resolve(rawMark());
    await t.flush();
    expect(state.value).toMatchObject({ kind: 'element', key: 'a1' });
    expect(t.ops('one', 'hold')).toHaveLength(1);
    expect(t.ops('two', 'hold')).toHaveLength(1);
    expect(t.mainHolds()).toBe(0);
  });

  it('поздняя метка второго документа: наружу не уходит, её документ стоит на hold', async () => {
    const t = setup();
    const state = await t.start();
    const [first, second] = [t.pickOf('one'), t.pickOf('two')];
    first?.resolve({ result: { value: rawMark() } });
    second?.resolve({ result: { value: rawMark({ key: 'a9' }) } });
    await t.flush();
    expect(state.value).toMatchObject({ key: 'f1a1' });
    expect(t.ops('two').map((call) => call.op)).toEqual(['hold']);
  });

  it('метка пришла, когда main уже не ждёт (Esc главного кадра): отброшена, её документу — hold', async () => {
    const t = setup();
    const state = await t.start();
    t.main[0]?.resolve(null);
    await t.flush();
    expect(state).toEqual({ settled: true, value: null });
    await t.answer(t.pickOf('one'), rawMark());
    expect(t.ops('one').map((call) => call.op)).toEqual(['hold']);
    expect(t.ops('two')).toEqual([]);
  });

  it('null на текущее ожидание документа (Esc во фрейме) — start отвечает null', async () => {
    const t = setup();
    const state = await t.start();
    await t.answer(t.pickOf('two'), null);
    expect(state).toEqual({ settled: true, value: null });
  });

  it('null на ожидание, заменённое новым start, ничего не меняет', async () => {
    const t = setup();
    const first = await t.start();
    const replaced = t.pickOf('one');
    const second = await t.start();
    expect(first).toEqual({ settled: true, value: null });
    await t.answer(replaced, null);
    expect(second.settled).toBe(false);
  });

  it('{ kind: expired } и отклонённое ожидание — не метка и не Esc: start ждёт дальше', async () => {
    const t = setup();
    const state = await t.start();
    await t.answer(t.pickOf('one'), { kind: 'expired' });
    t.pickOf('two')?.reject(new Error('Execution context was destroyed.'));
    await t.flush();
    expect(state.settled).toBe(false);
    expect(t.calls).toEqual([]);
    expect(t.mainHolds()).toBe(0);
  });

  it('негодная форма ответа фрейма — null, как у главного кадра', async () => {
    const t = setup();
    const state = await t.start();
    await t.answer(t.pickOf('one'), rawMark({ key: 'f1a1' }));
    expect(state).toEqual({ settled: true, value: null });
  });

  it('метка принята, пока документ ещё готовился: он получает hold, а не pick', async () => {
    const t = setup([frame('one')]);
    const install = t.gate('install');
    await t.start();
    t.main[0]?.resolve(rawMark());
    await t.flush();
    install.resolve(undefined);
    await t.flush();
    expect(t.picks).toEqual([]);
    expect(t.ops('one').map((call) => call.op)).toEqual(['hold']);
  });

  it('пока установка не удалась, взводящих команд нет: ни от тиков, ни от метки; отказ по сроку и cancel — ни одного hold', async () => {
    const t = setup([frame('one')]);
    const step = PICK_LIMITS.leaseMs / 3;
    const install = t.gate('install');
    await t.start();
    await vi.advanceTimersByTimeAsync(step);
    t.main[0]?.resolve(rawMark());
    await t.flush();
    await vi.advanceTimersByTimeAsync(step);
    expect(t.calls).toEqual([]);
    install.reject(new Error('CDP command timed out'));
    await t.flush();
    await t.annotate.cancel(7);
    expect(t.calls).toEqual([]);
    expect(t.picks).toEqual([]);
  });
});

describe('круги ожидания: каждый start начинает новый', () => {
  /** Первый start взвёл документы; второй идёт, а список его фреймов задержан. */
  async function replaced() {
    const t = setup();
    await t.start();
    const old = t.pickOf('one');
    const frames = t.gate('frames');
    const state = await t.start();
    return { t, old, frames, state };
  }

  it('null прежнего ожидания до pick нового круга: новый получатель не вызван, новая метка потом принимается', async () => {
    const { t, old, frames, state } = await replaced();
    await t.answer(old, null);
    expect(state.settled).toBe(false);
    frames.resolve(undefined);
    await t.flush();
    await t.answer(t.pickOf('one'), rawMark());
    expect(state.value).toMatchObject({ key: 'f1a1' });
  });

  it('метка прежнего ожидания до pick нового круга: наружу не идёт, документу — hold, его pick приходит своим ходом', async () => {
    const { t, old, frames, state } = await replaced();
    await t.answer(old, rawMark());
    expect(state.settled).toBe(false);
    expect(t.ops('one').map((call) => call.op)).toEqual(['hold']);
    expect(t.ops('two')).toEqual([]);
    expect(t.mainHolds()).toBe(0);
    frames.resolve(undefined);
    await t.flush();
    await t.answer(t.pickOf('one'), rawMark({ key: 'a2' }));
    expect(state.value).toMatchObject({ key: 'f1a2' });
  });

  it('старая и текущая метки документа приходят подряд после pick нового круга: получатель берёт текущую, лишних pick и hold нет', async () => {
    const t = setup([frame('one')]);
    await t.start();
    const old = t.pickOf('one');
    const state = await t.start();
    old?.resolve({ result: { value: rawMark() } });
    t.pickOf('one')?.resolve({ result: { value: rawMark({ key: 'a2' }) } });
    await t.flush();
    expect(state.value).toMatchObject({ key: 'f1a2' });
    expect(t.picks).toHaveLength(2);
    expect(t.ops('one')).toEqual([]);
  });

  it('запоздавший проход прежнего круга победителю нового ничего не шлёт; подтверждение победителю — renew', async () => {
    const t = setup();
    const frames = t.gate('frames');
    await t.start();
    t.main[0]?.resolve(rawMark());
    await t.flush();
    const state = await t.start();
    await t.answer(t.pickOf('one'), rawMark());
    expect(state.value).toMatchObject({ key: 'f1a1' });
    t.calls.length = 0;
    frames.resolve(undefined);
    await t.flush();
    expect(t.ops('one')).toEqual([]);
    await vi.advanceTimersByTimeAsync(PICK_LIMITS.leaseMs / 3);
    expect(t.ops('one').map((call) => call.op)).toEqual(['renew']);
    expect(t.ops('two').map((call) => call.op)).toEqual(['hold']);
  });
});

describe('документ и его мир (спека фреймов 3.5)', () => {
  it('список устарел (прежний loaderId и число мира у нового документа): новый номер, его первая метка — f<новый>a1, null не приходит', async () => {
    const t = setup([frame('one')]);
    await t.start();
    await t.answer(t.pickOf('one'), rawMark());
    t.navigate('one', 'l-new', 1);
    const state = await t.start();
    // `pick` по прежнему адресу ответил `gone`: получателю не идёт, проход привязывает фрейм.
    expect(state.settled).toBe(false);
    await t.pass();
    expect(t.picks.map((entry) => entry.params.executionContextId)).toEqual([1, 1, 1]);
    await t.answer(t.pickOf('one'), rawMark());
    expect(state.value).toMatchObject({ key: 'f2a1' });
    t.answers.sync = () => [{ n: 1, rect: { x: 0, y: 0, width: 1, height: 1 } }];
    expect(await t.annotate.sync(7, [{ n: 1, key: 'f1a1' }])).toEqual([{ n: 1, rect: null }]);
  });

  it('список назвал другой loaderId, а скрипт ответил номером взведённой записи: второго pick нет, метка прежнего ожидания принята', async () => {
    const t = setup([frame('one')]);
    const state = await t.start();
    t.navigate('one', 'l-one');
    t.setDocs([frame('one', { loaderId: 'l-other' })]);
    t.signal();
    await t.pass();
    expect(t.installs).toHaveLength(2);
    expect(t.picks).toHaveLength(1);
    await t.answer(t.pickOf('one'), rawMark());
    expect(state.value).toMatchObject({ key: 'f1a1' });
  });

  it.each([1, 0, 1.5, 99, 'f1'])('установка ответила %s (номер чужого фрейма или не номер): привязки нет, прежнее не тронуто', async (value) => {
    const t = setup([frame('one')]);
    const state = await t.start();
    t.setDocs([frame('one'), frame('two')]);
    t.answers.install = { result: { value } };
    t.signal();
    await t.pass();
    expect(t.installs).toHaveLength(2);
    expect(t.picks.map((entry) => entry.frame)).toEqual(['one']);
    expect(t.calls).toEqual([]);
    await t.annotate.sync(7, []);
    expect(t.calls.map((call) => call.frame)).toEqual(['one']);
    await t.answer(t.pickOf('one'), rawMark());
    expect(state.value).toMatchObject({ key: 'f1a1' });
  });

  it('второй start: знакомый документ мир и установку не повторяет, номер прежний; другой loaderId — новый номер при том же executionContextId', async () => {
    const t = setup([frame('one')]);
    await t.start();
    await t.answer(t.pickOf('one'), rawMark());
    const second = await t.start();
    expect(t.worlds).toHaveLength(1);
    expect(t.installs).toHaveLength(1);
    await t.answer(t.pickOf('one'), rawMark({ key: 'a2' }));
    expect(second.value).toMatchObject({ key: 'f1a2' });

    t.setDocs([frame('one', { loaderId: 'l-new' })]);
    t.reuseContext('one', 'l-new', 1);
    const third = await t.start();
    expect(t.picks.map((entry) => entry.params.executionContextId)).toEqual([1, 1, 1]);
    expect(t.worlds).toHaveLength(2);
    expect(t.installs).toHaveLength(2);
    await t.answer(t.pickOf('one'), rawMark());
    expect(third.value).toMatchObject({ key: 'f2a1' });
    // Прежний документ забыт: его ключи пропали, в него ничего не уходит.
    t.answers.sync = () => [{ n: 2, rect: { x: 0, y: 0, width: 1, height: 1 } }];
    t.calls.length = 0;
    expect(await t.annotate.sync(7, [{ n: 1, key: 'f1a1' }, { n: 2, key: 'f2a1' }])).toEqual([
      { n: 1, rect: null },
      { n: 2, rect: { x: 0, y: 0, width: 1, height: 1 } },
    ]);
    expect(t.calls).toHaveLength(1);
  });
  it('второй start, пока документ ещё готовится первым: запись одна, установка одна', async () => {
    const t = setup([frame('one')]);
    const world = t.gate('world');
    await t.start();
    t.main[0]?.resolve(rawMark());
    await t.flush();
    await t.start();
    world.resolve(undefined);
    await t.flush();
    expect(t.installs).toHaveLength(1);
    t.calls.length = 0;
    await t.annotate.sync(7, []);
    expect(t.ops('one', 'sync')).toHaveLength(1);
  });
});

describe('выключение посреди установки (номер включения)', () => {
  const interrupts = [
    ['cancel', (t: ReturnType<typeof setup>) => void t.annotate.cancel(7)],
    ['новый документ главного кадра', (t: ReturnType<typeof setup>) => commit(t)],
  ] as const;

  for (const [name, interrupt] of interrupts) {
    it.each(['frames', 'world', 'install'] as const)(`${name}, пока ждут %s: документу не уходят ни pick, ни hold`, async (step) => {
      const t = setup([frame('one')]);
      const gate = t.gate(step);
      await t.start();
      interrupt(t);
      await t.flush();
      gate.resolve(undefined);
      await t.flush();
      expect(t.picks).toEqual([]);
      expect(t.ops('one', 'hold')).toEqual([]);
      if (step !== 'install') expect(t.installs).toEqual([]);
      if (step === 'frames') expect(t.worlds).toEqual([]);
      // Проснувшись после мира, проход не берёт и второй список.
      if (step === 'world') expect(t.frames).toHaveBeenCalledTimes(1);
    });
  }

  it.each(['frames', 'world', 'install'] as const)('режим включён заново, пока ждут %s: продолжение прежнего включения новое не трогает', async (step) => {
    const t = setup([frame('one')]);
    const gate = t.gate(step);
    await t.start();
    await t.annotate.cancel(7);
    const state = await t.start();
    gate.resolve(undefined);
    await t.flush();
    expect(t.picks).toHaveLength(1);
    // Запись появляется после ответа установки: новое включение не ждёт прежнее и ставит скрипт само.
    expect(t.installs).toHaveLength(step === 'install' ? 2 : 1);
    // Прежнее включение после пробуждения ничего в документ не шлёт.
    if (step === 'frames') expect(t.worlds).toHaveLength(1);
    expect(t.ops('one', 'hold')).toEqual([]);
    await t.answer(t.picks[0], rawMark());
    expect(state.value).toMatchObject({ kind: 'element' });
  });

  it('ответ установки пришёл в прежнем круге: записи нет', async () => {
    const t = setup([frame('one')]);
    const install = t.gate('install');
    await t.start();
    await t.annotate.cancel(7);
    install.resolve(undefined);
    await t.flush();
    await t.annotate.sync(7, []);
    expect(t.calls).toEqual([]);
    expect(t.picks).toEqual([]);
  });

  it('ответ ожидания после cancel (скрипт отвечает null) ничего не меняет и подтверждений нет', async () => {
    const t = setup([frame('one')]);
    await t.start();
    const waiting = t.pickOf('one');
    await t.annotate.cancel(7);
    await t.answer(waiting, rawMark());
    expect(t.ops('one').map((call) => call.op)).toEqual(['cancel']);
  });
});

describe('подтверждение срока', () => {
  it('раз в leaseMs / 3: ждущему и держащему принятую метку — renew, остальным — hold; время каждый раз новое; после cancel — ничего', async () => {
    const t = setup();
    const step = PICK_LIMITS.leaseMs / 3;
    await t.start();
    await vi.advanceTimersByTimeAsync(step);
    expect(t.ops('one')).toEqual([{ frame: 'one', op: 'renew', arg: NOW + step + PICK_LIMITS.leaseMs, session: 's-one' }]);
    expect(t.ops('two')).toEqual([{ frame: 'two', op: 'renew', arg: NOW + step + PICK_LIMITS.leaseMs, session: 's-two' }]);

    await t.answer(t.pickOf('one'), rawMark());
    t.calls.length = 0;
    await vi.advanceTimersByTimeAsync(step);
    await vi.advanceTimersByTimeAsync(step);
    expect(t.ops('one').map((call) => [call.op, call.arg])).toEqual([
      ['renew', NOW + 2 * step + PICK_LIMITS.leaseMs],
      ['renew', NOW + 3 * step + PICK_LIMITS.leaseMs],
    ]);
    expect(t.ops('two').map((call) => [call.op, call.arg])).toEqual([
      ['hold', NOW + 2 * step + PICK_LIMITS.leaseMs],
      ['hold', NOW + 3 * step + PICK_LIMITS.leaseMs],
    ]);

    await t.annotate.cancel(7);
    t.calls.length = 0;
    await vi.advanceTimersByTimeAsync(3 * step);
    expect(t.calls).toEqual([]);
  });

  it('начатый и не закоммиченный переход при открытом редакторе (скачивание): подтверждения идут дальше', async () => {
    const t = setup();
    await t.start();
    await t.answer(t.pickOf('one'), rawMark());
    startNavigation(t);
    t.calls.length = 0;
    await vi.advanceTimersByTimeAsync(PICK_LIMITS.leaseMs / 3);
    expect(t.ops('one').map((call) => call.op)).toEqual(['renew']);
    expect(t.ops('two').map((call) => call.op)).toEqual(['hold']);
  });

  it('начало перехода завершает ожидающий start null, режим фреймов выключает cancel окна', async () => {
    const t = setup();
    const state = await t.start();
    startNavigation(t);
    await t.flush();
    expect(state).toEqual({ settled: true, value: null });
    expect(vi.getTimerCount()).toBe(1);
    await t.annotate.cancel(7);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('новый документ главного кадра (коммит) останавливает подтверждения', async () => {
    const t = setup();
    await t.start();
    commit(t);
    await vi.advanceTimersByTimeAsync(PICK_LIMITS.leaseMs);
    expect(t.calls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('cancel, мышь и забытые записи', () => {
  it('cancel уходит во все записанные документы; зависший держит не дольше scriptMs', async () => {
    const t = setup();
    await t.start();
    t.answers.hang.add('one');
    let done = false;
    void t.annotate.cancel(7).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(PICK_LIMITS.scriptMs - 1);
    expect(t.ops('one', 'cancel')).toHaveLength(1);
    expect(t.ops('two', 'cancel')).toHaveLength(1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });

  it('мышь ушла со страницы: unhover и в документы фреймов', async () => {
    const t = setup();
    await t.start();
    t.host.emit('input-event', {}, { type: 'mouseMove' });
    await t.flush();
    expect(t.ops('one', 'unhover')).toHaveLength(1);
    expect(t.ops('two', 'unhover')).toHaveLength(1);
  });

  it('новый документ главного кадра (коммит): записи фреймов забыты; начатый и не закоммиченный переход их не трогает', async () => {
    const t = setup();
    await t.start();
    await t.answer(t.pickOf('one'), rawMark());
    startNavigation(t);
    t.calls.length = 0;
    await t.annotate.sync(7, [{ n: 1, key: 'f1a1' }]);
    expect(t.ops('one', 'sync')).toHaveLength(1);
    t.guest.emit('did-navigate');
    t.calls.length = 0;
    expect(await t.annotate.sync(7, [{ n: 1, key: 'f1a1' }])).toEqual([{ n: 1, rect: null }]);
    expect(t.calls).toEqual([]);
  });

  it('гость уничтожен: записи забыты, таймера нет', async () => {
    const t = setup();
    await t.start();
    t.guest.emit('destroyed');
    await t.flush();
    t.calls.length = 0;
    await t.annotate.sync(7, [{ n: 1, key: 'f1a1' }]);
    await vi.advanceTimersByTimeAsync(PICK_LIMITS.leaseMs);
    expect(t.calls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('перерисовка (спека фреймов 3.5, 3.8)', () => {
  const pins = [
    { n: 1, key: 'a1' },
    { n: 2, key: 'f1a2' },
    { n: 3, key: 'f2a1' },
    { n: 4, key: 'f9a1' },
  ];
  const rect = (x: number) => ({ x, y: 0.2, width: 0.3, height: 0.1 });

  it('каждому — свои метки без приставки; записи нет — rect null; ответ по номерам, и при выключенном режиме', async () => {
    const t = setup();
    await t.start();
    t.setMainSync([{ n: 1, rect: rect(0.1) }]);
    t.answers.sync = (call) => (call.frame === 'one' ? [{ n: 2, rect: rect(0.2) }] : [{ n: 3, rect: rect(0.3) }]);
    const expected = [
      { n: 1, rect: rect(0.1) },
      { n: 2, rect: rect(0.2) },
      { n: 3, rect: rect(0.3) },
      { n: 4, rect: null },
    ];
    for (const mode of ['on', 'off']) {
      if (mode === 'off') await t.annotate.cancel(7);
      t.calls.length = 0;
      expect(await t.annotate.sync(7, pins), mode).toEqual(expected);
      expect(t.codes.at(-1)).toBe('globalThis.__parleyAnnotate?.sync([{"n":1,"key":"a1"}]) ?? null');
      expect(t.ops('one', 'sync').map((call) => call.arg)).toEqual([[{ n: 2, key: 'a2' }]]);
      expect(t.ops('two', 'sync').map((call) => call.arg)).toEqual([[{ n: 3, key: 'a1' }]]);
    }
  });

  it('метки только главного кадра: каждый документ фрейма получает пустой список', async () => {
    const t = setup();
    await t.start();
    await t.annotate.sync(7, [{ n: 1, key: 'a1' }]);
    expect(t.ops('one', 'sync').map((call) => call.arg)).toEqual([[]]);
    expect(t.ops('two', 'sync').map((call) => call.arg)).toEqual([[]]);
  });

  it('зависший документ фрейма: его метки пропали через scriptMs, остальные на месте', async () => {
    const t = setup();
    await t.start();
    t.answers.hang.add('one');
    t.answers.sync = () => [{ n: 3, rect: rect(0.3) }];
    const answer = t.annotate.sync(7, pins.slice(1, 3));
    await vi.advanceTimersByTimeAsync(PICK_LIMITS.scriptMs);
    expect(await answer).toEqual([
      { n: 2, rect: null },
      { n: 3, rect: rect(0.3) },
    ]);
  });
});

describe('смена документов фреймов (спека фреймов 3.9)', () => {
  const ops = (t: ReturnType<typeof setup>, name: string): string[] => t.ops(name).map((call) => call.op);

  it('main ждёт метку: после сигнала новый документ получает мир, скрипт и pick; знакомые — ничего', async () => {
    const t = setup([frame('one')]);
    await t.start();
    t.setDocs([frame('one'), frame('two')]);
    t.signal();
    await t.pass();
    expect(t.worlds.map((world) => world.frame)).toEqual(['one', 'two']);
    expect(t.installs.map((install) => install.frame)).toEqual(['one', 'two']);
    expect(t.picks.map((entry) => entry.frame)).toEqual(['one', 'two']);
    expect(t.calls).toEqual([]);
  });

  it('метка принята: новый документ получает мир, скрипт и hold; знакомые — ничего', async () => {
    const t = setup([frame('one')]);
    await t.start();
    await t.answer(t.pickOf('one'), rawMark());
    t.setDocs([frame('one'), frame('two')]);
    t.signal();
    await t.pass();
    expect(t.installs.map((install) => install.frame)).toEqual(['one', 'two']);
    expect(t.picks.map((entry) => entry.frame)).toEqual(['one']);
    expect(ops(t, 'one')).toEqual([]);
    expect(ops(t, 'two')).toEqual(['hold']);
  });

  it('три сигнала подряд — один проход', async () => {
    const t = setup();
    await t.start();
    t.frames.mockClear();
    t.signal();
    t.signal();
    t.signal();
    await t.pass();
    expect(t.frames).toHaveBeenCalledTimes(1);
    expect(t.picks).toHaveLength(2);
  });

  it('команда ожидания отклонена: проход; документ с новым loaderId получает новую запись и pick', async () => {
    const t = setup([frame('one')]);
    const state = await t.start();
    t.setDocs([frame('one', { loaderId: 'l-new' })]);
    t.pickOf('one')?.reject(new Error('Execution context was destroyed.'));
    await t.flush();
    await t.pass();
    expect(t.installs).toHaveLength(2);
    expect(t.picks).toHaveLength(2);
    await t.answer(t.pickOf('one'), rawMark());
    expect(state.value).toMatchObject({ key: 'f2a1' });
  });

  it('{ kind: expired } при включённом режиме: тот же документ получает pick с новым сроком, номер прежний', async () => {
    const t = setup([frame('one')]);
    const state = await t.start();
    await vi.advanceTimersByTimeAsync(1000);
    await t.answer(t.pickOf('one'), { kind: 'expired' });
    await t.pass();
    expect(t.picks.map((entry) => [entry.op, entry.arg])).toEqual([
      ['pick', NOW + PICK_LIMITS.leaseMs],
      ['pick', NOW + 1000 + PASS_MS + PICK_LIMITS.leaseMs],
    ]);
    expect(t.worlds).toHaveLength(1);
    expect(t.installs).toHaveLength(1);
    expect(state.settled).toBe(false);
    await t.answer(t.pickOf('one'), rawMark());
    expect(state.value).toMatchObject({ key: 'f1a1' });
  });

  const drawn = [{ n: 1, rect: { x: 0, y: 0, width: 1, height: 1 } }];
  /** Следующий вызов в документ отклонён: запись помечена, проход назначен. */
  const rejectCall = async (t: ReturnType<typeof setup>): Promise<void> => {
    t.send.mockRejectedValueOnce(new Error('Cannot find context with specified id'));
    await t.annotate.sync(7, []);
  };

  it('взведённый документ пропал из списка без отказа: запись, номер и ожидание целы, нового pick нет', async () => {
    const t = setup([frame('one')]);
    const state = await t.start();
    t.setDocs([]);
    t.signal();
    await t.pass();
    t.setDocs([frame('one')]);
    t.signal();
    await t.pass();
    expect(t.picks).toHaveLength(1);
    expect(t.installs).toHaveLength(1);
    await t.answer(t.pickOf('one'), rawMark());
    expect(state.value).toMatchObject({ key: 'f1a1' });
  });

  it('вызов отклонён и фрейма в списке нет: запись забыта, её ключи при sync — rect null', async () => {
    const t = setup();
    await t.start();
    await t.answer(t.pickOf('one'), rawMark());
    t.setDocs([frame('two')]);
    await rejectCall(t);
    await t.pass();
    t.calls.length = 0;
    expect(await t.annotate.sync(7, [{ n: 1, key: 'f1a1' }])).toEqual([{ n: 1, rect: null }]);
    expect(t.calls.map((call) => call.frame)).toEqual(['two']);
  });

  it('забытый фрейм вернулся с тем же экземпляром скрипта: номер прежний, sync по прежнему ключу доходит, победителю — только renew', async () => {
    const t = setup([frame('one')]);
    await t.start();
    await t.answer(t.pickOf('one'), rawMark());
    t.setDocs([]);
    await rejectCall(t);
    await t.pass();
    expect(await t.annotate.sync(7, [{ n: 1, key: 'f1a1' }])).toEqual([{ n: 1, rect: null }]);
    t.setDocs([frame('one')]);
    t.signal();
    await t.pass();
    t.answers.sync = () => drawn;
    expect(await t.annotate.sync(7, [{ n: 1, key: 'f1a1' }])).toEqual(drawn);
    // Запись победителя заведена заново: подтверждение идёт по номеру, а не по тому, уходил ли ей `pick`.
    t.calls.length = 0;
    await vi.advanceTimersByTimeAsync(PICK_LIMITS.leaseMs / 3);
    expect(ops(t, 'one')).toEqual(['renew']);
    expect(t.picks).toHaveLength(1);
  });

  it('четыре sync отклонены разом: это один отказ — запись победителя на месте, проход один, ему ни hold, ни pick', async () => {
    const t = setup([frame('one')]);
    await t.start();
    await t.answer(t.pickOf('one'), rawMark());
    for (let i = 0; i < 4; i += 1) t.send.mockRejectedValueOnce(new Error('Cannot find context with specified id'));
    await Promise.all([1, 2, 3, 4].map(() => t.annotate.sync(7, [])));
    t.frames.mockClear();
    t.calls.length = 0;
    await t.pass();
    expect(t.frames).toHaveBeenCalledTimes(1);
    expect(t.installs).toHaveLength(2);
    expect(t.picks).toHaveLength(1);
    expect(t.calls).toEqual([]);
    t.answers.sync = () => drawn;
    expect(await t.annotate.sync(7, [{ n: 1, key: 'f1a1' }])).toEqual(drawn);
  });

  it('четыре старых отказа sync вразбивку, между ними привязка с прежним номером: запись победителя на месте', async () => {
    const t = setup([frame('one')]);
    await t.start();
    await t.answer(t.pickOf('one'), rawMark());
    const late = [1, 2, 3, 4].map(() => {
      const answer = deferred();
      t.send.mockImplementationOnce(() => answer.promise);
      return { answer, sent: t.annotate.sync(7, []) };
    });
    for (const { answer, sent } of late) {
      answer.reject(new Error('Cannot find context with specified id'));
      await sent;
      await t.pass();
    }
    // Восстановление одно: остальные отказы — от вызовов, отправленных до него.
    expect(t.installs).toHaveLength(2);
    t.answers.sync = () => drawn;
    expect(await t.annotate.sync(7, [{ n: 1, key: 'f1a1' }])).toEqual(drawn);
  });

  it.each(['отказ', 'gone', 'успех'])('ответ на вызов, отправленный до последней привязки (%s), не трогает ни запись, ни счёт', async (how) => {
    const t = setup([frame('one')]);
    await t.start();
    const reject = async (): Promise<void> => {
      t.pickOf('one')?.reject(new Error('Inspected target navigated or closed'));
      await t.flush();
      await t.pass();
    };
    await reject();
    const late = deferred();
    t.send.mockImplementationOnce(() => late.promise);
    const sent = t.annotate.sync(7, []);
    // Привязка отвечает прежним номером и по тому же адресу: тот же мир, тот же экземпляр скрипта.
    t.navigate('one', 'l-one');
    t.setDocs([frame('one', { loaderId: 'l-other' })]);
    t.signal();
    await t.pass();
    t.frames.mockClear();
    if (how === 'отказ') late.reject(new Error('Cannot find context with specified id'));
    else late.resolve({ result: { value: how === 'gone' ? { kind: 'gone' } : null } });
    await sent;
    await t.pass();
    expect(t.frames).not.toHaveBeenCalled();
    // В счёте по-прежнему один отказ: ещё два восстановления (отклонённое ожидание до привязки взводит заново) и забыт.
    await reject();
    await reject();
    expect(t.picks).toHaveLength(4);
    t.frames.mockClear();
    await reject();
    expect(t.frames).not.toHaveBeenCalled();
    t.calls.length = 0;
    await t.annotate.sync(7, []);
    expect(t.calls).toEqual([]);
  });

  it('gone на служебный вызов: при включённом режиме — привязка, при выключенном запись забыта', async () => {
    const t = setup([frame('one')]);
    const state = await t.start();
    t.answers.sync = () => ({ kind: 'gone' });
    expect(await t.annotate.sync(7, [{ n: 1, key: 'f1a1' }])).toEqual([{ n: 1, rect: null }]);
    await t.pass();
    expect(t.installs).toHaveLength(2);
    expect(state.settled).toBe(false);
    await t.annotate.cancel(7);
    await t.annotate.sync(7, []);
    t.calls.length = 0;
    await t.annotate.sync(7, []);
    expect(t.calls).toEqual([]);
  });

  it('тот же loaderId, вызов в мир отклонён, новый мир дал другой executionContextId: новая запись с новым номером', async () => {
    const t = setup([frame('one')]);
    const state = await t.start();
    t.reuseContext('one', 'l-one', 9);
    t.pickOf('one')?.reject(new Error('Cannot find context with specified id'));
    await t.flush();
    await t.pass();
    expect(t.installs).toHaveLength(2);
    expect(t.picks.map((entry) => entry.params.executionContextId)).toEqual([1, 9]);
    await t.answer(t.pickOf('one'), rawMark());
    expect(state.value).toMatchObject({ key: 'f2a1' });
  });

  it('вызов отклонён, а скрипт ответил прежним номером: запись и номер прежние, новый pick', async () => {
    const t = setup([frame('one')]);
    const state = await t.start();
    t.pickOf('one')?.reject(new Error('Inspected target navigated or closed'));
    await t.flush();
    await t.pass();
    expect(t.worlds).toHaveLength(2);
    expect(t.installs).toHaveLength(2);
    expect(t.picks).toHaveLength(2);
    await t.answer(t.pickOf('one'), rawMark());
    expect(state.value).toMatchObject({ key: 'f1a1' });
  });

  it('привязка с прежним номером: null прежнего ожидания после нового pick не Esc', async () => {
    const t = setup([frame('one')]);
    const state = await t.start();
    const old = t.pickOf('one');
    await rejectCall(t);
    await t.pass();
    expect(t.picks).toHaveLength(2);
    await t.answer(old, null);
    expect(state.settled).toBe(false);
    await t.answer(t.pickOf('one'), rawMark());
    expect(state.value).toMatchObject({ key: 'f1a1' });
  });

  it('отказ у победителя: привязка с прежним номером не шлёт ему ни pick, ни hold, подтверждение — renew', async () => {
    const t = setup([frame('one')]);
    await t.start();
    await t.answer(t.pickOf('one'), rawMark());
    await rejectCall(t);
    t.calls.length = 0;
    await t.pass();
    expect(t.installs).toHaveLength(2);
    expect(t.picks).toHaveLength(1);
    expect(t.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(PICK_LIMITS.leaseMs / 3);
    expect(ops(t, 'one')).toEqual(['renew']);
  });

  it('метка во фрейме, ✎ выключен, фрейм сменил документ: первый start даёт ему мир, скрипт и pick, прежние ключи пропали', async () => {
    const t = setup([frame('one')]);
    await t.start();
    await t.answer(t.pickOf('one'), rawMark());
    await t.annotate.cancel(7);
    t.setDocs([frame('one', { loaderId: 'l-new' })]);
    await t.start();
    expect(t.worlds).toHaveLength(2);
    expect(t.installs).toHaveLength(2);
    expect(t.picks).toHaveLength(2);
    t.answers.sync = () => [{ n: 1, rect: { x: 0, y: 0, width: 1, height: 1 } }];
    expect(await t.annotate.sync(7, [{ n: 1, key: 'f1a1' }])).toEqual([{ n: 1, rect: null }]);
  });

  it('режим выключен: слушатель снят, сигнал ничего не делает, sync в записанный документ уходит', async () => {
    const t = setup([frame('one')]);
    await t.start();
    expect(t.listeners.size).toBe(1);
    await t.start();
    expect(t.listeners.size).toBe(1);
    await t.annotate.cancel(7);
    expect(t.listeners.size).toBe(0);
    t.frames.mockClear();
    t.signal();
    await t.pass();
    expect(t.frames).not.toHaveBeenCalled();
    t.calls.length = 0;
    await t.annotate.sync(7, []);
    expect(ops(t, 'one')).toEqual(['sync']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancel до назначенного прохода: проход не идёт', async () => {
    const t = setup([frame('one')]);
    await t.start();
    t.signal();
    await t.annotate.cancel(7);
    t.frames.mockClear();
    await t.pass();
    expect(t.frames).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('режим выключен: запись с отклонённым вызовом забыта', async () => {
    const t = setup([frame('one')]);
    await t.start();
    await t.annotate.cancel(7);
    t.send.mockRejectedValueOnce(new Error('Cannot find context with specified id'));
    expect(await t.annotate.sync(7, [{ n: 1, key: 'f1a1' }])).toEqual([{ n: 1, rect: null }]);
    t.calls.length = 0;
    await t.annotate.sync(7, []);
    expect(t.calls).toEqual([]);
  });

  it('отладчик отцепился при ожидании метки: записи забыты, подтверждений нет, start ждёт главный кадр', async () => {
    const t = setup();
    const state = await t.start();
    t.setDocs([]);
    t.signal();
    t.pickOf('one')?.reject(new Error('target closed while handling command'));
    t.pickOf('two')?.reject(new Error('target closed while handling command'));
    await t.flush();
    await t.pass();
    await vi.advanceTimersByTimeAsync(PICK_LIMITS.leaseMs);
    expect(t.calls).toEqual([]);
    expect(t.picks).toHaveLength(2);
    expect(state.settled).toBe(false);
    t.main[0]?.resolve(rawMark());
    await t.flush();
    expect(state.value).toMatchObject({ kind: 'element', key: 'a1' });
    expect(t.calls).toEqual([]);
  });

  it('проход, пока привязка ждёт установку: установка и pick по одному разу', async () => {
    const t = setup([frame('one')]);
    const install = t.gate('install');
    await t.start();
    t.signal();
    await t.pass();
    install.resolve(undefined);
    await t.flush();
    expect(t.installs).toHaveLength(1);
    expect(t.picks).toHaveLength(1);
  });

  it('проход, пока первый ещё ждёт мир: запись одна, номер один', async () => {
    const t = setup([frame('one')]);
    const world = t.gate('world');
    const state = await t.start();
    t.signal();
    await t.pass();
    // Следующая работа над тем же фреймом ждёт прежнюю.
    expect(t.worlds).toHaveLength(1);
    world.resolve(undefined);
    await t.flush();
    expect(t.installs).toHaveLength(1);
    expect(t.picks).toHaveLength(1);
    await t.answer(t.pickOf('one'), rawMark());
    expect(state.value).toMatchObject({ key: 'f1a1' });
  });

  it('запись, заведённую после запроса списка, проход с прежним списком не забывает', async () => {
    const t = setup([frame('one')]);
    const world = t.gate('world');
    await t.start();
    t.setDocs([]);
    const list = t.gate('frames');
    t.signal();
    await t.pass();
    t.setDocs([frame('one')]);
    world.resolve(undefined);
    await t.flush();
    list.resolve(undefined);
    await t.flush();
    t.calls.length = 0;
    await t.annotate.sync(7, []);
    expect(ops(t, 'one')).toEqual(['sync']);
  });

  it('мир того же загрузчика пересоздан, пока проход ждал прежний: установка в мёртвый не прошла, следующая работа пишет новый', async () => {
    const t = setup([frame('one')]);
    const world = t.gate('world');
    const install = t.gate('install');
    const state = await t.start();
    t.reuseContext('one', 'l-one', 9);
    t.signal();
    await t.pass();
    expect(t.worlds).toHaveLength(1);
    world.resolve(undefined);
    await t.flush();
    install.reject(new Error('Cannot find context with specified id'));
    await t.flush();
    expect(t.picks.map((entry) => entry.params.executionContextId)).toEqual([9]);
    await t.answer(t.pickOf('one'), rawMark());
    expect(state.value).toMatchObject({ key: 'f2a1' });
    t.calls.length = 0;
    await t.annotate.sync(7, []);
    expect(t.ops('one', 'sync')).toHaveLength(1);
  });

  it('{ kind: expired } и отклонённое ожидание прежнего круга проход не заводят и запись не портят', async () => {
    const t = setup();
    await t.start();
    const [expired, rejected] = [t.pickOf('one'), t.pickOf('two')];
    const list = t.gate('frames');
    const state = await t.start();
    t.frames.mockClear();
    await t.answer(expired, { kind: 'expired' });
    rejected?.reject(new Error('Execution context was destroyed.'));
    await t.flush();
    await t.pass();
    expect(t.frames).not.toHaveBeenCalled();
    list.resolve(undefined);
    await t.flush();
    expect(t.worlds).toHaveLength(2);
    expect(t.picks).toHaveLength(4);
    expect(state.settled).toBe(false);
  });

  it.each(['отказ', 'отказ, мир каждый раз новый', 'gone'])('документ отклоняет каждый вызов (%s): три прохода, дальше забыт до следующего start', async (how) => {
    const t = setup([frame('one')]);
    await t.start();
    let context = 10;
    const reject = async (): Promise<void> => {
      if (how === 'отказ, мир каждый раз новый') t.reuseContext('one', 'l-one', (context += 1));
      if (how === 'gone') t.pickOf('one')?.resolve({ result: { value: { kind: 'gone' } } });
      else t.pickOf('one')?.reject(new Error('Inspected target navigated or closed'));
      await t.flush();
      await t.pass();
    };
    for (let i = 0; i < 3; i += 1) await reject();
    expect(t.picks).toHaveLength(4);
    t.frames.mockClear();
    await reject();
    expect(t.frames).not.toHaveBeenCalled();
    // Мир без скрипта — новый экземпляр с новым номером: по сигналу он привяжется заново, это уже не забытый документ.
    if (how === 'отказ, мир каждый раз новый') return;
    // Проход по чужому сигналу забытый документ не заводит.
    t.signal();
    await t.pass();
    expect(t.picks).toHaveLength(4);
    t.calls.length = 0;
    await t.annotate.sync(7, []);
    expect(t.calls).toEqual([]);
    await t.start();
    expect(t.picks).toHaveLength(5);
  });

  it('успешный ответ документа обнуляет счёт отказов', async () => {
    const t = setup([frame('one')]);
    await t.start();
    const reject = async (): Promise<void> => {
      t.pickOf('one')?.reject(new Error('Inspected target navigated or closed'));
      await t.flush();
      await t.pass();
    };
    for (let i = 0; i < 3; i += 1) await reject();
    await t.answer(t.pickOf('one'), { kind: 'expired' });
    await t.pass();
    for (let i = 0; i < 3; i += 1) await reject();
    expect(t.picks).toHaveLength(8);
  });

  it('сеанс фрейма не ответил на Page.getFrameTree: запись и номер сохранены, sync по прежнему ключу доходит', async () => {
    const t = setup([frame('one')]);
    let silent = false;
    const frameDocs = createFrameDocs({
      send: async (method, _params, session) => {
        if (method !== 'Page.getFrameTree') return {};
        if (session === null) return { frameTree: { frame: { id: 'top', loaderId: 'l-top' } } };
        if (silent) throw new Error('CDP command timed out: Page.getFrameTree');
        return { frameTree: { frame: { id: 'one', parentId: 'top', loaderId: 'l-one' } } };
      },
      isProtected: () => false,
    });
    frameDocs.event('Target.attachedToTarget', { sessionId: 's-one', targetInfo: { type: 'iframe' } }, null);
    t.frames.mockImplementation(() => frameDocs.list());
    await t.start();
    await t.answer(t.pickOf('one'), rawMark());
    silent = true;
    t.signal();
    await t.pass();
    const drawn = [{ n: 1, rect: { x: 0, y: 0, width: 1, height: 1 } }];
    t.answers.sync = () => drawn;
    t.calls.length = 0;
    expect(await t.annotate.sync(7, [{ n: 1, key: 'f1a1' }])).toEqual(drawn);
    expect(t.ops('one', 'sync').map((call) => call.arg)).toEqual([[{ n: 1, key: 'a1' }]]);
  });

  it('pick не теряется, когда во время ожидания нового круга пришла метка прежнего и проход по сигналу', async () => {
    const t = setup([frame('one')]);
    await t.start();
    const old = t.pickOf('one');
    const list = t.gate('frames');
    const state = await t.start();
    await t.answer(old, rawMark());
    t.signal();
    await t.pass();
    expect(t.picks).toHaveLength(2);
    list.resolve(undefined);
    await t.flush();
    expect(t.picks).toHaveLength(2);
    await t.answer(t.pickOf('one'), rawMark({ key: 'a2' }));
    expect(state.value).toMatchObject({ key: 'f1a2' });
  });
});
