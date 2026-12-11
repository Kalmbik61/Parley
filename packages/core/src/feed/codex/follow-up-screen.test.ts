import { describe, expect, it } from 'vitest';
import { codexScreen } from '../../../test/codex-screens.js';
import { readCodexFollowUpScreen } from './follow-up-screen.js';

const capture = (name: string): string[] => codexScreen(`follow-up-${name}`);

describe('Codex follow-up editor', () => {
  it('recognizes the collapsed queue', () => {
    expect(readCodexFollowUpScreen(capture('collapsed-80x24'))).toBe('collapsed');
  });

  it.each(['open-80x24', 'open-120x40'])('reads the first question in %s', name => {
    expect(readCodexFollowUpScreen(capture(name))).toMatchObject({
      title: 'Which color do you prefer?', options: ['red', 'green', 'blue', 'Other'],
      position: '1 of 2', selected: 0, next: true, previous: false,
    });
  });

  it('reads the second question with a blank line after its position and a previous-question footer', () => {
    expect(readCodexFollowUpScreen(capture('free-80x24'))).toMatchObject({
      title: 'Any shade details?', options: [], input: 'Type your answer',
      position: '2 of 2', next: false, previous: true,
    });
  });

  it('reads the complete short free-text draft', () => {
    expect(readCodexFollowUpScreen(capture('free-typed-80x24'))).toMatchObject({
      title: 'Any shade details?', input: 'very light purple',
    });
  });

  it('rejects a finished editor above a new composer', () => {
    expect(readCodexFollowUpScreen([...capture('free-80x24'), '› New prompt'])).toBeNull();
  });
});

describe('Codex follow-up queue with a framed composer', () => {
  // Synthetic 120x40 screens: the composer sits between two rule rows.
  const framed = (name: string): string[] => codexScreen(`follow-up-framed-${name}`);

  it('recognizes the collapsed queue above a composer framed by rule rows', () => {
    expect(readCodexFollowUpScreen(framed('collapsed-120x40'))).toBe('collapsed');
  });

  it('reads the single free-text question that the collapsed queue opens to', () => {
    expect(readCodexFollowUpScreen(framed('open-120x40'))).toMatchObject({
      title: 'Is there a sample dataset we can use to run the build and produce the report, and test access to the stand to check the result? If there is, send them here. The other sections are checked in parallel.',
      options: [], input: 'Type your answer', position: '', next: false, previous: false,
    });
  });

  it('sees no queue after a plain message dismissed it', () => {
    expect(readCodexFollowUpScreen(framed('dismissed-120x40'))).toBeNull();
  });

  it('still rejects a framed composer that holds an open dialog', () => {
    const lines = framed('collapsed-120x40');
    const status = lines.findLastIndex(line => line.includes('Context') && line.includes('left'));
    // Same row count as the collapsed capture, so only the dialog hint can reject it.
    expect(readCodexFollowUpScreen(lines.map((line, i) => i === status ? '  esc to cancel' : line))).toBeNull();
    expect(readCodexFollowUpScreen(lines.map((line, i) => i === status ? '  hello' : line))).toBe('collapsed');
  });
});
