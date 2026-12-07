import { describe, expect, it } from 'vitest';
import { buildRoleCatalog, resolveRoleChoice } from './catalog.js';
import type { ClaudeRole, CodexRole, ParleyRole, RoleCatalog } from './types.js';
const codex: CodexRole = {
  id: 'codex:reviewer',
  source: 'codex',
  name: 'reviewer',
  description: 'Native review',
  provider: 'codex',
  readOnly: true,
  path: '/fixture/reviewer.toml',
  prompt: 'Inspect the change.',
  model: 'native-model',
  effort: 'xhigh',
  sandboxMode: 'read-only',
};
const claude: ClaudeRole = {
  id: 'claude:reviewer',
  source: 'claude',
  name: 'reviewer',
  description: 'Native review',
  provider: 'claude',
  readOnly: false,
  path: '/fixture/reviewer.md',
  nativeAgent: 'reviewer',
};
const native = (roles: RoleCatalog['roles']): RoleCatalog => ({
  roles,
  diagnostics: [],
  partial: false,
});
describe('role catalog and selection', () => {
  it('keeps qualified native/builtin collisions distinct and deterministically ordered', () => {
    const result = buildRoleCatalog(native([codex, claude]));
    expect(
      result.roles.filter((role) => role.id.endsWith(':reviewer')).map((role) => role.id),
    ).toEqual(['builtin:reviewer', 'claude:reviewer', 'codex:reviewer']);
    expect(new Set(result.roles.map((role) => role.id)).size).toBe(11);
    expect(result.partial).toBe(false);
  });
  it('rejects an ambiguous same-source identity without choosing a guessed winner', () => {
    const result = buildRoleCatalog(native([codex, { ...codex, path: '/other/file.toml' }]));
    expect(result.roles.find((role) => role.id === codex.id)).toBeUndefined();
    expect(result.diagnostics.some((item) => item.code === 'duplicate-role')).toBe(true);
    expect(result.partial).toBe(true);
  });
  it('does not allow consumers to mutate the shared builtin catalog through a snapshot', () => {
    const first = buildRoleCatalog();
    const role = first.roles.find((item) => item.id === 'builtin:reviewer');
    if (role) role.readOnly = false;
    expect(buildRoleCatalog().roles.find((item) => item.id === 'builtin:reviewer')?.readOnly).toBe(
      true,
    );
  });
  it('uses role defaults without converting them into explicit human settings', () => {
    const choice = { roleId: 'builtin:reviewer' };
    const resolved = resolveRoleChoice(buildRoleCatalog(), choice);
    expect(resolved).toMatchObject({
      provider: 'codex',
      model: 'gpt-6-astra',
      effort: 'high',
      readOnly: true,
      sandboxMode: 'read-only',
    });
    expect(resolved.roleText).toMatch(
      /^Your role in this workspace: Reviewer \(builtin:reviewer\)\./,
    );
    expect(choice).toEqual({ roleId: 'builtin:reviewer' });
  });
  it('lets the human choose a provider and model/effort above builtin defaults', () => {
    const result = resolveRoleChoice(buildRoleCatalog(), {
      roleId: 'builtin:reviewer',
      provider: 'claude',
      model: 'sonnet',
      effort: 'low',
    });
    expect(result).toMatchObject({
      provider: 'claude',
      model: 'sonnet',
      effort: 'low',
      readOnly: true,
    });
    expect(
      resolveRoleChoice(buildRoleCatalog(), { roleId: 'builtin:reviewer', provider: 'claude' })
        .model,
    ).toBe('opus');
    expect(
      resolveRoleChoice(buildRoleCatalog(), {
        roleId: 'builtin:reviewer',
        model: null,
        effort: null,
      }),
    ).toMatchObject({ model: null, effort: null });
  });
  it('preserves native Codex fields and rejects a different CLI', () => {
    const catalog = buildRoleCatalog(native([codex]));
    expect(resolveRoleChoice(catalog, { roleId: codex.id })).toMatchObject({
      provider: 'codex',
      model: 'native-model',
      effort: 'xhigh',
      sandboxMode: 'read-only',
      readOnly: true,
    });
    expect(
      resolveRoleChoice(catalog, { roleId: codex.id, model: 'human-model', effort: 'low' }),
    ).toMatchObject({ model: 'human-model', effort: 'low', sandboxMode: 'read-only' });
    expect(() => resolveRoleChoice(catalog, { roleId: codex.id, provider: 'claude' })).toThrow(
      /role-provider-mismatch/,
    );
  });
  it('a native Claude role fits any provider of the Claude Code family, named by the caller; Codex roles never', () => {
    const catalog = buildRoleCatalog(native([claude, codex]));
    // Без пометки семейства — прежнее правило: роль Claude только у `claude`.
    expect(() => resolveRoleChoice(catalog, { roleId: claude.id, provider: 'glm' })).toThrow(/role-provider-mismatch/);
    expect(resolveRoleChoice(catalog, { roleId: claude.id, provider: 'glm', claudeCode: true })).toMatchObject({
      provider: 'glm',
      nativeAgent: 'reviewer',
      model: null,
      effort: null,
    });
    // Пометка семейства не открывает роли Codex и не спасает от чужого CLI.
    expect(() => resolveRoleChoice(catalog, { roleId: codex.id, provider: 'glm', claudeCode: true })).toThrow(/role-provider-mismatch/);
    expect(() => resolveRoleChoice(catalog, { roleId: claude.id, provider: 'codex' })).toThrow(/role-provider-mismatch/);
  });
  it('uses Claude --agent identity without copying native body/defaults into the layer', () => {
    const resolved = resolveRoleChoice(buildRoleCatalog(native([claude])), { roleId: claude.id });
    expect(resolved).toMatchObject({
      nativeAgent: 'reviewer',
      roleText: '',
      model: null,
      effort: null,
    });
  });
  it('rejects missing explicit creation roles; existing missing roles preserve human settings and required permissions', () => {
    const catalog = buildRoleCatalog();
    expect(() => resolveRoleChoice(catalog, { roleId: 'codex:gone' })).toThrow(/role-missing/);
    const result = resolveRoleChoice(catalog, {
      roleId: 'codex:gone',
      mode: 'existing',
      provider: 'codex',
      model: 'human',
      effort: 'high',
      requiredPermissions: { readOnly: true, sandboxMode: 'read-only' },
    });
    expect(result).toMatchObject({
      role: null,
      roleText: '',
      provider: 'codex',
      model: 'human',
      effort: 'high',
      readOnly: true,
      sandboxMode: 'read-only',
    });
    expect(result.warnings).toEqual([{ code: 'role-missing', roleId: 'codex:gone' }]);
    expect(() =>
      resolveRoleChoice(catalog, {
        roleId: 'claude:gone',
        mode: 'existing',
        requiredPermissions: { nativeAgentRequired: true },
      }),
    ).toThrow(/role-permissions-unavailable/);
  });
  it('drops a removed role and uses provider defaults unless the human explicitly chose values', () => {
    const result = resolveRoleChoice(buildRoleCatalog(), {
      roleId: 'builtin:removed',
      mode: 'existing',
      providerDefaults: { provider: 'codex', model: 'provider-default', effort: 'medium' },
    });
    expect(result).toMatchObject({
      role: null,
      roleText: '',
      provider: 'codex',
      model: 'provider-default',
      effort: 'medium',
      readOnly: false,
      // Codex без роли пишет: песочница явная, а не умолчание Codex.
      sandboxMode: 'workspace-write',
    });
    expect(
      resolveRoleChoice(buildRoleCatalog(), {
        roleId: 'builtin:removed',
        mode: 'existing',
        model: null,
        effort: null,
        providerDefaults: { provider: 'codex', model: 'provider-default', effort: 'medium' },
      }),
    ).toMatchObject({ model: null, effort: null });
  });

  it('Codex: пишущая роль получает явную workspace-write, роль только для чтения — read-only', () => {
    const catalog = buildRoleCatalog();
    expect(resolveRoleChoice(catalog, { roleId: 'builtin:executor', provider: 'codex' })).toMatchObject({
      provider: 'codex',
      readOnly: false,
      sandboxMode: 'workspace-write',
    });
    expect(resolveRoleChoice(catalog, { roleId: 'builtin:critic' })).toMatchObject({
      provider: 'codex',
      readOnly: true,
      sandboxMode: 'read-only',
    });
  });
  it('Codex: роль из .codex/agents с собственной песочницей сохраняет её', () => {
    const open = { ...codex, readOnly: false, sandboxMode: 'danger-full-access' as const };
    expect(resolveRoleChoice(buildRoleCatalog(native([open])), { roleId: codex.id })).toMatchObject({
      readOnly: false,
      sandboxMode: 'danger-full-access',
    });
  });
  it('другим провайдерам песочница не задаётся', () => {
    expect(
      resolveRoleChoice(buildRoleCatalog(), { roleId: 'builtin:executor', provider: 'claude' }),
    ).toMatchObject({ provider: 'claude', sandboxMode: null });
    expect(
      resolveRoleChoice(buildRoleCatalog(), { roleId: 'builtin:executor', provider: 'glm' }),
    ).toMatchObject({ provider: 'glm', sandboxMode: null });
  });
  it('keeps required permissions when a role changed to a less restrictive file', () => {
    const relaxed = { ...codex, readOnly: false, sandboxMode: 'workspace-write' as const };
    expect(
      resolveRoleChoice(buildRoleCatalog(native([relaxed])), {
        roleId: codex.id,
        requiredPermissions: { readOnly: true, sandboxMode: 'read-only' },
      }),
    ).toMatchObject({ readOnly: true, sandboxMode: 'read-only' });
  });
  it('uses provider defaults without a role and does not invent a model tier for custom providers', () => {
    expect(
      resolveRoleChoice(buildRoleCatalog(), {
        providerDefaults: { provider: 'codex', model: 'provider-model', effort: 'medium' },
      }),
    ).toMatchObject({
      role: null,
      provider: 'codex',
      model: 'provider-model',
      effort: 'medium',
      readOnly: false,
    });
    expect(
      resolveRoleChoice(buildRoleCatalog(), { roleId: 'builtin:executor', provider: 'glm' }).model,
    ).toBeNull();
  });
  it('refuses to apply native Codex defaults from an incomplete native layer context', () => {
    const catalog = buildRoleCatalog({
      roles: [codex],
      diagnostics: [{ source: 'codex', code: 'context-unverified' }],
      partial: true,
    });
    expect(() => resolveRoleChoice(catalog, { roleId: codex.id })).toThrow(
      /role-context-unverified/,
    );
    expect(resolveRoleChoice(catalog, { roleId: 'builtin:reviewer' }).readOnly).toBe(true);
  });
});

