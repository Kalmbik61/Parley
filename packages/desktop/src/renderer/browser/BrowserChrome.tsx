// packages/desktop/src/renderer/browser/BrowserChrome.tsx
/**
 * Строка над страницей вкладки браузера (кусок 9.2a, спека 12.1; спека 2026-10-07-browser-devtools-agent-design.md,
 * 4.1), 36px. Слева направо:
 * - «назад», «вперёд», «перезагрузить» или «остановить»;
 * - адрес;
 * - размер вьюпорта (`ViewportMenu`);
 * - ⌖ Select и ✎ Annotate (этап B) — после меню размеров, перед «To»; подсвечена кнопка включённого режима;
 * - меню цели «To» (`targetMenu`, этап B, спека браузера 4.1) — после ⌖ и ✎, перед консолью;
 * - консоль: значок со счётчиками ошибок (красный) и предупреждений (жёлтый); нули не показываются;
 * - «⋯»: «Open full DevTools» (прежняя кнопка «DevTools»), «Clear console and network» и у вкладки человека — подменю
 *   «Move to browser of…» (`moveMenu`, этап B2).
 * Под строкой — полоса загрузки 2px.
 *
 * Узкая строка (окно 800×500): подпись кнопки размера прячет флаг ширины строки (`ResizeObserver`), остаются значки;
 * сжимается первым адрес — у остальных `shrink-0`. Контейнерного запроса в строке нет (размерного контейнера — тем более):
 * Chromium порой не пересчитывал `:disabled` у его потомков, и включённые после `dom-ready` кнопки оставались со стилем
 * выключенных (`pointer-events: none`, `opacity: .4`) — мёртвые тусклые значки (P2 итогового ревью этапа B).
 *
 * Страницей строка не управляет сама: всё — колбэками `BrowserSurface`, у которого `<webview>`.
 */

import { Crosshair, PencilLine, SquareTerminal } from 'lucide-react';
import type { ReactNode } from 'react';
import type { ViewportSpec } from '../../shared/browser-devtools.js';
import { S } from '../../shared/strings.js';
import { cn } from '../lib/cn.js';
import { DropdownMenuItem } from '../ui/dropdown-menu.js';
import { BrowserChromeRow, BrowserModeButton, BrowserMoreMenu } from './BrowserChromeParts.js';
import { AddressBar } from './AddressBar.js';
import { AgentBadge } from './AgentBadge.js';
import type { BrowserMode } from './store.js';
import { ViewportMenu } from './ViewportMenu.js';

export interface BrowserChromeProps {
  url: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** Страница есть и готова (`dom-ready`): без неё «перезагрузить», размер, консоль и «⋯» некуда слать. */
  live: boolean;
  /** Новая вкладка без страницы — фокус в адресной строке (спека 12.1). */
  focusAddress: boolean;
  onBack(): void;
  onForward(): void;
  onReload(): void;
  onStop(): void;
  onNavigate(url: string): void;
  /** «⋯ → Open full DevTools»: полный Chromium DevTools отдельным окном. */
  onDevTools(): void;
  /** Режим вкладки: подсвечены ⌖ или ✎ (этап B, спека браузера 4.6, 4.7). */
  mode: BrowserMode;
  onSelect(): void;
  onAnnotate(): void;
  /** Размер вьюпорта вкладки (`TabSpec.viewport`); null — Fit. */
  viewport: ViewportSpec | null;
  onViewport(spec: ViewportSpec | null): void;
  /** Панель Console | Network открыта. */
  devtoolsOpen: boolean;
  /** Счётчики текущей страницы (`devtools/store.ts#devtoolsCounters`). */
  counters: { errors: number; warnings: number };
  onToggleDevtools(): void;
  /** «⋯ → Clear console and network». */
  onClearDevtools(): void;
  /** Меню цели «To» (этап B, спека браузера 4.1): после ⌖ и ✎, перед консолью. */
  targetMenu?: ReactNode;
  /** Подменю «Move to browser of…» в «⋯» (этап B2, спека браузера 3.10) — только у вкладки человека. */
  moveMenu?: ReactNode;
  /** Агенты панели на паузе (спека 4.8) — только у страницы панели; `onPause` есть тоже только у неё. */
  paused?: boolean;
  onPause?(next: boolean): void;
  /** Агент работает на странице (этап D): значок перед консолью; только у страницы панели. */
  agent?: { session: string; recent: string[] } | null;
  onAgentStop?(): void;
}

