/**
 * Настройки Flow проекта (8.4г и §7.8): порог застоя, настройки команды и правило предложений агентов. Человек задаёт дни, хост хранит часы. Значения
 * читаются при открытии, а сохраняются от увиденного: если их сменили в другом окне, ничего не затирается. Настройки команды
 * действуют на новые задачи; старый хост их не отдаёт, и тогда полей нет.
 */
import { useCallback, useEffect, useState } from 'react';
import type { AgentSummary, BacklogRule, TaskMethodResults } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import type { BoardProject } from '../board/board-model.js';
import { useBoardStore } from '../board/board-store.js';
import { useProvidersStore } from '../store/providers.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';

const DAYS_MAX = 30;
const control = 'h-8 min-w-0 rounded-md border border-input bg-background px-2 text-sm text-foreground';
type Plan = NonNullable<TaskMethodResults['tasks.views']['flow']>;
const RULES: readonly BacklogRule[] = ['ask', 'problems', 'everything'];

export function FlowSettings({ bridge, projectId, project, onClose }: { bridge: Pick<ParleyBridge, 'call'>; projectId: string; project: BoardProject; onClose(): void }): JSX.Element {
  const words = S.flow.settings;
  /** Выбранное человеком; пока не выбрано — то, что в снимке проекта. */
  const [picked, setPicked] = useState<BacklogRule>();
  const [hours, setHours] = useState<number | null>(null);
  const [days, setDays] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Что прочитано и что набрал человек. */
  const [seen, setSeen] = useState<Plan>();
  const [plan, setPlan] = useState<Plan>();
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const providers = useProvidersStore(state => state.providers);
  /** `mine` — несохранённое человеком: оно остаётся поверх прочитанного. */
  const read = useCallback(async (mine?: { days: string | null; plan: Partial<Plan> }): Promise<void> => {
    const { stallHours, flow } = await bridge.call('tasks.views', { projectId });
    setHours(stallHours);
    setSeen(flow);
    setPlan(flow && { ...flow, ...mine?.plan });
    // Порог не из окна может быть не кратен суткам: показываем дробь, а без правки не переписываем.
    setDays(mine?.days ?? String(Number((stallHours / 24).toFixed(2))));
  }, [bridge, projectId]);
  useEffect(() => { void read().catch(() => setError(words.failed)); }, [read, words]);
  const withPlan = seen !== undefined;
  useEffect(() => {
    if (!withPlan) return;
    let stale = false;
    void bridge.call('agents.list', {}).then(result => { if (!stale) setAgents(result?.agents.filter(agent => agent.provider !== undefined) ?? []); }, () => {});
    return () => { stale = true; };
  }, [bridge, withPlan]);
  const change = (next: Partial<Plan>): void => { setPlan(current => current && { ...current, ...next }); setError(null); };
  const allowed = (id: string): boolean => plan?.vendors == null || plan.vendors.includes(id);
  /** Все включены — это `null`: вендор, подключённый позже, тоже доступен. */
  const toggle = (id: string, on: boolean): void => {
    const ids = providers.map(provider => provider.id).filter(one => (one === id ? on : allowed(one)));
    change({ vendors: ids.length === providers.length ? null : ids });
  };

  const save = async (): Promise<void> => {
    if (busy || hours === null) return;
    const kept = Number(days) === Number((hours / 24).toFixed(2));
    const changed = JSON.stringify(plan) !== JSON.stringify(seen);
    const rule = picked === project.snapshot.rule ? undefined : picked;
    if (kept && !changed && rule === undefined) { onClose(); return; }
    const value = Number(days);
    if (!kept && (!Number.isInteger(value) || value < 1 || value > DAYS_MAX)) { setError(words.needs); return; }
    if (plan?.vendors?.length === 0) { setError(words.needsVendor); return; }
    setBusy(true);
    try {
      if (rule !== undefined) useBoardStore.getState().apply(await bridge.call('backlog.preferences.set', { projectPath: project.projectPath, rule }));
      if (!kept || changed) {
        await bridge.call('tasks.settings', {
          projectId, commandId: crypto.randomUUID(), stallHours: kept ? hours : value * 24, previous: hours,
          ...(changed && plan && seen ? { flow: { ...plan, model: plan.model?.trim() || null }, previousFlow: seen } : {}),
        });
      }
      onClose();
    } catch (failure) {
      const conflict = decodeIpcError(failure).data?.['code'] === 'task-conflict';
      setError(conflict ? words.changed : words.failed);
      if (conflict) {
        const edited = Object.entries(plan ?? {}).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(seen?.[key as keyof Plan]));
        await read({ days: kept ? null : days, plan: Object.fromEntries(edited) }).catch(() => {});
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader><DialogTitle>{words.title}</DialogTitle><DialogDescription>{words.intro}</DialogDescription></DialogHeader>
        <form className="flex flex-col gap-2 text-sm" noValidate onSubmit={event => { event.preventDefault(); void save(); }}>
          <label className="flex flex-col gap-1">
            {words.stalled}
            <input type="number" min={1} max={DAYS_MAX} step={1} disabled={hours === null} value={days}
              className="w-28 rounded-xl border border-input bg-background px-3 py-1.5 text-sm"
              onChange={event => { setDays(event.target.value); setError(null); }} />
          </label>
          <p className="m-0 text-muted-foreground">{hours === null && error === null ? words.loading : words.stalledHint}</p>
          <label className="flex flex-col gap-1">
            {S.backlog.agentSuggestions}
            <select className={control} value={picked ?? project.snapshot.rule} data-flow-rule="" onChange={event => { setPicked(event.target.value as BacklogRule); setError(null); }}>
              {RULES.map(rule => <option key={rule} value={rule}>{S.backlog[rule]}</option>)}
            </select>
          </label>
          {plan !== undefined && (
            <>
              <label className="flex flex-col gap-1">
                {words.lead}
                <select className={control} value={plan.lead ?? ''} data-flow-lead="" onChange={event => change({ lead: event.target.value || null })}>
                  <option value="">{words.leadAuto}</option>
                  {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
                  {plan.lead !== null && !agents.some(agent => agent.id === plan.lead) && <option value={plan.lead}>{plan.lead}</option>}
                </select>
              </label>
              {plan.lead === null && (
                <label className="flex flex-col gap-1">
                  {words.vendor}
                  <select className={control} value={plan.provider ?? ''} data-flow-vendor="" onChange={event => change({ provider: event.target.value || null, model: null })}>
                    <option value="">{words.vendorAuto}</option>
                    {providers.map(provider => <option key={provider.id} value={provider.id}>{provider.label}</option>)}
                  </select>
                </label>
              )}
              {plan.lead === null && plan.provider !== null && (
                <label className="flex flex-col gap-1">
                  {words.model}
                  <input className={control} value={plan.model ?? ''} placeholder={words.modelHint} maxLength={256} data-flow-model="" onChange={event => change({ model: event.target.value || null })} />
                </label>
              )}
              {providers.length > 0 && (
                <fieldset className="m-0 flex flex-wrap gap-x-4 gap-y-1 border-0 p-0">
                  <legend className="mb-1">{words.vendors}</legend>
                  {providers.map(provider => (
                    <label key={provider.id} className="flex items-center gap-1.5">
                      <input type="checkbox" checked={allowed(provider.id)} data-flow-allow={provider.id} onChange={event => toggle(provider.id, event.target.checked)} />
                      {provider.label}
                    </label>
                  ))}
                </fieldset>
              )}
              <label className="flex items-center gap-1.5">
                <input type="checkbox" checked={plan.checkBeforeStart} data-flow-check="" onChange={event => change({ checkBeforeStart: event.target.checked })} />
                {words.check}
              </label>
              <p className="m-0 text-muted-foreground">{words.checkHint}</p>
              <label className="flex items-center gap-1.5">
                <input type="checkbox" checked={plan.discussBeforePlan} data-flow-discuss="" onChange={event => change({ discussBeforePlan: event.target.checked })} />
                {words.discussBeforePlan}
              </label>
              <p className="m-0 text-muted-foreground">{words.discussHint}</p>
              <label className="flex items-center gap-1.5">
                <input type="checkbox" checked={plan.approvePlan} data-flow-approve="" onChange={event => change({ approvePlan: event.target.checked })} />
                {words.approvePlan}
              </label>
            </>
          )}
          {error !== null && <p role="alert" className="m-0 text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>{S.board.cancel}</Button>
            <Button type="submit" disabled={busy || hours === null}>{words.save}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
