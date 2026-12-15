// packages/desktop/src/main/browser/agent-input.ts
/**
 * Ввод агента в страницу (этап D, задача 9). Единственное место, где агент шлёт `Input.*` гостю: клавиши, текст и мышь идут
 * через CDP, прямых `send('Input.…')` в других модулях нет.
 *
 * Фокус (путь А, решение владельца 7; спайк В1, В3, В4): CDP-клавиатура без фокуса `<webview>` уходит в поле человека, а клик
 * уводит фокус окна на `<webview>`. Поэтому перед первым шагом ввода операции — и клавиш, и мыши — зовётся `borrowFocus`
 * (окно фокусирует `<webview>`; вернёт его по концу операции само), затем один раз включается
 * `Emulation.setFocusEmulationEnabled` (без неё страница видит `blur` после возврата фокуса). «Одолжено» помнится по
 * `AbortSignal` операции. Без `borrowFocus` (тесты, будущий путь без фокуса) ничего этого не делается.
 *
 * Странице сервиса перед каждой командой нужен ещё `ready`: ввод в документ, не отрисовавший ни кадра, пропадает молча
 * (план 2026-12-11-browser-service-pages, Поправка 1). Окно его не задаёт.
 *
 * Перед каждым шагом — `guard.check()` (Stop, пауза, выключатель, `human_busy`) и `signal.throwIfAborted()`; после
 * одалживания фокуса и перед каждой командой — `guard.keyboardQuiet()` (человек печатает: его нажатие ушло бы в страницу). Обрыв посреди жеста не оставляет страницу с зажатой кнопкой или клавишей: после `mousePressed`
 * уходит один `mouseReleased`, после `keyDown` — один `keyUp`, мимо `guard`.
 */
import type { WebContents } from 'electron';
import type { BrowserAgentModifier } from '@parley/protocol';
import type { GuestBrowserCommand } from '@parley/protocol/remote';
import { guestInputAllowed } from './guard.js';
import type { PageInputEvent } from '../../shared/browser-types.js';
import type { Inspector } from './inspector.js';

export interface KeySpec {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

export interface MouseStep {
  type: 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseWheel';
  x: number;
  y: number;
  button?: 'left' | 'none';
  buttons?: number;
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
}

/**
 * `check` бросает `AgentOpError` (Stop, пауза, выключатель, human_busy). `keyboardQuiet` — `human_busy`, пока человек печатает:
 * его зовёт только ввод после одалживания фокуса (нажатие человека ушло бы в страницу); переходу, размеру и подготовке
 * действия тишина не нужна (рецензия пачки 3).
 */
export interface InputGuard {
  signal: AbortSignal;
  check(): void;
  /** Момент `Date.now()`, к которому операция получит `timeout`: список шагов не начинает шаг без запаса (`stepReserveMs`). */
  deadline?: number;
  keyboardQuiet?(): void;
  /**
   * Фокус гостя одолжен агенту с этого вызова до конца операции (D1): нажатие человека, пришедшее в страницу, гасится, а
   * операция обрывается `human_busy`. Зовёт одалживание фокуса — после тишины и до просьбы окну. `release` — аренда
   * клавиатуры окна (финальная рецензия B1): её отпускают вместе с одолжением.
   */
  lendFocus?(release: () => void): void;
}

type Fit = { scale: number; mobile: boolean } | null;
type Point = { x: number; y: number };

/** Точка для CDP `Input.*`: без эмуляции — как есть; эмуляция — × scale; мобильная — ещё ÷ zoom (спайк В6). */
export function inputPoint(point: Point, fit: Fit, zoom: number): Point {
  if (fit === null) return { x: point.x, y: point.y };
  const divisor = fit.mobile ? zoom : 1;
  return { x: (point.x * fit.scale) / divisor, y: (point.y * fit.scale) / divisor };
}

/** Точка для окна — в пикселях элемента `<webview>`: без эмуляции × zoom; эмуляция × scale, не мобильная ещё × zoom (спайк В6). */
export function viewPoint(point: Point, fit: Fit, zoom: number): Point {
  const factor = fit === null ? zoom : fit.mobile ? fit.scale : fit.scale * zoom;
  return { x: point.x * factor, y: point.y * factor };
}

const NAMED_KEYS: Readonly<Record<string, KeySpec>> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
};

