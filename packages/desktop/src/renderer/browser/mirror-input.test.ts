import { AGENT_LIMITS } from '@parley/protocol';
import { describe, expect, it } from 'vitest';
import {
  keyDownDecision,
  keyUpInput,
  modifiersOf,
  mouseInput,
  textInputs,
  wheelInput,
  type FrameRect,
  type KeyDecision,
  type KeyInput,
} from './mirror-input.js';

const NO_MODS = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
const RECT: FrameRect = { left: 100, top: 50, width: 400, height: 200 };

function mouse(over: Partial<Parameters<typeof mouseInput>[1]> = {}): Parameters<typeof mouseInput>[1] {
  return { clientX: 300, clientY: 150, button: 0, buttons: 1, detail: 1, ...NO_MODS, ...over };
}

function key(over: Partial<KeyInput> = {}): KeyInput {
  return { key: 'a', code: 'KeyA', keyCode: 65, ...NO_MODS, isComposing: false, ...over };
}

/** Модификаторы страницы из решения; решение не `page` — провал теста. */
function pageModifiers(decision: KeyDecision): number {
  expect(decision.kind).toBe('page');
  if (decision.kind !== 'page' || decision.event.kind !== 'key') throw new Error('ожидалась клавиша странице');
  return decision.event.modifiers;
}

describe('modifiersOf', () => {
  it('каждая клавиша даёт свой бит', () => {
    expect(modifiersOf(NO_MODS)).toBe(0);
    expect(modifiersOf({ ...NO_MODS, altKey: true })).toBe(1);
    expect(modifiersOf({ ...NO_MODS, ctrlKey: true })).toBe(2);
    expect(modifiersOf({ ...NO_MODS, metaKey: true })).toBe(4);
    expect(modifiersOf({ ...NO_MODS, shiftKey: true })).toBe(8);
  });

  it('все вместе — 15', () => {
    expect(modifiersOf({ altKey: true, ctrlKey: true, metaKey: true, shiftKey: true })).toBe(15);
  });
});

describe('mouseInput', () => {
  it('центр рамки — 0,5 × 0,5 при любом сдвиге и размере', () => {
    for (const rect of [RECT, { left: -30, top: 12, width: 1280, height: 800 }, { left: 0, top: 0, width: 3, height: 7 }]) {
      const event = mouse({ clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 });
      expect(mouseInput('down', event, rect)).toMatchObject({ kind: 'mouse', type: 'down', fx: 0.5, fy: 0.5 });
    }
  });

  it('точка левее рамки на её ширину — fx −1; далеко за краем зажато в −1 и 2', () => {
    expect(mouseInput('move', mouse({ clientX: RECT.left - RECT.width }), RECT)).toMatchObject({ fx: -1 });
    expect(mouseInput('move', mouse({ clientX: -100_000, clientY: -100_000 }), RECT)).toMatchObject({ fx: -1, fy: -1 });
    expect(mouseInput('move', mouse({ clientX: 100_000, clientY: 100_000 }), RECT)).toMatchObject({ fx: 2, fy: 2 });
  });

  it('рамка без площади — null', () => {
    expect(mouseInput('down', mouse(), { ...RECT, width: 0 })).toBeNull();
    expect(mouseInput('down', mouse(), { ...RECT, height: 0 })).toBeNull();
    expect(mouseInput('down', mouse(), { ...RECT, width: -5 })).toBeNull();
  });

  it('чужая кнопка — null; 0, 1 и 2 проходят', () => {
    expect(mouseInput('down', mouse({ button: 3 }), RECT)).toBeNull();
    expect(mouseInput('down', mouse({ button: -1 }), RECT)).toBeNull();
    for (const button of [0, 1, 2]) expect(mouseInput('down', mouse({ button }), RECT)).toMatchObject({ button });
  });

  it('buttons берёт три младших бита: 9 — 1', () => {
    expect(mouseInput('move', mouse({ buttons: 9 }), RECT)).toMatchObject({ buttons: 1 });
    expect(mouseInput('move', mouse({ buttons: 7 }), RECT)).toMatchObject({ buttons: 7 });
  });

  it('clickCount: detail 5 у down зажат в 3; у move — 0; у up — detail', () => {
    expect(mouseInput('down', mouse({ detail: 5 }), RECT)).toMatchObject({ clickCount: 3 });
    expect(mouseInput('down', mouse({ detail: -2 }), RECT)).toMatchObject({ clickCount: 0 });
    expect(mouseInput('move', mouse({ detail: 2 }), RECT)).toMatchObject({ clickCount: 0 });
    expect(mouseInput('up', mouse({ detail: 2 }), RECT)).toMatchObject({ clickCount: 2 });
  });

  it('модификаторы переносятся', () => {
    expect(mouseInput('down', mouse({ metaKey: true, shiftKey: true }), RECT)).toMatchObject({ modifiers: 12 });
  });
});