/** Выше этого значка счётчика пишут «999+»: число в журнале не ограничено, а строка 36px и так узка. */
const BADGE_MAX = 999;

function badgeText(count: number): string {
  return count > BADGE_MAX ? `${BADGE_MAX}+` : String(count);
}

export function BrowserChrome(props: BrowserChromeProps): JSX.Element {
  const { url, loading, canGoBack, canGoForward, live, counters } = props;
  return (
    <BrowserChromeRow loading={loading} live={live} canGoBack={canGoBack} canGoForward={canGoForward}
      labels={{ back: S.actions.back, forward: S.actions.forward, reload: S.browser.reload, stop: S.browser.stop }}
      onBack={props.onBack} onForward={props.onForward} onReload={props.onReload} onStop={props.onStop}
      address={<AddressBar url={url} onNavigate={props.onNavigate} autoFocus={props.focusAddress} />}
      viewport={wide => <ViewportMenu viewport={props.viewport} disabled={!live} showName={wide} onChange={props.onViewport} />}>
      <BrowserModeButton label={S.browser.select.button} title={S.browser.select.title} pressed={props.mode === 'select'} disabled={!live} onClick={props.onSelect}>
        <Crosshair className="size-3.5" aria-hidden="true" />
      </BrowserModeButton>
      <BrowserModeButton label={S.browser.annotate.button} title={S.browser.annotate.title} pressed={props.mode === 'annotate'} disabled={!live} onClick={props.onAnnotate}>
        <PencilLine className="size-3.5" aria-hidden="true" />
      </BrowserModeButton>
      {props.targetMenu}
      {props.agent != null ? <AgentBadge session={props.agent.session} recent={props.agent.recent} onStop={() => props.onAgentStop?.()} /> : null}
      <button
        type="button"
        aria-label={S.browser.devtools.toggle}
        title={S.browser.devtools.toggle}
        aria-pressed={props.devtoolsOpen}
        disabled={!live}
        onClick={props.onToggleDevtools}
        className={cn(
          'flex h-6 shrink-0 items-center gap-1 rounded px-1 text-muted-foreground hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-40',
          props.devtoolsOpen && 'bg-accent text-accent-foreground',
        )}
      >
        <SquareTerminal className="size-3.5 shrink-0" aria-hidden="true" />
        {counters.errors > 0 ? (
          <span
            data-testid="devtools-errors"
            title={S.browser.devtools.errors(counters.errors)}
            className="rounded-full bg-destructive/15 px-1 text-[10px] font-medium leading-4 tabular-nums text-destructive"
          >
            {badgeText(counters.errors)}
          </span>
        ) : null}
        {counters.warnings > 0 ? (
          <span
            data-testid="devtools-warnings"
            title={S.browser.devtools.warnings(counters.warnings)}
            className="rounded-full bg-status-warning-background px-1 text-[10px] font-medium leading-4 tabular-nums text-status-warning-text"
          >
            {badgeText(counters.warnings)}
          </span>
        ) : null}
      </button>
      <BrowserMoreMenu label={S.browser.devtools.more} disabled={!live}>
          <DropdownMenuItem onSelect={props.onDevTools}>{S.browser.devtools.openFull}</DropdownMenuItem>
          <DropdownMenuItem onSelect={props.onClearDevtools}>{S.browser.devtools.clearAll}</DropdownMenuItem>
          {props.onPause === undefined ? null : (
            <DropdownMenuItem onSelect={() => props.onPause?.(props.paused !== true)}>
              {props.paused === true ? S.browser.panel.resumeAgents : S.browser.panel.pauseAgents}
            </DropdownMenuItem>
          )}
          {props.moveMenu}
      </BrowserMoreMenu>
    </BrowserChromeRow>
  );
}
