import type { GuestActivity } from '@parley/protocol/remote';
import { CircleDashed, LoaderCircle, X } from 'lucide-react';

const COPY = {
  en: { label: 'Agent activity', more: (count: number) => `${count} more`, thinking: 'Thinking', running: 'running', failed: 'failed', noResult: 'no result' },
  ru: { label: 'Действия агента', more: (count: number) => `ещё ${count}`, thinking: 'Думает', running: 'выполняется', failed: 'ошибка', noResult: 'без результата' },
} as const;
const STEP = 'inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5';

export function TypingDots(): JSX.Element {
  return <span data-typing="true" className="inline-flex items-center gap-1" aria-hidden="true">{[0, 200, 400].map(delay =>
    <span key={delay} className="size-1.5 animate-pulse rounded-full bg-current motion-reduce:animate-none" style={{ animationDelay: `${delay}ms` }} />)}</span>;
}

/**
 * The tools of one round, in order. `live`: the round is still being worked on; without it a step left running has ended
 * with no result. Tool names are plain text, neither translated nor rendered as Markdown.
 */
export function GuestActivityRow({ activity, live, language }: { activity: GuestActivity; live: boolean; language: 'ru' | 'en' }): JSX.Element {
  const labels = COPY[language];
  // `aria-live="off"`: the feed around is a polite log, and every step read aloud would drown the conversation.
  return <div role="group" aria-label={labels.label} aria-live="off" className="mb-3 flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted-foreground">
    {activity.skipped !== undefined && <span>{labels.more(activity.skipped)}</span>}
    {activity.steps.map((step, index) => {
      const state = step.status === 'failed' ? 'failed' : step.status === 'done' ? 'done' : live ? 'running' : 'noResult';
      return <span key={index} data-step={state} className={`${STEP} ${state === 'running' ? 'border-foreground font-medium text-foreground' : state === 'failed' ? 'border-destructive text-destructive' : state === 'noResult' ? 'border-dashed border-muted-foreground' : 'border-border'}`}>
        {state === 'running' && <LoaderCircle className="size-3 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
        {state === 'failed' && <X className="size-3 shrink-0" aria-hidden="true" />}
        {state === 'noResult' && <CircleDashed className="size-3 shrink-0" aria-hidden="true" />}
        <span className="min-w-0 [overflow-wrap:anywhere]">{step.name}</span>
        {state !== 'done' && <span className="sr-only">, {labels[state]}</span>}
      </span>;
    })}
    {live && !activity.steps.some(step => step.status === 'running') && <span className="inline-flex items-center gap-1">{labels.thinking}<TypingDots /></span>}
  </div>;
}