describe('wheelInput', () => {
  const wheel = (over: Partial<Parameters<typeof wheelInput>[0]> = {}): Parameters<typeof wheelInput>[0] => ({
    clientX: 300,
    clientY: 150,
    deltaX: 3,
    deltaY: -40,
    ...NO_MODS,
    ...over,
  });

  it('дельты и доли переносятся', () => {
    expect(wheelInput(wheel({ ctrlKey: true }), RECT)).toEqual({ kind: 'wheel', fx: 0.5, fy: 0.5, dx: 3, dy: -40, modifiers: 2 });
  });

  it('50 000 зажато в 10 000, −50 000 — в −10 000, NaN — 0', () => {
    expect(wheelInput(wheel({ deltaX: 50_000, deltaY: -50_000 }), RECT)).toMatchObject({ dx: 10_000, dy: -10_000 });
    expect(wheelInput(wheel({ deltaX: NaN, deltaY: NaN }), RECT)).toMatchObject({ dx: 0, dy: 0 });
  });

  it('рамка без площади — null', () => {
    expect(wheelInput(wheel(), { ...RECT, height: 0 })).toBeNull();
  });
});

describe('keyDownDecision — обычные клавиши', () => {
  it('«a» уходит странице с key, code, keyCode и modifiers 0', () => {
    expect(keyDownDecision(key())).toEqual({
      kind: 'page',
      event: { kind: 'key', type: 'down', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0 },
    });
  });

  it('⇧A — modifiers 8; Control+a — modifiers 2', () => {
    expect(pageModifiers(keyDownDecision(key({ key: 'A', shiftKey: true })))).toBe(8);
    expect(pageModifiers(keyDownDecision(key({ ctrlKey: true })))).toBe(2);
  });

  it('Enter, Tab, Escape и стрелки уходят странице', () => {
    const named: Array<[string, string, number]> = [
      ['Enter', 'Enter', 13],
      ['Tab', 'Tab', 9],
      ['Escape', 'Escape', 27],
      ['ArrowLeft', 'ArrowLeft', 37],
      ['ArrowUp', 'ArrowUp', 38],
      ['ArrowRight', 'ArrowRight', 39],
      ['ArrowDown', 'ArrowDown', 40],
    ];
    for (const [k, code, keyCode] of named) {
      expect(keyDownDecision(key({ key: k, code, keyCode })).kind, k).toBe('page');
    }
  });
});

