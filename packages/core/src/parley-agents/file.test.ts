import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AGENT_COLORS, AGENT_DOCUMENT_MAX_BYTES, AGENT_INSTRUCTIONS_MAX_BYTES, AGENT_MODES, AGENT_PROVIDER_MAX, agentColor, agentFileText, parseAgentFile, type AgentColor, type AgentFileCode, agentFileUpdate } from './file.js';

const doc = (header: string, body = 'Do the work.\n') => `---\n${header}\n---\n${body}`;
const base = 'name: Watcher\ndescription: Watches things\ntools: [files, git]';
const code = (file: string, text: string): AgentFileCode | 'valid' => {
  const parsed = parseAgentFile(file, text);
  return parsed.status === 'valid' ? 'valid' : parsed.code;
};

it('верный файл читается: поля, id, хеш и тело как есть', () => {
  const parsed = parseAgentFile('watcher.md', doc(base, 'Line one.\r\nLine two.\n'));
  expect(parsed.status).toBe('valid');
  if (parsed.status !== 'valid') return;
  expect(parsed.agent).toMatchObject({ stem: 'watcher', id: 'parley:watcher', name: 'Watcher', description: 'Watches things', tools: ['files', 'git'], instructions: 'Line one.\r\nLine two.\n' });
  expect(parsed.agent.hash).toMatch(/^[0-9a-f]{64}$/);
});

it('отсутствующий tools — пустой список', () => {
  const parsed = parseAgentFile('a.md', doc('name: A\ndescription: B'));
  expect(parsed.status === 'valid' && parsed.agent.tools).toEqual([]);
});

it('ошибки схемы заголовка дают invalid-schema', () => {
  const bad = [
    `${base}\nextra: 1`,
    'name: ""\ndescription: B',
    `name: ${'x'.repeat(81)}\ndescription: B`,
    `name: A\ndescription: ${'y'.repeat(301)}`,
    'name: A\ndescription: B\ntools: [files, shell]',
    'name: A\ndescription: B\ntools: files',
    'name: A\ndescription: B\ntools: [git, git]',
    'name: "A\\nB"\ndescription: B',
    'name: "A\\u0007B"\ndescription: B',
    'name: A',
  ];
  for (const header of bad) expect(code('a.md', doc(header)), header).toBe('invalid-schema');
});

const BIDI = ['‪', '‫', '‬', '‭', '‮', '⁦', '⁧', '⁨', '⁩'];

it('знаки направления в имени и описании дают invalid-schema, как управляющий знак', () => {
  for (const ch of BIDI) {
    const hex = ch.charCodeAt(0).toString(16);
    expect(code('a.md', doc(`name: "A${ch}B"\ndescription: B`)), `name ${hex}`).toBe('invalid-schema');
    expect(code('a.md', doc(`name: A\ndescription: "B${ch}C"`)), `description ${hex}`).toBe('invalid-schema');
  }
});

it('U+200E, U+200F и обычный арабский и иврит в имени и описании допустимы', () => {
  expect(code('a.md', doc('name: "A‎B‏"\ndescription: "C‎D"'))).toBe('valid');
  expect(code('a.md', doc('name: مراجع الكود\ndescription: סוכן לבדיקת קוד'))).toBe('valid');
});

it('тело инструкций со знаком направления по-прежнему допустимо', () => {
  for (const ch of BIDI) expect(code('a.md', doc(base, `Do${ch}work.\n`)), ch.charCodeAt(0).toString(16)).toBe('valid');
});

it('граничные длины имени и описания допустимы', () => {
  expect(code('a.md', doc(`name: ${'x'.repeat(80)}\ndescription: ${'y'.repeat(300)}`))).toBe('valid');
});

it('нет заголовка — missing-frontmatter; плохой YAML — invalid-yaml', () => {
  expect(code('a.md', 'Just text')).toBe('missing-frontmatter');
  expect(code('a.md', doc('name: [unclosed\ndescription: B'))).toBe('invalid-yaml');
  expect(code('a.md', '---\nname: A\ndescription: B\n')).toBe('invalid-yaml');
});

