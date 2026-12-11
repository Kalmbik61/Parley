import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHumanFiles, HUMAN_ACT_MS } from './human-files.js';

/** Обещание с ручным ответом. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve: (value: T) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Обещания цепочки выбора (только микрозадачи) выполнены: таймеры не нужны. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function setup() {
  const clock = { now: 10_000 };
  const send = vi.fn<(id: number, method: string, params?: Record<string, unknown>) => Promise<unknown>>(async () => ({}));
  const pick = vi.fn<(multiple: boolean) => Promise<string[] | null>>(async () => ['/tmp/a.txt']);
  const files = createHumanFiles({ inspector: { send } as never, pick, now: () => clock.now });
  const guest = (id = 7) => {
    const state = { destroyed: false };
    return { id, isDestroyed: () => state.destroyed, state };
  };
  return { clock, send, pick, files, guest };
}

const SINGLE = { backendNodeId: 31, mode: 'selectSingle' };
const MULTIPLE = { backendNodeId: 32, mode: 'selectMultiple' };

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
});

describe('действие человека', () => {
  it(`recent — true через ${HUMAN_ACT_MS - 1} мс после acted и false через ${HUMAN_ACT_MS}`, () => {
    const t = setup();
    t.files.acted(7);
    t.clock.now += HUMAN_ACT_MS - 1;
    expect(t.files.recent(7)).toBe(true);
    t.clock.now += 1;
    expect(t.files.recent(7)).toBe(false);
  });

  it('у другого гостя recent — false; без acted — false', () => {
    const t = setup();
    expect(t.files.recent(7)).toBe(false);
    t.files.acted(7);
    expect(t.files.recent(8)).toBe(false);
  });

  it('после forget recent — false', () => {
    const t = setup();
    t.files.acted(7);
    t.files.forget(7);
    expect(t.files.recent(7)).toBe(false);
  });
});

describe('выбор файла', () => {
  it('после действия человека: pick(false) для selectSingle, файлы — в DOM.setFileInputFiles с backendNodeId события', async () => {
    const t = setup();
    t.files.acted(7);
    t.files.fileChooser(t.guest(), SINGLE);

    expect(t.pick.mock.calls).toEqual([[false]]);
    await vi.waitFor(() => expect(t.send.mock.calls).toEqual([[7, 'DOM.setFileInputFiles', { files: ['/tmp/a.txt'], backendNodeId: 31 }]]));
  });

  it('selectMultiple — pick(true), несколько файлов уходят все', async () => {
    const t = setup();
    t.pick.mockResolvedValue(['/tmp/a.txt', '/tmp/b.txt']);
    t.files.acted(7);
    t.files.fileChooser(t.guest(), MULTIPLE);

    expect(t.pick.mock.calls).toEqual([[true]]);
    await vi.waitFor(() => expect(t.send.mock.calls).toEqual([[7, 'DOM.setFileInputFiles', { files: ['/tmp/a.txt', '/tmp/b.txt'], backendNodeId: 32 }]]));
  });

  it('отмена (null) и пустой список — команды нет, следующий выбор работает', async () => {
    const t = setup();
    t.files.acted(7);
    for (const answer of [null, []] as Array<string[] | null>) {
      t.pick.mockResolvedValueOnce(answer);
      t.files.fileChooser(t.guest(), SINGLE);
      await flush();
    }
    expect(t.pick).toHaveBeenCalledTimes(2);
    expect(t.send).not.toHaveBeenCalled();
    t.files.fileChooser(t.guest(), SINGLE);
    await flush();
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it('без действия человека pick не зван; после HUMAN_ACT_MS тоже', () => {
    const t = setup();
    t.files.fileChooser(t.guest(), SINGLE);
    t.files.acted(7);
    t.clock.now += HUMAN_ACT_MS;
    t.files.fileChooser(t.guest(), SINGLE);
    expect(t.pick).not.toHaveBeenCalled();
  });

  it('действие человека на другой странице не открывает диалог этой', () => {
    const t = setup();
    t.files.acted(8);
    t.files.fileChooser(t.guest(7), SINGLE);
    expect(t.pick).not.toHaveBeenCalled();
  });

  it('негодные params — ничего', () => {
    const t = setup();
    t.files.acted(7);
    for (const params of [null, undefined, 'x', 5, {}, { mode: 'selectSingle' }, { backendNodeId: 1.5, mode: 'selectSingle' }, { backendNodeId: '3', mode: 'selectSingle' }, { backendNodeId: 3, mode: 'other' }, { backendNodeId: 3 }]) {
      t.files.fileChooser(t.guest(), params);
    }
    expect(t.pick).not.toHaveBeenCalled();
  });

  it('второй выбор при открытом диалоге — один pick; после ответа диалог снова можно открыть', async () => {
    const t = setup();
    const answer = deferred<string[] | null>();
    t.pick.mockImplementationOnce(() => answer.promise);
    t.files.acted(7);
    t.files.acted(8);
    t.files.fileChooser(t.guest(7), SINGLE);
    t.files.fileChooser(t.guest(7), MULTIPLE);
    // Диалог один на все страницы.
    t.files.fileChooser(t.guest(8), SINGLE);
    expect(t.pick).toHaveBeenCalledTimes(1);

    answer.resolve(['/tmp/a.txt']);
    await flush();
    expect(t.send).toHaveBeenCalledTimes(1);
    t.files.fileChooser(t.guest(7), SINGLE);
    expect(t.pick).toHaveBeenCalledTimes(2);
  });

  it('гость уничтожен за время диалога — команды нет', async () => {
    const t = setup();
    const answer = deferred<string[] | null>();
    t.pick.mockImplementationOnce(() => answer.promise);
    const guest = t.guest();
    t.files.acted(7);
    t.files.fileChooser(guest, SINGLE);

    guest.state.destroyed = true;
    answer.resolve(['/tmp/a.txt']);
    await flush();
    expect(t.send).not.toHaveBeenCalled();
    // Диалог закрыт: следующий выбор доходит до pick.
    t.files.fileChooser(t.guest(), SINGLE);
    expect(t.pick).toHaveBeenCalledTimes(2);
  });

  it('отказ pick — console.warn без необработанного отказа, следующий выбор работает', async () => {
    const t = setup();
    t.pick.mockRejectedValueOnce(new Error('dialog failed'));
    t.files.acted(7);
    t.files.fileChooser(t.guest(), SINGLE);
    await flush();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(t.send).not.toHaveBeenCalled();

    t.files.fileChooser(t.guest(), SINGLE);
    await flush();
    expect(t.pick).toHaveBeenCalledTimes(2);
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it('синхронный отказ pick — тоже console.warn, диалог снова доступен', async () => {
    const t = setup();
    t.pick.mockImplementationOnce(() => {
      throw new Error('sync failure');
    });
    t.files.acted(7);
    t.files.fileChooser(t.guest(), SINGLE);
    await flush();
    expect(warn).toHaveBeenCalledTimes(1);
    t.files.fileChooser(t.guest(), SINGLE);
    expect(t.pick).toHaveBeenCalledTimes(2);
  });

  it('отказ команды CDP — console.warn, диалог снова доступен', async () => {
    const t = setup();
    t.send.mockRejectedValueOnce(new Error('node gone'));
    t.files.acted(7);
    t.files.fileChooser(t.guest(), SINGLE);
    await flush();
    expect(warn).toHaveBeenCalledTimes(1);

    t.files.fileChooser(t.guest(), SINGLE);
    expect(t.pick).toHaveBeenCalledTimes(2);
  });
});
