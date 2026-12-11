import { describe, expect, it } from 'vitest';
import type { FeedQuestion } from '@parley/core';
import { codexScreen } from '../../../core/test/codex-screens.js';
import { submitCodexFollowUp } from './codex-follow-up.js';

const shiftLeft = '\x1b[1;2D';
const header = '• Queued follow-up inputs';
const footer = '  enter submit   ⌃] skip   ⇧→ main prompt';
const choices: FeedQuestion = {
  question: 'Which color should we use?', multiSelect: false, header: null,
  options: ['Ocean blue', 'Forest green'].map(label => ({ label, description: null })),
};
const plain: FeedQuestion = { ...choices, question: 'Which size do you prefer?', options: [] };
const collapsed = ['? Some previous question', header, '  ? 1 question · 13s', '    ⇧← to answer', '', '› Ask Codex to do anything', '  ? for shortcuts'];
function editor(question = choices, text = '', position = ''): string[] {
  return [header, '', position, question.question, '',
    ...(question.options.length ? ['  › 1. Ocean blue', '    2. Forest green', '    3. ' + (text || 'Other')] : [text || 'Type your answer']),
    '', footer + (position ? '   ⇧← next question' : '')];
}
function scenario(screens: string[][]) {
  const writes: string[] = [];
  let i = 0;
  return {
    writes,
    io: { read: () => screens[i] ?? [], write: (key: string) => { writes.push(key); i++; }, sleep: async () => {} },
  };
}

describe('submitCodexFollowUp', () => {
  it('opens the advertised queue and chooses the matching label only in its editor', async () => {
    const { writes, io } = scenario([collapsed, editor()]);
    expect(await submitCodexFollowUp(io, choices, 'Forest green', [choices])).toBe(true);
    expect(writes).toEqual([shiftLeft, '2']);
  });

  it('sends the answer when the native editor opens after the old 1.5 s deadline', async () => {
    let elapsed = 0;
    const writes: string[] = [];
    const io = {
      read: () => elapsed < 1_750 ? collapsed : editor(),
      write: (key: string) => { writes.push(key); },
      sleep: async (ms: number) => { elapsed += ms; },
    };
    expect(await submitCodexFollowUp(io, choices, 'Forest green', [choices])).toBe(true);
    expect(writes).toEqual([shiftLeft, '2']);
  });

  it('verifies Other and the entire pasted answer before Enter', async () => {
    const selected = editor().map(line => line.replace('› 1.', '  1.').replace('  3.', '› 3.'));
    const typed = selected.map(line => line.replace('3. Other', '3. 24 items'));
    const { writes, io } = scenario([editor(), selected, typed]);
    expect(await submitCodexFollowUp(io, choices, '24 items', [choices])).toBe(true);
    expect(writes).toEqual(['3', '\x1b[200~24 items\x1b[201~', '\r']);
  });

  it('opens a queued free-text question and moves between verified questions', async () => {
    const { writes, io } = scenario([editor(choices, '', '1 of 2'), editor(plain, '', '2 of 2'), editor(plain, 'Large', '2 of 2')]);
    expect(await submitCodexFollowUp(io, plain, 'Large', [choices, plain])).toBe(true);
    expect(writes).toEqual([shiftLeft, '\x1b[200~Large\x1b[201~', '\r']);
  });

  it.each([
    ['plain prompt', ['› Ask Codex to do anything']],
    ['old queue above approval', [...collapsed, 'Would you like to run the following command?', 'Press enter to confirm or esc to cancel']],
    ['wrong editor', editor(plain)],
    ['changed options', editor().map(line => line.replace('Forest green', 'Yellow'))],
    ['ended editor above a new prompt', [...editor(), '› Ask Codex to do anything']],
  ] as const)('does not send an answer to a %s', async (_name, screen) => {
    const { writes, io } = scenario([[...screen]]);
    expect(await submitCodexFollowUp(io, choices, 'Ocean blue', [choices])).toBe(false);
    expect(writes).toEqual([]);
  });

  it('addresses an identical question only at its verified position', async () => {
    const second = { ...choices };
    const { writes, io } = scenario([editor(choices, '', '1 of 2'), editor(second, '', '2 of 2')]);
    expect(await submitCodexFollowUp(io, second, 'Ocean blue', [choices, second])).toBe(true);
    expect(writes).toEqual([shiftLeft, '1']);
    const ambiguous = scenario([editor()]);
    expect(await submitCodexFollowUp(ambiguous.io, second, 'Ocean blue', [choices, second])).toBe(false);
    expect(ambiguous.writes).toEqual([]);
  });

  it('submits a free-text answer beginning with a numbered list', async () => {
    const { io, writes } = scenario([editor(plain), editor(plain, '1. First item')]);
    expect(await submitCodexFollowUp(io, plain, '1. First item', [plain])).toBe(true);
    expect(writes.at(-1)).toBe('\r');
  });

  it('does not replace a terminal draft or submit after the editor changes', async () => {
    const draft = scenario([editor(plain, 'my draft')]);
    expect(await submitCodexFollowUp(draft.io, plain, 'Large', [plain])).toBe(false);
    expect(draft.writes).toEqual([]);
    const changed = scenario([editor(plain), editor(choices)]);
    expect(await submitCodexFollowUp(changed.io, plain, 'Large', [plain])).toBe(false);
    expect(changed.writes).toEqual(['\x1b[200~Large\x1b[201~']);
  });
});

