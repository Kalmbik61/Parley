/**
 * Изменения агентов, расписаний и вендоров, которые внёс или предлагает агент (задача 4.3б). Предложенные стоят карточками в
 * блоке «Waiting for your decision» с Accept и Decline; остальные — списком «Changes by agents» с Undo. Всё, что пишет,
 * делает хост; отказ показывается в самой карточке, ничего не затирая.
 */
import { useState } from 'react';
import type { AgentChangeView } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { providerName, S } from '../../shared/strings.js';
import { isLoopbackAddress } from '../components/providers/custom-provider-draft.js';
import { relativeTimeAgo } from '../lib/relative-time.js';
import { useProvidersStore } from '../store/providers.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { Button } from '../ui/button.js';
import { useParleyAgentsStore } from './agents-store.js';
import { BLOCK, BLOCK_HEADING } from './block-style.js';
import { FullAccessConsent } from './FullAccessConsent.js';
import { hostSentence } from './run-text.js';
import { everyText, SCHEDULE_DAYS, scheduleColumnText } from './schedule-text.js';

/** Внутренние id агентов и провайдеров — их нынешними названиями; незнакомый остаётся как есть. */
function useLabels(): { agent(id: string): string; provider(id: string): string } {
  const agents = useParleyAgentsStore((s) => s.agents);
  const providers = useProvidersStore((s) => s.providers);
  return {
    agent: (id) => agents.find((row) => row.stem === id)?.name ?? id,
    provider: (id) => {
      const found = providers.find((row) => row.id === id);
      return found === undefined ? id : providerName(found.id, found.label);
    },
  };
}

type Labels = ReturnType<typeof useLabels>;

/** Имя записи на момент изменения; когда хост его не знает — нынешнее или сам id. */
function useSubject(change: AgentChangeView, labels: Labels): string {
  const schedule = useParleyAgentsStore((s) => s.schedules.find((row) => row.id === change.objectId));
  if (change.name !== null) return change.name;
  const id = change.objectId ?? '';
  if (change.object === 'agent') return labels.agent(id);
  if (change.object === 'vendor') return labels.provider(id);
  const agent = change.fields.find((row) => row.field === 'agent');
  const of = agent?.after ?? agent?.before ?? schedule?.agent;
  return schedule?.name ?? (typeof of === 'string' ? labels.agent(of) : id);
}

function valueText(field: string, value: unknown, labels: Labels): string {
  const C = S.parleyAgents.changes;
  if (value === null || value === undefined || value === '') return C.nothing;
  if (typeof value === 'boolean') return value ? C.yes : C.no;
  if (field === 'mode') return S.parleyAgents.modes[value as keyof typeof S.parleyAgents.modes] ?? String(value);
  if (field === 'agent') return labels.agent(String(value));
  if (field === 'provider') return labels.provider(String(value));
  if (field === 'kind') return value === 'column' ? S.parleyAgents.schedules.form.column : S.parleyAgents.schedules.form.timer;
  if (field === 'columnKey') return scheduleColumnText(value as 'in-progress' | 'review');
  if (field === 'state') return C.states[value as 'active' | 'paused'] ?? String(value);
  if (Array.isArray(value)) return value.length === 0 ? C.nothing : value.join(', ');
  if (field === 'when') {
    const when = value as { every?: number; at?: string; days?: number[] };
    if (when.every !== undefined) return everyText(when.every);
    const { weekdays } = S.parleyAgents.schedules.form;
    return S.parleyAgents.schedules.atTime(SCHEDULE_DAYS.filter((day) => when.days?.includes(day)).map((day) => weekdays[day - 1]).join(', '), when.at ?? '');
  }
  if (typeof value === 'object') return Object.entries(value).map(([key, item]) => `${key}: ${String(item)}`).join(', ');
  return String(value);
}

