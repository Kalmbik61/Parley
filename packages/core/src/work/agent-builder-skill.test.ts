/**
 * Скилл `parley-agent-builder` (план агентов, 5.3): frontmatter по спецификации Agent Skills, английский текст до 120
 * строк, инструмент и группы — существующие, пределы — из `file.ts`, имена инструментов запуска — из `run-tools.ts`.
 */
import { describe, expect, it } from 'vitest';
import { TOOLS } from '../mcp/tools.js';
import {
  AGENT_DESCRIPTION_MAX,
  AGENT_FILE_STEM,
  AGENT_INSTRUCTIONS_MAX_BYTES,
  AGENT_NAME_MAX,
  AGENT_TOOL_GROUPS,
  parseAgentFile,
} from '../parley-agents/file.js';
import { AGENT_RUN_TOOL_NAMES } from '../parley-agents/run-tools.js';
import { parseMarkdownFrontmatter } from '../skills/frontmatter.js';
import { AGENT_BUILDER_SKILL_MD, AGENT_BUILDER_SKILL_NAME } from './agent-builder-skill.js';

const lines = AGENT_BUILDER_SKILL_MD.split('\n');
const body = lines.slice(lines.indexOf('---', 1) + 1).join('\n');

function description(): string {
  const metadata = parseMarkdownFrontmatter(AGENT_BUILDER_SKILL_MD);
  if (metadata.status !== 'valid') throw new Error('frontmatter не разобрался');
  return String(metadata.data['description']);
}

describe('скилл parley-agent-builder: frontmatter', () => {
  it('только name и description; имя — как каталог навыка', () => {
    const metadata = parseMarkdownFrontmatter(AGENT_BUILDER_SKILL_MD);
    expect(metadata.status).toBe('valid');
    if (metadata.status !== 'valid') return;
    expect(metadata.data).toEqual({ name: AGENT_BUILDER_SKILL_NAME, description: expect.any(String) });
    expect(AGENT_BUILDER_SKILL_NAME).toBe('parley-agent-builder');
  });

  it('описание до 300 символов и говорит «когда»: свой агент человека, propose_agent', () => {
    expect(description().length).toBeLessThanOrEqual(300);
    for (const word of ['agent of their own', 'propose_agent']) expect(description(), word).toContain(word);
  });
});

describe('скилл parley-agent-builder: тело', () => {
  it('английский текст, тело до 120 строк, без слов, которых избегает репозиторий', () => {
    expect(AGENT_BUILDER_SKILL_MD).not.toMatch(/[А-Яа-яЁё]/);
    expect(body.trim().split('\n').length).toBeLessThanOrEqual(120);
    for (const word of ['never', 'dangerous', 'yolo', 'full-auto', 'danger-full', 'hooks']) {
      expect(AGENT_BUILDER_SKILL_MD, word).not.toContain(word);
    }
  });

  it('называет propose_agent, он есть среди инструментов сессии, и все его свойства', () => {
    const tool = TOOLS.find((item) => item.name === 'propose_agent');
    expect(tool).toBeDefined();
    expect(body).toContain('`propose_agent`');
    for (const property of Object.keys(tool?.inputSchema.properties ?? {})) expect(body, property).toContain(`\`${property}\``);
  });

  it('предложение описывает работу; режим, провайдер и расписание необязательны, цвет остаётся за формой', () => {
    expect(body).toContain('Each agent has a mode, which the human chooses in the form');
    for (const mode of ['Reads and reports', 'Works in a session', 'Works on its own']) {
      expect(body, mode).toContain(mode);
    }
    expect(body).toContain('The proposal describes the work the agent should do.');
    expect(body).toContain('does not grant full access');
    expect(body).toContain('The form writes `mode`, `color` and `provider`. No other front matter keys are allowed.');
  });

  it('ограничение на изменение файлов относится только к Reads-and-reports', () => {
    expect(body).toContain('A Reads-and-reports run does not change files or run commands');
    expect(body).not.toContain('A run does not change files');
  });

  it('группы инструментов — из AGENT_TOOL_GROUPS, ключи заголовка и пределы — из file.ts', () => {
    for (const group of AGENT_TOOL_GROUPS) expect(body, group).toContain(`\`${group}\``);
    for (const key of ['name', 'description', 'tools']) expect(body, key).toContain(`\`${key}\``);
    expect(body).toContain(`up to ${AGENT_NAME_MAX} characters`);
    expect(body).toContain(`up to ${AGENT_DESCRIPTION_MAX} characters`);
    expect(body).toContain(`up to ${AGENT_INSTRUCTIONS_MAX_BYTES / 1024} KB`);
    expect(body).toContain('up to 64 characters');
    expect(AGENT_FILE_STEM.test('a'.repeat(64))).toBe(true);
    expect(AGENT_FILE_STEM.test('a'.repeat(65))).toBe(false);
  });

  it('упомянутые инструменты запуска существуют, а все инструменты запуска названы', () => {
    const mentioned = [...body.matchAll(/`([a-z]+_[a-z]+|finish)`/g)].map((match) => match[1] as string);
    const runNames = new Set(AGENT_RUN_TOOL_NAMES);
    for (const name of AGENT_RUN_TOOL_NAMES) expect(body, name).toContain(`\`${name}\``);
    for (const name of mentioned.filter((item) => runNames.has(item) || item === 'finish')) expect(runNames, name).toContain(name);
  });

  it('исходы запуска названы', () => {
    for (const outcome of ['done', 'nothing', 'needs_human', 'failed', 'interrupted']) expect(body, outcome).toContain(`\`${outcome}\``);
  });

  it('пример файла из скилла разбирается как файл агента', () => {
    const example = /```\n(---[\s\S]*?\n---\n[\s\S]*?)\n```/.exec(body)?.[1];
    expect(example).toBeDefined();
    const parsed = parseAgentFile('commit-watcher.md', `${example}\n`);
    expect(parsed.status).toBe('valid');
  });

  it('граница: файл создаёт только окно, агент в дом Parley не пишет', () => {
    for (const phrase of ['created only by the window', 'on the human\'s word', 'do not look for another way', 'Agents tab']) {
      expect(body, phrase).toContain(phrase);
    }
  });
});
