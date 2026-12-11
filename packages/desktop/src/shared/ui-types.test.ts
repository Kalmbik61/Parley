import { describe, expect, it } from 'vitest';
import { assistantGender, DEFAULT_UI, fitRightSidebar, LEFT_SIDEBAR, mergeUiPatch, normalizeUi, RIGHT_SIDEBAR } from './ui-types.js';

describe('normalizeUi', () => {
  it('пустой объект → DEFAULT_UI', () => {
    expect(normalizeUi({})).toEqual(DEFAULT_UI);
  });

  it('normalizes the pending hotkey for existing ui files and preserves island placement on partial patches', () => {
    expect(normalizeUi({ island: { enabled: false, displayId: 42, anchor: 'left' } }).island).toEqual({
      ...DEFAULT_UI.island, enabled: false, displayId: 42, anchor: 'left', pendingHotkey: 'Control+Alt+I',
    });
    expect(normalizeUi({ island: { pendingHotkey: null } }).island.pendingHotkey).toBeNull();
    expect(normalizeUi({ island: { pendingHotkey: 42 } }).island.pendingHotkey).toBe('Control+Alt+I');
    expect(normalizeUi(mergeUiPatch(DEFAULT_UI, { island: { pendingHotkey: null } })).island).toEqual({
      ...DEFAULT_UI.island, pendingHotkey: null,
    });
  });

  it('ширина левого сайдбара приводится к пределам 220–500', () => {
    expect(normalizeUi({ leftSidebar: { width: 9999 } }).leftSidebar.width).toBe(500);
    expect(normalizeUi({ leftSidebar: { width: 10 } }).leftSidebar.width).toBe(220);
  });

  it('неизвестный appearance → system', () => {
    expect(normalizeUi({ appearance: 'blue' }).appearance).toBe('system');
  });

  it('лишний ключ верхнего уровня выкинут', () => {
    const result = normalizeUi({ mystery: 'value' }) as UiFileWithMystery;
    expect(result.mystery).toBeUndefined();
    expect(result).toEqual(DEFAULT_UI);
  });

  // Тест 11 раунда исправлений: граница — инвариант по диапазону, не одно число.
  // `Math.max/min` с NaN-аргументом дают NaN (спецификация ECMA) — раньше
  // `normalizeUi` пропускала NaN/±Infinity в клапан пределов как есть.
  it('ширина левого сайдбара — всегда конечное число в 220–500 (тест 11)', () => {
    const garbage: unknown[] = [NaN, Infinity, -Infinity, '300', null, undefined, {}, []];
    for (const value of garbage) {
      const width = normalizeUi({ leftSidebar: { width: value } }).leftSidebar.width;
      expect(Number.isFinite(width), `width для ${String(value)}`).toBe(true);
      expect(width).toBeGreaterThanOrEqual(LEFT_SIDEBAR.min);
      expect(width).toBeLessThanOrEqual(LEFT_SIDEBAR.max);
    }
    for (let value = -1_000_000_000; value <= 1_000_000_000; value += 137_000_000) {
      const width = normalizeUi({ leftSidebar: { width: value } }).leftSidebar.width;
      expect(Number.isFinite(width)).toBe(true);
      expect(width).toBeGreaterThanOrEqual(LEFT_SIDEBAR.min);
      expect(width).toBeLessThanOrEqual(LEFT_SIDEBAR.max);
    }
  });

  it('ширина правого сайдбара — всегда конечное число ≥ 220 (тест 11)', () => {
    const garbage: unknown[] = [NaN, Infinity, -Infinity, '300', null, undefined, {}, []];
    for (const value of garbage) {
      const width = normalizeUi({ rightSidebar: { width: value } }).rightSidebar.width;
      expect(Number.isFinite(width), `width для ${String(value)}`).toBe(true);
      expect(width).toBeGreaterThanOrEqual(RIGHT_SIDEBAR.min);
    }
    for (let value = -1_000_000_000; value <= 1_000_000_000; value += 137_000_000) {
      const width = normalizeUi({ rightSidebar: { width: value } }).rightSidebar.width;
      expect(Number.isFinite(width)).toBe(true);
      expect(width).toBeGreaterThanOrEqual(RIGHT_SIDEBAR.min);
    }
  });
});