/** «Было → стало» — только у правки: у созданного прежнего нет, у удалённого нет нового. */
function Diff({ action, fields }: { action: AgentChangeView['action']; fields: AgentChangeView['fields'] }): JSX.Element {
  const names: Record<string, string> = S.parleyAgents.changes.fields;
  const labels = useLabels();
  return (
    <dl className="flex min-w-0 flex-col gap-1 text-xs">
      {fields.map((row) => (
        <div key={row.field} className="flex min-w-0 flex-wrap gap-x-1.5" data-change-field={row.field}>
          <dt className="shrink-0 text-muted-foreground">{names[row.field] ?? row.field}</dt>
          {(action === 'create' || action === 'run' ? [row.after] : action === 'delete' ? [row.before] : [row.before, row.after]).map((value, index) => (
            <dd key={index} className="line-clamp-3 min-w-0 break-words" title={valueText(row.field, value, labels)}>
              {index === 1 && <span aria-hidden className="me-1.5 text-muted-foreground">→</span>}
              {valueText(row.field, value, labels)}
            </dd>
          ))}
        </div>
      ))}
    </dl>
  );
}

/** Кто, когда и по какой просьбе. Просьба — слова человека или агента: обычный текст, без разметки. */
function Origin({ change }: { change: AgentChangeView }): JSX.Element {
  const C = S.parleyAgents.changes;
  const { by } = change;
  const label = useWorksStore((s) => s.entries.find((row) => row.projectPath === by.projectPath && row.map.work.id === by.workId)
    ?.map.sessions.find((session) => session.id === by.sessionId)?.label);
  const words = change.request === null ? C.why(change.why) : C.asked(change.request);
  return (
    <>
      <p className="line-clamp-3 min-w-0 break-words text-xs" title={words}>{words}</p>
      <p className="min-w-0 break-words text-xs text-muted-foreground">
        {`${by.sessionId} ${label ?? ''}`.trim()} · <time dateTime={change.createdAt}>{relativeTimeAgo(change.createdAt, new Date())}</time>
      </p>
    </>
  );
}

function KeyAddress({ change }: { change: AgentChangeView }): JSX.Element | null {
  // Отменённое изменение адрес вернуло: предупреждать не о чем.
  if (change.keyAddress === null || change.state === 'undone') return null;
  const C = S.parleyAgents.changes;
  const text = change.state === 'proposed' ? C.keyAddress : C.keyAddressDone;
  return (
    <p className="min-w-0 break-all rounded-lg border border-destructive/40 p-2 text-xs" data-change-key-address>
      {text(change.keyAddress.before, change.keyAddress.after)}
    </p>
  );
}

/** Новый вендор без ключа работать не начнёт: ключ человек вводит в той же форме настроек. */
function AddKey({ change }: { change: AgentChangeView }): JSX.Element | null {
  const vendor = useProvidersStore((s) => s.providers.find((row) => row.id === change.objectId));
  if (change.object !== 'vendor' || change.action !== 'create' || change.state !== 'applied') return null;
  const custom = vendor?.custom;
  if (custom == null || !('baseUrl' in custom) || vendor?.keyHint != null || isLoopbackAddress(custom.baseUrl)) return null;
  return (
    <Button size="xs" variant="outline" onClick={() => useUiStore.getState().openSettingsDialog('providers', { provider: vendor!.id })}>
      {S.parleyAgents.changes.addKey}
    </Button>
  );
}

