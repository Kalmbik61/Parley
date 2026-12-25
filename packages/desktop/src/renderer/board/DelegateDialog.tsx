/**
 * Форма «Delegate…»: роль или рецепт (этап 2), провайдер, работа, свой worktree. Модель по умолчанию берёт агент или роль, можно ввести свою; усилие не спрашивается.
 * Рецепт уходит как `{ kind: 'recipe', recipeId }`; форма показывает состав и статусы ролей, а рецепт с неготовой ролью недоступен.
 */
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import type { RecipeCatalogView, RecipeEntryView, RoleSummary } from '@parley/core';
import type { AgentSummary, Result } from '@parley/protocol';
import { roleIsPortable } from '@parley/core/role-choice';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { AgentAvatar } from '../parley-agents/AgentAvatar.js';
import { ModelField } from '../parley-agents/ModelField.js';
import { OneTurnNote } from '../parley-agents/OneTurnNote.js';
import { useLayoutStore } from '../layout/store.js';
import { useWorksStore } from '../store/works.js';
import { ensureId } from './board-actions.js';
import { dialogWorkOf } from './board-send.js';
import type { BoardCard } from './board-model.js';
import { useBoardStore } from './board-store.js';
import type { BoardBridge } from './board-store.js';
import { useDispatchStore } from './dispatch-store.js';

const DEFAULT_ROLE = 'builtin:executor';
type Mode = 'role' | 'recipe';
type ValidRecipe = Extract<RecipeEntryView, { status: 'valid' }>;

/** Не-`ready` строка делает рецепт недоступным: подсказка называет роль. */
function notReady(entry: ValidRecipe): { role: string; status: string }[] {
  return entry.agents.filter(agent => agent.status !== 'ready').map(agent => ({ role: agent.choice.role, status: agent.status }));
}
const roleLabel = (id: string): string => id.slice(id.indexOf(':') + 1);
interface ProviderChoice { id: string; label: string }

export interface DelegateDialogProps { bridge: BoardBridge; card: BoardCard; open: boolean; onClose(): void; agentsOnly?: boolean; beforeDelegate?(id: string, version: string): Promise<void> }

/** Провайдеры, на которых роль может идти: роль Claude Code или Codex — только на своём, остальные — на любом доступном. */
export function providersFor(role: Pick<RoleSummary, 'source' | 'provider'> | undefined, available: readonly ProviderChoice[]): ProviderChoice[] {
  if (role === undefined || roleIsPortable(role.source)) return [...available];
  return available.filter(provider => provider.id === role.provider);
}

