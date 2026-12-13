import { describe, expect, it } from 'vitest';
import { OwnProjectFileError } from '@parley/core';
import { hostText, storedHostText } from './host-text.js';
import { ownProjectFileText } from './parley-agents/agent-modes.js';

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

  it('текст из записи: ключ и значения дают тот же перевод; чужой ключ и битая запись — null', () => {
    const text = hostText('ownCliExited', { code: 3 });
    expect(storedHostText(JSON.parse(JSON.stringify(text.stored)))!.in('ru')).toBe(text.in('ru'));
    for (const bad of [null, undefined, {}, 'x', { key: 'gone', values: {} }, { key: 'toString', values: {} }]) expect(storedHostText(bad as never)).toBeNull();
  });

  it('файл проекта не дал начать запуск (12.10): каждая причина называет файл на языке окна', () => {
    for (const problem of ['json', 'toml', 'forbids', 'server', 'unsafe'] as const) {
      const text = ownProjectFileText(new OwnProjectFileError(problem, '.codex/config.toml', 'x', 'parley'));
      expect(text.english, problem).toMatch(/^The shared Parley sandbox could not prepare this run: the project file \.codex\/config\.toml /);
      expect(text.in('ru'), problem).toMatch(/^Песочница Parley не смогла подготовить запуск: .*\.codex\/config\.toml/);
    }
  });
});
