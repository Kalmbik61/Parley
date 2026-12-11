/**
 * Ввод человека на зеркале страницы сервиса: события окна → команды странице (`PageInputEvent`).
 * Чистые функции: ни DOM, ни моста, ни состояния. Компонент зеркала слушает события и зовёт их; всё, что
 * возвращается, обязано пройти `parsePageInputEvent` в `main/ipc.ts` (одно негодное событие отклоняет всю пачку).
 */
import { AGENT_LIMITS } from '@parley/protocol';
import type { PageInputEvent } from '../../shared/browser-types.js';
import { ACTIONS, matchesAccelerator, type ActionId } from '../../shared/keybindings.js';

const MOD_ALT = 1;
const MOD_CONTROL = 2;
const MOD_META = 4;
const MOD_SHIFT = 8;

/** Предел модуля колеса в `parsePageInputEvent`. */
const WHEEL_LIMIT = 10_000;
/** Пределы длин клавиши и кода в `parsePageInputEvent`. */
const KEY_MAX = 32;
/** Событий `text` в одной пачке не больше, чем принимает main. */
const MAX_TEXT_EVENTS = 64;

interface ModifierState {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

/** Биты модификаторов CDP: Alt 1, Control 2, Meta 4, Shift 8. */
export function modifiersOf(event: ModifierState): number {
  return (event.altKey ? MOD_ALT : 0) | (event.ctrlKey ? MOD_CONTROL : 0) | (event.metaKey ? MOD_META : 0) | (event.shiftKey ? MOD_SHIFT : 0);
}

export interface FrameRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** Доли кадра в −1…2 (протяжка за край кадра); рамка без площади или нечисло — `null`. */
function fractions(clientX: number, clientY: number, rect: FrameRect): { fx: number; fy: number } | null {
  if (!(rect.width > 0) || !(rect.height > 0)) return null;
  const fx = (clientX - rect.left) / rect.width;
  const fy = (clientY - rect.top) / rect.height;
  if (!Number.isFinite(fx) || !Number.isFinite(fy)) return null;
  return { fx: clamp(fx, -1, 2), fy: clamp(fy, -1, 2) };
}

/** Мышь по рамке `<canvas>`. Рамка без площади или чужая кнопка — `null`. */
export function mouseInput(
  type: 'move' | 'down' | 'up',
  event: { clientX: number; clientY: number; button: number; buttons: number; detail: number } & ModifierState,
  rect: FrameRect,
): PageInputEvent | null {
  const button = event.button;
  if (button !== 0 && button !== 1 && button !== 2) return null;
  const at = fractions(event.clientX, event.clientY, rect);
  if (at === null) return null;
  const detail = Math.trunc(event.detail);
  return {
    kind: 'mouse',
    type,
    fx: at.fx,
    fy: at.fy,
    button,
    buttons: event.buttons & 7,
    clickCount: type === 'move' || Number.isNaN(detail) ? 0 : clamp(detail, 0, 3),
    modifiers: modifiersOf(event),
  };
}

const wheelDelta = (value: number): number => (Number.isNaN(value) ? 0 : clamp(value, -WHEEL_LIMIT, WHEEL_LIMIT));

export function wheelInput(
  event: { clientX: number; clientY: number; deltaX: number; deltaY: number } & ModifierState,
  rect: FrameRect,
): PageInputEvent | null {
  const at = fractions(event.clientX, event.clientY, rect);
  if (at === null) return null;
  return { kind: 'wheel', fx: at.fx, fy: at.fy, dx: wheelDelta(event.deltaX), dy: wheelDelta(event.deltaY), modifiers: modifiersOf(event) };
}

export interface KeyInput extends ModifierState {
  key: string;
  code: string;
  keyCode: number;
  isComposing: boolean;
}

/** Что делать с нажатием клавиши на зеркале. */
export type KeyDecision =
  /** Переслать странице; событие окна погасить. */
  | { kind: 'page'; event: PageInputEvent }
  /** Действие окна, которое живёт только у страницы (`when: 'browser'`); событие окна погасить. */
  | { kind: 'action'; id: ActionId }
  /** Не трогать: составной ввод, вставка, сочетание самого Parley. */
  | { kind: 'window' };

/** Буква сочетания: `key` в нижнем регистре, если это одна латинская буква, иначе буква из `code` вида `KeyX` (русская раскладка). Правило `main/browser/agent-input.ts` повторено здесь: окно main не импортирует. */
function shortcutLetter(key: string, code: string): string | null {
  if (/^[a-zA-Z]$/.test(key)) return key.toLowerCase();
  const match = /^Key([A-Z])$/.exec(code);
  return match === null ? null : (match[1] as string).toLowerCase();
}

/** Клавиши, с которыми ⌘ — правка страницы (для них main подставляет команду macOS). */
const META_ARROWS_AND_DELETE = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Backspace']);

export function keyDownDecision(event: KeyInput): KeyDecision {
  // 1. Составной ввод и мёртвые клавиши: страница их не получает, итог придёт событием `compositionend`.
  if (event.isComposing || event.key === 'Dead' || event.key === 'Process') return { kind: 'window' };

  // Сама клавиша ⌘ странице не уходит ни вниз, ни вверх: у её keyup `metaKey` уже снят, и страница получила бы отпускание нажатой не ею клавиши. ⌘ она видит только битом `modifiers` сочетаний правки.
  if (event.key === 'Meta') return { kind: 'window' };

  // 2. Действия окна, которые живут только у страницы (поиск, масштаб, DevTools…).
  for (const action of ACTIONS) {
    if (action.when === 'browser' && action.keys !== null && matchesAccelerator(action.keys, event)) {
      return { kind: 'action', id: action.id };
    }
  }

  const letter = shortcutLetter(event.key, event.code);
  const commandOnly = event.metaKey && !event.ctrlKey && !event.altKey;

  // 3. ⌘V: само нажатие окно не трогает — за ним придёт событие `paste` (окно собирается только под macOS).
  if (commandOnly && letter === 'v') return { kind: 'window' };

  // 4. Прочие сочетания с ⌘ принадлежат Parley; страница получает только перечень правки.
  if (event.metaKey) {
    if (!commandOnly) return { kind: 'window' };
    const isEdit =
      META_ARROWS_AND_DELETE.has(event.key) ||
      (!event.shiftKey && (letter === 'a' || letter === 'c' || letter === 'x')) ||
      letter === 'z';
    if (!isEdit) return { kind: 'window' };
  }

  // 5. Поля, которые main отклонил бы целиком вместе с пачкой.
  if (
    event.key.length < 1 ||
    event.key.length > KEY_MAX ||
    event.code.length > KEY_MAX ||
    !Number.isInteger(event.keyCode) ||
    event.keyCode < 0 ||
    event.keyCode > 255
  ) {
    return { kind: 'window' };
  }
  return {
    kind: 'page',
    event: { kind: 'key', type: 'down', key: event.key, code: event.code, keyCode: event.keyCode, modifiers: modifiersOf(event) },
  };
}

/** Отпускание клавиши, нажатие которой ушло бы странице; иначе `null`. */
export function keyUpInput(event: KeyInput): PageInputEvent | null {
  const decision = keyDownDecision(event);
  return decision.kind === 'page' && decision.event.kind === 'key' ? { ...decision.event, type: 'up' } : null;
}

/** Текст вставки или составного ввода: события `text` не длиннее `AGENT_LIMITS.text` каждое, не больше 64; пустой текст — пустой список. */
export function textInputs(text: string): PageInputEvent[] {
  const events: PageInputEvent[] = [];
  const limit = AGENT_LIMITS.text;
  let start = 0;
  while (start < text.length && events.length < MAX_TEXT_EVENTS) {
    let end = Math.min(start + limit, text.length);
    // Граница не рвёт суррогатную пару: старшая половина на краю остаётся для следующей части.
    if (end < text.length && end - start > 1) {
      const last = text.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    }
    events.push({ kind: 'text', text: text.slice(start, end) });
    start = end;
  }
  return events;
}
