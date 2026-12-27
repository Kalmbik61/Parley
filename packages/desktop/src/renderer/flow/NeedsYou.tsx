/**
 * «Ждёт вас» на Overview (этап 8, задача 8.1б): по строке на задачу с действием прямо в ней. Что ждёт и в каком порядке,
 * считает хост (8.1а); отсрочка и позиция чтения — тоже его. Набранный ответ держится по ключу причины и переживает
 * обновление списка и неудачную отправку.
 */
import { dayText } from './day-text.js';
import { useState, type ReactNode } from 'react';
import { CalendarDays, CircleHelp, CirclePause, ClipboardCheck, Clock, Lightbulb, Workflow } from 'lucide-react';
import { S } from '../../shared/strings.js';
import { displayLocale } from '../../shared/app-locale.js';
import { relativeTimeAgo } from '../lib/relative-time.js';
import { Button } from '../ui/button.js';

export type NeedsYouKind = 'question' | 'proposal' | 'stop' | 'result' | 'findings' | 'due';

export interface NeedsYouItem {
  /** Ключ причины: новая причина — новый ключ, отсрочка и черновик ответа привязаны к нему. */
  cause: string;
  kind: NeedsYouKind;
  taskId: string;
  number: string;
  title: string;
  /** Кто ждёт: имя сессии или комнаты; у срока никого. */
  who?: string | undefined;
  /** Когда причина появилась. */
  at?: string | undefined;
  /** Вопрос, отчёт, причина остановки или выводы. */
  text?: string | undefined;
  options?: readonly string[] | undefined;
  /** Просьба утвердить план. */
  approval?: boolean | undefined;
  dueDate?: string | undefined;
  /** Команду остановили: вместо «Start» — «Continue», Start начал бы без сделанного. */
  stopped?: boolean | undefined;
  /** Есть сессия, которую можно открыть. */
  session?: boolean | undefined;
  /** Остановку продолжают прямо в строке; иначе выбор — в панели задачи. */
  resumable?: boolean | undefined;
  /** Задачу ведёт команда: отдать её другому агенту из строки нельзя. */
  team?: boolean | undefined;
  /** Что сдала команда. Без этого её результат из строки не принимают. */
  report?: { text: string | null; met: number; total: number; branch: string | null } | undefined;
  /** Отложена до этого момента. */
  snoozedUntil?: string | undefined;
}

/** `false` — не записано: набранное остаётся, причину отказа показывает вызывающий. */
export interface NeedsYouActions {
  open(item: NeedsYouItem): void;
  openSession(item: NeedsYouItem): void;
  answer(item: NeedsYouItem, text: string): Promise<boolean>;
  start(item: NeedsYouItem): Promise<boolean>;
  resume(item: NeedsYouItem): Promise<boolean>;
  reassign(item: NeedsYouItem): void;
  accept(item: NeedsYouItem): Promise<boolean>;
  returnWith(item: NeedsYouItem, note: string): Promise<boolean>;
  closeFindings(item: NeedsYouItem): Promise<boolean>;
  setDue(item: NeedsYouItem, dueDate: string | null): Promise<boolean>;
  snooze(item: NeedsYouItem): void;
  unsnooze(item: NeedsYouItem): void;
}

const ICONS = { question: CircleHelp, proposal: Workflow, stop: CirclePause, result: ClipboardCheck, findings: Lightbulb, due: CalendarDays };
const field = 'min-w-0 flex-1 rounded-xl border border-input bg-background px-3 py-1.5 text-sm';