function ChangeCard({ bridge, change }: { bridge: ParleyBridge; change: AgentChangeView }): JSX.Element {
  const C = S.parleyAgents.changes;
  const name = useSubject(change, useLabels());
  const [busy, setBusy] = useState(false);
  const [alert, setAlert] = useState<string | null>(null);
  const [fullAccess, setFullAccess] = useState(false);
  /** Расписания, оставшиеся на паузе после Undo агента. */
  const [resume, setResume] = useState(0);
  const proposed = change.state === 'proposed';
  const headline = C.headline((proposed ? C.wanted : C.done)[change.action], C.objects[change.object], name);

  const act = async (run: () => Promise<unknown>, failed: string): Promise<void> => {
    if (busy) return;
    setBusy(true); setAlert(null);
    try {
      await run();
    } catch (err: unknown) {
      console.warn('[parley] agent change', err);
      const detail = hostSentence(err, '');
      setAlert(detail === '' ? failed : `${failed} ${detail}`);
    } finally {
      // Событие хоста могло прийти раньше ответа или не прийти вовсе: список читается заново в любом случае.
      await useParleyAgentsStore.getState().loadChanges(bridge);
      setBusy(false);
    }
  };

  return (
    <li className="flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-card p-3 text-sm" data-change={change.id} data-change-state={change.state}>
      <p className="min-w-0 break-words font-medium">{headline}</p>
      <Origin change={change} />
      {change.reason === 'not-confirmed' && proposed && <p className="text-xs text-muted-foreground">{C.notConfirmed}</p>}
      {change.fields.length > 0 && (proposed
        ? <Diff action={change.action} fields={change.fields} />
        : (
          <details className="min-w-0 text-xs">
            <summary className="cursor-pointer text-muted-foreground">{C.whatChanged}</summary>
            <div className="pt-1"><Diff action={change.action} fields={change.fields} /></div>
          </details>
        ))}
      <KeyAddress change={change} />
      {proposed && change.fullAccess && <FullAccessConsent checked={fullAccess} disabled={busy} onChange={setFullAccess} />}
      {alert !== null && <p role="alert" className="break-words text-xs text-destructive">{alert}</p>}
      {change.state === 'running' && <p className="text-xs text-muted-foreground">{C.running}</p>}
      {change.state === 'unknown' && <p className="text-xs text-muted-foreground">{C.unknown}</p>}
      {change.state === 'undone' && <p role="status" className="text-xs text-muted-foreground">{resume > 0 ? C.undonePaused(resume) : C.undone}</p>}
      <div className="flex flex-wrap items-center gap-2 empty:hidden">
        {proposed && (
          <>
            <Button size="xs" disabled={busy || (change.fullAccess && !fullAccess)} aria-label={`${S.parleyAgents.proposals.accept}: ${headline}`}
              onClick={() => void act(() => bridge.call('agents.acceptChange', { id: change.id, ...(change.fullAccess ? { fullAccess: true as const } : {}) }), C.acceptFailed)}>
              {S.parleyAgents.proposals.accept}
            </Button>
            <Button size="xs" variant="ghost" disabled={busy} aria-label={`${S.parleyAgents.proposals.dismiss}: ${headline}`}
              onClick={() => void act(() => bridge.call('agents.dismissChange', { id: change.id }), S.parleyAgents.proposals.dismissFailed)}>
              {S.parleyAgents.proposals.dismiss}
            </Button>
          </>
        )}
        {change.state === 'applied' && change.action !== 'run' && (
          <Button size="xs" variant="outline" disabled={busy} aria-label={`${C.undo}: ${headline}`}
            onClick={() => void act(async () => { setResume((await bridge.call('agents.undoChange', { id: change.id })).resume); }, C.undoFailed)}>
            {C.undo}
          </Button>
        )}
        <AddKey change={change} />
      </div>
    </li>
  );
}

/** Карточки предложенных изменений для общего блока решений. */
export function ProposedChanges({ bridge, changes }: { bridge: ParleyBridge; changes: AgentChangeView[] }): JSX.Element {
  return <>{changes.map((change) => <ChangeCard key={change.id} bridge={bridge} change={change} />)}</>;
}

export function ChangeList({ bridge, changes }: { bridge: ParleyBridge; changes: AgentChangeView[] }): JSX.Element | null {
  const rows = changes.filter((change) => change.state !== 'proposed');
  if (rows.length === 0) return null;
  const title = S.parleyAgents.changes.title;
  return (
    <section aria-label={title} className={BLOCK}>
      <h3 className={BLOCK_HEADING}>{title}</h3>
      <ul className="flex min-w-0 max-w-3xl flex-col gap-2">
        {rows.map((change) => <ChangeCard key={change.id} bridge={bridge} change={change} />)}
      </ul>
    </section>
  );
}