/** Клавиша по имени или один печатный символ; незнакомое имя — `null`. */
export function keySpec(key: string): KeySpec | null {
  const named = NAMED_KEYS[key];
  if (named !== undefined) return { ...named };
  if ([...key].length !== 1) return null;
  const upper = key.toUpperCase();
  const keyCode = upper.charCodeAt(0);
  let code = '';
  if (/^[a-zA-Z]$/.test(key)) code = `Key${upper}`;
  else if (/^[0-9]$/.test(key)) code = `Digit${key}`;
  return { key, code, keyCode, text: key };
}

const MODIFIER_BITS: Readonly<Record<BrowserAgentModifier, number>> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

export function modifierMask(modifiers: readonly BrowserAgentModifier[]): number {
  return modifiers.reduce((mask, modifier) => mask | MODIFIER_BITS[modifier], 0);
}

export interface AgentInput {
  /** Обрыв после mousePressed — один mouseReleased мимо guard. */
  mouse(contents: WebContents, steps: readonly MouseStep[], modifiers: number, guard: InputGuard): Promise<void>;
  /** Обрыв после keyDown — один keyUp мимо guard. */
  key(contents: WebContents, spec: KeySpec, modifiers: number, guard: InputGuard): Promise<void>;
  text(contents: WebContents, text: string, guard: InputGuard): Promise<void>;
}

/** Control или Meta: символ не печатается, это сочетание. */
const COMMAND_MODIFIERS = 2 | 4;

export function createAgentInput(deps: {
  inspector: Pick<Inspector, 'send'>;
  /** Бросает `tab_hidden` (окно не поставило фокус), `human_busy` (человек печатает) или `timeout` (клавиатуру держит другая операция); одолжив фокус, зовёт `guard.lendFocus`. */
  borrowFocus?(contents: WebContents, guard: InputGuard): Promise<void>;
  /** Ждёт, пока документ страницы отрисует кадр; не отказывает. Зовётся перед каждой командой, кроме отпускания мимо guard. */
  ready?(contents: WebContents): Promise<void>;
}): AgentInput {
  /** Операции, которым фокус уже одолжен (ключ — signal операции). */
  const focused = new WeakSet<AbortSignal>();

  async function send(contents: WebContents, method: string, params: Record<string, unknown>): Promise<void> {
    await deps.inspector.send(contents.id, method, params);
  }

  /** Фокус — до первого шага ввода операции; кэша на гостя нет: отладчик переподключается на навигации. */
  async function ensureFocus(contents: WebContents, guard: InputGuard): Promise<void> {
    const { signal } = guard;
    if (deps.borrowFocus === undefined || focused.has(signal)) return;
    await deps.borrowFocus(contents, guard);
    // Одалживание ждёт тишины клавиатуры человека до 10 с: Stop, пауза или выключатель могли прийти за это время.
    guard.check();
    signal.throwIfAborted();
    await send(contents, 'Emulation.setFocusEmulationEnabled', { enabled: true });
    focused.add(signal);
  }

  async function step(contents: WebContents, guard: InputGuard, method: string, params: Record<string, unknown>): Promise<void> {
    guard.check();
    guard.signal.throwIfAborted();
    await ensureFocus(contents, guard);
    if (deps.ready !== undefined) {
      await deps.ready(contents);
      // За время ожидания мог прийти Stop, пауза или выключатель.
      guard.check();
      guard.signal.throwIfAborted();
    }
    guard.keyboardQuiet?.();
    await send(contents, method, params);
  }

  return {
    async text(contents, text, guard) {
      await step(contents, guard, 'Input.insertText', { text });
    },

    async key(contents, spec, modifiers, guard) {
      const down: Record<string, unknown> = { type: 'keyDown', key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, modifiers };
      if (spec.text !== undefined && (modifiers & COMMAND_MODIFIERS) === 0) down.text = spec.text;
      if (spec.key === 'a' && (modifiers & COMMAND_MODIFIERS) !== 0) down.commands = ['selectAll'];
      await step(contents, guard, 'Input.dispatchKeyEvent', down);
      const up = { type: 'keyUp', key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, modifiers };
      try {
        await step(contents, guard, 'Input.dispatchKeyEvent', up);
      } catch (error) {
        // Клавиша зажата — отпускаем мимо guard, чтобы страница не осталась с нажатой.
        await send(contents, 'Input.dispatchKeyEvent', up).catch(() => undefined);
        throw error;
      }
    },

    async mouse(contents, steps, modifiers, guard) {
      let pressed: MouseStep | null = null;
      try {
        for (const item of steps) {
          const params: Record<string, unknown> = { type: item.type, x: item.x, y: item.y, modifiers };
          if (item.button !== undefined) params.button = item.button;
          if (item.buttons !== undefined) params.buttons = item.buttons;
          if (item.clickCount !== undefined) params.clickCount = item.clickCount;
          if (item.deltaX !== undefined) params.deltaX = item.deltaX;
          if (item.deltaY !== undefined) params.deltaY = item.deltaY;
          await step(contents, guard, 'Input.dispatchMouseEvent', params);
          if (item.type === 'mousePressed') pressed = item;
          else if (item.type === 'mouseReleased') pressed = null;
        }
      } catch (error) {
        if (pressed !== null) {
          await send(contents, 'Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: pressed.x,
            y: pressed.y,
            modifiers,
            button: pressed.button ?? 'left',
            clickCount: pressed.clickCount ?? 1,
          }).catch(() => undefined);
        }
        throw error;
      }
    },
  };
}