describe('роль Parley в каталоге', () => {
  const parley: ParleyRole = {
    id: 'parley:watcher',
    source: 'parley',
    name: 'Watcher',
    description: 'Watches the build',
    provider: 'claude',
    readOnly: false,
    prompt: 'Watch the build and report.',
    tools: ['files'],
  };
  const catalog = buildRoleCatalog(native([parley]));

  it('попадает в каталог со своим id рядом со встроенными', () => {
    expect(catalog.roles.find((role) => role.id === 'parley:watcher')).toMatchObject({ source: 'parley', name: 'Watcher' });
    expect(catalog.partial).toBe(false);
    expect(catalog.diagnostics).toEqual([]);
  });

  it.each(['claude', 'codex', 'qwen', 'opencode'])('провайдер %s не даёт role-provider-mismatch', (provider) => {
    const resolved = resolveRoleChoice(catalog, { roleId: 'parley:watcher', provider });
    expect(resolved.provider).toBe(provider);
    expect(resolved.warnings).toEqual([]);
  });

  it('без выбранного провайдера роль Parley даёт умолчание, а не номинальный claude; выбранный главнее', () => {
    const defaults = { provider: 'codex', model: null, effort: null };
    expect(resolveRoleChoice(catalog, { roleId: 'parley:watcher', providerDefaults: defaults }).provider).toBe('codex');
    expect(resolveRoleChoice(catalog, { roleId: 'parley:watcher', provider: 'qwen', providerDefaults: defaults }).provider).toBe('qwen');
    // Встроенная роль подсказывает свой провайдер, как раньше.
    expect(resolveRoleChoice(buildRoleCatalog(), { roleId: 'builtin:reviewer', providerDefaults: { ...defaults, provider: 'qwen' } }).provider).toBe('codex');
  });

  it('модель и усилие роль не задаёт, нативного агента нет, текст роли строится как у встроенной', () => {
    const resolved = resolveRoleChoice(catalog, { roleId: 'parley:watcher', provider: 'codex' });
    expect(resolved).toMatchObject({ model: null, effort: null, nativeAgent: null, readOnly: false, sandboxMode: 'workspace-write' });
    expect(resolved.roleText).toBe('Your role in this workspace: Watcher (parley:watcher).\nWatch the build and report.');
    // Умолчания провайдера подхватываются, как у сессии без роли.
    expect(resolveRoleChoice(catalog, { roleId: 'parley:watcher', provider: 'codex', providerDefaults: { provider: 'codex', model: 'm', effort: 'high' } }))
      .toMatchObject({ model: 'm', effort: 'high' });
  });

  it('«только чтение» на сессии с ролью Parley по-прежнему задаёт человек, а не роль', () => {
    expect(resolveRoleChoice(catalog, { roleId: 'parley:watcher', provider: 'codex', requiredPermissions: { readOnly: true } }))
      .toMatchObject({ readOnly: true, sandboxMode: 'read-only' });
  });
});
