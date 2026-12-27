/**
 * «Сделано по дням» (8.3г): состав и сделанное — линии по журналу, пунктир — ровный темп той же функцией `cyclePace`,
 * что и число на странице. Ось — плановые даты. Цифры повторены таблицей; у графика есть подпись для чтения с экрана.
 */
import { dayText } from './day-text.js';
import { useLayoutEffect, useRef, useState } from 'react';
import { cyclePace, daysBetween } from '@parley/core/task-metrics';
import { displayLocale } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';
import { Chevron, SUMMARY } from './disclosure.js';

export interface CyclePointView { day: string; scope: number; done: number }

/** Ширина до измерения; дальше — настоящая, в пикселях, чтобы подписи не росли вместе с окном. */
const DEFAULT_W = 640;
const H = 200;
const LEFT = 30;
const BOTTOM = 24;
const DAY_MS = 86_400_000;
const addDays = (day: string, count: number): string => new Date(Date.parse(day) + count * DAY_MS).toISOString().slice(0, 10);
const shortDay = (day: string): string => new Date(`${day}T00:00:00Z`).toLocaleDateString(displayLocale(), { day: 'numeric', month: 'short', timeZone: 'UTC' });

export function CycleChart({ startDate, endDate, total, points, lastLabel }: {
  startDate: string;
  endDate: string;
  /** Состав, от которого считается пунктир: нынешний или на завершении. */
  total: number;
  /** Утро каждого дня и последней точкой «сейчас» или момент завершения. */
  points: readonly CyclePointView[];
  lastLabel: string;
}): JSX.Element | null {
  const C = S.flow.cycles;
  const [hover, setHover] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [W, setWidth] = useState(DEFAULT_W);
  useLayoutEffect(() => {
    const node = box.current;
    if (node === null || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => { if (node.clientWidth > 0) setWidth(node.clientWidth); });
    observer.observe(node);
    return () => observer.disconnect();
  }, [points.length]);
  if (points.length === 0) return null;
  const length = daysBetween(startDate, endDate) + 1;
  // Просроченный цикл идёт дальше плановых дат: ось тянется за фактом, пунктир остаётся на полном составе.
  const slots = Math.max(length, daysBetween(startDate, points.at(-1)!.day));
  const top = Math.max(4, Math.ceil(Math.max(total, ...points.map(point => point.scope)) / 4) * 4);
  const step = (W - LEFT - 34) / slots;
  const x = (index: number): number => LEFT + step * index;
  const y = (value: number): number => 10 + (H - BOTTOM - 10) * (1 - value / top);
  const index = points.map(point => Math.max(0, daysBetween(startDate, point.day)));
  const line = (value: (point: CyclePointView) => number): string => points.map((point, i) => `${i === 0 ? 'M' : 'L'}${x(index[i]!).toFixed(1)} ${y(value(point)).toFixed(1)}`).join('');
  // Ровный темп — прямая: округляется только число в подписи. После конца цикла он стоит на полном составе.
  const pace = `M${x(0).toFixed(1)} ${y(0).toFixed(1)}L${x(length).toFixed(1)} ${y(total).toFixed(1)}L${x(slots).toFixed(1)} ${y(total).toFixed(1)}`;
  // Подписи дней не ближе 56 px друг к другу.
  const every = Math.max(1, Math.ceil((slots + 1) / Math.max(2, Math.floor(W / 56))));
  const last = points.length - 1;
  const read = hover ?? last;
  const point = points[read]!;
  const name = (i: number): string => (i === last ? lastLabel : C.morning(shortDay(points[i]!.day)));
  const key = (swatch: string, label: string): JSX.Element => <span className="inline-flex items-center gap-1.5"><i className={`inline-block w-4 ${swatch}`} />{label}</span>;
  return (
    <div ref={box} className="flex min-w-0 flex-col gap-1.5" data-cycle-chart>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {key('h-0.5 bg-muted-foreground', C.inCycle)}{key('h-0.5 bg-primary', C.doneLine)}{key('border-t border-dashed border-foreground', C.evenPace)}
      </div>
      <p className="m-0 text-xs tabular-nums" data-cycle-readout>{C.readout(name(read), point.scope, point.done, cyclePace(total, { startDate, endDate }, point.day))}</p>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label={C.chartLabel(points[last]!.done, points[last]!.scope)} onMouseLeave={() => setHover(null)}>
        {[0, top / 2, top].map(value => (
          <g key={value}><path d={`M${LEFT} ${y(value)}H${W}`} className="stroke-border" fill="none" /><text x={LEFT - 8} y={y(value) + 4} textAnchor="end" className="fill-muted-foreground text-[11px]">{value}</text></g>
        ))}
        <path d={pace} className="stroke-foreground [stroke-width:1.5]" strokeDasharray="6 4" fill="none" />
        <path d={line(item => item.scope)} className="stroke-muted-foreground [stroke-width:2]" strokeLinejoin="round" fill="none" />
        <path d={line(item => item.done)} className="stroke-primary [stroke-width:2]" strokeLinejoin="round" fill="none" />
        {hover !== null && <path d={`M${x(index[hover]!)} 10V${H - BOTTOM}`} className="stroke-muted-foreground" strokeDasharray="2 3" fill="none" />}
        <circle cx={x(index[read]!)} cy={y(point.scope)} r="4" className="fill-muted-foreground stroke-card [stroke-width:2]" />
        <circle cx={x(index[read]!)} cy={y(point.done)} r="4" className="fill-primary stroke-card [stroke-width:2]" />
        {Array.from({ length: slots + 1 }, (_, i) => i).filter(i => i === slots || (i % every === 0 && slots - i >= every)).map(i => (
          <text key={i} x={x(i)} y={H - 6} textAnchor="middle" className="fill-muted-foreground text-[11px]">{i === slots ? C.end : shortDay(addDays(startDate, i))}</text>
        ))}
        {points.map((item, i) => <rect key={item.day} x={x(index[i]!) - step / 2} y="0" width={step} height={H - BOTTOM} fill="transparent" onMouseEnter={() => setHover(i)} />)}
      </svg>
      <details className="group text-xs">
        <summary className={SUMMARY}><Chevron />{C.asTable}</summary>
        <table className="mt-1 w-full max-w-md tabular-nums">
          <thead><tr className="text-left text-muted-foreground"><th className="font-normal">{C.when}</th><th className="font-normal">{C.inCycle}</th><th className="font-normal">{C.doneLine}</th></tr></thead>
          <tbody>{points.map((item, i) => <tr key={item.day}><td>{i === last ? lastLabel : dayText(item.day)}</td><td>{item.scope}</td><td>{item.done}</td></tr>)}</tbody>
        </table>
      </details>
    </div>
  );
}