// Проверка новой версии (V6 плана релиза 0.1.0): переключатель включён по умолчанию, закрытая версия — строка.
describe('проверка новой версии в ui.json', () => {
  it('по умолчанию включена, закрытой версии нет', () => {
    expect(DEFAULT_UI.checkForUpdates).toBe(true);
    expect(DEFAULT_UI.dismissedUpdate).toBeNull();
    expect(normalizeUi({}).checkForUpdates).toBe(true);
    expect(normalizeUi({}).dismissedUpdate).toBeNull();
  });

  it('файл прежней версии без новых ключей читается с проверкой включённой', () => {
    const old = normalizeUi({ version: 1, appearance: 'dark', lastProvider: 'claude' });
    expect(old.checkForUpdates).toBe(true);
    expect(old.dismissedUpdate).toBeNull();
    expect(old.appearance).toBe('dark');
  });

  it('выключенный переключатель и закрытая версия сохраняются как есть', () => {
    const ui = normalizeUi({ checkForUpdates: false, dismissedUpdate: '0.2.0' });
    expect(ui.checkForUpdates).toBe(false);
    expect(ui.dismissedUpdate).toBe('0.2.0');
  });

  it('значения чужого типа — по умолчанию: «выключить» может только настоящее false', () => {
    for (const garbage of [0, 1, 'false', 'off', null, {}, []]) {
      expect(normalizeUi({ checkForUpdates: garbage }).checkForUpdates, `checkForUpdates ${JSON.stringify(garbage)}`).toBe(true);
    }
    for (const garbage of [0, true, null, {}, ['0.2.0']]) {
      expect(normalizeUi({ dismissedUpdate: garbage }).dismissedUpdate, `dismissedUpdate ${JSON.stringify(garbage)}`).toBeNull();
    }
  });
});

describe('раздел voice (спека 4.1)', () => {
  it('по умолчанию выключен, модели нет, язык auto', () => {
    expect(normalizeUi({}).voice).toEqual({ enabled: false, model: null, language: 'auto' });
  });

  it('верные значения сохраняются', () => {
    expect(normalizeUi({ voice: { enabled: true, model: 'small', language: 'ru' } }).voice).toEqual({
      enabled: true,
      model: 'small',
      language: 'ru',
    });
  });

  it('чужая модель и язык — по умолчанию; включённый голос без модели — выключен', () => {
    expect(normalizeUi({ voice: { enabled: true, model: 'huge', language: 'xx' } }).voice).toEqual({
      enabled: false,
      model: null,
      language: 'auto',
    });
  });
});

// Размеры Organic (спека окна 2026-09-29, 1.1): сайдбар 288, правый 320; ресайз 220–500 прежний.
describe('размеры сайдбаров по умолчанию', () => {
  it('левый 288, правый 320 — и в DEFAULT_UI, и в константах `initial`', () => {
    expect(DEFAULT_UI.leftSidebar.width).toBe(288);
    expect(DEFAULT_UI.rightSidebar.width).toBe(320);
    expect(LEFT_SIDEBAR.initial).toBe(288);
    expect(RIGHT_SIDEBAR.initial).toBe(320);
  });

  it('пределы ресайза левого остались 220–500, правого — от 220', () => {
    expect(LEFT_SIDEBAR.min).toBe(220);
    expect(LEFT_SIDEBAR.max).toBe(500);
    expect(RIGHT_SIDEBAR.min).toBe(220);
  });

  it('сохранённая ширина прежних окон (280 и 350) не переписывается: это выбор человека', () => {
    const saved = normalizeUi({ leftSidebar: { open: true, width: 280 }, rightSidebar: { open: true, width: 350, tab: 'files' } });
    expect(saved.leftSidebar.width).toBe(280);
    expect(saved.rightSidebar.width).toBe(350);
  });
});

