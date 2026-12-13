import { expect, it } from 'vitest';
import { agentFileText, parseAgentFile, type AgentToolGroup } from './file.js';
import { PARLEY_AGENT_BUILDER_MODES, PARLEY_AGENT_BUILDER_TASK, PARLEY_AGENT_TEMPLATES } from './templates.js';

const CYRILLIC = /[Ѐ-ӿ]/;

it('шаблоны агентов сериализуются и разбираются', () => {
  for (const template of PARLEY_AGENT_TEMPLATES) {
    const text = agentFileText({
      stem: template.id,
      name: template.name,
      description: template.description,
      tools: [...template.tools] as AgentToolGroup[],
      instructions: template.instructions,
      mode: template.mode,
      color: template.color,
    });
    const parsed = parseAgentFile(`${template.id}.md`, text);
    expect(parsed.status).toBe('valid');
    if (parsed.status !== 'valid') continue;
    expect(parsed.agent.stem).toBe(template.id);
    expect(parsed.agent.id).toBe(`parley:${template.id}`);
    expect(parsed.agent.name).toBe(template.name);
    expect(parsed.agent.description).toBe(template.description);
    expect(parsed.agent.mode).toBe(template.mode);
    expect(parsed.agent.color).toBe(template.color);
    expect(parsed.agent.tools).toEqual([...template.tools]);
    expect(parsed.agent.instructions).toBe(template.instructions);
    expect(parsed.agent.instructions.trim().length).toBeGreaterThan(0);
  }
});

it('ровно шесть уникальных id', () => {
  const ids = PARLEY_AGENT_TEMPLATES.map((template) => template.id);
  expect(ids).toHaveLength(6);
  expect(new Set(ids).size).toBe(6);
});

it('порядок макета 2: в первой строке по примеру каждого режима, Bug fixer третий', () => {
  expect(PARLEY_AGENT_TEMPLATES.map((template) => template.id)).toEqual([
    'commit-watcher', 'code-reviewer', 'bug-fixer', 'docs-drift', 'dependency-checker', 'test-gap-finder',
  ]);
  expect(PARLEY_AGENT_TEMPLATES.slice(0, 3).map((template) => template.mode)).toEqual(['reads', 'session', 'own']);
});

it('инструкции на английском и непустые', () => {
  for (const template of PARLEY_AGENT_TEMPLATES) {
    expect(template.instructions.trim().length, template.id).toBeGreaterThan(0);
    expect(CYRILLIC.test(template.instructions), template.id).toBe(false);
  }
});

it('code reviewer запрещает редактирование и работает в сессии', () => {
  const reviewer = PARLEY_AGENT_TEMPLATES.find((template) => template.id === 'code-reviewer');
  expect(reviewer).toBeDefined();
  expect(reviewer!.mode).toBe('session');
  expect(reviewer!.instructions.toLowerCase()).toContain('do not edit files');
});

it('bug fixer работает в собственной копии проекта', () => {
  const fixer = PARLEY_AGENT_TEMPLATES.find((template) => template.id === 'bug-fixer');
  expect(fixer).toBeDefined();
  expect(fixer!.mode).toBe('own');
});

it('dependency checker не требует версий из внешних источников', () => {
  const checker = PARLEY_AGENT_TEMPLATES.find((template) => template.id === 'dependency-checker');
  expect(checker).toBeDefined();
  const instructions = checker!.instructions.toLowerCase();
  expect(instructions).toContain('manifest');
  expect(instructions).toContain('lockfile');
  expect(instructions).toContain('duplicate');
  expect(instructions).toContain('conflict');
  expect(instructions).toContain('import');
  expect(instructions).toContain('do not name');
  expect(instructions).not.toContain('latest available version');
  expect(instructions).not.toContain('find outdated');
});

it('задача builder на английском и описывает один проход', () => {
  expect(PARLEY_AGENT_BUILDER_TASK.trim()).not.toBe('');
  expect(CYRILLIC.test(PARLEY_AGENT_BUILDER_TASK)).toBe(false);
  expect(PARLEY_AGENT_BUILDER_TASK).toContain('parley-agent-builder');
  expect(PARLEY_AGENT_BUILDER_TASK).toContain('at most one question');
  expect(PARLEY_AGENT_BUILDER_TASK).toContain('propose_agent exactly once');
  expect(PARLEY_AGENT_BUILDER_TASK).toContain('report(done)');
  // Окно принимает предложение само: задание перекрывает слова скилла и ответа инструмента о проверке человеком.
  expect(PARLEY_AGENT_BUILDER_TASK).toContain('nobody reviews or edits it first');
  expect(PARLEY_AGENT_BUILDER_TASK).toContain('This overrides');
  expect(PARLEY_AGENT_BUILDER_TASK).not.toContain('The human reviews');
});

it('у каждого режима своя строка задания builder, без кириллицы и переносов', () => {
  const lines = Object.entries(PARLEY_AGENT_BUILDER_MODES);
  expect(lines.map(([mode]) => mode)).toEqual(['reads', 'session', 'own']);
  expect(new Set(lines.map(([, line]) => line)).size).toBe(3);
  for (const [, line] of lines) {
    expect(CYRILLIC.test(line)).toBe(false);
    expect(line).not.toContain('\n');
  }
  // Смысл режимов — как в скилле parley-agent-builder и в правилах копии.
  expect(PARLEY_AGENT_BUILDER_MODES.reads).toContain('no shell');
  expect(PARLEY_AGENT_BUILDER_MODES.session).toContain('card on the board');
  expect(PARLEY_AGENT_BUILDER_MODES.own).toContain('git commands that write');
});