const MOD_ALT = 1;
const MOD_CONTROL = 2;
const MOD_META = 4;
const MOD_SHIFT = 8;

/** Суффикс команды выделения: с Shift движение расширяет выделение. */
const selecting = (modifiers: number): string => ((modifiers & MOD_SHIFT) !== 0 ? 'AndModifySelection' : '');

/** Буква сочетания: из `key`, если он — одна латинская буква, иначе из `code` вида `KeyA` (русская раскладка). */
function shortcutLetter(key: string, code: string): string | null {
  if (/^[a-zA-Z]$/.test(key)) return key.toLowerCase();
  const match = /^Key([A-Z])$/.exec(code);
  return match === null ? null : (match[1] as string).toLowerCase();
}

/** Команда правки macOS для сочетания; `null` — обычная клавиша. Таблица закрыта: других команд ввод человека не шлёт. */
export function humanEditCommand(key: string, code: string, modifiers: number): string | null {
  const meta = (modifiers & MOD_META) !== 0;
  const alt = (modifiers & MOD_ALT) !== 0;
  const control = (modifiers & MOD_CONTROL) !== 0;
  if (meta && !alt && !control) {
    switch (key) {
      case 'ArrowLeft':
        return `moveToLeftEndOfLine${selecting(modifiers)}`;
      case 'ArrowRight':
        return `moveToRightEndOfLine${selecting(modifiers)}`;
      case 'ArrowUp':
        return `moveToBeginningOfDocument${selecting(modifiers)}`;
      case 'ArrowDown':
        return `moveToEndOfDocument${selecting(modifiers)}`;
      case 'Backspace':
        return 'deleteToBeginningOfLine';
    }
    const letter = shortcutLetter(key, code);
    const shift = (modifiers & MOD_SHIFT) !== 0;
    // Shift меняет только `z` (повтор): ⌘⇧A, ⌘⇧C и ⌘⇧X — другие сочетания, команд у них нет. Вставка (`v`) — событием `text`.
    if (letter === 'z') return shift ? 'redo' : 'undo';
    if (shift) return null;
    if (letter === 'a') return 'selectAll';
    if (letter === 'c') return 'copy';
    if (letter === 'x') return 'cut';
    return null;
  }
  if (alt && !meta && !control) {
    switch (key) {
      case 'ArrowLeft':
        return `moveWordLeft${selecting(modifiers)}`;
      case 'ArrowRight':
        return `moveWordRight${selecting(modifiers)}`;
      case 'Backspace':
        return 'deleteWordBackward';
    }
  }
  return null;
}

