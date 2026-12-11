import { describe, expect, it } from 'vitest';
import { agentStemExhausted, agentStemFromName } from './stem.js';

describe('agentStemFromName', () => {
  it('latin lowercase and digits pass through', () => {
    expect(agentStemFromName('Commit watcher', new Set())).toBe('commit-watcher');
    expect(agentStemFromName('Commit watcher 2', new Set())).toBe('commit-watcher-2');
  });

  it('cyrillic transliterated by GOST 7.79-2000 system B', () => {
    expect(agentStemFromName('Ревьюер кода', new Set())).toBe('revyuer-koda');
    expect(agentStemFromName('Щит', new Set())).toBe('shhit');
    expect(agentStemFromName('Жар', new Set())).toBe('zhar');
    expect(agentStemFromName('Ход', new Set())).toBe('xod');
    expect(agentStemFromName('Цех', new Set())).toBe('czex');
    expect(agentStemFromName('Час', new Set())).toBe('chas');
    expect(agentStemFromName('Шар', new Set())).toBe('shar');
    expect(agentStemFromName('Юла', new Set())).toBe('yula');
    expect(agentStemFromName('Яма', new Set())).toBe('yama');
    expect(agentStemFromName('Ёж', new Set())).toBe('yozh');
    expect(agentStemFromName('Йод', new Set())).toBe('jod');
    expect(agentStemFromName('Мышь', new Set())).toBe('mysh');
    expect(agentStemFromName('Эхо', new Set())).toBe('exo');
  });

  it('emoji and other characters become dashes', () => {
    expect(agentStemFromName('🙂', new Set())).toBe('agent');
    expect(agentStemFromName('a@b#c', new Set())).toBe('a-b-c');
  });

  it('empty base becomes agent', () => {
    expect(agentStemFromName('---', new Set())).toBe('agent');
    expect(agentStemFromName('   ', new Set())).toBe('agent');
  });

  it('taken base picks suffix -2 to -99', () => {
    expect(agentStemFromName('Commit watcher', new Set(['commit-watcher']))).toBe('commit-watcher-2');
    expect(agentStemFromName('Commit watcher', new Set(['commit-watcher', 'commit-watcher-2']))).toBe('commit-watcher-3');
  });

  it('second Commit watcher becomes commit-watcher-2', () => {
    expect(agentStemFromName('Commit watcher', new Set(['commit-watcher']))).toBe('commit-watcher-2');
  });

  it('long base with suffix truncated to 64 characters', () => {
    const long = 'a'.repeat(70);
    const stem = agentStemFromName(long, new Set([long.slice(0, 64)]));
    expect(stem.length).toBe(64);
    expect(stem).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
    expect(stem.endsWith('-2')).toBe(true);
  });

  it('exhaustion throws meaningful error', () => {
    const taken = new Set(Array.from({ length: 98 }, (_, i) => `base-${i + 2}`));
    taken.add('base');
    expect(() => agentStemFromName('base', taken)).toThrow(agentStemExhausted);
  });

  it('result is a valid agent file stem', () => {
    const stem = agentStemFromName('Ревьюер кода!', new Set(['revyuer-koda']));
    expect(stem).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
  });

  it('trailing dash is removed after truncation to 64', () => {
    const stem = agentStemFromName('a-'.repeat(40), new Set());
    expect(stem.length).toBeLessThanOrEqual(64);
    expect(stem.endsWith('-')).toBe(false);
    expect(stem).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
  });

  it('name of only dashes becomes agent', () => {
    expect(agentStemFromName('-'.repeat(100), new Set())).toBe('agent');
    expect(agentStemFromName('-'.repeat(100), new Set(['agent']))).toBe('agent-2');
  });

  it('suffix candidate trims trailing dash after base truncation', () => {
    const name = 'a-b-c-'.repeat(30);
    const base = agentStemFromName(name, new Set());
    const stem = agentStemFromName(name, new Set([base]));
    expect(stem.endsWith('-')).toBe(false);
    expect(stem).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
    expect(stem).toMatch(/-[2-9][0-9]?$/);
  });
});