describe('keyDownDecision — правка с ⌘ и ⌥', () => {
  it('⌘A, ⌘C, ⌘X, ⌘Z — страницы с modifiers 4; ⌘⇧Z — 12', () => {
    for (const [k, code] of [['a', 'KeyA'], ['c', 'KeyC'], ['x', 'KeyX'], ['z', 'KeyZ']] as const) {
      expect(pageModifiers(keyDownDecision(key({ key: k, code, metaKey: true }))), k).toBe(4);
    }
    expect(pageModifiers(keyDownDecision(key({ key: 'z', code: 'KeyZ', metaKey: true, shiftKey: true })))).toBe(12);
  });

  it('⌘←, ⌘⇧←, ⌘⌫ — страницы с modifiers 4 или 12', () => {
    expect(pageModifiers(keyDownDecision(key({ key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37, metaKey: true })))).toBe(4);
    expect(pageModifiers(keyDownDecision(key({ key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37, metaKey: true, shiftKey: true })))).toBe(12);
    expect(pageModifiers(keyDownDecision(key({ key: 'Backspace', code: 'Backspace', keyCode: 8, metaKey: true })))).toBe(4);
  });

  it('⌘A в русской раскладке (key «ф», code KeyA) — странице', () => {
    expect(pageModifiers(keyDownDecision(key({ key: 'ф', code: 'KeyA', metaKey: true })))).toBe(4);
  });

  it('⌥← и ⌥⌫ — страницы с modifiers 1', () => {
    expect(pageModifiers(keyDownDecision(key({ key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37, altKey: true })))).toBe(1);
    expect(pageModifiers(keyDownDecision(key({ key: 'Backspace', code: 'Backspace', keyCode: 8, altKey: true })))).toBe(1);
  });
});

describe('keyDownDecision — окно', () => {
  it('⌘V, ⌘⇧V и ⌘V в русской раскладке — окно: вставка придёт событием paste', () => {
    expect(keyDownDecision(key({ key: 'v', code: 'KeyV', metaKey: true }))).toEqual({ kind: 'window' });
    expect(keyDownDecision(key({ key: 'V', code: 'KeyV', metaKey: true, shiftKey: true }))).toEqual({ kind: 'window' });
    expect(keyDownDecision(key({ key: 'м', code: 'KeyV', metaKey: true }))).toEqual({ kind: 'window' });
  });

  it('Control+V — странице с modifiers 2', () => {
    expect(pageModifiers(keyDownDecision(key({ key: 'v', code: 'KeyV', ctrlKey: true })))).toBe(2);
  });

  it('⌘⇧A, ⌘S, ⌘W, ⌘T и ⌘⌥← принадлежат Parley', () => {
    const own: KeyInput[] = [
      key({ key: 'A', code: 'KeyA', metaKey: true, shiftKey: true }),
      key({ key: 's', code: 'KeyS', metaKey: true }),
      key({ key: 'w', code: 'KeyW', metaKey: true }),
      key({ key: 't', code: 'KeyT', metaKey: true }),
      key({ key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37, metaKey: true, altKey: true }),
    ];
    for (const event of own) expect(keyDownDecision(event), event.key).toEqual({ kind: 'window' });
  });

  it('составной ввод, Dead и Process — окно', () => {
    expect(keyDownDecision(key({ isComposing: true }))).toEqual({ kind: 'window' });
    expect(keyDownDecision(key({ key: 'Dead' }))).toEqual({ kind: 'window' });
    expect(keyDownDecision(key({ key: 'Process', keyCode: 229 }))).toEqual({ kind: 'window' });
  });

  it('сама клавиша ⌘ — окно; одинокий Shift по-прежнему странице', () => {
    expect(keyDownDecision(key({ key: 'Meta', code: 'MetaLeft', keyCode: 91, metaKey: true }))).toEqual({ kind: 'window' });
    expect(pageModifiers(keyDownDecision(key({ key: 'Shift', code: 'ShiftLeft', keyCode: 16, shiftKey: true })))).toBe(8);
  });

  it('поля, которые main отклонил бы, — окно: длинный key, длинный code, чужой keyCode, пустой key', () => {
    expect(keyDownDecision(key({ key: 'x'.repeat(33) }))).toEqual({ kind: 'window' });
    expect(keyDownDecision(key({ code: 'x'.repeat(33) }))).toEqual({ kind: 'window' });
    expect(keyDownDecision(key({ keyCode: 256 }))).toEqual({ kind: 'window' });
    expect(keyDownDecision(key({ keyCode: -1 }))).toEqual({ kind: 'window' });
    expect(keyDownDecision(key({ keyCode: 1.5 }))).toEqual({ kind: 'window' });
    expect(keyDownDecision(key({ key: '' }))).toEqual({ kind: 'window' });
  });

  it('key длиной 32 проходит', () => {
    expect(keyDownDecision(key({ key: 'x'.repeat(32) })).kind).toBe('page');
  });
});

