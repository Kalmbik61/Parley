/**
 * Цветовой профиль кадра зеркала (план 2026-12-11-browser-service-pages, задача 2.10). Кадры CDP приходят числами
 * цветового пространства дисплея без метки, а окно читает их как sRGB: на дисплее P3 цвета в панели не те. В JPEG
 * вставляется профиль Display P3; остальные байты кадра не меняются.
 */

/** Профиль Display P3 из поставки macOS. */
export const DISPLAY_P3_PROFILE = '/System/Library/ColorSync/Profiles/Display P3.icc';

/** Подпись сегмента профиля: `ICC_PROFILE`, ноль, номер части и число частей. */
const ICC_HEADER = Buffer.from('ICC_PROFILE\u0000\u0001\u0001', 'latin1');

/** Длина сегмента лежит в двух байтах и включает саму себя и подпись. */
const MAX_ICC = 0xffff - 2 - ICC_HEADER.length;

/**
 * JPEG с сегментом APP2 профиля `icc`: после APP0, если он идёт первым, иначе сразу после SOI. Не JPEG, слишком
 * длинный профиль, APP0 за концом буфера — вход как есть: кадр без метки лучше испорченного.
 */
export function tagJpeg(jpeg: Uint8Array, icc: Uint8Array): Uint8Array {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || icc.length > MAX_ICC) return jpeg;
  let at = 2;
  if (jpeg[2] === 0xff && jpeg[3] === 0xe0) {
    at = 4 + (((jpeg[4] ?? 0) << 8) | (jpeg[5] ?? 0));
    if (jpeg.length < 6 || at > jpeg.length) return jpeg;
  }
  const length = 2 + ICC_HEADER.length + icc.length;
  return Buffer.concat([jpeg.subarray(0, at), Uint8Array.of(0xff, 0xe2, length >> 8, length & 0xff), ICC_HEADER, icc, jpeg.subarray(at)]);
}

/** Широкий ли охват дисплея: `colorSpace` — строка `Display.colorSpace` Electron. */
export function wideGamut(colorSpace: string): boolean {
  return colorSpace.includes('primaries:P3');
}
