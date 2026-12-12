// packages/desktop/src/main/browser/frame-color.test.ts
import { describe, expect, it } from 'vitest';
import { tagJpeg, wideGamut } from './frame-color.js';

const ICC = Buffer.from('profile-bytes');
/** Сегмент профиля: маркер, длина (2 + 14 + профиль), подпись, номер и число частей, сам профиль. */
const SEGMENT = Buffer.concat([Buffer.from([0xff, 0xe2, 0x00, 16 + ICC.length]), Buffer.from('ICC_PROFILE\u0000\u0001\u0001', 'latin1'), ICC]);
const SOI = Buffer.from([0xff, 0xd8]);
/** APP0 длиной 6: сама длина и четыре байта тела. */
const APP0 = Buffer.from([0xff, 0xe0, 0x00, 0x06, 1, 2, 3, 4]);
const BODY = Buffer.from([0xff, 0xdb, 9, 8, 7, 0xff, 0xd9]);

describe('метка профиля в JPEG', () => {
  it('с APP0: сегмент вставлен после него, байты вокруг — части входа, длина выросла на 18 + профиль', () => {
    const jpeg = Buffer.concat([SOI, APP0, BODY]);
    const tagged = Buffer.from(tagJpeg(jpeg, ICC));

    expect(tagged).toEqual(Buffer.concat([SOI, APP0, SEGMENT, BODY]));
    expect(tagged.length).toBe(jpeg.length + 18 + ICC.length);
  });

  it('без APP0: сегмент вставлен сразу после SOI', () => {
    const tagged = Buffer.from(tagJpeg(Buffer.concat([SOI, BODY]), ICC));

    expect(tagged).toEqual(Buffer.concat([SOI, SEGMENT, BODY]));
  });

  it('длина сегмента старшим байтом вперёд; самый длинный профиль помещается', () => {
    const tagged = Buffer.from(tagJpeg(Buffer.concat([SOI, BODY]), Buffer.alloc(65_519, 1)));

    expect([...tagged.subarray(2, 6)]).toEqual([0xff, 0xe2, 0xff, 0xff]);
    expect(tagged.length).toBe(SOI.length + BODY.length + 18 + 65_519);
  });

  it('не JPEG, слишком длинный профиль, оборванный APP0 — вход как есть', () => {
    const jpeg = Buffer.concat([SOI, BODY]);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const long = Buffer.alloc(65_520);
    const truncated = Buffer.concat([SOI, Buffer.from([0xff, 0xe0, 0x00, 0x10, 1, 2])]);
    const noLength = Buffer.concat([SOI, Buffer.from([0xff, 0xe0])]);

    expect(tagJpeg(png, ICC)).toBe(png);
    expect(tagJpeg(jpeg, long)).toBe(jpeg);
    expect(tagJpeg(truncated, ICC)).toBe(truncated);
    expect(tagJpeg(noLength, ICC)).toBe(noLength);
  });
});

describe('широкий охват дисплея', () => {
  it('строка с primaries:P3 — широкий, без неё — нет', () => {
    expect(wideGamut('{primaries:P3, transfer:SRGB, matrix:RGB, range:FULL}')).toBe(true);
    expect(wideGamut('{primaries:BT709, transfer:SRGB, matrix:RGB, range:FULL}')).toBe(false);
    expect(wideGamut('')).toBe(false);
  });
});
