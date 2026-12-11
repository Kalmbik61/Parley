/** Reading of the native Grok TUI screen (its frames: `test/grok-screens.ts`). */

const top = /^\s*╭─.*╮$/;
const side = /^\s*│.*│$/;
const bottom = /^\s*╰─.*╯$/;
/** A dialog of the TUI is drawn under a bar of its own, in place of the composer. */
const dialog = /^\s{0,3}┃/;
/** Rows under the composer: the key hints. More than this means the box is not the active one. */
const FOOTER_ROWS = 3;

/** The hint under a composer that shows a grey suggestion in place of text. */
const SUGGESTION_HINT = 'Tab/→:accept suggestion';

/** The box of the composer at the bottom of the screen: its rows, and whether it holds no text. */
function composerBox(view: readonly string[]): { start: number; end: number; empty: boolean; suggestion?: true } | undefined {
  const end = view.findLastIndex(line => bottom.test(line));
  const under = view.slice(end + 1);
  // A dialog bar under the box means the box is an old frame; above it, a notice (`┃  Turn failed: …`) the box stands under.
  if (end < 2 || under.filter(line => line.trim() !== '').length > FOOTER_ROWS || under.some(line => dialog.test(line))) return;
  let start = end - 1;
  while (start > 0 && side.test(view[start]!)) start--;
  if (!top.test(view[start]!) || !/^\s*│ ❯.*│$/.test(view[start + 1]!)) return;
  if (end !== start + 2) return { start, end, empty: false };
  if (/^\s*│ ❯\s*│$/.test(view[start + 1]!)) return { start, end, empty: true };
  return under.some(line => line.includes(SUGGESTION_HINT)) ? { start, end, empty: true, suggestion: true } : { start, end, empty: false };
}

/**
 * The composer at the bottom of the screen, and whether it holds no text. A placeholder counts as text; the grey
 * suggestion of an empty composer (`suggestion`) does not: what the human typed is the draft flag's to tell.
 */
export function grokComposer(view: readonly string[]): { empty: boolean; suggestion?: true } | undefined {
  const box = composerBox(view);
  return box === undefined ? undefined : { empty: box.empty, ...(box.suggestion ? { suggestion: true as const } : {}) };
}

/** The status row of a running turn ends with `[stop]`. */
const RUNNING = /\[stop\](?:\s*[▴▾─━│]+)?\s*$/;

/**
 * Does the screen show a turn in progress: the status row right above the composer or the dialog ends with `[stop]`, or
 * the footer under a visible composer offers `Ctrl+c:cancel`. A free TUI has neither.
 */
export function grokTurnRunning(view: readonly string[]): boolean {
  const box = composerBox(view);
  const first = box?.start ?? dialogRows(view)?.start;
  if (first === undefined) return false;
  const status = view.slice(0, first).findLast(line => line.trim() !== '');
  if (status !== undefined && RUNNING.test(status)) return true;
  return box !== undefined && view.slice(box.end + 1).some(line => line.includes('Ctrl+c:cancel'));
}

export interface GrokMenuOption {
  key: string;
  name: string;
}

/**
 * A menu of the native TUI that takes one key, recognized by its whole shape; `fingerprint` — the rows the shape was
 * read from. `question`, `body` — what the menu asks about, to be compared with the journal.
 */
export type GrokMenu = { options: GrokMenuOption[]; fingerprint: string } & (
  | { kind: 'question'; question: string }
  // `mcp` — the label of an MCP tool that asks (`(Parley) Get Map`): its dialog has no command body.
  | { kind: 'permission'; body: string; mcp?: string }
  | { kind: 'plan' | 'trust' });

/** The bar of a dialog with up to two spaces of its padding. */
const bar = /^\s{0,3}┃ {0,2}/;
/** `3 (●) Yes, proceed`; a row without a key has a space for it. */
const choice = /^(\d|z| ) \((○|●)\) (.*)$/;

const text = (view: readonly string[]) => view.map(line => line.trim()).filter(line => line !== '');

/** The dialog bar at the bottom of the screen: its rows and the key legend under it. */
function dialogRows(view: readonly string[]) {
  const end = view.findLastIndex(line => dialog.test(line));
  if (end < 0) return;
  const under = text(view.slice(end + 1));
  if (under.length === 0 || under.length > FOOTER_ROWS) return;
  let start = end;
  while (start > 0 && dialog.test(view[start - 1]!)) start--;
  const rows = view.slice(start, end + 1);
  return {
    start,
    rows: rows.map(line => line.replace(bar, '').trimEnd()).filter(line => line !== ''),
    footer: under.join(' '),
    fingerprint: [...rows.map(line => line.trimEnd()), ...under].join('\n'),
  };
}

function choices(rows: readonly string[]) {
  const found = rows.map(row => choice.exec(row));
  if (found.some(row => row === null)) return;
  return found.map(row => ({ key: row![1]!, selected: row![2] === '●', name: row![3]!.trim() }));
}

