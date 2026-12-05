/** Reading of the native Grok TUI screen (frames in `fixtures/screens`). */

const top = /^\s*╭─.*╮$/;
const side = /^\s*│.*│$/;
const bottom = /^\s*╰─.*╯$/;
/** A dialog of the TUI is drawn under a bar of its own, in place of the composer. */
const dialog = /^\s{0,3}┃/;
/** Rows under the composer: the key hints. More than this means the box is not the active one. */
const FOOTER_ROWS = 3;

/** The composer at the bottom of the screen, and whether it holds no text. A placeholder counts as text. */
export function grokComposer(view: readonly string[]): { empty: boolean } | undefined {
  if (view.some(line => dialog.test(line))) return;
  const end = view.findLastIndex(line => bottom.test(line));
  if (end < 2 || view.slice(end + 1).filter(line => line.trim() !== '').length > FOOTER_ROWS) return;
  let start = end - 1;
  while (start > 0 && side.test(view[start]!)) start--;
  if (!top.test(view[start]!) || !/^\s*│ ❯.*│$/.test(view[start + 1]!)) return;
  return { empty: end === start + 2 && /^\s*│ ❯\s*│$/.test(view[start + 1]!) };
}