it('пустое тело и тело больше предела — invalid-schema', () => {
  expect(code('a.md', doc(base, ''))).toBe('invalid-schema');
  expect(code('a.md', doc(base, '  \n\n'))).toBe('invalid-schema');
  expect(code('a.md', doc(base, 'x'.repeat(AGENT_INSTRUCTIONS_MAX_BYTES)))).toBe('valid');
  expect(code('a.md', doc(base, 'x'.repeat(AGENT_INSTRUCTIONS_MAX_BYTES + 1)))).toBe('invalid-schema');
});

it('имя файла не по образцу — invalid-id', () => {
  for (const file of ['a.txt', '.md', '-a.md', 'a b.md', '../x.md', 'a/b.md', `${'a'.repeat(65)}.md`]) {
    const parsed = parseAgentFile(file, doc(base));
    expect(parsed, file).toMatchObject({ status: 'invalid', stem: null, code: 'invalid-id' });
  }
  expect(code(`${'a'.repeat(64)}.md`, doc(base))).toBe('valid');
});

it('документ больше предела — file-too-large; одиночный суррогат — invalid-utf8', () => {
  expect(code('a.md', doc(base, 'x'.repeat(AGENT_DOCUMENT_MAX_BYTES)))).toBe('file-too-large');
  expect(code('a.md', doc(base, 'bad \ud800 text'))).toBe('invalid-utf8');
});

it('круг: agentFileText → parseAgentFile возвращает те же поля и переводы строк', () => {
  for (const instructions of ['First\n\nSecond\nthird without end', 'One\r\nTwo\r\n\r\nThree\r\n']) {
    const input = { name: 'Имя: "в кавычках" \\ слэш', description: 'Hash # and colon: here', tools: ['git' as const, 'files' as const], instructions };
    const parsed = parseAgentFile('round.md', agentFileText(input));
    expect(parsed.status).toBe('valid');
    if (parsed.status !== 'valid') return;
    expect({ name: parsed.agent.name, description: parsed.agent.description, tools: parsed.agent.tools, instructions: parsed.agent.instructions }).toEqual(input);
  }
});

it('файл v1 разбирается в mode: reads, детерминированный цвет и прежний хеш', () => {
  const text = doc(base, 'Line one.\n');
  const parsed = parseAgentFile('watcher.md', text);
  expect(parsed.status).toBe('valid');
  if (parsed.status !== 'valid') return;
  expect(parsed.agent.mode).toBe('reads');
  expect(parsed.agent.color).toBe(agentColor('watcher'));
  expect(parsed.agent.provider).toBeUndefined();
  expect(parsed.agent.hash).toBe(createHash('sha256').update(text).digest('hex'));
});

it('model читается и пишется, в том числе не из списка вендора; негодная форма — invalid-schema', () => {
  const text = agentFileText({ name: 'A', description: 'B', tools: [], instructions: 'Do.\n', provider: 'claude', model: 'my/own-model' });
  const parsed = parseAgentFile('a.md', text);
  expect(parsed.status === 'valid' && parsed.agent.model).toBe('my/own-model');
  for (const model of ['', '-x', 'two words', 'x'.repeat(201)]) {
    expect(code('a.md', doc(`${base}\nmodel: ${JSON.stringify(model)}`))).toBe('invalid-schema');
  }
});

it('хеш не зависит от строки model, но зависит от инструкций; строка model в теле хешируется', () => {
  const hash = (input: { model?: string; instructions?: string }) => {
    const parsed = parseAgentFile('a.md', agentFileText({ name: 'A', description: 'B', tools: [], instructions: 'Do.\n', ...input }));
    return parsed.status === 'valid' ? parsed.agent.hash : parsed.code;
  };
  expect(hash({ model: 'opus' })).toBe(hash({}));
  expect(hash({ model: 'haiku' })).toBe(hash({ model: 'opus' }));
  expect(hash({ model: 'opus', instructions: 'Else.\n' })).not.toBe(hash({ model: 'opus' }));
  expect(hash({ instructions: 'Do.\nmodel: a\n' })).not.toBe(hash({ instructions: 'Do.\nmodel: b\n' }));
});

