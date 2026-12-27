/**
 * Переход задач проекта из файлов в базу и обратно (этап 5, 5.4б.3). Сверка (`tasks.transition.check`) ничего не меняет,
 * переход выполняет только показанную. Диалог сам ничего не останавливает и без кнопки человека ничего не переводит.
 */
import { Chevron, SUMMARY } from './disclosure.js';
import { columnTitle } from './move-text.js';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type {
  TaskExternalChange, TaskTransitionCheck, TaskTransitionMethodParams,
} from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';

type Decisions = NonNullable<TaskTransitionMethodParams<'tasks.transition.check'>['decisions']>;
type Problem = TaskTransitionCheck['problems'][number];
type Blocker = TaskTransitionCheck['blockers'][number];
const COLUMNS = ['backlog', 'in-progress', 'review', 'done'] as const;
const LISTED = 5;

function problemLine(problem: Problem): string {
  const texts: Record<Problem['code'], string> = S.board.transition.problem;
  // `detail` у `source-changed` — SHA-256 файла: человеку он ни к чему.
  const about = [problem.number, problem.path, problem.code === 'source-changed' ? undefined : problem.detail].filter(Boolean).join(' · ');
  return about === '' ? texts[problem.code] : `${texts[problem.code]} ${about}`;
}

function blockerLine(blocker: Blocker): string {
  const T = S.board.transition;
  const texts: Record<Blocker['code'], string> = T.blocker;
  const who = [blocker.number, blocker.workId, blocker.sessionId, blocker.planId === undefined ? undefined : T.planId(blocker.planId), blocker.projectPath].filter(Boolean).join(' · ');
  return `${texts[blocker.code]} ${who}`;
}

/** Чем новая сверка отличается от той, что человек уже видел. */
function changes(before: TaskTransitionCheck, after: TaskTransitionCheck): string[] {
  const T = S.board.transition;
  const out: string[] = [];
  const count = (label: string, a: number, b: number): void => { if (a !== b) out.push(`${label}: ${a} → ${b}`); };
  if (before.cards && after.cards) {
    count(T.total, before.cards.total, after.cards.total);
    for (const column of COLUMNS) count(columnTitle(column), before.cards[column], after.cards[column]);
  }
  const lists = (a: string[], b: string[]): void => {
    for (const line of b) if (!a.includes(line)) out.push(T.appeared(line));
    for (const line of a) if (!b.includes(line)) out.push(T.gone(line));
  };
  lists(before.problems.map(problemLine), after.problems.map(problemLine));
  lists(before.blockers.map(blockerLine), after.blockers.map(blockerLine));
  const notices = (check: TaskTransitionCheck): string[] => check.notices.map(notice => `${noticeTitle(notice)}: ${notice.total}`);
  lists(notices(before), notices(after));
  return out;
}

function noticeTitle(notice: TaskTransitionCheck['notices'][number]): string {
  const T = S.board.transition;
  if (notice.code !== 'field-lost') return T.notice[notice.code];
  const fields: Record<string, string> = T.field;
  return fields[notice.field ?? ''] ?? notice.field ?? T.field['other'];
}

/** Своя фраза и действие на каждый код отказа; незнакомый код виден вместе с текстом хоста. */
function failureLine(error: unknown): string {
  const T = S.board.transition;
  const { message, data } = decodeIpcError(error);
  const code = typeof data?.['code'] === 'string' ? data['code'] : undefined;
  const texts: Record<string, string | undefined> = T.failure;
  return (code === undefined ? undefined : texts[code]) ?? `${T.failed} ${[code, message].filter(Boolean).join(': ')}`;
}

/** Копия без ключа: пустое решение в сверку не уходит. */
function omit<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const copy = { ...value };
  delete copy[key];
  return copy;
}

const Section = ({ title, children }: { title: string; children: ReactNode }): JSX.Element => (
  <section className="flex min-w-0 flex-col gap-1">
    <h3 className="m-0 text-sm font-semibold">{title}</h3>
    {children}
  </section>
);

const note = 'm-0 text-xs text-muted-foreground [overflow-wrap:anywhere]';
const line = 'm-0 text-sm [overflow-wrap:anywhere]';

