import { describe, expect, it } from 'vitest';
import { METHODS } from './methods.js';
import { isRemoteForbidden } from './remote/allowlist.js';
import { taskFlowMethodSchemas } from './task-flow.js';

describe('task flow protocol', () => {
  it('announces every method and keeps all of them away from the phone', () => {
    for (const name of Object.keys(taskFlowMethodSchemas)) {
      expect(Object.keys(METHODS)).toContain(name);
      expect(isRemoteForbidden(name)).toBe(true);
    }
  });

  it('takes a moved branch only together with what to continue from', () => {
    const sha = 'a'.repeat(40);
    const back = { projectId: 'p', commandId: 'c', taskId: 't', runId: 'r', codeSha: sha, criteriaVersion: 1, version: 1, column: 'review', remark: 'Fix' };
    const ok = (extra: object) => taskFlowMethodSchemas['tasks.flow.return'].safeParse({ ...back, ...extra }).success;
    expect([ok({}), ok({ branchSha: sha, from: 'branch' }), ok({ branchSha: null, from: 'checked' })]).toEqual([true, true, true]);
    for (const extra of [{ branchSha: sha }, { from: 'checked' }, { branchSha: null, from: 'branch' }, { remark: ' ' }, { codeSha: 'HEAD' }, { actor: 'human' }]) expect(ok(extra), JSON.stringify(extra)).toBe(false);
  });

  it('правят предложение со всеми этапами изменения, а этап анализа в идущее изменение не добавить', () => {
    const stages = ['plan', 'split', 'develop', 'test', 'review', 'report'];
    const command = { projectId: 'p', commandId: 'c', taskId: 't' };
    const edit = { ...command, version: 1, content: { title: 'T', route: 'change', criteria: [], stages: stages.map(stage => ({ stage, agent: 'a', spares: [], why: '', namedByHuman: false })) } };
    expect(taskFlowMethodSchemas['tasks.flow.edit'].safeParse(edit).success).toBe(true);
    const talked = [...Array.from({ length: 3 }, () => ({ ...edit.content.stages[0]!, stage: 'discuss' })), ...edit.content.stages];
    expect(taskFlowMethodSchemas['tasks.flow.edit'].safeParse({ ...edit, content: { ...edit.content, route: 'analysis-change', stages: talked } }).success).toBe(true);
    const change = (stage: string) => taskFlowMethodSchemas['tasks.flow.change'].safeParse({ ...command, runId: 'r', attemptId: null, stages: [{ stage, was: null, agent: 'a' }] }).success;
    expect([...stages, 'discuss', 'findings'].filter(change)).toEqual(stages);
  });
});