interface UiFileWithMystery {
  mystery?: unknown;
}

// Раунд main-r2, п. 7 (ревью 7.2-A, Important 3): центр — не меньше reserveCenter.
describe('fitRightSidebar', () => {
  it('влезает — сохранённая ширина, предел — окно − левый − reserveCenter', () => {
    expect(fitRightSidebar(350, 1400, 280)).toEqual({ width: 350, max: 800 });
  });

  it('не влезает сохранённая — ужимается до предела, но не ниже min', () => {
    expect(fitRightSidebar(500, 900, 280)).toEqual({ width: 300, max: 300 });
    expect(fitRightSidebar(350, 820, 280)).toEqual({ width: 220, max: 220 });
  });

  it('не влезает и min — null (скрыт на время): 800 px, левый 280', () => {
    expect(fitRightSidebar(350, 800, 280)).toBeNull();
  });

  it('левый закрыт (0) — место есть и на 800 px', () => {
    expect(fitRightSidebar(350, 800, 0)).toEqual({ width: 350, max: 480 });
  });

  it('вкладка правого сайдбара agents сохраняется; незнакомая читается как files', () => {
    expect(normalizeUi({ rightSidebar: { open: true, width: 320, tab: 'agents' } }).rightSidebar.tab).toBe('agents');
    expect(normalizeUi({ rightSidebar: { open: true, width: 320, tab: 'terminal' } }).rightSidebar.tab).toBe('files');
  });
});

describe('раздел browser (спека 2026-10-07, 4.3)', () => {
  it('по умолчанию высоты панели нет — 40 % вкладки', () => {
    expect(normalizeUi({}).browser).toEqual({ devtoolsHeight: null, agentsAllowed: true });
  });

  it('высота — целое не ниже 120; мусор — по умолчанию', () => {
    expect(normalizeUi({ browser: { devtoolsHeight: 300.4 } }).browser.devtoolsHeight).toBe(300);
    expect(normalizeUi({ browser: { devtoolsHeight: 40 } }).browser.devtoolsHeight).toBe(120);
    for (const value of [Number.NaN, Infinity, '300', null, {}]) {
      expect(normalizeUi({ browser: { devtoolsHeight: value } }).browser.devtoolsHeight, String(value)).toBeNull();
    }
  });
});

describe('normalizeUi: остров', () => {
  it('нет поля — умолчания: включён, по центру, монитор не выбран', () => {
    expect(normalizeUi({}).island).toEqual({
      enabled: true,
      displayId: null,
      anchor: 'center',
      pendingHotkey: 'Control+Alt+I',
      sound: { palette: 'soft', volume: 0.6, ui: false },
      motion: 'system',
    });
  });

  it('битые значения заменяются умолчаниями по одному, целые остаются', () => {
    expect(normalizeUi({ island: { enabled: false, displayId: 'x', anchor: 'top' } }).island).toEqual({
      ...DEFAULT_UI.island,
      enabled: false,
      displayId: null,
      anchor: 'center',
      pendingHotkey: 'Control+Alt+I',
    });
  });

  it('ключ hintShown из ui.json прежних сборок игнорируется: загрузка не ломается, в результат он не попадает', () => {
    const island = normalizeUi({ island: { enabled: false, displayId: 3, anchor: 'right', hintShown: true } }).island;
    expect(island).toEqual({ ...DEFAULT_UI.island, enabled: false, displayId: 3, anchor: 'right', pendingHotkey: 'Control+Alt+I' });
    expect('hintShown' in island).toBe(false);
  });

  it('displayId — только целое число', () => {
    expect(normalizeUi({ island: { displayId: 3 } }).island.displayId).toBe(3);
    expect(normalizeUi({ island: { displayId: 2.5 } }).island.displayId).toBeNull();
  });
});

