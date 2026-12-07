/** Форма «Delegate…» (этап 1): роль, провайдер, работа, свой worktree. Модель и усилие не спрашиваются — их берёт роль. */
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import type { RoleSummary } from '@parley/core';
import { roleIsPortable } from '@parley/core/role-choice';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { useLayoutStore } from '../layout/store.js';
import { useWorksStore } from '../store/works.js';
import { ensureId } from './board-actions.js';
import { dialogWorkOf } from './board-send.js';
import type { BoardCard } from './board-model.js';
import { useBoardStore } from './board-store.js';
import type { BoardBridge } from './board-store.js';
import { useDispatchStore } from './dispatch-store.js';

const DEFAULT_ROLE = 'builtin:executor';
interface ProviderChoice { id: string; label: string }

export interface DelegateDialogProps { bridge: BoardBridge; card: BoardCard; open: boolean; onClose(): void }

/** Провайдеры, на которых роль может идти: роль Claude Code или Codex — только на своём, остальные — на любом доступном. */
export function providersFor(role: Pick<RoleSummary, 'source' | 'provider'> | undefined, available: readonly ProviderChoice[]): ProviderChoice[] {
  if (role === undefined || roleIsPortable(role.source)) return [...available];
  return available.filter(provider => provider.id === role.provider);
}

export function DelegateDialog({ bridge, card, open, onClose }: DelegateDialogProps): JSX.Element {
  const entries = useWorksStore(s => s.entries);
  const activeKey = useLayoutStore(s => s.activeWorkKey);
  const entry = useMemo(() => dialogWorkOf(card.project, entries, activeKey), [card.project, entries, activeKey]);
  const [roles, setRoles] = useState<RoleSummary[]>([]);
  const [providers, setProviders] = useState<ProviderChoice[]>([]);
  const [roleId, setRoleId] = useState(DEFAULT_ROLE);
  const [providerId, setProviderId] = useState('');
  const [worktree, setWorktree] = useState(false);
  const [worktreeAvailable, setWorktreeAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const workPath = entry?.projectPath ?? null;

  useEffect(() => {
    if (!open) return;
    let stale = false;
    setWorktree(false); setWorktreeAvailable(false);
    void bridge.call('providers.list', {}).then(result => {
      if (!stale) setProviders(result.providers.filter(provider => provider.available).map(provider => ({ id: provider.id, label: provider.label })));
    }, () => { if (!stale) setProviders([]); });
    if (workPath !== null) {
      void bridge.call('roles.list', { projectPath: workPath }).then(result => {
        if (stale) return;
        setRoles(result.roles);
        setRoleId(current => (result.roles.some(role => role.id === current) ? current : (result.roles.find(role => role.id === DEFAULT_ROLE) ?? result.roles[0])?.id ?? DEFAULT_ROLE));
      }, () => { if (!stale) setRoles([]); });
      void bridge.call('worktrees.available', { projectPath: workPath }).then(result => { if (!stale) setWorktreeAvailable(result.available); }, () => {});
    }
    return () => { stale = true; };
  }, [open, bridge, workPath]);

  const role = roles.find(item => item.id === roleId);
  const choices = useMemo(() => providersFor(role, providers), [role, providers]);
  // Провайдер роли — по умолчанию; не подошёл или пропал — первый из подходящих.
  const provider = choices.some(item => item.id === providerId) ? providerId : (choices.find(item => item.id === role?.provider)?.id ?? choices[0]?.id ?? '');
  const noProvider = choices.length === 0;
  const blocked = entry === null || noProvider || busy;

  const submit = async (): Promise<void> => {
    if (entry === null || provider === '') return;
    setBusy(true);
    try {
      const { id } = await ensureId(bridge, card);
      const row = await bridge.call('board.dispatch.delegate', {
        projectPath: card.project.projectPath, workProjectPath: entry.projectPath, cardId: id, workId: entry.map.work.id,
        target: { kind: 'role', role: roleId }, provider, model: null, worktree: worktreeAvailable && worktree,
      });
      void useDispatchStore.getState().refresh(bridge, row.cardProjectPath);
      onClose();
    } catch (error) {
      if (decodeIpcError(error).code === 'conflict') {
        toast(S.board.changed);
        void useBoardStore.getState().refresh(bridge, card.project.projectPath);
      } else toast(S.board.failed);
    } finally { setBusy(false); }
  };

  const D = S.board.dispatch;
  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <DialogContent className="max-w-[360px]">
        <DialogHeader>
          <DialogTitle className="truncate" title={card.item.title}>{D.delegateTitle}</DialogTitle>
          <DialogDescription className="line-clamp-2 [overflow-wrap:anywhere]">{card.item.title}</DialogDescription>
        </DialogHeader>
        <div className="flex min-w-0 flex-col gap-2">
          <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground">{D.roleField}
            <select value={roleId} data-delegate-field="role" className="h-8 min-w-0 rounded-md border bg-background px-2 text-sm text-foreground"
              onChange={event => setRoleId(event.target.value)}>
              {roles.length === 0 && <option value={roleId}>{roleId}</option>}
              {roles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground">{D.providerField}
            <select value={provider} data-delegate-field="provider" disabled={noProvider} className="h-8 min-w-0 rounded-md border bg-background px-2 text-sm text-foreground"
              onChange={event => setProviderId(event.target.value)}>
              {choices.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </label>
          <div className="flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground">{D.workField}
            <span className="truncate text-sm font-normal text-foreground" data-delegate-field="work" title={entry?.projectPath}>{entry === null ? S.backlog.noWorkspace : entry.map.work.title}</span>
          </div>
          {worktreeAvailable && (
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