export interface HumanInput {
  /** Пачка событий человека: исполняется по порядку, после прежних пачек этой страницы. Не отклоняется: отказ команды глотается. */
  send(contents: WebContents, events: readonly PageInputEvent[]): Promise<void>;
}

/** Ввод человека на зеркале страницы сервиса: без `guard`, одалживания фокуса и ожидания кадра (они для агента). */
export function createHumanInput(deps: {
  inspector: Pick<Inspector, 'send'>;
  /** Границы представления страницы в точках экрана; страницы нет — `null`. */
  viewSize(contents: WebContents): { width: number; height: number } | null;
  /** Эмуляция размера (`Emulation.fitOf`). */
  fitOf(contentsId: number): { scale: number; mobile: boolean } | null;
  /** Человек нажал или отпустил кнопку мыши, клавишу, покрутил колесо или вставил текст. */
  acted(contents: WebContents): void;
  /** По умолчанию `process.platform`. */
  platform?: NodeJS.Platform;
}): HumanInput {
  const platform = deps.platform ?? process.platform;
  /** Хвост очереди пачек гостя; запись уходит, когда её пачка последняя и закончилась. */
  const tails = new Map<number, Promise<void>>();

  /** Точка мыши в точках страницы для доли кадра; `null` — пропустить события мыши пачки. */
  async function pointOf(contents: WebContents): Promise<((fx: number, fy: number) => Point) | null> {
    const zoom = contents.getZoomFactor();
    const fit = deps.fitOf(contents.id);
    if (fit !== null && fit.mobile) {
      let metrics: { cssLayoutViewport?: { clientWidth?: number; clientHeight?: number } };
      try {
        metrics = await deps.inspector.send<typeof metrics>(contents.id, 'Page.getLayoutMetrics');
      } catch {
        return null;
      }
      const width = metrics?.cssLayoutViewport?.clientWidth;
      const height = metrics?.cssLayoutViewport?.clientHeight;
      if (typeof width !== 'number' || typeof height !== 'number') return null;
      return (fx, fy) => inputPoint({ x: fx * width, y: fy * height }, fit, zoom);
    }
    const view = deps.viewSize(contents);
    if (view === null) return null;
    return (fx, fy) => ({ x: (fx * view.width) / zoom, y: (fy * view.height) / zoom });
  }

  async function command(contents: WebContents, method: 'Input.dispatchMouseEvent' | 'Input.dispatchKeyEvent' | 'Input.insertText', params: Record<string, unknown>): Promise<void> {
    if (contents.isDestroyed()) return;
    try {
      await deps.inspector.send(contents.id, method, params);
    } catch {
      // Отказ команды не мешает следующим событиям.
    }
  }

  function keyDown(event: Extract<PageInputEvent, { kind: 'key' }>): Record<string, unknown> {
    const params: Record<string, unknown> = { type: 'keyDown', key: event.key, code: event.code, windowsVirtualKeyCode: event.keyCode, modifiers: event.modifiers };
    const edit = platform === 'darwin' ? humanEditCommand(event.key, event.code, event.modifiers) : null;
    if (edit !== null) params.commands = [edit];
    else if (event.key === 'Enter') params.text = '\r';
    else if ([...event.key].length === 1 && (event.modifiers & (MOD_CONTROL | MOD_META)) === 0) params.text = event.key;
    return params;
  }

  async function batch(contents: WebContents, events: readonly PageInputEvent[]): Promise<void> {
    const pointing = events.some((event) => event.kind === 'mouse' || event.kind === 'wheel');
    const point = pointing && !contents.isDestroyed() ? await pointOf(contents) : null;
    for (const event of events) {
      if (contents.isDestroyed()) return;
      if (event.kind === 'text') {
        await command(contents, 'Input.insertText', { text: event.text });
      } else if (event.kind === 'key') {
        if (event.type === 'down') await command(contents, 'Input.dispatchKeyEvent', keyDown(event));
        else await command(contents, 'Input.dispatchKeyEvent', { type: 'keyUp', key: event.key, code: event.code, windowsVirtualKeyCode: event.keyCode, modifiers: event.modifiers });
      } else if (point !== null) {
        const { x, y } = point(event.fx, event.fy);
        if (event.kind === 'wheel') {
          // Дельты на масштаб не делятся: их делит Chromium.
          await command(contents, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, modifiers: event.modifiers, deltaX: event.dx, deltaY: event.dy });
        } else if (event.type === 'move') {
          const button = (event.buttons & 1) !== 0 ? 'left' : (event.buttons & 2) !== 0 ? 'right' : (event.buttons & 4) !== 0 ? 'middle' : 'none';
          await command(contents, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers: event.modifiers, buttons: event.buttons, button });
        } else {
          await command(contents, 'Input.dispatchMouseEvent', {
            type: event.type === 'down' ? 'mousePressed' : 'mouseReleased',
            x,
            y,
            modifiers: event.modifiers,
            button: (['left', 'middle', 'right'] as const)[event.button],
            buttons: event.buttons,
            clickCount: Math.max(1, event.clickCount),
          });
        }
      }
    }
  }

  return {
    send(contents, events) {
      try {
        if (events.some((event) => event.kind !== 'mouse' || event.type !== 'move')) deps.acted(contents);
      } catch {
        // Сбой учёта действия не должен терять ввод человека.
      }
      const id = contents.id;
      const run = (tails.get(id) ?? Promise.resolve()).then(() => batch(contents, events)).catch(() => undefined);
      tails.set(id, run);
      void run.then(() => {
        if (tails.get(id) === run) tails.delete(id);
      });
      return run;
    },
  };
}