it('неизвестные mode и color дают invalid-schema', () => {
  expect(code('a.md', doc(`${base}\nmode: auto`))).toBe('invalid-schema');
  expect(code('a.md', doc(`${base}\ncolor: cyan`))).toBe('invalid-schema');
  expect(code('a.md', doc(`${base}\nmode: 1`))).toBe('invalid-schema');
});

it('провайдер: неизвестный id валиден; многострочный или длинный — нет', () => {
  expect(code('a.md', doc(`${base}\nprovider: unknown-provider`))).toBe('valid');
  const parsed = parseAgentFile('a.md', doc(`${base}\nprovider: unknown-provider`));
  expect(parsed.status === 'valid' && parsed.agent.provider).toBe('unknown-provider');
  expect(code('a.md', doc(`${base}\nprovider: |\n  line1\n  line2`))).toBe('invalid-schema');
  expect(code('a.md', doc(`${base}\nprovider: ${'x'.repeat(AGENT_PROVIDER_MAX + 1)}`))).toBe('invalid-schema');
  expect(code('a.md', doc(`${base}\nprovider: ""`))).toBe('invalid-schema');
  expect(code('a.md', doc(`${base}\nprovider: "${'\u0007'}"`))).toBe('invalid-schema');
});

it('круг: agentFileText → parseAgentFile для reads, session и own сохраняет режим, цвет и провайдера', () => {
  for (const mode of AGENT_MODES) {
    for (const color of AGENT_COLORS) {
      const text = agentFileText({ name: 'A', description: 'B', tools: ['files'], instructions: 'Do it.\n', mode, color, provider: 'qwen' });
      const parsed = parseAgentFile('a.md', text);
      expect(parsed.status).toBe('valid');
      if (parsed.status !== 'valid') return;
      expect(parsed.agent.mode).toBe(mode);
      expect(parsed.agent.color).toBe(color);
      expect(parsed.agent.provider).toBe('qwen');
    }
  }
});

it('reads без цвета и провайдера сериализуется байт в байт как в v1', () => {
  const v1 = agentFileText({ name: 'Watcher', description: 'Watches', tools: ['files'], instructions: 'Do it.\n' });
  const expected = '---\nname: "Watcher"\ndescription: "Watches"\ntools: ["files"]\n---\nDo it.\n';
  expect(v1).toBe(expected);
  const parsed = parseAgentFile('watcher.md', v1);
  expect(parsed.status).toBe('valid');
  if (parsed.status !== 'valid') return;
  expect(parsed.agent.mode).toBe('reads');
  expect(parsed.agent.color).toBe(agentColor('watcher'));
  expect(parsed.agent.provider).toBeUndefined();
});

it('agentFileText(parsed.agent) для v1 возвращает исходный текст байт в байт', () => {
  const v1 = '---\nname: "Watcher"\ndescription: "Watches"\ntools: ["files"]\n---\nDo it.\n';
  const parsed = parseAgentFile('watcher.md', v1);
  expect(parsed.status).toBe('valid');
  if (parsed.status !== 'valid') return;
  expect(agentFileText(parsed.agent)).toBe(v1);
});

it('цвет, совпадающий с детерминированным по stem, не добавляет ключ', () => {
  const stem = 'explicit-default';
  const defaultColor = agentColor(stem);
  const withDefault = agentFileText({ stem, name: 'A', description: 'B', tools: ['files'], instructions: 'Do it.\n', color: defaultColor });
  const withoutColor = agentFileText({ stem, name: 'A', description: 'B', tools: ['files'], instructions: 'Do it.\n' });
  expect(withDefault).toBe(withoutColor);
  expect(withDefault).not.toContain('color:');
});

