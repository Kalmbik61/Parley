/**
 * Synthetic Codex TUI screens for the terminal-prompt tests (core and host).
 * Each screen is a short array of rows written by hand: only what the parsers read — header, options,
 * key hints, the input row, the `────` frame, the bottom rows — plus a few neutral rows of history.
 * Nothing here was recorded from a running Codex.
 */

const PROJECT = '/work/project';
const STATUS = ['  Model-X default · /work/project…', '  ? for shortcuts                                      ⚠ 1 warning · f2 to view'];
const COMPOSER = '› Ask Codex to do anything';

/** The screen of a session that is idle: banner, composer, status rows. */
const idle = (): string[] => ['', '  >_ Codex', `     ${PROJECT}`, '', '', '', '', COMPOSER, '', ...STATUS];

interface CommandOptions {
  command?: string;
  reason?: string;
  marked?: 1 | 2 | 3;
  /** Option 2 breaks onto a second row, as in a narrow window. */
  wrapped?: boolean;
  pad?: number;
}

function commandApproval(options: CommandOptions = {}): string[] {
  const command = options.command ?? 'touch created.txt';
  const mark = (digit: number): string => (digit === (options.marked ?? 1) ? '› ' : '  ');
  const always = `Yes, and don't ask again for commands that start with \`${command}\``;
  return [
    ...Array<string>(options.pad ?? 0).fill(''),
    `› Run this shell command: ${command}`,
    '',
    `• Running ${command}`,
    '',
    '',
    '  Would you like to run the following command?',
    '',
    '  Environment: local',
    '',
    `  Reason: ${options.reason ?? `Allow \`${command}\` to write in the read-only workspace?`}`,
    '',
    `  $ ${command}`,
    '',
    '',
    `${mark(1)}1. Yes, proceed (y)`,
    ...(options.wrapped === false ? [`${mark(2)}2. ${always} (p)`] : [`${mark(2)}2. ${always}`, '     (p)']),
    `${mark(3)}3. No, and tell Codex what to do differently (esc)`,
    '',
    '  Press enter to confirm or esc to cancel',
  ];
}

function patchApproval(path = `${PROJECT}/hello.txt`): string[] {
  return [
    '  tool only.',
    '',
    '',
    '• Added hello.txt (+1 -0)',
    '    1 +hi',
    '    + Show details',
    '',
    '',
    '  Would you like to make the following edits?',
    '',
    '  Description: Apply proposed file edits',
    '  Destination:',
    `  ${path}`,
    '',
    '',
    '› 1. Yes, proceed (y)',
    "  2. Yes, and don't ask again for these files (a)",
    '  3. No, and tell Codex what to do differently (esc)',
    '',
    '  Press enter to confirm or esc to cancel',
  ];
}

interface QuestionOptions {
  question?: string;
  index?: number;
  total?: number;
  labels?: string[];
  descriptions?: string[];
  marked?: number;
  hint?: string[];
  /** Rows between the options and the hint (the notes field). */
  notes?: string[];
}

function question(options: QuestionOptions = {}): string[] {
  const labels = options.labels ?? ['Red (Recommended)', 'Green', 'Blue', 'None of the above'];
  const descriptions = options.descriptions ?? ['Select red.', 'Select green.', 'Select blue.', 'Optionally, add details in notes (tab)'];
  const width = Math.max(...labels.map((label) => label.length)) + 2;
  const total = options.total ?? 1;
  return [
    `  >_ Codex`,
    `     ${PROJECT}`,
    '',
    '› Ask me which color I prefer.',
    '',
    '',
    `  Question ${options.index ?? 1}/${total} (${total - (options.index ?? 1) + 1} unanswered)`,
    `  ${options.question ?? 'Which color do you prefer?'}`,
    '',
    ...labels.map((label, at) => `  ${at === (options.marked ?? 0) ? '› ' : '  '}${at + 1}. ${label.padEnd(width)}${descriptions[at]}`),
    '',
    ...(options.notes ?? []),
    ...(options.hint ?? ['  tab to add notes | enter to submit answer | esc to interrupt']),
    '',
  ];
}

const colorNotes = (text: string): string[] => ['  › ' + text, ''];

const answered = (): string[] => [
  '  >_ Codex',
  `     ${PROJECT}`,
  '',
  '› Ask me which color I prefer.',
  '',
  '• Questions 1/1 answered',
  '  • Which color do you prefer?',
  '    answer: None of the above',
  '    note: purple please',
  '',
  '  Worked for 10s • 12:00',
  '',
  COMPOSER,
  '',
  ...STATUS,
];

const answeredTwo = (): string[] => [
  '  >_ Codex',
  `     ${PROJECT}`,
  '',
  '› Ask me which color and which size I prefer.',
  '',
  '• Questions 2/2 answered',
  '  • Which color do you prefer?',
  '    answer: Green',
  '  • Which size do you prefer?',
  '    answer: Large',
  '',
  '  Worked for 12s • 12:00',
  '',
  COMPOSER,
  '',
  ...STATUS,
];

const hooksMenu = (extra = 0): string[] => [
  '',
  '  Hooks need review',
  '  2 hooks are new or changed.',
  '  Hooks can run outside the sandbox after you trust them.',
  '',
  '',
  '› 1. Review hooks',
  '  2. Trust all and continue',
  "  3. Continue without trusting (hooks won't run)",
  '',
  '  enter confirm · esc skip',
  ...Array<string>(extra).fill(''),
];

const trustFolder = (): string[] => [
  '',
  '  Folder access',
  `  ${PROJECT}`,
  '',
  '  Trust this folder? Codex can read, edit, and run files here, subject to your',
  '  permission settings. Folder settings can run code automatically, even',
  '  without a model request. Continue only if you trust these files. Your trust',
  '  decision will be saved.',
  '',
  '› 1. Trust and continue',
  '  2. Quit',
  '',
  '  enter continue · esc quit',
];

const QUEUE = '• Queued follow-up inputs';
const PROMPT_LINES = ['› Ask two questions: which color I prefer, and any shade details.', '', '', '? Which color do you prefer?', '', '  • red', '  • green', '  • blue', '', '? Any shade details?', ''];
const FOOTER_FIRST = '  enter submit   ⌃] skip   ⇧→ main prompt   ⇧← next question';
const FOOTER_LAST = '  enter submit   ⌃] skip   ⇧→ prev question';
const FOOTER_SINGLE = '  enter submit   ⌃] skip   ⇧→ main prompt';

const followUpColor = (input: { marked: number; fourth: string }): string[] => [
  ...PROMPT_LINES, '◦ Working (4s • esc to interrupt)', '', QUEUE, '', '', '  1 of 2', '  Which color do you prefer?', '',
  ...['red', 'green', 'blue'].map((label, at) => `  ${at === input.marked ? '› ' : '  '}${at + 1}. ${label}`),
  `  ${input.marked === 3 ? '› ' : '  '}4. ${input.fourth}`, '', FOOTER_FIRST, '',
];

const followUpShade = (text: string): string[] => [
  ...PROMPT_LINES, '◦ Working (5s • esc to interrupt)', '', QUEUE, '', '', '  2 of 2', '', '  Any shade details?', '', `  ${text}`, '', FOOTER_LAST, '',
];

const followUpCollapsed = (): string[] => [
  ...PROMPT_LINES, '• Working (3s • esc to interrupt)', '', QUEUE, '  ? 2 questions', '    ⇧← to answer', '', '', COMPOSER, '',
  '  Model-X low · Context 95% left · 33.1K in',
  '  ? for shortcuts                                     ⚠ 3 warnings · f2 to view',
];

const RULE = '─'.repeat(120);
const FRAMED_TITLE = [
  '  Is there a sample dataset we can use to run the build and produce the report, and test access to the stand to',
  '  check the result? If there is, send them here. The other sections are checked in parallel.',
];

const framedCollapsed = (): string[] => [
  '  /status - show current session configuration',
  '  /model - choose what model to use',
  '',
  '',
  '› Probe: ask one question without options, then wait.',
  '',
  '? ' + FRAMED_TITLE[0]!.trim(),
  '  ' + FRAMED_TITLE[1]!.trim(),
  '',
  '• Starting MCP servers (1/2): demo (7s • esc to interrupt)',
  '',
  QUEUE,
  '  ? 1 question',
  '    ⇧← to answer',
  '',
  RULE,
  COMPOSER,
  RULE,
  '  Model-X low · Context 96% left · 31.5K in · 109 out',
  '  ← for agents · ? for shortcuts                                                              ⚠ 2 warnings · f2 to view',
];

const framedOpen = (): string[] => [
  '',
  '',
  '› Probe: ask one question without options, then wait.',
  '',
  '? ' + FRAMED_TITLE[0]!.trim(),
  '  ' + FRAMED_TITLE[1]!.trim(),
  '',
  '    ▸ Running sleep 75',
  '',
  '• Working (30s • esc to interrupt) · 1 background terminal running',
  '',
  QUEUE,
  '',
  '',
  ...FRAMED_TITLE,
  '',
  '  Type your answer',
  '',
  FOOTER_SINGLE,
];

const framedDismissed = (): string[] => [
  '  /status - show current session configuration',
  '',
  '? Check A: create the sample dataset on the stand?',
  '',
  '? Check B: remove the sample dataset afterwards?',
  '    ▸ Running sleep 60',
  '',
  '',
  '› Probe note: plain message from the main composer.',
  '',
  '',
  '◦ Working (30s • esc to interrupt) · 1 background terminal running',
  '',
  RULE,
  COMPOSER,
  RULE,
  '  Model-X low · Context 96% left · 94.5K in · 187 out',
  '  ← for agents · ? for shortcuts                                                              ⚠ 3 warnings · f2 to view',
];

/** The questions were asked and the turn is over: the text is in the history, no queue and no editor. */
const afterTurn = (): string[] => [
  '  >_ Codex',
  `     ${PROJECT}`,
  '',
  '› Ask which color I prefer (red, green, blue), then stop.',
  '',
  '• I will ask for your color preference.',
  '',
  '? Which color do you prefer?',
  '',
  '  • Red',
  '  • Green',
  '  • Blue',
  '',
  '  Worked for 6s • 12:00',
  '',
  '',
  COMPOSER,
  '',
  '  Model-X low · Context 95% left',
  '  ? for shortcuts                                                                             ⚠ 4 warnings · f2 to view',
];

const narrowQuestion = (): string[] => [
  '',
  '  Question 1/1 (1 unanswered)',
  '  Which deployment strategy should we use for the staging',
  '  environment next week?',
  '',
  '  › 1. Blue-green deployment             Blue-green',
  '       (Recommended)                     deployment with a',
  '                                         gradual traffic',
  '                                         shift',
  '    2. Rolling update                    Rolling update',
  '                                         across all nodes',
  '    3. Canary release                    Canary release to',
  '                                         one percent of',
  '                                         users',
  '    4. None of the above                 Optionally, add',
  '                                         details in notes',
  '',
  '  option 1/4 | tab to add notes | enter to submit answer',
  '  esc to interrupt',
  '',
];

const narrowCommand = (): string[] => [
  '',
  '  Would you like to run the following command?',
  '',
  '  Environment: local',
  '',
  '  Reason: Do you want to allow this touch command to write',
  '  in the workspace?',
  '',
  '  $ touch',
  '  a_very_long_file_name_that_forces_the_command_to_wrap_in',
  '  _a_narrow_window_0123456789.txt',
  '',
  '',
  '› 1. Yes, proceed (y)',
  '  2. Yes, and don\'t ask again for commands that start with',
  '     `touch',
  '     a_very_long_file_name_that_forces_the_command_to_wrap_i',
  '     n_a_narrow_window_0123456789.txt` (p)',
  '↓',
  '  Press enter to confirm or esc to cancel',
];

