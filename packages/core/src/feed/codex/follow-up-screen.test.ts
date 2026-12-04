import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readCodexFollowUpScreen } from './follow-up-screen.js';

const capture = (name: string): string[] => readFileSync(new URL(`./__fixtures__/prompts/follow-up-0.166-${name}.txt`, import.meta.url), 'utf8').split('\n');

describe('Codex 0.166 live follow-up editor', () => {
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
