import { describe, expect, it } from 'vitest';
import { hostText } from './host-text.js';

describe('host texts of agents v2 refusals and hints', () => {
  it.each([
    hostText('agentKimiInstructionsHint'),
    hostText('agentUpdateToRun'),
    hostText('agentAlreadyWorking', { agent: 'Reviewer', card: 'b-031' }),
    hostText('agentDraftLabel'),
    hostText('roleRefusedMissing'),
    hostText('roleRefusedProvider'),
    hostText('roleRefusedPermissions'),
    hostText('roleRefusedContext'),
    hostText('scheduleColumnNeedsSession'),
    hostText('scheduleColumnOwnInProgress'),
    hostText('scheduleColumnTaken'),
    hostText('boardNoColumnRule'),
    hostText('boardRuleProjectAmbiguous'),
    hostText('boardStartFailedNoCause'),
  ])('has a Russian text: $english', (text) => {
    expect(text.in('ru')).toMatch(/[а-яё]/i);
    expect(text.in('en')).toBe(text.english);
  });

  it('names the agent and the card in both languages', () => {
    const text = hostText('agentAlreadyWorking', { agent: 'Reviewer', card: 'b-031' });
    expect(text.english).toBe('Reviewer is already working on b-031');
    expect(text.in('ru')).toBe('Агент Reviewer уже работает над карточкой b-031');
  });
});