const twoQuestions = (at: 1 | 2): string[] =>
  question({
    index: at,
    total: 2,
    question: at === 1 ? 'Which color do you prefer?' : 'Which size do you prefer?',
    labels: at === 1 ? ['Red (Recommended)', 'Green', 'Blue', 'None of the above'] : ['Small (Recommended)', 'Large', 'None of the above'],
    descriptions: at === 1 ? ['Choose red.', 'Choose green.', 'Choose blue.', 'Optionally, add details in notes (tab)'] : ['Choose small.', 'Choose large.', 'Optionally, add details in notes (tab)'],
    hint: ['  tab to add notes | enter to submit ' + (at === 1 ? 'answer' : 'all') + ' | ←/→ to navigate questions', '  esc to interrupt'],
  });

/** After a cancelled command: the history says so, the composer is free. */
const afterCommand = (text: string): string[] => ['  >_ Codex', `     ${PROJECT}`, '', '› Run this shell command: touch d1.txt', '', text, '', '', COMPOSER, '', ...STATUS];

const SCREENS: Record<string, () => string[]> = {
  'idle-80x24': idle,
  'command-approval-80x24': () => commandApproval(),
  'command-approval-120x40': () => commandApproval({ wrapped: false, reason: 'Allow touch created.txt to write in the read-only workspace?', pad: 12 }),
  'command-approval-second-selected-80x24': () => commandApproval({ marked: 2 }),
  'command-approval-reason-wrapped-80x24': () =>
    commandApproval({ command: 'touch c1.txt', wrapped: false, reason: 'May I run `touch c1.txt` with write access? The workspace sandbox is\n  read-only.' }).flatMap((row) => row.split('\n')),
  'command-approval-narrow-60x20': narrowCommand,
  'command-before-3-80x24': () => commandApproval({ command: 'touch d1.txt', wrapped: false }),
  'command-approved-120x40': () => afterCommand('✔ You approved codex to run touch d1.txt this time'),
  'command-after-3-80x24': () => afterCommand('✗ You canceled the request to run touch d1.txt'),
  'patch-approval-80x24': () => patchApproval(),
  'patch-approval-long-path-80x24': () => patchApproval(`${PROJECT}/some/very/long/dir/na\n  me/p1.txt`).flatMap((row) => row.split('\n')),
  'patch-after-3-80x24': () => afterCommand('✗ You canceled the request to edit hello.txt'),
  'question-options-80x24': () => question({ descriptions: ['Select red as your preferred color.', 'Select green as your preferred color.', 'Select blue as your preferred color.', 'Optionally, add details in notes (tab)'] }),
  'question-options-120x40': () => question({ descriptions: ['Choose red.', 'Choose green.', 'Choose blue.', 'Optionally, add details in notes (tab)'] }),
  'question-options-narrow-60x20': narrowQuestion,
  'question-other-selected-80x24': () => question({ marked: 3 }),
  'question-notes-open-80x24': () => question({ marked: 3, notes: colorNotes('Add notes'), hint: ['  tab or esc to clear notes | enter to submit answer'] }),
  'question-notes-typed-80x24': () => question({ marked: 3, notes: colorNotes('purple please'), hint: ['  tab or esc to clear notes | enter to submit answer'] }),
  'question-answered-80x24': answered,
  'question-two-first-80x24': () => twoQuestions(1),
  'question-two-second-80x24': () => twoQuestions(2),
  'question-two-answered-80x24': answeredTwo,
  'hooks-trust-80x24': () => hooksMenu(),
  'hooks-trust-120x40': () => hooksMenu(20),
  'trust-folder-80x24': trustFolder,
  'follow-up-collapsed-80x24': followUpCollapsed,
  'follow-up-open-80x24': () => followUpColor({ marked: 0, fourth: 'Other' }),
  'follow-up-open-120x40': () => followUpColor({ marked: 0, fourth: 'Other' }),
  'follow-up-other-120x40': () => followUpColor({ marked: 3, fourth: 'Other' }),
  'follow-up-typed-120x40': () => followUpColor({ marked: 3, fourth: 'purple please' }),
  'follow-up-long-80x24': () => followUpColor({ marked: 3, fourth: '[Pasted Content 1400 chars]' }),
  'follow-up-free-80x24': () => followUpShade('Type your answer'),
  'follow-up-free-typed-80x24': () => followUpShade('very light purple'),
  'follow-up-framed-collapsed-120x40': framedCollapsed,
  'follow-up-framed-open-120x40': framedOpen,
  'follow-up-framed-dismissed-120x40': framedDismissed,
  'follow-up-after-turn-120x40': afterTurn,
};

/** Rows of a synthetic screen by name; an unknown name is a mistake in the test. */
export function codexScreen(name: string): string[] {
  const build = SCREENS[name];
  if (build === undefined) throw new Error(`no synthetic Codex screen: ${name}`);
  return build();
}
