import type { Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { LineDecoder, MAX_LINE_BYTES, encodeLine } from '@parley/protocol';
import { CLIENT_HARD_CAP_BYTES, createClient, remoteMayReceive } from './client.js';

/** Сокет-заглушка: всё записанное — в `written`. */
function fakeSocket(): { socket: Socket; written: string[] } {
  const written: string[] = [];
  const socket = {
    destroyed: false,
    writableLength: 0,
    write: vi.fn((line: string) => {
      written.push(line);
      return true;
    }),
    end: vi.fn(),
    destroy: vi.fn(() => {
      (socket as { destroyed: boolean }).destroyed = true;
    }),
  } as unknown as Socket;
  return { socket, written };
}

describe('граница отправки клиента remote (спека мобильного приложения 4.1)', () => {
  it('send: ответы и события из REMOTE_EVENTS проходят, pty.exit и telegram.changed — нет', () => {
    const { socket, written } = fakeSocket();
    const client = createClient(socket, 'remote', [], 'remote');
    expect(client.role).toBe('remote');

    expect(client.send({ id: 1, result: { ok: true } })).toBe(true);
    expect(client.send({ id: 2, error: { code: 'not_found', message: 'нет' } })).toBe(true);
    expect(client.send({ event: 'works.changed', data: {} } as never)).toBe(true);
    // Отброшенный кадр — не переполнение: `true`, клиента не считают медленным.
    // `feed.changed` с A27 — событие этапа A; запретное здесь — событие этапа B.
    expect(client.send({ event: 'pty.exit', data: {} } as never)).toBe(true);
    expect(client.send({ event: 'telegram.changed', data: {} } as never)).toBe(true);
    expect(client.send({ event: 'pty.output', data: {} } as never)).toBe(true);

    expect(written.map((line) => JSON.parse(line) as unknown)).toEqual([
      { id: 1, result: { ok: true } },
      { id: 2, error: { code: 'not_found', message: 'нет' } },
      { event: 'works.changed', data: {} },
    ]);
  });

  it('sendLine решает по разобранному кадру: имя разрешённого события внутри данных запрещённого не помогает', () => {
    const { socket, written } = fakeSocket();
    const client = createClient(socket, 'remote', [], 'remote');
    const allowed = encodeLine({ event: 'works.changed', data: { n: 1 } } as never);
    const smuggled = encodeLine({ event: 'telegram.changed', data: { note: '"event":"works.changed"' } } as never);
    const feed = encodeLine({ event: 'pty.exit', data: { event: 'works.changed' } } as never);

    client.sendLine?.(smuggled);
    client.sendLine?.(feed);
    client.sendLine?.(allowed);
    client.sendLine?.(encodeLine({ id: 7, result: null }));

    expect(written).toEqual([allowed, encodeLine({ id: 7, result: null })]);
  });

  it('sendLine: несколько кадров в одной строке, перевод строки внутри, не JSON и не объект — не уходят', () => {
    const { socket, written } = fakeSocket();
    const client = createClient(socket, 'remote', [], 'remote');
    const forbidden = encodeLine({ event: 'telegram.changed', data: {} } as never);
    // Разрешённый ответ, внутри которого после разрезки по `\n` оказался бы целый запрещённый кадр.
    const split = `{"id":1,"result":\n${forbidden}}\n`;
    expect(JSON.parse(split)).toMatchObject({ id: 1 });

    for (const line of [
      split,
      `${encodeLine({ id: 1, result: null })}${forbidden}`,
      encodeLine({ id: 1, result: null }).slice(0, -1),
      'не json\n',
      '[{"id":1}]\n',
      'null\n',
      '{"result":1}\n',
      '{"id":"1","result":1}\n',
    ]) {
      expect(client.sendLine?.(line)).toBe(true);
    }
    expect(written).toEqual([]);
  });

  it('remoteMayReceive: кадр и с id, и с запрещённым event — событие, не ответ', () => {
    expect(remoteMayReceive({ id: 1, event: 'telegram.changed', data: {} })).toBe(false);
    expect(remoteMayReceive({ id: 1, event: 'works.changed', data: {} })).toBe(true);
    expect(remoteMayReceive({ event: 5 })).toBe(false);
  });

  it('remoteMayReceive: ответ — ровно одно из result / error и без method', () => {
    expect(remoteMayReceive({ id: 1, result: null })).toBe(true);
    expect(remoteMayReceive({ id: 1, result: undefined })).toBe(true);
    expect(remoteMayReceive({ id: 1, error: { code: 'x', message: 'y' } })).toBe(true);
    expect(remoteMayReceive({ id: 1 })).toBe(false);
    expect(remoteMayReceive({ id: 1, result: 1, error: { code: 'x', message: 'y' } })).toBe(false);
    expect(remoteMayReceive({ id: 1, method: 'settings.set', params: {} })).toBe(false);
    expect(remoteMayReceive({ id: 1, method: 'x', result: 1 })).toBe(false);
  });

  it('клиент без роли — полный: все события и строки уходят как есть', () => {
    const { socket, written } = fakeSocket();
    const client = createClient(socket, 'desktop', ['compact-works']);
    expect(client.role).toBeUndefined();
    expect('role' in client).toBe(false);
    client.send({ event: 'telegram.changed', data: {} } as never);
    client.sendLine?.('произвольная строка\n');
    expect(written).toEqual([encodeLine({ event: 'telegram.changed', data: {} } as never), 'произвольная строка\n']);
  });
});

describe('потолок буфера записи клиента', () => {
  it('буфер выше 64 МиБ — сокет закрыт, send отдаёт false, onOverflow получил объём', () => {
    const { socket } = fakeSocket();
    const queued = CLIENT_HARD_CAP_BYTES + 1;
    (socket as unknown as { writableLength: number }).writableLength = queued;
    const onOverflow = vi.fn();
    const client = createClient(socket, 'window', [], undefined, onOverflow);

    expect(client.send({ id: 1, result: null })).toBe(false);
    expect(socket.destroy).toHaveBeenCalledTimes(1);
    expect(onOverflow).toHaveBeenCalledWith(queued);
    // Закрытому сокету больше ничего не пишем.
    expect(client.send({ id: 2, result: null })).toBe(false);
    expect(socket.write).toHaveBeenCalledTimes(1);
  });

  it('между 4 и 64 МиБ — сокет жив, send отдаёт false, как раньше', () => {
    const { socket } = fakeSocket();
    (socket as unknown as { writableLength: number }).writableLength = 8 * 1024 * 1024;
    const onOverflow = vi.fn();
    const client = createClient(socket, 'window', [], undefined, onOverflow);

    expect(client.send({ id: 1, result: null })).toBe(false);
    expect(socket.destroy).not.toHaveBeenCalled();
    expect(onOverflow).not.toHaveBeenCalled();
  });
});

describe('кадр длиннее MAX_LINE_BYTES', () => {
  // Кириллица: предел в байтах, а не в знаках.
  const huge = 'я'.repeat(MAX_LINE_BYTES / 2);
  const decode = (written: string[]): unknown[] => new LineDecoder().push(Buffer.from(written.join('')));

  it('ответ: вместо него уходит отказ с тем же id, соединение живо, в журнал — метод и размер', () => {
    const { socket, written } = fakeSocket();
    const onOversize = vi.fn();
    const client = createClient(socket, 'desktop', [], undefined, undefined, onOversize);

    expect(client.send({ id: 7, result: { huge } }, 'changes.project')).toBe(true);
    expect(client.send({ id: 8, result: { ok: true } })).toBe(true);

    expect(decode(written)).toEqual([
      { id: 7, error: { code: 'internal', message: expect.stringContaining('8 MiB') as string, data: { reason: 'response-too-large' } } },
      { id: 8, result: { ok: true } },
    ]);
    expect(socket.destroy).not.toHaveBeenCalled();
    expect(onOversize).toHaveBeenCalledWith({ name: 'changes.project', bytes: expect.any(Number) as number });
  });

  it('событие: не уходит и не рвёт соединение, имя — в журнале', () => {
    const { socket, written } = fakeSocket();
    const onOversize = vi.fn();
    const client = createClient(socket, 'desktop', [], undefined, undefined, onOversize);
    expect(client.send({ event: 'works.changed', data: { huge } } as never)).toBe(true);
    expect(written).toEqual([]);
    expect(onOversize).toHaveBeenCalledWith({ name: 'works.changed', bytes: expect.any(Number) as number });
  });

  it('sendLine: готовая строка ответа тоже заменяется отказом', () => {
    for (const role of [undefined, 'remote'] as const) {
      const { socket, written } = fakeSocket();
      const client = createClient(socket, 'c', [], role);
      client.sendLine?.(encodeLine({ id: 3, result: { huge } }));
      expect(decode(written)).toMatchObject([{ id: 3, error: { data: { reason: 'response-too-large' } } }]);
    }
  });

  it('ровно предел — уходит как есть и читается', () => {
    const { socket, written } = fakeSocket();
    const client = createClient(socket, 'desktop');
    const frame = Buffer.byteLength(encodeLine({ id: 1, result: '' })) - 1;
    client.send({ id: 1, result: 'a'.repeat(MAX_LINE_BYTES - frame) });
    expect(decode(written)).toMatchObject([{ id: 1, result: expect.any(String) as string }]);
  });
});
