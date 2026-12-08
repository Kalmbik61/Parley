import { describe, expect, it } from 'vitest';
import { RUN_TOKEN_PREFIX, RUN_TOOL_CALLS_MAX, createRunTokens, type RunAdmission } from './run-tokens.js';

const admission = (runId: string, tools: string[] = ['read_file', 'finish']): RunAdmission => ({ runId, agent: 'reviewer', projectPath: '/work/app', tools });

describe('токены запусков агентов', () => {
  it('токен — префикс и 64 hex-знака; у каждого запуска свой, и он ведёт к своей записи допуска', () => {
    const tokens = createRunTokens();
    const a = tokens.issue(admission('run-a'));
    const b = tokens.issue(admission('run-b', ['finish']));
    expect(a).toMatch(new RegExp(`^${RUN_TOKEN_PREFIX}[0-9a-f]{64}$`));
    expect(a).not.toBe(b);
    expect(tokens.admissionOf(a)).toEqual(admission('run-a'));
    expect(tokens.admissionOf(b)?.tools).toEqual(['finish']);
    expect(tokens.admissionOf('run_unknown')).toBeNull();
    expect(tokens.admissionOf('')).toBeNull();
  });

  it('допуск неизменяем: правка исходного объекта и списка после выпуска его не меняет', () => {
    const tokens = createRunTokens();
    const source = admission('run-a');
    const token = tokens.issue(source);
    (source.tools as string[]).push('git_log');
    const got = tokens.admissionOf(token);
    expect(got?.tools).toEqual(['read_file', 'finish']);
    expect(Object.isFrozen(got)).toBe(true);
    expect(Object.isFrozen(got?.tools)).toBe(true);
  });

  it('новый токен того же запуска заменяет прежний', () => {
    const tokens = createRunTokens();
    const old = tokens.issue(admission('run-a'));
    const fresh = tokens.issue(admission('run-a'));
    expect(tokens.admissionOf(old)).toBeNull();
    expect(tokens.admissionOf(fresh)?.runId).toBe('run-a');
  });

  it('после отзыва токен ничей, а запись вызова и итога ничего не меняет', () => {
    const tokens = createRunTokens();
    const token = tokens.issue(admission('run-a'));
    // Счёт ведёт reserve, а не recordTool: без резерва вызов в `calls` не попал бы.
    expect(tokens.reserve('run-a')).toBe(true);
    tokens.recordTool('run-a', 'read_file', true);
    tokens.revoke('run-a');
    expect(tokens.admissionOf(token)).toBeNull();
    expect(tokens.reserve('run-a')).toBe(false);
    tokens.recordTool('run-a', 'read_file', true);
    expect(tokens.recordFinish('run-a', { outcome: 'done', summary: 'late' })).toBe(false);
    expect(tokens.peek('run-a')).toEqual({ calls: 1, toolRefs: [{ tool: 'read_file', ok: true, at: expect.any(Number) }], finish: null });
  });

  it('хост записывает вызовы со своим временем; peek не забирает, take забирает один раз', () => {
    let at = 100;
    const tokens = createRunTokens(() => at++);
    tokens.issue(admission('run-a'));
    // Счёт вызовов ведёт reserve до исполнения; recordTool только дописывает ссылку.
    tokens.reserve('run-a');
    tokens.reserve('run-a');
    tokens.recordTool('run-a', 'read_file', true);
    tokens.recordTool('run-a', 'git_log', false);
    const record = tokens.peek('run-a');
    expect(record).toEqual({
      calls: 2,
      toolRefs: [
        { tool: 'read_file', ok: true, at: 100 },
        { tool: 'git_log', ok: false, at: 101 },
      ],
      finish: null,
    });
    // peek отдаёт копию: правка её не меняет записи хоста.
    record.toolRefs.length = 0;
    expect(tokens.peek('run-a').calls).toBe(2);
    expect(tokens.peek('run-a').toolRefs).toHaveLength(2);
    expect(tokens.take('run-a').calls).toBe(2);
    expect(tokens.take('run-a')).toEqual({ calls: 0, toolRefs: [], finish: null });
  });

  it('итог записывается один раз: второй recordFinish — false и прежний итог остаётся', () => {
    const tokens = createRunTokens();
    tokens.issue(admission('run-a'));
    expect(tokens.recordFinish('run-a', { outcome: 'done', summary: 'first' })).toBe(true);
    expect(tokens.recordFinish('run-a', { outcome: 'nothing', summary: 'second' })).toBe(false);
    expect(tokens.peek('run-a').finish).toEqual({ outcome: 'done', summary: 'first' });
  });

  it('запись о запуске, которому токен не выдавался, пуста', () => {
    const tokens = createRunTokens();
    tokens.recordTool('run-x', 'read_file', true);
    expect(tokens.recordFinish('run-x', { outcome: 'done', summary: 's' })).toBe(false);
    expect(tokens.peek('run-x')).toEqual({ calls: 0, toolRefs: [], finish: null });
  });

  it('reserve: растит счётчик до предела, на пределе — false и записи не меняются', () => {
    const tokens = createRunTokens();
    tokens.issue(admission('run-a'));
    for (let i = 0; i < RUN_TOOL_CALLS_MAX - 1; i += 1) expect(tokens.reserve('run-a')).toBe(true);
    expect(tokens.peek('run-a').calls).toBe(RUN_TOOL_CALLS_MAX - 1);
    expect(tokens.reserve('run-a')).toBe(true);
    expect(tokens.reserve('run-a')).toBe(false);
    expect(tokens.reserve('run-a')).toBe(false);
    expect(tokens.peek('run-a')).toEqual({ calls: RUN_TOOL_CALLS_MAX, toolRefs: [], finish: null });
  });

  it('reserve: recordTool вызовы не считает, а после записанного итога резерва нет', () => {
    const tokens = createRunTokens();
    tokens.issue(admission('run-a'));
    tokens.recordTool('run-a', 'read_file', true);
    expect(tokens.peek('run-a').calls).toBe(0);
    expect(tokens.reserve('run-a')).toBe(true);
    expect(tokens.recordFinish('run-a', { outcome: 'done', summary: 's' })).toBe(true);
    expect(tokens.reserve('run-a')).toBe(false);
    expect(tokens.peek('run-a').calls).toBe(1);
  });

  it('reserve: отозванный токен и запуск без токена ничего не резервируют', () => {
    const tokens = createRunTokens();
    expect(tokens.reserve('run-x')).toBe(false);
    expect(tokens.peek('run-x')).toEqual({ calls: 0, toolRefs: [], finish: null });
    tokens.issue(admission('run-a'));
    tokens.revoke('run-a');
    expect(tokens.reserve('run-a')).toBe(false);
    expect(tokens.peek('run-a').calls).toBe(0);
  });
});
