/**
 * «Добавлено и сделано» по окнам в 7 дней (8.4в). Сделанное выделено цветом, добавленное — серый фон сравнения.
 * Цифры повторены таблицей; меньше двух окон — вместо графика пояснение.
 */
import { dayText } from './day-text.js';
import { useLayoutEffect, useRef, useState } from 'react';
import { displayLocale } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';
import { Chevron, SUMMARY } from './disclosure.js';

export interface WeekView { start: string; end: string; added: number; done: number }

/** Ширина до измерения; дальше — настоящая, в пикселях. */
const DEFAULT_W = 480;
const H = 176;
const LEFT = 28;
const BOTTOM = 24;
const shortDay = (day: string): string => new Date(`${day}T00:00:00Z`).toLocaleDateString(displayLocale(), { day: 'numeric', month: 'short', timeZone: 'UTC' });

export function WeeksChart({ weeks }: { weeks: readonly WeekView[] }): JSX.Element {
  const O = S.flow.overview;
  const [hover, setHover] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [W, setWidth] = useState(DEFAULT_W);
  useLayoutEffect(() => {
    const node = box.current;
    if (node === null || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => { if (node.clientWidth > 0) setWidth(node.clientWidth); });
    observer.observe(node);
    return () => observer.disconnect();
  }, [weeks.length]);
  if (weeks.length < 2) return <p className="m-0 text-sm text-muted-foreground" data-weeks-short>{O.shortHistory}</p>;
  const top = Math.max(4, Math.ceil(Math.max(...weeks.flatMap(week => [week.added, week.done])) / 4) * 4);
  const slot = (W - LEFT) / weeks.length;
  const bar = Math.max(2, Math.min(20, (slot - 14) / 2));
  const y = (value: number): number => 10 + (H - BOTTOM - 10) * (1 - value / top);
  // Скруглён только верх столбца: низ стоит на оси.
  const column = (x: number, value: number): string => {
    if (value === 0) return '';
    const r = Math.min(4, bar / 2, y(0) - y(value));
    return `M${x} ${y(0)}V${y(value) + r}q0 ${-r} ${r} ${-r}H${x + bar - r}q${r} 0 ${r} ${r}V${y(0)}Z`;
  };
  const read = hover ?? weeks.length - 1;
  const week = weeks[read]!;
  const key = (swatch: string, label: string): JSX.Element => <span className="inline-flex items-center gap-1.5"><i className={`inline-block size-2.5 rounded-[3px] ${swatch}`} />{label}</span>;
  return (
    <div ref={box} className="flex min-w-0 flex-col gap-1.5" data-weeks-chart>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">{key('bg-muted-foreground/60', O.added)}{key('bg-primary', O.done)}</div>
      <p className="m-0 text-xs tabular-nums" data-weeks-readout>{O.weekTo(shortDay(week.end))}: {O.weekValues(week.added, week.done)}</p>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label={O.weeksLabel} onMouseLeave={() => setHover(null)}>
        {[0, top / 2, top].map(value => (
          <g key={value}><path d={`M${LEFT} ${y(value)}H${W}`} className="stroke-border" fill="none" /><text x={LEFT - 8} y={y(value) + 4} textAnchor="end" className="fill-muted-foreground text-[11px]">{value}</text></g>
        ))}
        {weeks.map((item, i) => {
          const middle = LEFT + slot * i + slot / 2;
          return (
            <g key={item.end}>
              {hover === i && <rect x={LEFT + slot * i} y="0" width={slot} height={H - BOTTOM} rx="8" className="fill-foreground/5" />}
              <path d={column(middle - bar - 1, item.added)} className="fill-muted-foreground/60" />
              <path d={column(middle + 1, item.done)} className="fill-primary" />
              {/* Подписи не ближе 56 px: считаем с конца, последняя видна всегда. */}
              {(weeks.length - 1 - i) % Math.max(1, Math.ceil(56 / slot)) === 0 && <text x={middle} y={H - 6} textAnchor="middle" className="fill-muted-foreground text-[11px]">{shortDay(item.end)}</text>}
              <rect x={LEFT + slot * i} y="0" width={slot} height={H - BOTTOM} fill="transparent" onMouseEnter={() => setHover(i)} />
            </g>
          );
        })}
      </svg>
      <details className="group text-xs">
        <summary className={SUMMARY}><Chevron />{O.asTable}</summary>
        <table className="mt-1 w-full max-w-md tabular-nums">
          <thead><tr className="text-left text-muted-foreground"><th className="font-normal">{O.toDay}</th><th className="font-normal">{O.added}</th><th className="font-normal">{O.done}</th></tr></thead>
          <tbody>{weeks.map(item => <tr key={item.end}><td>{dayText(item.end)}</td><td>{item.added}</td><td>{item.done}</td></tr>)}</tbody>
        </table>
      </details>
    </div>
  );
}
