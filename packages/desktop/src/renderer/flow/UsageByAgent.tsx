/** Расход по агентам за 7 дней (8.4в): одна величина — один цвет; неизвестное не рисуется нулём. */
import { displayLocale } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';

export interface UsageView {
  /** Имя агента или вендора; `null` — кто работал, неизвестно. */
  name: string | null;
  input: number | null;
  output: number | null;
  completeness: 'complete' | 'partial' | 'unknown';
  stale: boolean;
}

const tokens = (value: number): string => new Intl.NumberFormat(displayLocale(), { notation: 'compact', maximumFractionDigits: 1 }).format(value);
const total = (row: UsageView): number => (row.input ?? 0) + (row.output ?? 0);

export function UsageByAgent({ rows }: { rows: readonly UsageView[] }): JSX.Element {
  const O = S.flow.overview;
  if (rows.length === 0) return <p className="m-0 text-sm text-muted-foreground">{O.noSpend}</p>;
  const most = Math.max(1, ...rows.map(total));
  return (
    <div className="flex min-w-0 flex-col gap-2" data-usage>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {rows.map((row, index) => {
          const known = row.input !== null || row.output !== null;
          const hint = known ? [O.split(tokens(row.input ?? 0), tokens(row.output ?? 0)), row.stale ? O.stale : null].filter(Boolean).join('. ') : undefined;
          return (
            <li key={`${row.name}:${index}`} className="grid grid-cols-[minmax(90px,130px)_minmax(0,1fr)] items-center gap-2 text-[13px]" title={hint}>
              <span className="truncate">{row.name ?? O.unknownAgent}</span>
              {known ? (
                <span className="flex min-w-0 items-center gap-2 tabular-nums">
                  <span className="flex min-w-0 flex-1"><i className="h-3 rounded-r bg-primary" style={{ width: `${Math.max(1, (total(row) / most) * 100)}%` }} /></span>
                  <span className="whitespace-nowrap">{row.completeness === 'complete' ? tokens(total(row)) : `${O.partial} ${tokens(total(row))}`}</span>
                </span>
              ) : <span className="text-muted-foreground">{O.unknown}</span>}
            </li>
          );
        })}
      </ul>
      {rows.some(row => row.completeness !== 'complete') && <p className="m-0 text-xs text-muted-foreground">{O.uncounted}</p>}
    </div>
  );
}