function questionMenu({ rows, footer, fingerprint }: NonNullable<ReturnType<typeof dialogRows>>): GrokMenu | undefined {
  if (!footer.includes('Esc:scrollback') || !footer.includes('Tab:next answer')) return;
  if (!/^↑\/↓ navigate\b.*\bEnter:submit$/.test(rows.at(-1)?.trim() ?? '')) return;
  const first = rows.findIndex(row => choice.test(row));
  if (first < 1) return;
  const list = choices(rows.slice(first, -1));
  const own = list?.pop();
  // The free text row closes the list; selected or filled, the keys go into its field.
  if (own?.key !== 'z' || own.selected || own.name !== 'Type your answer here') return;
  if (list!.length === 0 || list!.some((option, index) => option.key !== String(index + 1))) return;
  return { kind: 'question', question: rows.slice(0, first).map(row => row.trim()).join(' '), fingerprint,
    options: list!.map(({ key, name }) => ({ key, name })) };
}

function permissionMenu({ rows, footer, fingerprint }: NonNullable<ReturnType<typeof dialogRows>>): GrokMenu | undefined {
  if (!footer.includes('Ctrl+c:cancel') || !/\d\/\d:select/.test(footer) || !rows[0]?.startsWith('›')) return;
  let at = 1;
  const body: string[] = [];
  while (rows[at]?.startsWith('│')) body.push(rows[at++]!.slice(1).trim());
  // `Allow (Parley) Get Map?` over a body of the same label: an MCP tool, whose keyed rows say `Yes`, not `Yes, proceed`.
  const mcp = /^›\s+Allow (\(.+?\) .+)\?$/.exec(rows[0]!)?.[1];
  const asked = mcp !== undefined && body[0] === mcp ? mcp : undefined;
  if (/^←(\/→)? .*\bscope\b/.test(rows[at] ?? '')) at++;
  const list = choices(rows.slice(at));
  if (list === undefined) return;
  const keyed = list.filter(option => /^\d$/.test(option.key));
  if (new Set(keyed.map(option => option.key)).size !== keyed.length) return;
  const options: GrokMenuOption[] = [];
  let approve = 0;
  let reject = 0;
  for (const { key, name } of keyed) {
    if (name === 'Yes, proceed' || (asked !== undefined && name === 'Yes')) approve++;
    else if (name === 'No, reject' || name === 'No, reject (type to add feedback)') reject++;
    // A rejection row that reads otherwise holds typed feedback.
    else if (name.startsWith('No, reject')) return;
    else if (!name.startsWith('Always allow: ') || options.some(option => option.name.startsWith('Always allow: '))) continue;
    options.push({ key, name: name.startsWith('No, reject') ? 'No, reject' : name });
  }
  if (approve !== 1 || reject !== 1) return;
  return { kind: 'permission', body: body.join(' '), ...(asked === undefined ? {} : { mcp: asked }), options, fingerprint };
}

function planMenu(view: readonly string[]): GrokMenu | undefined {
  const footer = text(view).at(-1) ?? '';
  if (!['a:approve', 'q:quit plan', 'Tab:prompt'].every(hint => footer.includes(hint))) return;
  const end = view.findLastIndex(line => /^\s*╰─.*\bplan approval ─╯\s*$/.test(line));
  if (end < 2 || text(view.slice(end + 1)).length !== 1) return;
  if (!/^\s*│ ❯ Build anything\s*│\s*$/.test(view[end - 1]!) || !top.test(view[end - 2]!.trimEnd())) return;
  const above = view.slice(0, end - 2);
  const box = above.findLastIndex(line => /╭─ plan\.md ─/.test(line));
  const buttons = above.findLastIndex(line => /│\s+a approve\s+\|\s+s request changes\s+\|/.test(line));
  if (box < 0 || buttons < box || text(above.slice(buttons + 1)).at(-1) !== '◆ Waiting for plan approval') return;
  return { kind: 'plan', options: [{ key: 'a', name: 'approve' }],
    fingerprint: view.slice(box).map(line => line.trimEnd()).join('\n') };
}

function trustMenu(view: readonly string[]): GrokMenu | undefined {
  const lines = text(view);
  const asked = lines.indexOf('Do you trust the contents of this directory?');
  if (asked < 0) return;
  const rest = lines.slice(asked + 1);
  const approve = rest.findIndex(line => /^Yes, proceed\s+y$/.test(line));
  if (approve < 0 || !/^No, quit\s+n$/.test(rest[approve + 1] ?? '')) return;
  return { kind: 'trust', options: [{ key: 'y', name: 'Yes, proceed' }, { key: 'n', name: 'No, quit' }],
    fingerprint: lines.slice(asked).join('\n') };
}

/** The menu the screen shows now, if its shape is a known one. */
export function grokMenu(view: readonly string[]): GrokMenu | undefined {
  const rows = dialogRows(view);
  if (rows !== undefined) return questionMenu(rows) ?? permissionMenu(rows);
  return planMenu(view) ?? trustMenu(view);
}
