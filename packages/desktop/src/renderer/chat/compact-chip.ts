/**
 * Чип работающих агентов и процессов в шапке вида уже 800 px: значок и число из `data-count`; подпись нулевого кегля не
 * видна, но читается вслух. Порог — ширина содержимого `@container/toolbar` (`ChatToolbar.tsx`).
 */
export const COMPACT_CHIP =
  '@max-[784px]/toolbar:gap-0 @max-[784px]/toolbar:px-1.5 @max-[784px]/toolbar:text-[0px] @max-[784px]/toolbar:after:ml-1 @max-[784px]/toolbar:after:text-xs @max-[784px]/toolbar:after:content-[attr(data-count)]';