it('цвет, отличный от детерминированного по stem, добавляет ключ', () => {
  const defaultColor = agentColor('different');
  const otherColor = AGENT_COLORS.find((c) => c !== defaultColor) as AgentColor;
  const text = agentFileText({ stem: 'different', name: 'A', description: 'B', tools: ['files'], instructions: 'Do it.\n', color: otherColor });
  expect(text).toContain(`color: ${otherColor}`);
});

it('agentColor детерминирован и покрывает все шесть цветов', () => {
  const colors = new Set<string>();
  for (let i = 0; i < 100; i += 1) colors.add(agentColor(`agent-${i}`));
  expect(colors.size).toBe(AGENT_COLORS.length);
  expect(agentColor('same')).toBe(agentColor('same'));
});

describe('agentFileUpdate', () => {
  const byHand = '---\nname: Reviewer\ndescription: Reads diffs\ncolor: ' + agentColor('reviewer') + '\ntools: [git, files]\n---\nRead the diff.\n';
  const input = { stem: 'reviewer', name: 'Reviewer', description: 'Reads diffs', tools: ['files' as const, 'git' as const], instructions: 'Read the diff.\n', mode: 'reads' as const, color: agentColor('reviewer') };
  const hashOf = (text: string): string => (parseAgentFile('reviewer.md', text) as { agent: { hash: string } }).agent.hash;

  it('смена одной модели у файла, написанного вручную без provider, не меняет хеш ни с первого раза, ни дальше', () => {
    const first = agentFileUpdate('reviewer.md', byHand, { ...input, provider: 'claude', model: 'opus' })!;
    expect(parseAgentFile('reviewer.md', first)).toMatchObject({ agent: { provider: 'claude', model: 'opus' } });
    expect(hashOf(first)).toBe(hashOf(byHand));
    const second = agentFileUpdate('reviewer.md', first, { ...input, provider: 'claude', model: 'haiku' })!;
    expect(hashOf(second)).toBe(hashOf(byHand));
    const cleared = agentFileUpdate('reviewer.md', second, { ...input, provider: 'claude' })!;
    expect(hashOf(cleared)).toBe(hashOf(byHand));
    expect(cleared).toContain('tools: [git, files]');
  });

  it('смена инструкции или вендора — не «только модель»', () => {
    const first = agentFileUpdate('reviewer.md', byHand, { ...input, provider: 'claude', model: 'opus' })!;
    expect(agentFileUpdate('reviewer.md', first, { ...input, provider: 'claude', model: 'opus', instructions: 'Other.\n' })).toBeNull();
    expect(agentFileUpdate('reviewer.md', first, { ...input, provider: 'codex', model: 'opus' })).toBeNull();
  });
});


describe('роль во Flow (2.2б)', () => {
  const input = { stem: 'reviewer', name: 'Reviewer', description: 'Reads diffs', tools: ['git' as const], instructions: 'Read the diff.\n' };
  const read = (text: string) => (parseAgentFile('reviewer.md', text) as { agent: { role?: string; hash: string } }).agent;

  it('читается и пишется; без ключа роли нет; неизвестная — invalid-schema', () => {
    expect(read(agentFileText({ ...input, role: 'reviewer' })).role).toBe('reviewer');
    expect('role' in read(agentFileText(input))).toBe(false);
    expect(parseAgentFile('reviewer.md', agentFileText(input).replace('---\n', '---\nrole: boss\n'))).toMatchObject({ status: 'invalid', code: 'invalid-schema' });
  });

  it('смена одной роли не меняет хеш — ни строкой заголовка, ни через сохранение', () => {
    const before = agentFileText({ ...input, provider: 'claude' });
    expect(read(agentFileText({ ...input, provider: 'claude', role: 'tester' })).hash).toBe(read(before).hash);
    const first = agentFileUpdate('reviewer.md', before, { ...input, provider: 'claude', role: 'tester' })!;
    expect(read(first)).toMatchObject({ role: 'tester', hash: read(before).hash });
    const second = agentFileUpdate('reviewer.md', first, { ...input, provider: 'claude' })!;
    expect(second).toBe(before);
  });
});
