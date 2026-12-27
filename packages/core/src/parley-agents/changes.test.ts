import { afterEach, describe, expect, it } from 'vitest';
import { openMemoryDb } from '../work/db.js';
import { AGENT_CHANGE_PROPOSALS_MAX, dropAgentChange, finishAgentChange, listAgentChanges, loseAgentChange, proposeAgentChange, startAgentChange, type NewAgentChange } from './changes.js';

let db = openMemoryDb();
afterEach(() => { db.close(); db = openMemoryDb(); });

const change = (over: Partial<NewAgentChange> = {}): NewAgentChange => ({
  action: 'edit', object: 'agent', objectId: 'reviewer', method: 'agents.save', params: { stem: 'reviewer', name: 'New' }, before: { file: 'old' },
  why: 'asked', by: { projectPath: '/projects/alpha', workId: 'w-1', sessionId: 's-1' }, ...over,
});

describe('agent_changes', () => {
  it('начатое действие закрывается с номером записи и отпечатком', () => {
    const { id } = startAgentChange(change({ objectId: null }), 'do it', db);
    expect(listAgentChanges('running', db)).toMatchObject([{ id: 'chg-01', objectId: null, request: 'do it', before: { file: 'old' }, afterSeen: null }]);
    finishAgentChange(id, { objectId: 'sch', afterSeen: 'abc', result: null }, db);
    expect(listAgentChanges(undefined, db)).toMatchObject([{ id, state: 'applied', objectId: 'sch', afterSeen: 'abc', result: null }]);
    // Закрытую строку не удалить и не потерять.
    dropAgentChange(id, db);
    loseAgentChange(undefined, db);
    expect(listAgentChanges('applied', db)).toHaveLength(1);
  });

  it('несделанное удаляется, оборванное становится неизвестным; номера не повторяются', () => {
    dropAgentChange(startAgentChange(change(), 'x', db).id, db);
    expect(listAgentChanges(undefined, db)).toEqual([]);
    const second = startAgentChange(change(), 'x', db).id;
    const third = startAgentChange(change(), 'x', db).id;
    expect([second, third]).toEqual(['chg-02', 'chg-03']);
    loseAgentChange(second, db);
    expect(listAgentChanges(undefined, db).map((row) => row.state)).toEqual(['running', 'unknown']);
    loseAgentChange(undefined, db);
    expect(listAgentChanges('unknown', db)).toHaveLength(2);
  });

  it('одинаковое предложение одно, ждущих не больше предела', () => {
    const first = proposeAgentChange(change(), 'asked', db)!;
    expect(first).toMatchObject({ duplicate: false, change: { state: 'proposed', reason: 'asked', request: null } });
    expect(proposeAgentChange(change({ why: 'again' }), 'not-confirmed', db)).toMatchObject({ duplicate: true, change: { id: first.change.id } });
    for (let n = 1; n < AGENT_CHANGE_PROPOSALS_MAX; n += 1) proposeAgentChange(change({ params: { n } }), 'asked', db);
    expect(proposeAgentChange(change({ params: { n: 'last' } }), 'asked', db)).toBeNull();
    expect(proposeAgentChange(change(), 'asked', db)).toMatchObject({ duplicate: true });
  });
});