// Не `disabled` на время сверки: выключенная галочка теряет фокус, и с клавиатуры решения подряд не принять.
function Choice({ label, hint, checked, onChange }: { label: string; hint: string; checked: boolean; onChange(checked: boolean): void }): JSX.Element {
  return (
    <div className="flex min-w-0 flex-col">
      <label className="flex min-w-0 items-start gap-2 text-sm [overflow-wrap:anywhere]">
        <input type="checkbox" className="mt-1 shrink-0" checked={checked} onChange={event => onChange(event.target.checked)} />
        <span className="min-w-0">{label}</span>
      </label>
      <p className={`${note} pl-6`}>{hint}</p>
    </div>
  );
}

export interface TransitionDialogProps {
  open: boolean;
  onClose(): void;
  bridge: Pick<ParleyBridge, 'call'>;
  projectPath: string;
  to: TaskTransitionCheck['to'];
}

export function TransitionDialog({ open, onClose, bridge, projectPath, to }: TransitionDialogProps): JSX.Element {
  const T = S.board.transition;
  const [check, setCheck] = useState<TaskTransitionCheck | null>(null);
  const [changed, setChanged] = useState<string[]>([]);
  const [external, setExternal] = useState<TaskExternalChange[]>([]);
  const [decisions, setDecisions] = useState<Decisions>({});
  const [busy, setBusy] = useState<'checking' | 'moving' | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  /** Чем кончился запуск, который ничего не перенёс. */
  const [refused, setRefused] = useState<'changed' | 'cancelled' | 'still' | null>(null);
  const [moved, setMoved] = useState<number | null>(null);
  const shown = useRef<TaskTransitionCheck | null>(null);
  /** Номер последнего запроса: ответ прежнего не подменяет новый. */
  const request = useRef(0);
  const moving = useRef(false);
  /** Кто открыл диалог: ему возвращается фокус. */
  const opener = useRef<HTMLElement | null>(null);

  const load = useCallback(async (chosen: Decisions): Promise<void> => {
    const current = ++request.current;
    setBusy('checking');
    setFailed(null);
    try {
      const next = await bridge.call('tasks.transition.check', { projectPath, to, ...(Object.keys(chosen).length === 0 ? {} : { decisions: chosen }) });
      if (current !== request.current) return;
      setChanged(shown.current === null ? [] : changes(shown.current, next));
      shown.current = next;
      setCheck(next);
      const state = await bridge.call('tasks.transition.get', { projectPath });
      if (current !== request.current) return;
      setExternal(state.external);
    } catch (error) {
      if (current !== request.current) return;
      setFailed(failureLine(error));
    }
    setBusy(null);
  }, [bridge, projectPath, to]);

  useEffect(() => {
    if (!open) return;
    shown.current = null;
    setCheck(null);
    setDecisions({});
    setExternal([]);
    setRefused(null);
    setMoved(null);
    void load({});
    // Ответы закрытого диалога не нужны.
    return () => { request.current += 1; };
  }, [open, load]);

  const decide = (next: Decisions): void => {
    if (moving.current) return;
    setDecisions(next);
    void load(next);
  };

  const run = async (): Promise<void> => {
    const confirmed = shown.current;
    if (moving.current || busy !== null || !confirmed?.checkId) return;
    moving.current = true;
    setBusy('moving');
    setFailed(null);
    setRefused(null);
    try {
      const result = await bridge.call('tasks.transition.run', { projectId: confirmed.projectId, checkId: confirmed.checkId });
      if (result.state === 'done') {
        setMoved(result.receipt.cards);
        setBusy(null);
      } else {
        // Ничего не перенесено. Сверяем заново с решениями человека: хост в отказе о них не знает.
        await load(decisions);
        // Оборванный перенос в базу хост не доделывает, а отменяет: свежая сверка `ready` — это не отказ.
        setRefused(confirmed.state !== 'interrupted' ? 'changed' : shown.current?.state === 'ready' ? 'cancelled' : 'still');
      }
    } catch (error) {
      setFailed(failureLine(error));
      setBusy(null);
    } finally {
      moving.current = false;
    }
  };

  const target = check?.to ?? to;
  const interrupted = check?.state === 'interrupted';
  const idle = busy === null;
  const missing = check?.problems.filter(problem => problem.code === 'card-missing' && problem.number !== undefined) ?? [];
  const ownerless = check?.problems.filter(problem => problem.code === 'column-without-owner') ?? [];
  const edited = check?.problems.filter(problem => problem.code === 'source-changed' && problem.path !== undefined && problem.detail !== undefined) ?? [];
  const decidable = new Set<Problem>(interrupted ? [] : [...missing, ...ownerless, ...edited]);
  const hindrances = check?.problems.filter(problem => !decidable.has(problem)) ?? [];
  const removed = [...new Set([...(decisions.removed ?? []), ...(interrupted ? [] : missing.map(problem => problem.number!))])];
  const replaced = { ...Object.fromEntries(interrupted ? [] : edited.map(problem => [problem.path!, problem.detail!])), ...decisions.replace };
  const hasDecisions = removed.length > 0 || Object.keys(replaced).length > 0 || (!interrupted && ownerless.length > 0) || decisions.ownerless !== undefined;
  const lost = check?.notices.filter(notice => notice.code === 'field-lost') ?? [];
  const other = check?.notices.filter(notice => notice.code !== 'field-lost') ?? [];

  const noticeList = (list: TaskTransitionCheck['notices']): ReactNode => list.map(notice => (
    <details key={`${notice.code}:${notice.field ?? ''}`} className="group min-w-0">
      <summary className={SUMMARY}><Chevron />{noticeTitle(notice)} · {T.cards(notice.total)}</summary>
      {notice.cards.slice(0, LISTED).map(card => <p key={card.number} className={note}>{card.number} {card.title}</p>)}
      {notice.total > LISTED && <p className={note}>{T.more(notice.total - LISTED)}</p>}
    </details>
  ));

  return (
    <Dialog open={open} onOpenChange={next => { if (!next && busy !== 'moving') onClose(); }}>
      <DialogContent className="max-w-[560px]"
        onOpenAutoFocus={() => { opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; }}
        onCloseAutoFocus={event => { event.preventDefault(); opener.current?.focus(); }}>
        <DialogHeader>
          <DialogTitle>{T.title[target]}</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">{projectPath}</DialogDescription>
        </DialogHeader>
        <div className="flex min-w-0 flex-col gap-3" data-transition-body data-state={moved === null ? check?.state ?? 'loading' : 'done'}>
          {moved !== null ? <p role="status" className={line}>{T.done(moved, T.place[target])}</p> : (
            <>
              {check === null && failed === null && <p className={note}>{T.checking}</p>}
              {busy === 'moving' && <p role="status" className={line}>{interrupted ? T.finishing[target] : T.moving}</p>}
              {failed !== null && <p role="alert" className="m-0 text-sm text-destructive [overflow-wrap:anywhere]">{failed}</p>}
              {refused === 'cancelled' ? <p role="status" className={line}>{T.cancelled}</p>
                : refused !== null && <p role="alert" className="m-0 text-sm text-destructive">{refused === 'still' ? T.stillBroken : T.refused}</p>}
              {changed.length > 0 && (
                <div role="status" data-changes className="flex min-w-0 flex-col rounded-xl border border-primary p-2">
                  <p className="m-0 text-sm font-medium">{T.changedTitle}</p>
                  {changed.map(item => <p key={item} className={note}>{item}</p>)}
                </div>
              )}
              {check !== null && (
                <>
                  {interrupted ? (
                    <Section title={T.interruptedTitle}>
                      <p className={line}>{T.interrupted[target]}</p>
                      {check.problems.filter(problem => problem.saved !== undefined).map(problem => <p key={problem.saved} className={note}>{T.saved} <code>{problem.saved}</code></p>)}
                    </Section>
                  ) : check.state === 'current' ? <p className={line}>{T.current[target]}</p> : (
                    <Section title={T.whatTitle}>
                      <p className={line}>{T.what[target]}</p>
                      {check.cards && (
                        <p className={note} data-counts>{T.cards(check.cards.total)}: {COLUMNS.map(column => `${columnTitle(column)} ${check.cards![column]}`).join(' · ')}</p>
                      )}
                      {!!check.suggestions && <p className={note}>{T.suggestions(check.suggestions)}</p>}
                      {check.files.map(file => <p key={file} className={note}><code>{file}</code></p>)}
                    </Section>
                  )}
                  {check.blockers.length > 0 && (
                    <Section title={T.blockersTitle}>
                      {check.blockers.map((blocker, index) => <p key={index} data-blocker className={line}>{blockerLine(blocker)}</p>)}
                      <p className={note}>{T.blockersNote}</p>
                    </Section>
                  )}
                  {hindrances.length > 0 && (
                    <Section title={T.problemsTitle}>
                      {hindrances.map((problem, index) => <p key={index} data-problem className={line}>{problemLine(problem)}</p>)}
                    </Section>
                  )}
                  {hasDecisions && (
                    <Section title={T.decisionsTitle}>
                      {removed.map(number => (
                        <Choice key={number} label={T.remove(number)} hint={T.removeHint} checked={decisions.removed?.includes(number) === true}
                          onChange={on => {
                            const rest = (decisions.removed ?? []).filter(item => item !== number);
                            const next = on ? [...rest, number] : rest;
                            decide(next.length === 0 ? omit(decisions, 'removed') : { ...decisions, removed: next });
                          }} />
                      ))}
                      {(ownerless.length > 0 || decisions.ownerless !== undefined) && (
                        <>
                          {ownerless.map(problem => <p key={problem.number} className={note}>{problemLine(problem)}</p>)}
                          <Choice label={T.ownerless} hint={T.ownerlessHint} checked={decisions.ownerless === 'backlog'}
                            onChange={on => decide(on ? { ...decisions, ownerless: 'backlog' } : omit(decisions, 'ownerless'))} />
                        </>
                      )}
                      {Object.entries(replaced).map(([path, digest]) => (
                        <Choice key={path} label={T.replace(path)} hint={T.replaceHint} checked={decisions.replace?.[path] !== undefined}
                          onChange={on => {
                            const rest = omit(decisions.replace ?? {}, path);
                            const next = on ? { ...rest, [path]: digest } : rest;
                            decide(Object.keys(next).length === 0 ? omit(decisions, 'replace') : { ...decisions, replace: next });
                          }} />
                      ))}
                    </Section>
                  )}
                  {check.copies !== undefined && (
                    <div className="flex min-w-0 flex-col gap-1">
                      {check.copies.map(copy => (
                        <p key={copy.path} data-copy className={decisions.replace?.[copy.path] === undefined ? note : line}>
                          {(decisions.replace?.[copy.path] === undefined ? T.copy : T.copyReplaced)(copy.path)} <code>{copy.saved}</code>
                        </p>
                      ))}
                    </div>
                  )}
                  {lost.length > 0 && <Section title={T.lostTitle}><p className={note}>{T.lostNote}</p>{noticeList(lost)}</Section>}
                  {other.length > 0 && <Section title={T.noticesTitle}>{noticeList(other)}</Section>}
                  {check.inbox !== null && check.inbox.mode !== target && <p className={note} data-inbox>{T.inbox}</p>}
                </>
              )}
              {external.length > 0 && (
                <Section title={T.externalTitle}>
                  {external.map(change => (
                    <p key={change.digest + change.kind + change.number} data-external className={line}>
                      {T.external[change.kind]} {[change.number, change.title].filter(Boolean).join(' ')}<span className="block text-xs text-muted-foreground">{change.path}</span>
                    </p>
                  ))}
                </Section>
              )}
            </>
          )}
        </div>
        <DialogFooter data-dialog-footer>
          <Button type="button" variant="outline" disabled={busy === 'moving'} onClick={onClose}>{moved === null && !interrupted ? S.common.cancel : S.common.close}</Button>
          {moved === null && !interrupted && <Button type="button" variant="outline" disabled={!idle} data-check onClick={() => { setRefused(null); void load(decisions); }}>{T.checkAgain}</Button>}
          {moved === null && check?.checkId != null && (check.state === 'ready' || interrupted) && (
            <Button type="button" disabled={!idle} data-confirm onClick={() => { void run(); }}>{interrupted ? T.finish[target] : T.confirm[target]}</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