describe('normalizeUi: звук и движение острова (#9 §5)', () => {
  it('верные значения сохраняются', () => {
    const island = normalizeUi({ island: { sound: { palette: 'warm', volume: 0.25, ui: true }, motion: 'reduce' } }).island;
    expect(island.sound).toEqual({ palette: 'warm', volume: 0.25, ui: true });
    expect(island.motion).toBe('reduce');
    expect(normalizeUi({ island: { sound: { palette: 'crystal', volume: 0, ui: false } } }).island.sound)
      .toEqual({ palette: 'crystal', volume: 0, ui: false });
  });

  it('чужие значения — умолчания по одному, годные поля остаются', () => {
    expect(normalizeUi({ island: { sound: { palette: 'loud', volume: 0.3, ui: 'yes' }, motion: 'none' } }).island).toMatchObject({
      sound: { palette: 'soft', volume: 0.3, ui: false },
      motion: 'system',
    });
    for (const volume of ['0.5', null, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(normalizeUi({ island: { sound: { volume } } }).island.sound.volume).toBe(0.6);
    }
    expect(normalizeUi({ island: { sound: 'soft' } }).island.sound).toEqual(DEFAULT_UI.island.sound);
  });

  it('громкость приводится к 0–1', () => {
    expect(normalizeUi({ island: { sound: { volume: 1.5 } } }).island.sound.volume).toBe(1);
    expect(normalizeUi({ island: { sound: { volume: -0.2 } } }).island.sound.volume).toBe(0);
  });

  it('патч sound не трогает место острова; соседние поля sound приходят в самом патче', () => {
    const current = normalizeUi({ island: { displayId: 7, anchor: 'right' } });
    const patched = normalizeUi(mergeUiPatch(current, { island: { sound: { ...current.island.sound, palette: 'crystal' } } } as Partial<Omit<typeof DEFAULT_UI, 'version'>>)).island;
    expect(patched).toEqual({ ...current.island, sound: { palette: 'crystal', volume: 0.6, ui: false } });
  });
});

describe('normalizeUi: помощник', () => {
  it('нет ключа — умолчание: выключен, Alt+Space, провайдер, модель и язык не выбраны', () => {
    expect(normalizeUi({}).assistant).toEqual({ enabled: false, provider: null, model: null, hotkey: 'Alt+Space', language: null, speak: false, gender: null, apiVoice: 'alloy' });
  });

  it('мусор — умолчание, годные поля остаются', () => {
    expect(normalizeUi({ assistant: 'x' }).assistant).toEqual(DEFAULT_UI.assistant);
    expect(normalizeUi({ assistant: { enabled: 1, provider: 5, model: '  ', hotkey: '', language: 3 } }).assistant).toEqual(
      DEFAULT_UI.assistant,
    );
    expect(normalizeUi({ assistant: { enabled: true, provider: 'glm', model: 'm', hotkey: 'Control+Alt+J', language: 'ru' } }).assistant).toEqual({
      enabled: true,
      provider: 'glm',
      model: 'm',
      hotkey: 'Control+Alt+J',
      language: 'ru',
      speak: false,
      gender: null,
      apiVoice: 'alloy',
    });
  });

  it('язык помощника — код Whisper; auto и незнакомое — null', () => {
    expect(normalizeUi({ assistant: { language: 'uk' } }).assistant.language).toBe('uk');
    expect(normalizeUi({ assistant: { language: 'auto' } }).assistant.language).toBeNull();
    expect(normalizeUi({ assistant: { language: 'english' } }).assistant.language).toBeNull();
  });

  it('речь (план 3b, B15): speak выключен по умолчанию, пол — female/male/neutral или null; старый ui.json без полей — умолчания', () => {
    expect(normalizeUi({ assistant: { enabled: true } }).assistant).toMatchObject({ speak: false, gender: null });
    expect(normalizeUi({ assistant: { speak: true, gender: 'male', apiVoice: 'alloy' } }).assistant).toMatchObject({ speak: true, gender: 'male' });
    // старый ui.json без apiVoice: Speak answers выключается один раз при обновлении
    expect(normalizeUi({ assistant: { speak: true, gender: 'male' } }).assistant).toMatchObject({ speak: false, gender: 'male' });
    expect(normalizeUi({ assistant: { speak: 'yes', gender: 'robot' } }).assistant).toMatchObject({ speak: false, gender: null });
    expect(normalizeUi({ assistant: { speak: 1, gender: 5 } }).assistant).toMatchObject({ speak: false, gender: null });
  });

  it('S-del: пол из старого assistant.voice (Qwen) переезжает в assistant.gender, старое поле не остаётся', () => {
    const aiden = normalizeUi({ assistant: { voice: 'qwen3-0.6b/aiden' } }).assistant;
    expect(aiden.gender).toBe('male');
    expect(aiden).not.toHaveProperty('voice');
    expect(normalizeUi({ assistant: { voice: 'qwen3-0.6b/ryan' } }).assistant.gender).toBe('male');
    expect(normalizeUi({ assistant: { voice: 'qwen3-0.6b/serena' } }).assistant.gender).toBe('female');
    expect(normalizeUi({ assistant: { apiVoice: 'nova' } }).assistant.apiVoice).toBe('nova');
    expect(normalizeUi({ assistant: { apiVoice: 'nope' } }).assistant.apiVoice).toBe('alloy');
    expect(normalizeUi({ assistant: { voice: 'qwen3-0.6b/vivian' } }).assistant.gender).toBe('female');
    expect(normalizeUi({ assistant: { voice: 'qwen3-0.6b/ono_anna' } }).assistant.gender).toBe('female');
    expect(normalizeUi({ assistant: { voice: 'Milena' } }).assistant.gender).toBeNull();
    // Уже мигрированный файл: свой gender главнее старого голоса.
    expect(normalizeUi({ assistant: { gender: 'neutral', voice: 'qwen3-0.6b/aiden' } }).assistant.gender).toBe('neutral');
  });

  it('S-del: без поля пол — female, как раньше', () => {
    expect(assistantGender(normalizeUi({}).assistant)).toBe('female');
    expect(assistantGender({ ...DEFAULT_UI.assistant, gender: 'male' })).toBe('male');
  });
});

describe('chatFold (план 2026-10-30)', () => {
  it('по умолчанию replies; файл без ключа читается с умолчанием', () => {
    expect(DEFAULT_UI.chatFold).toBe('replies');
    expect(normalizeUi({ version: 1, appearance: 'dark' }).chatFold).toBe('replies');
  });

  it('допустимые значения сохраняются, чужие — по умолчанию', () => {
    for (const mode of ['off', 'replies', 'final']) expect(normalizeUi({ chatFold: mode }).chatFold).toBe(mode);
    for (const garbage of ['fold', '', 1, null, {}, ['off']]) {
      expect(normalizeUi({ chatFold: garbage }).chatFold, JSON.stringify(garbage)).toBe('replies');
    }
  });

  it('патч меняет режим и не трогает остальное', () => {
    expect(normalizeUi(mergeUiPatch(DEFAULT_UI, { chatFold: 'final' }))).toEqual({ ...DEFAULT_UI, chatFold: 'final' });
  });
});

// Спека архива комнат и проектов, 6.3: проекты, убранные из списка пунктом «Remove from list…».
describe('hiddenProjects (спека архива, 6.3)', () => {
  it('по умолчанию пусто; файл прежней версии без ключа читается с пустым списком', () => {
    expect(DEFAULT_UI.hiddenProjects).toEqual([]);
    expect(normalizeUi({}).hiddenProjects).toEqual([]);
    expect(normalizeUi({ version: 1, appearance: 'dark' }).hiddenProjects).toEqual([]);
  });

  it('список строк сохраняется как есть, как collapsedProjects', () => {
    expect(normalizeUi({ hiddenProjects: ['/p/a', '/p/b'] }).hiddenProjects).toEqual(['/p/a', '/p/b']);
  });

  it('значения чужого типа и списки с не-строками — по умолчанию', () => {
    for (const garbage of ['/p/a', 1, null, {}, [1], ['/p/a', null], [['/p/a']]]) {
      expect(normalizeUi({ hiddenProjects: garbage }).hiddenProjects, JSON.stringify(garbage)).toEqual([]);
    }
  });
});

describe('browser.agentsAllowed (спека браузера 4.8; этап B2)', () => {
  it('по умолчанию включён; false сохраняется; не boolean — по умолчанию', () => {
    expect(DEFAULT_UI.browser.agentsAllowed).toBe(true);
    expect(normalizeUi({}).browser.agentsAllowed).toBe(true);
    expect(normalizeUi({ browser: { agentsAllowed: false } }).browser.agentsAllowed).toBe(false);
    expect(normalizeUi({ browser: { agentsAllowed: 'no' } }).browser.agentsAllowed).toBe(true);
    expect(normalizeUi({ browser: { agentsAllowed: 0 } }).browser.agentsAllowed).toBe(true);
  });

  it('поле высоты панели рядом не теряется', () => {
    expect(normalizeUi({ browser: { agentsAllowed: false, devtoolsHeight: 300 } }).browser).toEqual({ devtoolsHeight: 300, agentsAllowed: false });
  });
});

describe('agentsSection (спека Agents v2, 6.5)', () => {
  it('по умолчанию Agents; файл прежней версии без ключа нормализуется в Agents', () => {
    expect(DEFAULT_UI.agentsSection).toBe('agents');
    expect(normalizeUi({}).agentsSection).toBe('agents');
    expect(normalizeUi({ version: 1, appearance: 'dark' }).agentsSection).toBe('agents');
  });

  it('допустимые значения сохраняются, чужие — по умолчанию', () => {
    for (const section of ['agents', 'runs', 'schedules']) expect(normalizeUi({ agentsSection: section }).agentsSection).toBe(section);
    for (const garbage of ['all', '', 1, null, {}, ['runs']]) {
      expect(normalizeUi({ agentsSection: garbage }).agentsSection, JSON.stringify(garbage)).toBe('agents');
    }
  });

  it('патч меняет раздел и не трогает остальное', () => {
    expect(normalizeUi(mergeUiPatch(DEFAULT_UI, { agentsSection: 'schedules' }))).toEqual({ ...DEFAULT_UI, agentsSection: 'schedules' });
  });
});

describe('mergeUiPatch', () => {
  it('вложенный объект сливается по одному уровню: соседние подполя остаются', () => {
    const current = { ...DEFAULT_UI, assistant: { ...DEFAULT_UI.assistant, enabled: true, provider: 'claude' as const, language: 'ru' as const } };
    const merged = mergeUiPatch(current, { assistant: { model: 'sonnet' } } as Partial<Omit<typeof DEFAULT_UI, 'version'>>);
    expect(merged.assistant).toEqual({ ...current.assistant, model: 'sonnet' });
  });

  it('массив верхнего уровня заменяется целиком', () => {
    const current = { ...DEFAULT_UI, pinnedWorks: ['a', 'b'] };
    expect(mergeUiPatch(current, { pinnedWorks: ['c'] }).pinnedWorks).toEqual(['c']);
  });

  it('не-объект для вложенного ключа кладётся как есть (отсечёт normalizeUi)', () => {
    const merged = mergeUiPatch(DEFAULT_UI, { assistant: null } as unknown as Partial<Omit<typeof DEFAULT_UI, 'version'>>);
    expect(merged.assistant).toBeNull();
  });
});