// Завершённый ход: текст вопроса есть, редактора очереди нет.
it('does not send a queued answer into the completed turn composer', async () => {
  const capture = codexScreen('follow-up-after-turn-120x40');
  const question: FeedQuestion = { ...choices, question: 'Which color do you prefer?',
    options: ['Red', 'Green', 'Blue'].map(label => ({ label, description: null })) };
  const { io, writes } = scenario([capture]);
  expect(await submitCodexFollowUp(io, question, 'Green', [question])).toBe(false);
  expect(writes).toEqual([]);
});

const live = (name: string): string[] => codexScreen(`follow-up-${name}`);
const liveColor: FeedQuestion = { ...choices, question: 'Which color do you prefer?',
  options: ['red', 'green', 'blue'].map(label => ({ label, description: null })) };
const liveShade: FeedQuestion = { ...plain, question: 'Any shade details?' };

describe('follow-up delivery on the two-question queue', () => {
  it('opens the queue, advances to the second question and submits its free text', async () => {
    const { io, writes } = scenario(['collapsed-80x24', 'open-80x24', 'free-80x24', 'free-typed-80x24'].map(live));
    expect(await submitCodexFollowUp(io, liveShade, 'very light purple', [liveColor, liveShade])).toBe(true);
    expect(writes).toEqual([shiftLeft, shiftLeft, '\x1b[200~very light purple\x1b[201~', '\r']);
  });

  it('returns from an already-open second question before selecting a first-question option', async () => {
    const { io, writes } = scenario(['free-80x24', 'open-80x24'].map(live));
    expect(await submitCodexFollowUp(io, liveColor, 'green', [liveColor, liveShade])).toBe(true);
    expect(writes).toEqual(['\x1b[1;2C', '2']);
  });

  it('preserves the Other selection and short-draft submission sequence', async () => {
    const { io, writes } = scenario(['open-120x40', 'other-120x40', 'typed-120x40'].map(live));
    expect(await submitCodexFollowUp(io, liveColor, 'purple please', [liveColor, liveShade])).toBe(true);
    expect(writes).toEqual(['4', '\x1b[200~purple please\x1b[201~', '\r']);
  });

  it('stops after exploring both directions when the target is no longer in the visible queue', async () => {
    const missing: FeedQuestion = { ...liveShade, question: 'No longer queued' };
    const { io, writes } = scenario(['open-80x24', 'free-80x24', 'open-80x24'].map(live));
    expect(await submitCodexFollowUp(io, missing, 'answer', [liveColor, liveShade, missing])).toBe(false);
    expect(writes).toEqual([shiftLeft, '\x1b[1;2C']);
  });

  it('does not submit a long paste whose full text is hidden by Codex', async () => {
    const { io, writes } = scenario(['other-120x40', 'long-80x24'].map(live));
    expect(await submitCodexFollowUp(io, liveColor, 'purple '.repeat(200), [liveColor, liveShade])).toBe(false);
    expect(writes).toEqual(['\x1b[200~' + 'purple '.repeat(200) + '\x1b[201~']);
  });
});

describe('follow-up queue with a framed composer', () => {
  // Synthetic 120x40 screens: the composer sits between two rule rows.
  const framed = (name: string): string[] => codexScreen(`follow-up-framed-${name}`);
  const asked: FeedQuestion = {
    question: 'Is there a sample dataset we can use to run the build and produce the report, and test access to the stand to check the result? If there is, send them here. The other sections are checked in parallel.',
    header: null, options: [], multiSelect: false,
  };
  const answer = 'create it on the stand, access is open';

  it('opens the collapsed queue and submits the verified free-text answer', async () => {
    // The typed frame is the open editor with the draft in place of the placeholder.
    const typed = framed('open-120x40').map(line => line === '  Type your answer' ? '  ' + answer : line);
    const { io, writes } = scenario([framed('collapsed-120x40'), framed('open-120x40'), typed]);
    expect(await submitCodexFollowUp(io, asked, answer, [asked])).toBe(true);
    expect(writes).toEqual([shiftLeft, '\x1b[200~' + answer + '\x1b[201~', '\r']);
  });

  it('writes nothing once a plain message has dismissed the queue', async () => {
    const { io, writes } = scenario([framed('dismissed-120x40')]);
    expect(await submitCodexFollowUp(io, asked, answer, [asked])).toBe(false);
    expect(writes).toEqual([]);
  });
});
