/** Число Overview (8.4в): нажатие открывает доску с тем же списком. У доли открываются и числитель, и знаменатель. */
import type { ReactNode } from 'react';

const BOX = 'flex min-w-0 flex-col items-start gap-0.5 rounded-3xl border border-border bg-card px-3.5 py-3 text-left';
const VALUE = 'text-[28px] font-semibold leading-tight tabular-nums';

export function MetricTile({ metric, label, value, note, onOpen }: { metric: string; label: string; value: number; note: string; onOpen(): void }): JSX.Element {
  return (
    <button type="button" data-metric={metric} className={`${BOX} font-sans hover:bg-foreground/5`} onClick={onOpen}>
      <span className="text-[13px]">{label}</span><b className={VALUE}>{value}</b><small className="text-xs text-muted-foreground">{note}</small>
    </button>
  );
}

/** Две кнопки внутри, а не одна на всю плитку: кнопка в кнопке не вкладывается. */
export function ShareTile({ label, value, children }: { label: string; value: string; children: ReactNode }): JSX.Element {
  return (
    <div data-metric="first" className={`${BOX} col-span-2`}>
      <span className="text-[13px]">{label}</span><b className={VALUE}>{value}</b><div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">{children}</div>
    </div>
  );
}
