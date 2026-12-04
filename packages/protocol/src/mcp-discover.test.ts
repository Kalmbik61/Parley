import { describe, expect, it } from 'vitest';
import { METHODS } from './methods.js';
import { mcpDiscoverRequest } from './mcp-discover.js';

describe('mcp.discover (план 2026-12-04, задача T3.7)', () => {
  it('метод объявлен в протоколе', () => {
    expect(Object.keys(METHODS)).toContain('mcp.discover');
    expect(METHODS['mcp.discover']).toBe(mcpDiscoverRequest);
  });

  it('project необязателен: без него читаются только пользовательские конфиги', () => {
    expect(mcpDiscoverRequest.parse({})).toEqual({});
    expect(mcpDiscoverRequest.parse({ project: '/work/p' })).toEqual({ project: '/work/p' });
  });

  it('пустой путь, NUL, чужое поле и нечисловой project не проходят', () => {
    expect(mcpDiscoverRequest.safeParse({ project: '' }).success).toBe(false);
    expect(mcpDiscoverRequest.safeParse({ project: '/work\u0000p' }).success).toBe(false);
    expect(mcpDiscoverRequest.safeParse({ project: '/p', userHome: '/home' }).success).toBe(false);
    expect(mcpDiscoverRequest.safeParse({ project: 7 }).success).toBe(false);
  });
});
