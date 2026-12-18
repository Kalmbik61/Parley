import { forwardRef, useEffect, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import { ArrowLeft, ArrowRight, ChevronDown, ChevronUp, MoreHorizontal, MonitorSmartphone, RotateCw, X } from 'lucide-react';
import { cn } from '../lib/cn.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../ui/dropdown-menu.js';

export const BROWSER_ICON_BUTTON =
  'flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-40';

export const BrowserIconButton = forwardRef<HTMLButtonElement, { label: string; disabled: boolean; onClick(): void; children: ReactNode }>(({ label, disabled, onClick, children }, ref) => {
  return (
    <button ref={ref} type="button" aria-label={label} title={label} disabled={disabled} onClick={onClick} className={BROWSER_ICON_BUTTON}>
      {children}
    </button>
  );
});
BrowserIconButton.displayName = 'BrowserIconButton';

export function BrowserModeButton({ label, title, pressed, disabled, onClick, children }: { label: string; title: string; pressed: boolean; disabled: boolean; onClick(): void; children: ReactNode }): JSX.Element {
  return (
    <button
      type="button"
      aria-label={label}
      title={title}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={pressed ? 'flex size-6 shrink-0 items-center justify-center rounded bg-blue-500/15 text-blue-600 dark:text-blue-400' : BROWSER_ICON_BUTTON}
    >
      {children}
    </button>
  );
}

export interface BrowserChromeRowProps {
  loading: boolean;
  live: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  labels: { back: string; forward: string; reload: string; stop: string };
  onBack(): void;
  onForward(): void;
  onReload(): void;
  onStop(): void;
  address: ReactNode;
  viewport(wide: boolean): ReactNode;
  children?: ReactNode;
}

/** Общая видимая строка Desktop и веба; управление страницей остаётся в адаптерах. */
export function BrowserChromeRow(props: BrowserChromeRowProps): JSX.Element {
  const rowRef = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (row === null || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(entries => {
      const width = entries[entries.length - 1]?.contentRect.width;
      if (width !== undefined) setWide(width >= 560);
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, []);
  return <div ref={rowRef} data-testid="browser-chrome" className="relative flex h-9 shrink-0 items-center gap-1 border-b border-border bg-card px-1.5">
    <BrowserIconButton label={props.labels.back} disabled={!props.live || !props.canGoBack} onClick={props.onBack}><ArrowLeft className="size-3.5" aria-hidden="true" /></BrowserIconButton>
    <BrowserIconButton label={props.labels.forward} disabled={!props.live || !props.canGoForward} onClick={props.onForward}><ArrowRight className="size-3.5" aria-hidden="true" /></BrowserIconButton>
    <BrowserIconButton label={props.loading ? props.labels.stop : props.labels.reload} disabled={!props.live} onClick={props.loading ? props.onStop : props.onReload}>
      {props.loading ? <X className="size-3.5" aria-hidden="true" /> : <RotateCw className="size-3.5" aria-hidden="true" />}
    </BrowserIconButton>
    {props.address}
    {props.viewport(wide)}
    {props.children}
    {props.loading ? <div data-testid="browser-loading" className="absolute inset-x-0 -bottom-px h-0.5 animate-pulse bg-blue-500" /> : null}
  </div>;
}

export const BrowserMoreButton = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<'button'> & { label: string }>(({ label, ...props }, ref) => (
  <button ref={ref} type="button" aria-label={label} title={label} {...props} className={BROWSER_ICON_BUTTON}><MoreHorizontal className="size-3.5" aria-hidden="true" /></button>
));
BrowserMoreButton.displayName = 'BrowserMoreButton';

export function BrowserMoreMenu({ label, disabled, children }: { label: string; disabled: boolean; children: ReactNode }): JSX.Element {
  return <DropdownMenu>
    <DropdownMenuTrigger asChild><BrowserMoreButton label={label} disabled={disabled} /></DropdownMenuTrigger>
    <DropdownMenuContent align="end">{children}</DropdownMenuContent>
  </DropdownMenu>;
}

export const BrowserAddressInput = forwardRef<HTMLInputElement, ComponentPropsWithoutRef<'input'>>(({ className, ...props }, ref) => (
  <input ref={ref} type="text" spellCheck={false} autoComplete="off" {...props} className={cn('h-6 w-full min-w-0 truncate rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring aria-[invalid=true]:border-destructive', className)} />
));
BrowserAddressInput.displayName = 'BrowserAddressInput';

export const BROWSER_PANEL_STRIP = 'flex h-9 shrink-0 items-center gap-1 border-b border-border bg-card px-1.5';
export const BROWSER_TAB_LIST = 'flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]';

export const BrowserPageTab = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<'div'> & { active: boolean }>(({ active, ...props }, ref) => (
  <div ref={ref} {...props} className={cn('flex h-6 max-w-36 shrink-0 items-center rounded text-xs', active ? 'bg-accent text-accent-foreground' : 'text-muted-foreground hover:bg-accent/60')} />
));
BrowserPageTab.displayName = 'BrowserPageTab';

export function BrowserViewportLabel({ name, showName = false }: { name: string; showName?: boolean }): JSX.Element {
  return <><MonitorSmartphone className="size-3.5 shrink-0" aria-hidden="true" /><span data-viewport-name className={cn('max-w-24 truncate', showName ? 'inline' : 'hidden')}>{name}</span></>;
}

export const BROWSER_VIEWPORT_BUTTON = 'flex h-6 shrink-0 items-center gap-1 rounded px-1 text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-40';

export function BrowserFindBar({ query, onChange, onStep, onClose, result = null, disabled = false, labels }: {
  query: string;
  onChange(query: string): void;
  onStep(forward: boolean): void;
  onClose(): void;
  result?: { active: number; matches: number } | null;
  disabled?: boolean;
  labels: { find: string; placeholder: string; previous: string; next: string; close: string };
}): JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => { inputRef.current?.focus(); }, []);
  return <div role="search" aria-label={labels.find} className="absolute right-2 top-2 z-10 flex h-8 max-w-[calc(100%-1rem)] items-center gap-1 rounded-full border border-border bg-popover px-3 shadow-md">
    <input ref={inputRef} aria-label={labels.find} value={query} disabled={disabled} maxLength={1000} spellCheck={false} autoComplete="off" placeholder={labels.placeholder}
      onChange={event => onChange(event.target.value)} onKeyDown={event => {
        if (event.key === 'Enter') { event.preventDefault(); onStep(!event.shiftKey); }
        else if (event.key === 'Escape') { event.preventDefault(); onClose(); }
      }} className="h-6 w-48 min-w-0 rounded border border-transparent bg-transparent px-1 text-sm text-popover-foreground outline-none" />
    <span aria-live="polite" className="min-w-10 text-center text-xs tabular-nums text-muted-foreground">{result === null ? '' : `${result.active}/${result.matches}`}</span>
    <BrowserIconButton label={labels.previous} disabled={disabled} onClick={() => onStep(false)}><ChevronUp className="size-4" aria-hidden="true" /></BrowserIconButton>
    <BrowserIconButton label={labels.next} disabled={disabled} onClick={() => onStep(true)}><ChevronDown className="size-4" aria-hidden="true" /></BrowserIconButton>
    <BrowserIconButton label={labels.close} disabled={false} onClick={onClose}><X className="size-4" aria-hidden="true" /></BrowserIconButton>
  </div>;
}
