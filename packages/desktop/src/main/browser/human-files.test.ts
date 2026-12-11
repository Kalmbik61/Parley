import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHumanFiles, HUMAN_ACT_MS, routeHumanDownload } from './human-files.js';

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

describe('routeHumanDownload — скачивание страницы сервиса после действия человека', () => {
  let dir = '';
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'human-download-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** Скачивание-пустышка: путь запоминается, `done` посылает тест. */
  function download(name: string) {
    const emitter = new EventEmitter();
    const item = {
      getFilename: () => name,
      setSavePath: vi.fn<(file: string) => void>(),
      once: (event: 'done', listener: (event: unknown, state: string) => void) => emitter.once(event, listener),
    };
    return { item, finish: (state: string) => emitter.emit('done', {}, state) };
  }

  function route(item: ReturnType<typeof download>['item'], files: { recent(id: number): boolean; forget(id: number): void }, saved = vi.fn()) {
    return { routed: routeHumanDownload(item as never, { id: 7 }, { files, downloadsDir: dir, saved }), saved };
  }

  it('после действия человека путь — в папке загрузок, имя очищено, существующий `report.pdf` не затирается', async () => {
    const t = setup();
    t.files.acted(7);
    const first = download('../evil/report.pdf');
    expect(route(first.item, t.files).routed).toBe(true);
    expect(first.item.setSavePath).toHaveBeenCalledWith(path.join(dir, 'report.pdf'));

    await writeFile(path.join(dir, 'report.pdf'), 'x');
    t.files.acted(7);
    const second = download('report.pdf');
    expect(route(second.item, t.files).routed).toBe(true);
    expect(second.item.setSavePath).toHaveBeenCalledWith(path.join(dir, 'report (2).pdf'));
  });

  it('saved зван только по completed, с именем файла пути', () => {
    const t = setup();
    t.files.acted(7);
    const done = download('a.txt');
    const { saved } = route(done.item, t.files);
    expect(saved).not.toHaveBeenCalled();
    done.finish('completed');
    expect(saved.mock.calls).toEqual([[{ name: 'a.txt', path: path.join(dir, 'a.txt') }]]);

    t.files.acted(7);
    const cancelled = download('b.txt');
    const other = route(cancelled.item, t.files);
    cancelled.finish('cancelled');
    expect(other.saved).not.toHaveBeenCalled();
  });

  it('без действия человека — false, setSavePath и once не тронуты', () => {
    const t = setup();
    const item = download('a.txt');
    const spyOnce = vi.spyOn(item.item, 'once');
    expect(route(item.item, t.files).routed).toBe(false);
    expect(item.item.setSavePath).not.toHaveBeenCalled();
    expect(spyOnce).not.toHaveBeenCalled();
  });

  it('одно действие — одно скачивание: второе без нового действия — false', () => {
    const t = setup();
    t.files.acted(7);
    expect(route(download('a.txt').item, t.files).routed).toBe(true);
    const second = download('b.txt');
    expect(route(second.item, t.files).routed).toBe(false);
    expect(second.item.setSavePath).not.toHaveBeenCalled();
    t.files.acted(7);
    expect(route(download('c.txt').item, t.files).routed).toBe(true);
  });
});