describe('keyDownDecision — действия окна у страницы', () => {
  it('⌘F — browser.find; ⌘⇧C — browser.select; ⌘⌥I — browser.devtools', () => {
    expect(keyDownDecision(key({ key: 'f', code: 'KeyF', metaKey: true }))).toEqual({ kind: 'action', id: 'browser.find' });
    expect(keyDownDecision(key({ key: 'C', code: 'KeyC', metaKey: true, shiftKey: true }))).toEqual({ kind: 'action', id: 'browser.select' });
    expect(keyDownDecision(key({ key: 'i', code: 'KeyI', metaKey: true, altKey: true }))).toEqual({ kind: 'action', id: 'browser.devtools' });
  });
});

describe('keyUpInput', () => {
  it('для «a» — событие up с теми же полями', () => {
    expect(keyUpInput(key())).toEqual({ kind: 'key', type: 'up', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0 });
  });

  it('для ⌘V и ⌘S — null', () => {
    expect(keyUpInput(key({ key: 'v', code: 'KeyV', metaKey: true }))).toBeNull();
    expect(keyUpInput(key({ key: 's', code: 'KeyS', metaKey: true }))).toBeNull();
  });

  it('отпускание самой клавиши ⌘ (metaKey уже снят) — null', () => {
    expect(keyUpInput(key({ key: 'Meta', code: 'MetaLeft', keyCode: 91, metaKey: false }))).toBeNull();
  });

  it('для действия окна (⌘F) и составного ввода — null', () => {
    expect(keyUpInput(key({ key: 'f', code: 'KeyF', metaKey: true }))).toBeNull();
    expect(keyUpInput(key({ isComposing: true }))).toBeNull();
  });
});

describe('textInputs', () => {
  const joined = (events: ReturnType<typeof textInputs>): string => events.map((e) => (e.kind === 'text' ? e.text : '')).join('');

  it('пустая строка — пустой список', () => {
    expect(textInputs('')).toEqual([]);
  });

  it('короткий текст — одно событие', () => {
    expect(textInputs('привет')).toEqual([{ kind: 'text', text: 'привет' }]);
  });

  it('текст ровно в предел — одно событие; на единицу длиннее — два, вместе дают исходный', () => {
    expect(textInputs('a'.repeat(AGENT_LIMITS.text))).toHaveLength(1);
    const text = 'b'.repeat(AGENT_LIMITS.text + 1);
    const events = textInputs(text);
    expect(events).toHaveLength(2);
    expect(joined(events)).toBe(text);
    for (const event of events) expect(event.kind === 'text' && event.text.length <= AGENT_LIMITS.text).toBe(true);
  });

  it('пара суррогатов на границе не рвётся', () => {
    const text = 'a'.repeat(AGENT_LIMITS.text - 1) + '\u{1F600}' + 'z';
    const events = textInputs(text);
    expect(events).toHaveLength(2);
    expect(joined(events)).toBe(text);
    const first = events[0];
    expect(first?.kind === 'text' && first.text.endsWith('a')).toBe(true);
    const second = events[1];
    expect(second?.kind === 'text' && second.text.startsWith('\u{1F600}')).toBe(true);
  });

  it('частей не больше 64, остаток отбрасывается', () => {
    const events = textInputs('c'.repeat(AGENT_LIMITS.text * 70));
    expect(events).toHaveLength(64);
    expect(joined(events)).toHaveLength(AGENT_LIMITS.text * 64);
  });
});