/** Человеческий ввод гостя: только закрытые действия; проверка main перед каждой командой и при отпускании. */
export function createGuestInput(deps: {
  contents: WebContents;
  inspector: Pick<Inspector, 'send'>;
  size(): { width: number; height: number };
  mobile(): boolean;
  verify(): Promise<void>;
  error(code: 'bad_request' | 'rate_limited'): void;
}) {
  const { contents } = deps;
  const keys = new Map<string, Record<string, unknown>>();
  let buttons = 0;
  let touching = false;
  let releasing = Promise.resolve();
  let releaseBusy = false;
  const reset = (): Promise<void> => {
    if (releaseBusy || (!keys.size && !buttons && !touching)) return releasing;
    releaseBusy = true;
    releasing = (async () => {
      const send = async (method: string, params: Record<string, unknown>) => {
        await deps.verify();
        await deps.inspector.send(contents.id, method, params);
      };
      for (const [key, params] of keys) { await send('Input.dispatchKeyEvent', { ...params, type: 'keyUp', modifiers: 0 }); keys.delete(key); }
      for (const [button, bit] of [['left', 1], ['right', 2], ['middle', 4]] as const) {
        if (!(buttons & bit)) continue;
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button, buttons: buttons & ~bit, x: -1, y: -1, clickCount: 0, modifiers: 0 });
        buttons &= ~bit;
      }
      if (touching) { await send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }); touching = false; }
    })().catch(() => {}).finally(() => { releaseBusy = false; });
    return releasing;
  };

  return {
    reset,
    async send(action: Extract<GuestBrowserCommand, { type: 'browser.input' }>['action'], verify: () => Promise<void>): Promise<void> {
      await releasing;
      await verify();
      const modifiers = action.kind === 'key' && action.key === 'Shift' ? (action.phase === 'down' ? 8 : 0) : keys.has('Shift') ? 8 : 0;
      if (action.kind === 'key' && action.phase === 'down' && !keys.has(action.key) && keys.size >= 32) { deps.error('rate_limited'); return; }
      if (action.kind === 'reset') { await reset(); return; }
      if (action.kind === 'key' && !guestInputAllowed({ key: action.key, modifiers })) { deps.error('bad_request'); return; }
      if (('x' in action && (action.x >= deps.size().width || action.y >= deps.size().height)) || (action.kind === 'touch' && action.points.some(p => p.x >= deps.size().width || p.y >= deps.size().height))) { deps.error('bad_request'); return; }
      const checked: Pick<Inspector, 'send'> = {
        async send<T>(id: number, method: string, params?: Record<string, unknown>): Promise<T> {
          await verify();
          if (method === 'Input.dispatchKeyEvent' && params) {
            if (!guestInputAllowed({ key: String(params.key), code: String(params.code ?? ''), modifiers: Number(params.modifiers ?? 0) })) throw new Error('bad_request');
            if (params.type === 'keyDown') keys.set(String(params.key), params);
          }
          if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed' && typeof params.buttons === 'number') buttons |= params.buttons;
          if (method === 'Input.dispatchTouchEvent' && params && params.type !== 'touchEnd' && params.type !== 'touchCancel') touching = true;
          const result = await deps.inspector.send<T>(id, method, params);
          if (method === 'Input.dispatchKeyEvent' && params?.type === 'keyUp') keys.delete(String(params.key));
          if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') buttons &= ~([1, 4, 2][['left', 'middle', 'right'].indexOf(String(params.button))] ?? 0);
          if (method === 'Input.dispatchTouchEvent' && (params?.type === 'touchEnd' || params?.type === 'touchCancel')) touching = false;
          return result;
        },
      };
      if (action.kind === 'touch') {
        let point = (p: { x: number; y: number }) => ({ x: p.x / contents.getZoomFactor(), y: p.y / contents.getZoomFactor() });
        if (deps.mobile()) {
          const metrics = await checked.send<{ cssLayoutViewport?: { clientWidth: number; clientHeight: number } }>(contents.id, 'Page.getLayoutMetrics');
          const view = metrics.cssLayoutViewport; if (!view) return;
          point = p => inputPoint({ x: p.x / deps.size().width * view.clientWidth, y: p.y / deps.size().height * view.clientHeight }, { scale: 1, mobile: true }, contents.getZoomFactor());
        }
        // CDP touchEnd завершает все точки; touchMove с оставшимися генерирует частичный DOM touchend.
        const type = action.phase === 'end' && action.points.length ? 'touchMove'
          : { start: 'touchStart', move: 'touchMove', end: 'touchEnd', cancel: 'touchCancel' }[action.phase];
        await checked.send(contents.id, 'Input.dispatchTouchEvent', {
          type, touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : action.points.map(p => ({ id: p.id, ...point(p) })), modifiers,
        });
        return;
      }
      let event: PageInputEvent;
      if (action.kind === 'text') event = { kind: 'text', text: action.text };
      else if (action.kind === 'key') {
        const spec = action.key === 'Shift' ? { key: 'Shift', code: 'ShiftLeft', keyCode: 16 } : keySpec(action.key); if (!spec) { deps.error('bad_request'); return; }
        event = { kind: 'key', type: action.phase, key: spec.key, code: spec.code, keyCode: spec.keyCode, modifiers };
      } else if (action.kind === 'wheel') event = { kind: 'wheel', fx: action.x / deps.size().width, fy: action.y / deps.size().height, dx: action.deltaX, dy: action.deltaY, modifiers };
      else {
        const bit = [1, 4, 2][action.button]!;
        const pressed = action.phase === 'down' ? buttons | bit : action.phase === 'up' ? buttons & ~bit : buttons;
        event = { kind: 'mouse', type: action.phase, fx: action.x / deps.size().width, fy: action.y / deps.size().height, button: action.button as 0 | 1 | 2, buttons: pressed, clickCount: 1, modifiers };
      }
      await createHumanInput({ inspector: checked, viewSize: () => deps.size(), fitOf: () => deps.mobile() ? { scale: 1, mobile: true } : null, acted: () => {} }).send(contents, [event]);
    },
  };
}
