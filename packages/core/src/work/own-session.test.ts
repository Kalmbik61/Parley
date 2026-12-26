import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isEngineSession, isOwnSession, ownDenyRules } from './own-session.js';

let root = '';
beforeEach(async () => { root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-own-'))); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

/** Правило закрывает путь: сам путь (`Edit(/p)`) или он внутри папки правила (`Edit(/p/**)`). */
function covers(rule: string, target: string): boolean {
  const tree = rule.endsWith('/**)');
  const base = rule.slice('Edit(/'.length, tree ? -'/**)'.length : -1).replace(/\\(.)/g, '$1');
  return target === base || (tree && target.startsWith(`${base}/`));
}

describe('ownDenyRules', () => {
  /** Дом с соседними папками, проект с `.git` и копия по раскладке 11.1 внутри `.parley` проекта. */
  async function tree() {
    const home = path.join(root, 'home');
    const project = path.join(home, 'project');
    const record = path.join(project, '.parley', 'works', 'w-0001', 'agent-copies', 'bd-001');
    const clone = path.join(record, '1', 'clone');
    await mkdir(path.join(home, '.ssh'), { recursive: true });
    await mkdir(path.join(project, '.git'), { recursive: true });
    await mkdir(path.join(project, '.parley', 'works', 'w-0002'), { recursive: true });
    await mkdir(path.join(record, 'engine.git'), { recursive: true });
    await mkdir(path.join(clone, 'src', 'deep'), { recursive: true });
    await writeFile(path.join(project, 'README.md'), 'x');
    await symlink(path.join(home, '.ssh'), path.join(project, 'keys'));
    return { home, project, record, clone };
  }

  it('закрывает всё вокруг цепочки от / до копии, но не саму копию', async () => {
    const { home, project, record, clone } = await tree();
    const rules = await ownDenyRules(clone);
    const denied = (target: string) => rules.some(rule => covers(rule, target));
    for (const target of [
      path.join(record, 'engine.git', 'HEAD'), path.join(project, '.git', 'config'), path.join(project, 'README.md'),
      path.join(home, '.ssh', 'id_ed25519'), path.join(project, '.parley', 'works', 'w-0002', 'map.json'),
      path.join(project, 'keys'), path.join(project, 'keys', 'id_ed25519'), '/tmp/x', '/private/tmp/x',
    ]) expect(denied(target), target).toBe(true);
    for (const target of [clone, path.join(clone, 'src', 'deep', 'a.ts'), path.join(clone, '.parley-tmp', 'x')]) {
      expect(denied(target), target).toBe(false);
    }
    // Звенья цепочки сами не закрыты: иначе закрылась бы и копия.
    for (const link of [root, home, project, record, path.dirname(clone)]) expect(denied(link), link).toBe(false);
    expect(rules).not.toContain('Edit(//dev/**)');
  });

  it('знаки шаблона в пути экранируются', async () => {
    const odd = path.join(root, 'a*b[1]');
    const clone = path.join(root, 'copy', 'clone');
    await mkdir(odd, { recursive: true });
    await mkdir(clone, { recursive: true });
    expect(await ownDenyRules(clone)).toContain(`Edit(/${root}/a\\*b\\[1\\]/**)`);
  });

  it('копии нет — отказ', async () => {
    await expect(ownDenyRules(path.join(root, 'missing'))).rejects.toThrow();
  });
});

describe('isOwnSession', () => {
  const clone = { kind: 'clone' as const, path: '/c', branch: 'b', sha: 'abc' };
  it('копия от доски — own; копия движка, артефакты и обычная сессия доски — нет', () => {
    expect(isOwnSession({ origin: 'board', workspace: clone })).toBe(true);
    expect(isOwnSession({ origin: 'engine', workspace: clone })).toBe(false);
    expect(isOwnSession({ origin: 'board', workspace: { kind: 'artifacts', path: '/a' } })).toBe(false);
    expect(isOwnSession({ origin: 'board' })).toBe(false);
  });

  it('сессия снятого режима: папку дал движок, в том числе у старой записи без origin; доска, гость и обычная — нет', () => {
    for (const workspace of [clone, { kind: 'artifacts' as const, path: '/a' }]) {
      expect(isEngineSession({ workspace })).toBe(true);
      expect(isEngineSession({ origin: 'engine', workspace })).toBe(true);
    }
    expect(isEngineSession({ origin: 'board', workspace: clone })).toBe(false);
    expect(isEngineSession({ workspace: clone, guest: {} as never })).toBe(false);
    expect(isEngineSession({ workspace: clone, guestLaunch: {} as never })).toBe(false);
    expect(isEngineSession({ workspace: null })).toBe(false);
    expect(isEngineSession({})).toBe(false);
  });
});
