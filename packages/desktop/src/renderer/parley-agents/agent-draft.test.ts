// @vitest-environment node
// Черновик без DOM, а полный рантайм @parley/core под jsdom не грузится (mcp-config.ts требует URL со схемой file).
import { describe, expect, it } from 'vitest';
import { agentFileText, parseAgentFile } from '@parley/core';
import { AGENT_DESCRIPTION_MAX, AGENT_INSTRUCTIONS_MAX_BYTES, AGENT_NAME_MAX, agentStem, draftProblem, type AgentDraft } from './agent-draft.js';

const ok: AgentDraft = { stem: 'watcher', name: 'Watcher', description: 'Watches things', tools: ['files'], instructions: 'Look around.\n' };
const with_ = (patch: Partial<AgentDraft>): AgentDraft => ({ ...ok, ...patch });
/** Принимает ли файл агента ядро: тот же текст, что запишет хост. */
const coreAccepts = (draft: AgentDraft): boolean => {
  const text = agentFileText({ name: draft.name.trim(), description: draft.description.trim(), tools: draft.tools as never, instructions: draft.instructions });
  return parseAgentFile(`${draft.stem}.md`, text).status === 'valid';
};

describe('agentStem', () => {
  it('имя файла из имени агента: нижний регистр, дефисы, без краёв', () => {
    expect(agentStem('Code Reviewer!')).toBe('code-reviewer');
    expect(agentStem('  --Night_Watch--  ')).toBe('night-watch');
  });
  it('из имени без латиницы и цифр основы нет', () => {
    expect(agentStem('Страж')).toBe('');
  });
  it('обрезается до 64 знаков без хвостового дефиса', () => {
    const stem = agentStem(`${'a'.repeat(63)} b`);
    expect(stem.length).toBeLessThanOrEqual(64);
    expect(stem.endsWith('-')).toBe(false);
  });
});

describe('draftProblem', () => {
  it('верный черновик — без причины', () => { expect(draftProblem(ok)).toBeNull(); });
  it.each([
    ['nameRequired', { name: '   ' }],
    ['nameTooLong', { name: 'n'.repeat(AGENT_NAME_MAX + 1) }],
    ['nameInvalid', { name: 'two\nlines' }],
    ['nameInvalid', { name: 'sep arator' }],
    ['stemInvalid', { stem: '' }],
    ['stemInvalid', { stem: '-x' }],
    ['stemInvalid', { stem: 'a/b' }],
    ['stemInvalid', { stem: 'a'.repeat(65) }],
    ['descriptionTooLong', { description: 'd'.repeat(AGENT_DESCRIPTION_MAX + 1) }],
    ['descriptionInvalid', { description: 'a\tb' }],
    ['instructionsRequired', { instructions: ' \n ' }],
    ['instructionsTooLong', { instructions: 'x'.repeat(AGENT_INSTRUCTIONS_MAX_BYTES + 1) }],
  ] as const)('%s', (problem, patch) => { expect(draftProblem(with_(patch))).toBe(problem); });

  it('пустое описание и отсутствие stem для нового агента допустимы', () => {
    expect(draftProblem({ name: 'Watcher', description: '', tools: [], instructions: 'Look.' })).toBeNull();
    expect(draftProblem({ name: 'Watcher', description: '   ', tools: [], instructions: 'Look.' })).toBeNull();
  });

  const BIDI = ['‪', '‫', '‬', '‭', '‮', '⁦', '⁧', '⁨', '⁩'];
  it('знаки направления в имени и описании отвергаются так же, как в core', () => {
    for (const ch of BIDI) {
      expect(draftProblem(with_({ name: `A${ch}B` })), ch.charCodeAt(0).toString(16)).toBe('nameInvalid');
      expect(draftProblem(with_({ description: `A${ch}B` })), ch.charCodeAt(0).toString(16)).toBe('descriptionInvalid');
      expect(coreAccepts(with_({ name: `A${ch}B` }))).toBe(false);
      expect(coreAccepts(with_({ description: `A${ch}B` }))).toBe(false);
    }
  });
  it('U+200E, U+200F, арабский и иврит допустимы; тело инструкций не затронуто', () => {
    const rtl = with_({ name: 'A‎B‏', description: 'مراجع סוכן' });
    expect(draftProblem(rtl)).toBeNull();
    expect(coreAccepts(rtl)).toBe(true);
    for (const ch of BIDI) expect(draftProblem(with_({ instructions: `Do${ch}work` }))).toBeNull();
  });
  it('имя и описание считаются без крайних пробелов', () => {
    expect(draftProblem(with_({ name: ` ${'n'.repeat(AGENT_NAME_MAX)} `, description: ` ${'d'.repeat(AGENT_DESCRIPTION_MAX)} ` }))).toBeNull();
  });
  it('предел инструкций — в байтах, а не в знаках', () => {
    const half = 'я'.repeat(AGENT_INSTRUCTIONS_MAX_BYTES / 2);
    expect(draftProblem(with_({ instructions: half }))).toBeNull();
    expect(draftProblem(with_({ instructions: `${half}я` }))).toBe('instructionsTooLong');
  });
});

describe('пределы совпадают с core', () => {
  it('на границе черновик и ядро согласны: верный проходит у обоих, лишний знак отвергают оба', () => {
    const edges: Array<Partial<AgentDraft>> = [
      { name: 'n'.repeat(AGENT_NAME_MAX) },
      { description: 'd'.repeat(AGENT_DESCRIPTION_MAX) },
      { instructions: 'x'.repeat(AGENT_INSTRUCTIONS_MAX_BYTES) },
      { instructions: 'я'.repeat(AGENT_INSTRUCTIONS_MAX_BYTES / 2) },
      { stem: 'a'.repeat(64) },
    ];
    for (const edge of edges) {
      const draft = with_(edge);
      expect(draftProblem(draft) === null, JSON.stringify(Object.keys(edge))).toBe(true);
      expect(coreAccepts(draft)).toBe(true);
    }
    const over: Array<Partial<AgentDraft>> = [
      { name: 'n'.repeat(AGENT_NAME_MAX + 1) },
      { description: 'd'.repeat(AGENT_DESCRIPTION_MAX + 1) },
      { instructions: 'x'.repeat(AGENT_INSTRUCTIONS_MAX_BYTES + 1) },
      { instructions: `${'я'.repeat(AGENT_INSTRUCTIONS_MAX_BYTES / 2)}я` },
      { stem: 'a'.repeat(65) },
      { name: 'a\nb' },
      { description: 'a b' },
    ];
    for (const edge of over) {
      const draft = with_(edge);
      expect(draftProblem(draft) !== null, JSON.stringify(edge).slice(0, 40)).toBe(true);
      expect(coreAccepts(draft), JSON.stringify(edge).slice(0, 40)).toBe(false);
    }
  });
});