export function NeedsYou({ items, actions, now = new Date() }: { items: readonly NeedsYouItem[]; actions: NeedsYouActions; now?: Date }): JSX.Element {
  const N = S.flow.needs;
  const waiting = items.filter(item => item.snoozedUntil === undefined);
  const snoozed = items.filter(item => item.snoozedUntil !== undefined);
  return (
    <section aria-label={N.title} className="flex min-w-0 flex-col rounded-3xl border border-border bg-card px-4 py-3.5" data-needs-you>
      <h2 className="m-0 mb-1 text-base font-semibold">{N.title}{waiting.length > 0 && <span className="ml-2 text-xs font-normal text-muted-foreground" data-needs-count>{waiting.length}</span>}</h2>
      {waiting.length === 0 && <p className="m-0 text-sm text-muted-foreground">{N.empty}</p>}
      <ul className="m-0 flex list-none flex-col p-0">
        {waiting.map(item => <Row key={item.cause} item={item} actions={actions} now={now} />)}
      </ul>
      {snoozed.length > 0 && (
        <ul className="m-0 mt-2 flex list-none flex-col gap-1 border-t border-border p-0 pt-2 text-xs text-muted-foreground" aria-label={N.snoozed}>
          {snoozed.map(item => (
            <li key={item.cause} className="flex min-w-0 flex-wrap items-center gap-x-2" data-snoozed={item.number}>
              <span className="min-w-0 [overflow-wrap:anywhere]">{item.number} {item.title} · {N.backAt(new Date(item.snoozedUntil!).toLocaleString(displayLocale(), { weekday: 'short', hour: '2-digit', minute: '2-digit' }))}</span>
              <button type="button" className="underline underline-offset-2" onClick={() => actions.unsnooze(item)}>{N.wake}</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Row({ item, actions, now }: { item: NeedsYouItem; actions: NeedsYouActions; now: Date }): JSX.Element {
  const N = S.flow.needs;
  const [draft, setDraft] = useState('');
  const [returning, setReturning] = useState(false);
  const [busy, setBusy] = useState(false);
  const Icon = ICONS[item.kind];
  // Двойное нажатие — одна команда.
  const send = async (run: () => Promise<boolean>, sent?: () => void): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      if (await run()) sent?.();
    } finally {
      setBusy(false);
    }
  };
  /** `data` — текст из задачи, а не подпись кнопки: ему обычный шрифт. */
  const action = (label: string, run: () => void, primary = false, data = false): ReactNode => (
    <Button type="button" size="sm" variant={primary ? 'default' : 'outline'} disabled={busy} className={data ? 'font-sans' : undefined} data-needs-action={label} onClick={run}>{label}</Button>
  );
  const ago = item.at === undefined ? '' : relativeTimeAgo(item.at, now);
  return (
    <li className="grid min-w-0 grid-cols-[20px_minmax(0,1fr)_auto] gap-x-2.5 gap-y-0.5 border-t border-border py-2.5 first:border-t-0" data-needs={item.kind} data-cause={item.cause}>
      <Icon className="mt-0.5 size-4 text-primary" aria-hidden="true" />
      <div className="min-w-0">
        <button type="button" className="max-w-full text-left text-sm font-semibold underline-offset-2 [overflow-wrap:anywhere] hover:underline" onClick={() => actions.open(item)}>{item.title}</button>
        <div className="text-xs text-muted-foreground">
          {item.number}
          {item.kind === 'due' && item.dueDate !== undefined
            ? <> · <span className="font-semibold text-destructive">{N.wasDue(dayText(item.dueDate))}</span></>
            : <> · {item.stopped === true ? N.stopped : N.kind[item.kind](item.who ?? N.someone)}{ago !== '' && ` · ${ago === S.time.now ? N.justNow : ago}`}</>}
        </div>
      </div>
      <button type="button" className="inline-flex size-7 items-center justify-center rounded-full hover:bg-foreground/10" aria-label={N.snooze(item.number)} title={N.snoozeHint} onClick={() => actions.snooze(item)}>
        <Clock className="size-3.5" aria-hidden="true" />
      </button>
      <div className="col-start-2 col-end-4 mt-0.5 flex min-w-0 flex-col gap-2 text-sm">
        {item.report !== undefined && <Report report={item.report} />}
        {item.text !== undefined && <p className="m-0 max-w-[72ch] whitespace-pre-line [overflow-wrap:anywhere]">{item.text}</p>}
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {item.kind === 'question' && (
            <>
              {item.approval
                // Ответ «Approve» сверяет хост; всё остальное — замечания к плану, поэтому без текста «переделать» нечего.
                ? action(S.flow.team.approve, () => { void send(() => actions.answer(item, 'Approve')); }, true)
                : item.options?.map(option => <span key={option} className="inline-flex">{action(option, () => { void send(() => actions.answer(item, option)); }, false, true)}</span>)}
              <form className="flex min-w-0 flex-[1_1_230px] gap-1.5" onSubmit={event => {
                event.preventDefault();
                if (draft.trim() !== '') void send(() => actions.answer(item, item.approval ? `Rework: ${draft.trim()}` : draft.trim()), () => setDraft(''));
              }}>
                <input className={field} value={draft} aria-label={N.answerTo(item.number)} placeholder={item.approval ? S.flow.team.reworkPlan : N.ownWords} onChange={event => setDraft(event.target.value)} />
                <Button type="submit" size="sm" variant="outline" disabled={busy || draft.trim() === ''}>{item.approval ? S.flow.team.rework : N.send}</Button>
              </form>
            </>
          )}
          {item.kind === 'proposal' && item.stopped === true && <>{action(N.resume, () => { void send(() => actions.resume(item)); }, true)}{action(N.open, () => actions.open(item))}</>}
          {item.kind === 'proposal' && item.stopped !== true && <>{action(N.start, () => { void send(() => actions.start(item)); }, true)}{action(N.check, () => actions.open(item))}</>}
          {item.kind === 'stop' && <>{item.resumable ? action(N.resume, () => { void send(() => actions.resume(item)); }) : action(N.open, () => actions.open(item))}{!item.team && action(N.reassign, () => actions.reassign(item))}</>}
          {item.kind === 'result' && !returning && <>{item.team && item.report === undefined
            ? action(N.open, () => actions.open(item))
            : action(S.flow.team.accept, () => { void send(() => actions.accept(item)); }, true)}{action(N.return, () => setReturning(true))}</>}
          {item.kind === 'result' && returning && (
            <form className="flex min-w-0 flex-[1_1_100%] flex-col gap-1.5" onSubmit={event => {
              event.preventDefault();
              if (draft.trim() !== '') void send(() => actions.returnWith(item, draft.trim()), () => { setDraft(''); setReturning(false); });
            }}>
              <textarea className={`${field} min-h-[58px] [field-sizing:content]`} value={draft} autoFocus aria-label={N.note(item.number)} placeholder={N.notePlaceholder} onChange={event => setDraft(event.target.value)} />
              <div className="flex gap-1.5">
                <Button type="submit" size="sm" disabled={busy || draft.trim() === ''}>{N.sendBack}</Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setReturning(false)}>{S.board.cancel}</Button>
              </div>
            </form>
          )}
          {item.kind === 'findings' && <>{action(N.read, () => actions.open(item))}{action(N.close, () => { void send(() => actions.closeFindings(item)); })}<span className="text-xs text-muted-foreground">{N.noAccept}</span></>}
          {item.kind === 'due' && (
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">{N.newDate}
              <input type="date" className="rounded-full border border-input bg-background px-2 py-1 text-sm text-foreground" defaultValue={item.dueDate} disabled={busy}
                onChange={event => { const value = event.target.value; if (value !== '') void send(() => actions.setDue(item, value)); }} />
            </label>
          )}
          {item.session === true && action(N.openSession, () => actions.openSession(item))}
        </div>
      </div>
    </li>
  );
}

/** Первые строки отчёта, условия и ветка: человек видит, что принимает. */
function Report({ report }: { report: NonNullable<NeedsYouItem['report']> }): JSX.Element {
  const N = S.flow.needs;
  const [full, setFull] = useState(false);
  const text = report.text ?? S.flow.team.noResultText;
  const long = text.length > 200 || text.split('\n').length > 3;
  return (
    <div className="flex min-w-0 flex-col items-start gap-1" data-needs-report>
      <p className={`m-0 max-w-[72ch] whitespace-pre-line [overflow-wrap:anywhere] ${full ? '' : 'line-clamp-3'}`}>{text}</p>
      {long && <button type="button" className="text-xs underline underline-offset-2" aria-expanded={full} onClick={() => setFull(!full)}>{full ? N.shortReport : N.fullReport}</button>}
      <p className="m-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
        {N.met(report.met, report.total)}{report.branch !== null && <> · {S.flow.team.branch}: <code>{report.branch}</code></>}
      </p>
    </div>
  );
}
