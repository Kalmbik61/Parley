// Frames of the native Grok TUI, written by hand: only the rows that `grok/native-screen.ts` reads (the status row, the
// dialog bar with its key legend, the composer box and the footer under it) plus a little text around them.

const BRAND = 'Grok 4.7 (high)';
const WIDTH = 72;

const header = '  /work/project                              12k / 256k │ [Dashboard]';
const footer = '  Shift+Tab:mode  │  Ctrl+x:shortcuts';
const editing = '  Enter:send  │  Opt+Enter:newline  │  Shift+Tab:mode  │  Ctrl+x:shortcuts';

const row = (text: string) => `  │ ${text}`.padEnd(WIDTH + 3) + '│';
/** The composer box: one row per line of text, the brand (and the mode) in the bottom edge. */
const composer = (lines: string[] = [''], label = BRAND) => [
  '  ╭' + '─'.repeat(WIDTH) + '╮',
  ...lines.map((line, i) => row(`${i === 0 ? '❯' : ' '} ${line}`)),
  '  ╰' + '─'.repeat(WIDTH - label.length - 2) + ` ${label} ─╯`,
];
const asked = (text: string) => `   ❯ ${text}`.padEnd(WIDTH - 6) + '10:00 AM';
const said = (text: string) => `   ${text}`.padEnd(WIDTH - 6) + '10:00 AM';
const turn = (prompt: string, answer: string) => [asked(prompt), '', '   ◆ Thought for 1.2s', '', said(answer), '', '   Worked for 3s', ''];

/** A dialog bar (`┃`) over the rows, then the key legend. */
const dialog = (status: string, rows: string[], legend: string) => [
  header, ...turn('Do the work', 'Working on it.').slice(0, 5), '', status,
  '  ┃', ...rows.map(line => `  ┃  ${line}`.trimEnd()), '  ┃', legend,
];
const running = (label: string, time: string) => `   ◆ ${label}`.padEnd(WIDTH - 16) + `${time} ⇣21.7k [stop]`;
const keys = ['3 (●) Yes, proceed', '4 (○) No, reject (type to add feedback)', '5 (○) Never allow: ls',
  `  (○) Yes, and don't ask again for anything (always-approve mode)`];
const mcpKeys = (tool: string) => [`2 (○) Always allow: ${tool}`, '3 (●) Yes', '4 (○) No, reject (type to add feedback)',
  `5 (○) Never allow: ${tool}`, `  (○) Yes, and don't ask again for anything (always-approve mode)`];

const switched = (mode: string, label?: string) => [header, ...turn('Plan the work', 'Done.'), `    Switched to mode: ${mode}`,
  ...composer([''], label === undefined ? BRAND : `${BRAND} · ${label}`), footer];

const screens: Record<string, () => string[]> = {
  'idle-before-first-turn': () => [header, ...composer(), footer],
  'idle-after-turn': () => [header, '', ...turn('Say hello', 'hello'), ...composer(), '', footer],
  cancelled: () => [header, asked('Count slowly'), '', '   Turn cancelled by user in 4.9s.', ...composer(), footer],
  'mode-normal': () => switched('Normal'),
  'mode-plan': () => switched('Plan', 'plan'),
  'mode-auto-review': () => switched('Auto-review', 'auto-review'),
  'mode-always-approve': () => switched('Always-Approve', 'always-approve'),
  'running-turn': () => [header, asked('Say hello'), '', running('⠦ Waiting for response… 0.0s', '0.0s'),
    ...composer(), '  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts'],
  'turn-failed-notice': () => [header, ...turn('Say hello', 'hello'), asked('Count to 300'),
    '  ┃  Turn failed: Grok stopped before this turn finished (the agent process exited or was',
    '  ┃  restarted). Committed tool results were kept.', ...composer(), footer],
  'typed-not-submitted': () => [header, '', ...turn('Say hello', 'hello'),
    ...composer(['Run the shell command `echo hello` and report its output.']), '', editing],
  'pasted-multiline': () => [header, ...composer(['Reply with exactly: LINE-A', 'then on a second line: LINE-B']), editing],
  'composer-suggestion': () => [header, ...turn('Say hello', 'hello'), ...composer(['Say hello ']),
    '  Tab/→:accept suggestion  │  Shift+Tab:mode  │  Ctrl+x:shortcuts'],
  'prompt-restored-after-interrupt': () => [header, ...turn('Say one', 'one'), ...turn('Say two', 'two'),
    ...composer(['Count from 1 to 300, one number per line.']), editing],
  'question-dialog': () => dialog(running('◆ Waiting for answers: Which color do you prefer?…', '8.4s'), [
    'Which color do you prefer?', '', '', '1 (○) Red   Prefer red.', '2 (○) Blue  Prefer blue.', 'z (○) Type your answer here', '',
    '↑/↓ navigate · y copy'.padEnd(50) + 'Enter:submit',
  ], '  Tab:next answer  │  Esc:scrollback  │  Shift+x:dismiss'),
  'permission-dialog': () => dialog(running('◆ Fetch example.com status line… 2.9s', '6.1s'), [
    '›  Fetch example.com status line', '│ curl -sI https://example.com | head -1', '←/→ widen/narrow scope · e edit pattern', '',
    '1 (○) Always allow: curl -sI', ...keys,
  ], '  1/5:select  │  Tab:next option  │  ←/→:scope  │  Ctrl+c:cancel  │  Esc:scrollback'),
  'mcp-permission-dialog': () => dialog(running('◆ Running (Parley) Get Map 0.2s', '5.4s'), [
    '›  Allow (Parley) Get Map?', '│ (Parley) Get Map', '← widen scope', '', ...mcpKeys('(Parley) Get Map'),
  ], '  2/5:select  │  Tab:next option  │  ←:scope  │  Ctrl+c:cancel  │  Esc:scrollback'),
  'mcp-permission-dialog-2': () => dialog(running('◆ Running (Parley) Report 0.3s', '3m2s'), [
    '›  Allow (Parley) Report?', '│ (Parley) Report', '│ {', '│   "status": "done",', '│   "summary": "hello"', '│ }',
    '← widen scope', '', ...mcpKeys('(Parley) Report'),
  ], '  2/5:select  │  Tab:next option  │  ←:scope  │  Ctrl+c:cancel  │  Esc:scrollback'),
  'plan-approval': () => [header, asked('Plan the work'), '',
    '  ╭─ plan.md ' + '─'.repeat(WIDTH - 11) + '╮', row('# Create b.txt'), row(''), row('1. Write `b.txt` with the letter b.'), row(''),
    '  │' + '─'.repeat(WIDTH) + '│',
    row('    a approve  |  s request changes  |  m build in ask  |  q quit plan').trimEnd(),
    '  ╰' + '─'.repeat(WIDTH) + '╯', '   ◆ Waiting for plan approval',
    ...composer(['Build anything'], `${BRAND} · plan approval`),
    '  c:comment  │  y:copy plan  │  a:approve  │  q:quit plan  │  Tab:prompt'],
  'folder-trust': () => ['', '  /work/project', '', '                 Do you trust the contents of this directory?',
    '                        /work/project', '', '        Grok Build may run or modify contents in this directory,',
    '                           posing security risks.', '', '                       Yes, proceed                 y',
    '                       No, quit                     n', '', '                                         Grok Build  1.0.97'],
};

/** The rows of the named frame (trailing spaces trimmed, as the readers get them). */
export const grokScreen = (name: string): string[] => {
  const build = screens[name];
  if (build === undefined) throw new Error(`no Grok frame ${name}`);
  return build().map(line => line.trimEnd());
};