export function DelegateDialog({ bridge, card, open, onClose, agentsOnly = false, beforeDelegate }: DelegateDialogProps): JSX.Element {
  const entries = useWorksStore(s => s.entries);
  const activeKey = useLayoutStore(s => s.activeWorkKey);
  const entry = useMemo(() => dialogWorkOf(card.project, entries, activeKey), [card.project, entries, activeKey]);
  const [roles, setRoles] = useState<RoleSummary[]>([]);
  const [providers, setProviders] = useState<Result<'providers.list'>['providers']>([]);
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [agentId, setAgentId] = useState('');
  const [mode, setMode] = useState<Mode>('role');
  const [catalog, setCatalog] = useState<RecipeCatalogView | null>(null);
  const [recipeId, setRecipeId] = useState('');
  const [roleId, setRoleId] = useState(DEFAULT_ROLE);
  const [providerId, setProviderId] = useState('');
  const [model, setModel] = useState<string | null>(null);
  const [worktree, setWorktree] = useState(false);
  const [worktreeAvailable, setWorktreeAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const workPath = entry?.projectPath ?? null;

  useEffect(() => {
    if (!open) return;
    let stale = false;
    setWorktree(false); setWorktreeAvailable(false);
    let asked = 0;
    const loadProviders = (): void => {
      const current = ++asked;
      void bridge.call('providers.list', {}).then(result => {
        if (!stale && current === asked) setProviders(result.providers);
      }, () => { if (!stale && current === asked) setProviders([]); });
    };
    loadProviders();
    // Готовность меняется и при открытой форме: вход, ключ, конец проверки песочницы (12.10).
    const offProviders = bridge.on('providers.changed', loadProviders);
    void bridge.call('agents.list', {}).then(result => {
      if (!stale) setAgents(result?.agents.filter(agent => agent.mode !== 'reads' && result.modesReady?.includes(agent.mode)) ?? []);
    }, () => { if (!stale) setAgents([]); });
    if (workPath !== null && !agentsOnly) {
      void bridge.call('roles.list', { projectPath: workPath }).then(result => {
        if (stale) return;
        const visibleRoles = result.roles.filter(role => !role.id.startsWith('parley:'));
        setRoles(visibleRoles);
        setRoleId(current => (visibleRoles.some(role => role.id === current) ? current : (visibleRoles.find(role => role.id === DEFAULT_ROLE) ?? visibleRoles[0])?.id ?? DEFAULT_ROLE));
      }, () => { if (!stale) setRoles([]); });
      void bridge.call('recipes.list', { projectPath: workPath }).then(result => { if (!stale) setCatalog(result ?? null); }, () => { if (!stale) setCatalog(null); });
    }
    if (workPath !== null) {
      void bridge.call('worktrees.available', { projectPath: workPath }).then(result => { if (!stale) setWorktreeAvailable(result.available); }, () => {});
    }
    return () => { stale = true; offProviders(); };
  }, [open, bridge, workPath, agentsOnly]);

  const recipes = useMemo(() => (catalog?.entries ?? []), [catalog]);
  const recipe = recipes.find((item): item is ValidRecipe => item.status === 'valid' && item.recipe.id === recipeId);
  const recipeBlocked = mode === 'recipe' && (recipe === undefined || notReady(recipe).length > 0);
  const agent = mode === 'role' ? agents.find(item => item.id === agentId) : undefined;
  const role = mode === 'role' ? roles.find(item => item.id === roleId) : undefined;
  const choices = agent === undefined
    ? (agentsOnly ? [] : providersFor(role, providers.filter(item => item.available)))
    : providers.filter(item => item.agentModes?.[agent.mode].ok === true);
  // Провайдер агента или роли — по умолчанию; не подошёл или пропал — первый из подходящих.
  const provider = choices.some(item => item.id === providerId) ? providerId : (choices.find(item => item.id === (agent === undefined ? role?.provider : agent.provider))?.id ?? choices[0]?.id ?? '');
  const noProvider = choices.length === 0;
  // Агент `own` работает в отдельной копии проекта (Р8, Р10): своего worktree у него нет, флажок заменён строкой.
  const ownCopy = agent?.mode === 'own';
  const blocked = entry === null || noProvider || busy || recipeBlocked || (agentsOnly && agent === undefined);

  const submit = async (): Promise<void> => {
    if (entry === null || blocked) return;
    setBusy(true);
    try {
      const { id, version } = await ensureId(bridge, card);
      await beforeDelegate?.(id, version);
      await bridge.call('board.dispatch.delegate', {
        projectPath: card.project.projectPath, workProjectPath: entry.projectPath, cardId: id, workId: entry.map.work.id,
        target: mode === 'recipe' ? { kind: 'recipe', recipeId } : { kind: 'role', role: agent?.id ?? roleId }, provider, model: mode === 'role' ? model : null, worktree: mode === 'role' && !ownCopy && worktreeAvailable && worktree,
      });
      if (beforeDelegate === undefined) void useDispatchStore.getState().refresh(bridge, card.project.projectPath);
      onClose();
    } catch (error) {
      if (decodeIpcError(error).code === 'conflict') {
        toast(S.board.changed);
        void useBoardStore.getState().refresh(bridge, card.project.projectPath);
      } else toast(S.board.failed);
    } finally {
      if (beforeDelegate !== undefined) void useDispatchStore.getState().refresh(bridge, card.project.projectPath);
      setBusy(false);
    }
  };

  const D = S.board.dispatch;
  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <DialogContent className="max-h-[90vh] max-w-[360px] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="truncate" title={card.item.title}>{D.delegateTitle}</DialogTitle>
          <DialogDescription className="line-clamp-2 [overflow-wrap:anywhere]">{card.item.title}</DialogDescription>
        </DialogHeader>
        <div className="flex min-w-0 flex-col gap-2">
          {!agentsOnly && catalog !== null && (
            <div role="radiogroup" aria-label={D.modeRole + ' / ' + D.modeRecipe} className="flex gap-1.5" data-delegate-field="mode">
              {(['role', 'recipe'] as const).map(value => (
                <Button key={value} type="button" size="sm" variant={mode === value ? 'default' : 'outline'} role="radio" aria-checked={mode === value}
                  data-delegate-mode={value} onClick={() => setMode(value)}>{value === 'role' ? D.modeRole : D.modeRecipe}</Button>
              ))}
            </div>
          )}
          {mode === 'recipe' ? (
            <div className="flex min-w-0 flex-col gap-1.5">
              <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground">{D.recipeField}
                <select value={recipeId} data-delegate-field="recipe" className="h-8 min-w-0 rounded-md border bg-background px-2 text-sm text-foreground"
                  onChange={event => setRecipeId(event.target.value)}>
                  <option value="">{recipes.length === 0 ? D.noRecipes : S.recipes.none}</option>
                  {recipes.map(item => item.status === 'valid'
                    ? <option key={item.recipe.id} value={item.recipe.id}>{item.recipe.name}</option>
                    : <option key={item.id} value={item.id} disabled>{S.recipes.invalidOption(item.file, S.recipes.reason[item.diagnostic.code] ?? item.diagnostic.code)}</option>)}
                </select>
              </label>
              {recipe !== undefined && (
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-xs" data-delegate-recipe-agents>
                  {recipe.agents.map((agent, index) => (
                    <li key={index} className="flex min-w-0 gap-1" data-agent-status={agent.status}>
                      <span className="min-w-0 truncate" title={agent.choice.role}>{roleLabel(agent.choice.role)}{agent.choice.lead ? ' ★' : ''}</span>
                      {agent.status !== 'ready' && (
                        <span className="min-w-0 truncate text-destructive" title={agent.status === 'role-missing' ? S.recipes.roleMissing(agent.choice.role) : S.roles.unavailable}>
                          {agent.status === 'role-missing' ? S.recipes.roleMissing(agent.choice.role) : `${S.roles.unavailable}: ${agent.status}`}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {recipe !== undefined && notReady(recipe).length > 0 && <p role="status" className="m-0 text-xs text-destructive" data-delegate-hint="recipe-unavailable">{D.recipeUnavailable}</p>}
              <p className="m-0 text-xs text-muted-foreground" data-delegate-hint="recipe-note">{D.recipeNote}</p>
            </div>
          ) : (
            <>
              {agents.length > 0 && (
                <div role="group" aria-label={D.yourAgents} className="flex min-w-0 flex-col gap-1">
                  <span className="text-xs font-medium text-muted-foreground">{D.yourAgents}</span>
                  {agents.map(item => (
                    <Button key={item.id} type="button" size="sm" variant={agentId === item.id ? 'default' : 'outline'}
                      aria-pressed={agentId === item.id} className="justify-start gap-2" onClick={() => { setAgentId(item.id); setProviderId(item.provider ?? ''); setModel(null); }}>
                      <AgentAvatar agent={item} size="xs" />
                      <span className="min-w-0 flex-1 truncate text-left">{item.name}</span>
                      <span className="shrink-0 text-xs">{S.parleyAgents.modes[item.mode]}</span>
                    </Button>
                  ))}
                </div>
              )}
              {!agentsOnly && <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground">{D.roleField}
                <select value={agent === undefined ? roleId : ''} data-delegate-field="role" className="h-8 min-w-0 rounded-md border bg-background px-2 text-sm text-foreground"
                  onChange={event => { setAgentId(''); setRoleId(event.target.value); }}>
                  {agent !== undefined && <option value="" disabled>{D.roleField}</option>}
                  {roles.length === 0 && <option value={roleId}>{roleId}</option>}
                  {roles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>}
              <p className="m-0 text-xs text-muted-foreground">{D.readsFromAgents}</p>
            </>
          )}
          <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground">{D.providerField}
            <select value={provider} data-delegate-field="provider" disabled={noProvider} className="h-8 min-w-0 rounded-md border bg-background px-2 text-sm text-foreground"
              onChange={event => { setProviderId(event.target.value); setModel(null); }}>
              {choices.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </label>
          {mode === 'role' && <ModelField value={model} provider={providers.find(item => item.id === provider)} agent={agent} onChange={setModel} />}
          {agent !== undefined && providers.map(item => {
            const state = item.agentModes?.[agent.mode];
            return state?.ok === true ? null : (
              <p key={item.id} className="m-0 text-xs text-muted-foreground">
                {S.parleyAgents.form.providerReason(item.label, state?.reason ?? D.unknownAgentMode)}
              </p>
            );
          })}
          <div className="flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground">{D.workField}
            <span className="truncate text-sm font-normal text-foreground" data-delegate-field="work" title={entry?.projectPath}>{entry === null ? S.backlog.noWorkspace : entry.map.work.title}</span>
          </div>
          {ownCopy && <p className="m-0 text-xs text-muted-foreground" data-delegate-hint="own-copy">{D.ownCopy}</p>}
          {ownCopy && <OneTurnNote provider={provider} />}
          {worktreeAvailable && mode === 'role' && !ownCopy && (
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={worktree} data-delegate-field="worktree" onCheckedChange={value => setWorktree(value === true)} />
              {D.ownWorktree}
            </label>
          )}
          <p className="m-0 text-xs text-muted-foreground">{D.delegateNote}</p>
          {noProvider && <p role="status" className="m-0 text-xs text-muted-foreground" data-delegate-hint="no-provider">{D.noProvider}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" data-card-action="delegate-cancel" onClick={onClose}>{S.board.cancel}</Button>
          <Button type="button" size="sm" data-card-action="delegate-go" disabled={blocked} onClick={() => { void submit(); }}>{D.delegateGo}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
