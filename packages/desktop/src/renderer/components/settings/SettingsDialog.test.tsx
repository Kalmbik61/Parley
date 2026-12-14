/**
 * Тесты куска 1.4 плана «облик Orca» (спека 4.10, четыре секции): поля
 * терминала/агентов сохраняются как раньше (`settings.set`), «Вид» зовёт
 * `app.setAppearance` напрямую без отдельного `saveUi`, «Уведомления» зовут
 * `app.saveUi` с полным объектом `notifications`, и поля темы TUI в диалоге
 * больше нет вовсе (спека 4.9).
 *
 * `ui/tabs` (Radix) переключает секцию по `mousedown`, а не по `click`
 * (`TabsPrimitive.Trigger`), поэтому смена вкладки в тестах — `fireEvent.mouseDown`.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { createFakeBridge } from '../../test-utils/fake-bridge.js';
import { S } from '../../../shared/strings.js';
import { DEFAULT_UI } from '../../../shared/ui-types.js';
import { useProvidersStore } from '../../store/providers.js';
import { useUiStore } from '../../store/ui.js';
import { playCue } from '../../island/sound/synth.js';
import { SettingsDialog } from './SettingsDialog.js';

const CONFIG = {
  silenceThresholdMs: 30_000,
  channelPush: true,
  messageRate: 20,
  resumeRate: 6,
  // Как у хоста по умолчанию: сон выключен.
  sleepAfterMinutes: 0,
  autoLaunch: true,
  agentSkills: true,
  // Как у хоста по умолчанию (с 2026-10-06).
  skillNavigator: true,
  codexWriteApprovals: 'auto',
  // Как у хоста по умолчанию.
  leanAgents: true,
  fontFamily: 'Menlo',
  fontSize: 13,
  worktreeRoot: '~/.harnas/worktrees',
};

// Тест 10 куска 9.1 проверяет вызов тоста, а не его разметку.
vi.mock('sonner', () => ({ toast: vi.fn() }));
// Пример палитры (#9 S5): синтез B07 подменён, проверяется, что и чем он играет.
vi.mock('../../island/sound/synth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../island/sound/synth.js')>()),
  playCue: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.mocked(toast).mockClear();
  vi.mocked(playCue).mockClear();
});

/**
 * Стор `store/ui.ts` — общий на файл (кусок 2.3): «Вид»/«Уведомления» читают
 * его зеркало вместо своего `loadUi()`, поэтому `init(bridge)` — тут же, а не
 * в компоненте, и на своём зеркале сбрасывается перед каждым тестом, чтобы
 * прошлый тест не оставил, например, `appearance: 'dark'`.
 */
function openSettings(bridge: ReturnType<typeof createFakeBridge>, locked: Record<string, string> = {}, config = CONFIG): void {
  bridge.setHandler('settings.get', () => ({ config, locked }));
  useUiStore.setState({ ui: DEFAULT_UI, uiLoaded: false });
  useUiStore.getState().init(bridge);
  render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);
}

function switchTo(section: string): void {
  fireEvent.mouseDown(screen.getByRole('tab', { name: section }));
}

describe('SettingsDialog — тест 1 куска 1.4: секции спеки 4.10', () => {
  it('сохраняет язык интерфейса отдельным патчем и сообщает о перезапуске', async () => {
    const bridge = createFakeBridge();
    const saveUi = vi.spyOn(bridge.app, 'saveUi');
    openSettings(bridge);

    const select = await screen.findByRole('combobox', { name: 'Interface language' });
    expect((select as HTMLSelectElement).value).toBe('en');
    expect(within(select).getAllByRole('option')).toHaveLength(2);
    expect(within(select).getByRole('option', { name: 'English' })).toBeTruthy();
    expect(within(select).getByRole('option', { name: 'Русский' })).toBeTruthy();
    fireEvent.change(select, { target: { value: 'ru' } });

    await waitFor(() => expect((select as HTMLSelectElement).value).toBe('ru'));
    expect(saveUi).toHaveBeenCalledWith({ locale: 'ru' });
    expect(screen.getByText('Restart Parley to apply language changes.')).toBeTruthy();
  });

  it('поля темы TUI нет ни на одной секции', async () => {
    const bridge = createFakeBridge();
    openSettings(bridge);

    // «Вид» — активная секция по умолчанию.
    await screen.findByRole('radio', { name: 'System' });
    expect(screen.queryByText('Theme')).toBeNull();

    switchTo('Terminal');
    await screen.findByDisplayValue('Menlo');
    expect(screen.queryByText('Theme')).toBeNull();
    expect(screen.queryByDisplayValue('mocha')).toBeNull();

    switchTo('Agents');
    await screen.findByText('Worktree root');
    expect(screen.queryByText('Theme')).toBeNull();
    expect(screen.queryByDisplayValue('mocha')).toBeNull();

    switchTo('Notifications');
    await screen.findByLabelText("Sound when you're needed");
    expect(screen.queryByText('Theme')).toBeNull();
    expect(screen.queryByDisplayValue('mocha')).toBeNull();
  });

  it('«Тёмная» зовёт app.setAppearance(\'dark\'), отдельного saveUi для вида нет', async () => {
    const bridge = createFakeBridge();
    const setAppearanceSpy = vi.spyOn(bridge.app, 'setAppearance');
    const saveUiSpy = vi.spyOn(bridge.app, 'saveUi');
    openSettings(bridge);

    fireEvent.click(await screen.findByText('Dark'));

    await waitFor(() => expect(setAppearanceSpy).toHaveBeenCalledWith('dark'));
    expect(saveUiSpy).not.toHaveBeenCalled();
  });

  it('«Finished turns»: по умолчанию «Fold work»; выбор зовёт app.saveUi({ chatFold })', async () => {
    const bridge = createFakeBridge();
    const saveUiSpy = vi.spyOn(bridge.app, 'saveUi');
    openSettings(bridge);

    const fold = await screen.findByRole('radio', { name: 'Fold work' });
    expect(fold.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('radio', { name: 'Final answer only' }));

    await waitFor(() => expect(saveUiSpy).toHaveBeenCalledWith({ chatFold: 'final' }));
    expect(screen.getByRole('radio', { name: 'Final answer only' }).getAttribute('aria-checked')).toBe('true');
  });

  it('переключатель «звук» зовёт app.saveUi({ notifications: { …, sound: false } })', async () => {
    const bridge = createFakeBridge();
    const saveUiSpy = vi.spyOn(bridge.app, 'saveUi');
    openSettings(bridge);

    switchTo('Notifications');
    const soundToggle = await screen.findByLabelText("Sound when you're needed");
    fireEvent.click(soundToggle);

    await waitFor(() =>
      expect(saveUiSpy).toHaveBeenCalledWith({
        notifications: { ...DEFAULT_UI.notifications, sound: false },
      }),
    );
  });

  // Спека застрявших 7.5: два звука с подписями «Sound when you're needed» (включён) и «Sound when an agent finishes» (выключен).
  it('два переключателя звука: «нужно действие» включён, «agent finishes» выключен и сохраняется отдельно', async () => {
    const bridge = createFakeBridge();
    const saveUiSpy = vi.spyOn(bridge.app, 'saveUi');
    openSettings(bridge);

    switchTo('Notifications');
    const needed = await screen.findByLabelText("Sound when you're needed");
    const finished = await screen.findByLabelText('Sound when an agent finishes');
    expect(needed.getAttribute('aria-checked')).toBe('true');
    expect(finished.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByLabelText('Sound')).toBeNull();

    fireEvent.click(finished);
    await waitFor(() =>
      expect(saveUiSpy).toHaveBeenCalledWith({
        notifications: { ...DEFAULT_UI.notifications, finishedSound: true },
      }),
    );
  });

  it('переключатель почты называет и упоминания — «Mail and mentions to you» (Parley 0.3.0): уведомление о @human идёт под ним', async () => {
    const bridge = createFakeBridge();
    const saveUiSpy = vi.spyOn(bridge.app, 'saveUi');
    openSettings(bridge);

    switchTo('Notifications');
    expect(await screen.findByLabelText('Mail and mentions to you')).toBeTruthy();
    expect(screen.queryByLabelText('mail to you')).toBeNull();
    fireEvent.click(screen.getByLabelText('Mail and mentions to you'));

    await waitFor(() =>
      expect(saveUiSpy).toHaveBeenCalledWith({
        notifications: { ...DEFAULT_UI.notifications, mail: false },
      }),
    );
  });

  it('тест 5 куска 4.3: в секции «Notifications» всегда видна подсказка про системные настройки', async () => {
    openSettings(createFakeBridge());
    switchTo('Notifications');
    expect(await screen.findByText('Not getting notifications? System Settings → Notifications → Parley')).toBeTruthy();
  });

  it('«Размер шрифта» зовёт settings.set', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({ config: CONFIG, locked: {} }));
    bridge.setHandler('settings.set', ({ value }) => ({ config: { ...CONFIG, fontSize: Number(value) } }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

    switchTo('Terminal');
    const fontSize = await screen.findByDisplayValue('13');
    fireEvent.change(fontSize, { target: { value: '16' } });
    fireEvent.blur(fontSize);

    await waitFor(() =>
      expect(bridge.calls).toContainEqual({ method: 'settings.set', params: { key: 'fontSize', value: '16' } }),
    );
  });
});

describe('SettingsDialog — скилл агентов (кусок 10 плана комнат)', () => {
  it('на вкладке Agents есть переключатель «Install agent skills into projects», включённый по умолчанию', async () => {
    const bridge = createFakeBridge();
    openSettings(bridge);

    switchTo('Agents');
    const toggle = await screen.findByRole('switch', { name: 'Install agent skills into projects' });

    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it('клик выключает: settings.set agentSkills с текстом false, включение — true', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({ config: CONFIG, locked: {} }));
    bridge.setHandler('settings.set', ({ key, value }) => ({ config: { ...CONFIG, [key]: value === 'true' } }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

    switchTo('Agents');
    fireEvent.click(await screen.findByRole('switch', { name: 'Install agent skills into projects' }));
    await waitFor(() =>
      expect(bridge.calls).toContainEqual({ method: 'settings.set', params: { key: 'agentSkills', value: 'false' } }),
    );

    // Ответ хоста применён: переключатель выключен, и следующий клик включает обратно.
    const toggle = await screen.findByRole('switch', { name: 'Install agent skills into projects' });
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(bridge.calls).toContainEqual({ method: 'settings.set', params: { key: 'agentSkills', value: 'true' } }),
    );
  });

  it('ошибка хоста при сохранении — под переключателем, а не в консоли одной', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({ config: CONFIG, locked: {} }));
    bridge.setHandler('settings.set', () => {
      throw { code: 'bad_request', message: 'agentSkills: ожидается 0 или 1' };
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

    switchTo('Agents');
    fireEvent.click(await screen.findByRole('switch', { name: 'Install agent skills into projects' }));

    await waitFor(() => expect(screen.getByText("Couldn't save settings: invalid request.")).toBeTruthy());
    warn.mockRestore();
  });

  it('задан переменной окружения: неактивен и подписан именем переменной', async () => {
    const bridge = createFakeBridge();
    openSettings(bridge, { agentSkills: 'PARLEY_AGENT_SKILLS' });

    switchTo('Agents');
    await screen.findByText(/set by PARLEY_AGENT_SKILLS/);
    const toggle = screen.getByRole('switch', { name: /Install agent skills into projects/ });

    expect((toggle as HTMLButtonElement).disabled).toBe(true);
  });

  it('хост прежней версии не знает ключа agentSkills — переключателя нет', async () => {
    const bridge = createFakeBridge();
    // Так выглядит ответ хоста, оставшегося от прежней версии: ключа agentSkills в конфиге нет.
    const oldHost: Partial<typeof CONFIG> = { ...CONFIG };
    delete oldHost.agentSkills;
    bridge.setHandler('settings.get', () => ({ config: oldHost as typeof CONFIG, locked: {} }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

    switchTo('Agents');
    await screen.findByText('Worktree root');

    expect(screen.queryByText('Install agent skills into projects')).toBeNull();
  });
});

describe('SettingsDialog — тест 2: поле, заданное окружением', () => {
  it('неактивно и подписано именем переменной; незаблокированное поле рядом активно', async () => {
    const bridge = createFakeBridge();
    openSettings(bridge, { fontFamily: 'PARLEY_FONT_FAMILY' });

    switchTo('Terminal');
    await screen.findByText(/set by PARLEY_FONT_FAMILY/);
    const fontFamily = screen.getByDisplayValue('Menlo') as HTMLInputElement;
    expect(fontFamily.disabled).toBe(true);

    const fontSize = screen.getByDisplayValue('13') as HTMLInputElement;
    expect(fontSize.disabled).toBe(false);
  });
});

describe('SettingsDialog — тест 3: ошибка хоста при сохранении', () => {
  // Кусок E.1: рендерер больше не показывает error.message хоста напрямую —
  // код ошибки идёт через decodeIpcError (подставной мост шлёт { code,
  // message } без Electron-обёртки, см. shared/ipc-error.ts) в errorText(code, action).
  it('видна под полем как errorText(code), успешное сохранение убирает прежнюю ошибку и обновляет конфиг', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({ config: CONFIG, locked: {} }));
    let attempt = 0;
    bridge.setHandler('settings.set', ({ value }) => {
      attempt += 1;
      if (attempt === 1) throw { code: 'bad_request', message: 'messageRate: ожидается целое больше нуля' };
      return { config: { ...CONFIG, messageRate: Number(value) } };
    });

    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);
    switchTo('Agents');

    const messageRate = await screen.findByDisplayValue('20');
    fireEvent.change(messageRate, { target: { value: '0' } });
    fireEvent.blur(messageRate);
    await waitFor(() => expect(screen.getByText("Couldn't save settings: invalid request.")).toBeTruthy());

    fireEvent.change(messageRate, { target: { value: '7' } });
    fireEvent.blur(messageRate);
    await waitFor(() => expect(screen.queryByText("Couldn't save settings: invalid request.")).toBeNull());
  });
});

// V6 плана релиза 0.1.0: переключатель проверки новой версии; с 0.38 — в разделе About.
describe('SettingsDialog — переключатель «Check for updates» (V6 плана релиза 0.1.0)', () => {
  it('в секции About, включён по умолчанию, с пояснением о GitHub; на других секциях его нет', async () => {
    const bridge = createFakeBridge();
    openSettings(bridge);

    switchTo('About');
    const toggle = await screen.findByRole('switch', { name: 'Check for updates automatically' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/Looks for a newer Parley release on GitHub/)).toBeTruthy();

    switchTo('Appearance');
    expect(screen.queryByRole('switch', { name: 'Check for updates automatically' })).toBeNull();
    switchTo('Agents');
    await screen.findByText('Worktree root');
    expect(screen.queryByRole('switch', { name: 'Check for updates automatically' })).toBeNull();
  });

  it('клик выключает: app.saveUi({ checkForUpdates: false }) и зеркало ui; повторный — включает', async () => {
    const bridge = createFakeBridge();
    const saveUiSpy = vi.spyOn(bridge.app, 'saveUi');
    openSettings(bridge);

    switchTo('About');
    fireEvent.click(await screen.findByRole('switch', { name: 'Check for updates automatically' }));

    await waitFor(() => expect(saveUiSpy).toHaveBeenCalledWith({ checkForUpdates: false }));
    const toggle = screen.getByRole('switch', { name: 'Check for updates automatically' });
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
    expect(useUiStore.getState().ui.checkForUpdates).toBe(false);

    fireEvent.click(toggle);
    await waitFor(() => expect(saveUiSpy).toHaveBeenLastCalledWith({ checkForUpdates: true }));
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
  });

  it('сохранённое выключение читается при открытии диалога', async () => {
    const bridge = createFakeBridge();
    await bridge.app.saveUi({ checkForUpdates: false });
    openSettings(bridge);

    switchTo('About');
    const toggle = await screen.findByRole('switch', { name: 'Check for updates automatically' });

    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });

  it('переключатель не задевает остальное: уведомления и закрытая версия остаются как были', async () => {
    const bridge = createFakeBridge();
    await bridge.app.saveUi({ dismissedUpdate: '0.2.0', notifications: { ...DEFAULT_UI.notifications, sound: false } });
    openSettings(bridge);

    switchTo('About');
    fireEvent.click(await screen.findByRole('switch', { name: 'Check for updates automatically' }));

    await waitFor(() => expect(useUiStore.getState().ui.checkForUpdates).toBe(false));
    expect(useUiStore.getState().ui.dismissedUpdate).toBe('0.2.0');
    expect(useUiStore.getState().ui.notifications.sound).toBe(false);
  });

  it('пока ui.json не загружен, переключателя нет: он не соврал бы «включено» по умолчанию', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({ config: CONFIG, locked: {} }));
    // Загрузка ui.json не завершается: зеркало остаётся слепком по умолчанию (`uiLoaded: false`).
    vi.spyOn(bridge.app, 'loadUi').mockReturnValue(new Promise(() => {}));
    useUiStore.setState({ ui: DEFAULT_UI, uiLoaded: false });
    useUiStore.getState().init(bridge);
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

    switchTo('About');
    await screen.findByRole('button', { name: 'Check now' });

    expect(screen.queryByRole('switch', { name: 'Check for updates automatically' })).toBeNull();
  });
});

// Остров одобрений (спека 2026-10-12): переключатель стоит в «Notifications», под звуком.
describe('SettingsDialog — переключатель «Island»', () => {
  const ISLAND_SWITCH = 'Island with requests at the top of the screen';

  it('включён по умолчанию; клик пишет ui.island.enabled — патчем из одного ключа; повторный — включает', async () => {
    const bridge = createFakeBridge();
    const saveUiSpy = vi.spyOn(bridge.app, 'saveUi');
    openSettings(bridge);

    switchTo('Notifications');
    const toggle = await screen.findByRole('switch', { name: ISLAND_SWITCH });
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(toggle);
    await waitFor(() => expect(saveUiSpy).toHaveBeenCalledWith({ island: { enabled: false } }));
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
    expect(useUiStore.getState().ui.island.enabled).toBe(false);

    fireEvent.click(toggle);
    await waitFor(() => expect(saveUiSpy).toHaveBeenLastCalledWith({ island: { enabled: true } }));
  });

  it('в патче нет displayId и anchor: их main пишет сам, а копия рендерера устарела', async () => {
    const bridge = createFakeBridge();
    await bridge.app.saveUi({ island: { enabled: true, displayId: 7, anchor: 'right' } });
    const saveUiSpy = vi.spyOn(bridge.app, 'saveUi');
    openSettings(bridge);

    switchTo('Notifications');
    fireEvent.click(await screen.findByRole('switch', { name: ISLAND_SWITCH }));

    await waitFor(() => expect(saveUiSpy).toHaveBeenCalledTimes(1));
    expect(saveUiSpy.mock.calls[0]?.[0]).toStrictEqual({ island: { enabled: false } });
  });

  it('records the island-only shortcut, suspends only its registration, and stores a field-only nested patch', async () => {
    const bridge = createFakeBridge();
    const saveUiSpy = vi.spyOn(bridge.app, 'saveUi');
    openSettings(bridge);
    switchTo('Notifications');
    const field = await screen.findByRole('button', { name: 'Open pending items' });
    fireEvent.click(field);
    expect(bridge.islandShortcutSuspended).toEqual([true]);
    fireEvent.keyDown(field, { key: 'k', code: 'KeyK', ctrlKey: true, altKey: true });
    await waitFor(() => expect(saveUiSpy).toHaveBeenCalledWith({ island: { pendingHotkey: 'Control+Alt+K' } }));
    expect(bridge.islandShortcutSuspended).toEqual([true, false]);
  });

  it('when the shortcut is off, offers one correctly labeled way to turn it on', async () => {
    const bridge = createFakeBridge();
    await bridge.app.saveUi({ island: { pendingHotkey: null } });
    const saveUiSpy = vi.spyOn(bridge.app, 'saveUi');
    openSettings(bridge);
    switchTo('Notifications');
    fireEvent.click(await screen.findByRole('button', { name: 'Turn shortcut on' }));
    await waitFor(() => expect(saveUiSpy).toHaveBeenCalledWith({ island: { pendingHotkey: 'Control+Alt+I' } }));
    expect(screen.getAllByRole('button', { name: 'Turn shortcut off' })).toHaveLength(1);
  });
});

// Звук и движение острова (#9 §5, T3): блок «Island» во вкладке Notifications.
describe('SettingsDialog — блок «Island»: палитра, громкость, звуки интерфейса, движение', () => {
  /** Контекст главного окна для примера палитры: jsdom своего `AudioContext` не даёт. */
  class FakeAudioContext {
    static created = 0;
    state = 'running';
    currentTime = 0;
    destination = { kind: 'destination' };
    readonly gains: { gain: { value: number }; connect: ReturnType<typeof vi.fn> }[] = [];
    constructor() {
      FakeAudioContext.created += 1;
    }
    createGain() {
      const node = { gain: { value: 1 }, connect: vi.fn() };
      this.gains.push(node);
      return node;
    }
    resume() {
      return Promise.resolve();
    }
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('умолчания: «Soft», 60 %, звуки интерфейса и уменьшенное движение выключены', async () => {
    const bridge = createFakeBridge();
    openSettings(bridge);
    switchTo('Notifications');

    expect((await screen.findByRole('radio', { name: 'Soft' })).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('radio', { name: 'Crystal' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('radio', { name: 'Warm' }).getAttribute('aria-checked')).toBe('false');
    expect((screen.getByRole('slider', { name: 'Island volume' }) as HTMLInputElement).value).toBe('60');
    expect(screen.getByRole('switch', { name: 'Interface sounds' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('switch', { name: 'Reduce motion' }).getAttribute('aria-checked')).toBe('false');
  });

  it('S5: выбор палитры сохраняется и сразу играет пример этой палитрой на громкости v²', async () => {
    vi.stubGlobal('AudioContext', FakeAudioContext);
    const bridge = createFakeBridge();
    const saveUiSpy = vi.spyOn(bridge.app, 'saveUi');
    openSettings(bridge);
    switchTo('Notifications');

    fireEvent.click(await screen.findByRole('radio', { name: 'Crystal' }));

    await waitFor(() =>
      expect(saveUiSpy).toHaveBeenCalledWith({ island: { sound: { palette: 'crystal', volume: 0.6, ui: false } } }),
    );
    expect(useUiStore.getState().ui.island.sound.palette).toBe('crystal');
    expect(screen.getByRole('radio', { name: 'Crystal' }).getAttribute('aria-checked')).toBe('true');
    expect(playCue).toHaveBeenCalledTimes(1);
    const [context, destination, kind, palette] = vi.mocked(playCue).mock.calls[0] ?? [];
    expect(context).toBeInstanceOf(FakeAudioContext);
    expect(kind).toBe('done');
    expect(palette).toBe('crystal');
    // Пример идёт через усиление громкости острова, а оно — в выход контекста.
    const output = (context as unknown as FakeAudioContext).gains.find((node) => node === destination);
    expect(output?.gain.value).toBeCloseTo(0.36);
    expect(output?.connect).toHaveBeenCalledWith((context as unknown as FakeAudioContext).destination);

    // Второй пример — в тот же контекст окна: он один на окно, как у `chime.ts`.
    const created = FakeAudioContext.created;
    fireEvent.click(screen.getByRole('radio', { name: 'Warm' }));
    await waitFor(() => expect(playCue).toHaveBeenCalledTimes(2));
    expect(vi.mocked(playCue).mock.calls[1]?.[0]).toBe(context);
    expect(vi.mocked(playCue).mock.calls[1]?.[3]).toBe('warm');
    expect(FakeAudioContext.created).toBe(created);
  });

  it('при громкости 0 палитра сохраняется, а пример не играет', async () => {
    vi.stubGlobal('AudioContext', FakeAudioContext);
    const bridge = createFakeBridge();
    await bridge.app.saveUi({ island: { ...DEFAULT_UI.island, sound: { ...DEFAULT_UI.island.sound, volume: 0 } } });
    const saveUiSpy = vi.spyOn(bridge.app, 'saveUi');
    openSettings(bridge);
    switchTo('Notifications');

    fireEvent.click(await screen.findByRole('radio', { name: 'Warm' }));

    await waitFor(() => expect(saveUiSpy).toHaveBeenCalledWith({ island: { sound: { palette: 'warm', volume: 0, ui: false } } }));
    expect(playCue).not.toHaveBeenCalled();
  });

  it('ползунок громкости пишет island.sound.volume (0–1), соседние поля звука — в том же патче', async () => {
    const bridge = createFakeBridge();
    const saveUiSpy = vi.spyOn(bridge.app, 'saveUi');
    openSettings(bridge);
    switchTo('Notifications');

    fireEvent.change(await screen.findByRole('slider', { name: 'Island volume' }), { target: { value: '25' } });

    await waitFor(() =>
      expect(saveUiSpy).toHaveBeenCalledWith({ island: { sound: { palette: 'soft', volume: 0.25, ui: false } } }),
    );
    expect(useUiStore.getState().ui.island.sound.volume).toBe(0.25);
  });

  it('«Interface sounds» пишет island.sound.ui, «Reduce motion» — island.motion; в патчах нет места острова', async () => {
    const bridge = createFakeBridge();
    const saveUiSpy = vi.spyOn(bridge.app, 'saveUi');
    openSettings(bridge);
    switchTo('Notifications');

    fireEvent.click(await screen.findByRole('switch', { name: 'Interface sounds' }));
    await waitFor(() =>
      expect(saveUiSpy).toHaveBeenCalledWith({ island: { sound: { palette: 'soft', volume: 0.6, ui: true } } }),
    );

    fireEvent.click(screen.getByRole('switch', { name: 'Reduce motion' }));
    await waitFor(() => expect(saveUiSpy).toHaveBeenLastCalledWith({ island: { motion: 'reduce' } }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Reduce motion' }).getAttribute('aria-checked')).toBe('true'));

    fireEvent.click(screen.getByRole('switch', { name: 'Reduce motion' }));
    await waitFor(() => expect(saveUiSpy).toHaveBeenLastCalledWith({ island: { motion: 'system' } }));
    expect(playCue).not.toHaveBeenCalled();
  });
});

describe('SettingsDialog — тест 10 куска 9.1: секция Browser', () => {
  it('«Clear browser data» зовёт browser.clearData', async () => {
    const bridge = createFakeBridge();
    openSettings(bridge);

    switchTo('Browser');
    fireEvent.click(await screen.findByRole('button', { name: 'Clear browser data' }));

    await waitFor(() => expect(bridge.browserCalls).toEqual([{ method: 'clearData', args: [] }]));
    expect(toast).not.toHaveBeenCalled();
  });

  it('отказ — тост «Couldn\'t clear browser data: failed.»', async () => {
    const bridge = createFakeBridge();
    vi.spyOn(bridge.browser, 'clearData').mockRejectedValue({ code: 'failed', message: 'disk full' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    openSettings(bridge);

    switchTo('Browser');
    fireEvent.click(await screen.findByRole('button', { name: 'Clear browser data' }));

    await waitFor(() => expect(toast).toHaveBeenCalledWith("Couldn't clear browser data: failed."));
    warn.mockRestore();
  });
});

describe('SettingsDialog — skill navigator', () => {
  it('defaults on, saves both ways, and stays independent of agentSkills', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({ config: { ...CONFIG, agentSkills: false }, locked: {} }));
    bridge.setHandler('settings.set', ({ key, value }) => ({ config: { ...CONFIG, agentSkills: false, [key]: value === 'true' } }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);
    switchTo('Agents');
    const toggle = await screen.findByRole('switch', { name: 'Skill navigator' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('Applies to new and resumed sessions.')).toBeTruthy();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
    expect(bridge.calls).toContainEqual({ method: 'settings.set', params: { key: 'skillNavigator', value: 'false' } });
    expect(screen.getByRole('switch', { name: 'Install agent skills into projects' }).getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
    expect(bridge.calls).toContainEqual({ method: 'settings.set', params: { key: 'skillNavigator', value: 'true' } });
  });

  it.each(['PARLEY_SKILL_NAVIGATOR', 'HARNAS_SKILL_NAVIGATOR'])('shows the actual env lock %s', async variable => {
    const bridge = createFakeBridge();
    openSettings(bridge, { skillNavigator: variable });
    switchTo('Agents');
    await screen.findByText(new RegExp(`set by ${variable}`));
    expect((screen.getByRole('switch', { name: 'Skill navigator' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('hides the field for an older host while keeping other agent settings', async () => {
    const bridge = createFakeBridge();
    const oldHost: Partial<typeof CONFIG> = { ...CONFIG };
    delete oldHost.skillNavigator;
    bridge.setHandler('settings.get', () => ({ config: oldHost as typeof CONFIG, locked: {} }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);
    switchTo('Agents');
    await screen.findByText('Worktree root');
    expect(screen.queryByRole('switch', { name: 'Skill navigator' })).toBeNull();
    expect(screen.getByRole('switch', { name: 'Install agent skills into projects' })).toBeTruthy();
  });

  it.each(['bad_request', 'secret-code-token'])('shows a safe field error without applying failed save %s', async code => {
    const bridge = createFakeBridge();
    openSettings(bridge);
    bridge.setHandler('settings.set', () => { throw { code, message: 'secret-config-token' }; });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      switchTo('Agents');
      const toggle = await screen.findByRole('switch', { name: 'Skill navigator' });
      fireEvent.click(toggle);
      await screen.findByText(code === 'bad_request' ? "Couldn't save settings: invalid request." : "Couldn't save settings: failed.");
      // Неудачное сохранение не меняет переключатель: он остался в значении по умолчанию — включён.
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      expect(screen.queryByText(/secret-config-token/)).toBeNull();
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-config-token');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-code-token');
      expect(warn).toHaveBeenCalledWith('[parley] settings.set', 'skillNavigator', 'failed');
    } finally { warn.mockRestore(); }
  });
});

describe('SettingsDialog — пороги бюджета работы (P37)', () => {
  const LIMITS = {
    workConcurrent: 10, roomConcurrent: 6, workNewSessions: 30, roomNewSessions: 12, spawnDepth: 3,
    workLaunches: 40, roomLaunches: 20, workMessages: 200, roomMessages: 100, fanout: 400,
    swarmSessions: 16, swarmConcurrent: 8, workSwarmSessions: 64, workSwarms: 6, swarmMinutes: 90,
  };
  const WITH_LIMITS = { ...CONFIG, ...LIMITS };

  it('подраздел показывает все пороги с границами, а подсказка называет, что это не токены и не деньги', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({ config: WITH_LIMITS, locked: {} }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

    switchTo('Agents');
    const section = await screen.findByRole('region', { name: 'Work limits' });
    expect(section.querySelectorAll('input')).toHaveLength(14);
    expect(section.textContent).toContain('Swarm lifetime, minutes (0 = no limit) (0…1440)');
    expect(section.textContent).toContain('Running sessions, workspace (1…64)');
    expect(section.textContent).toContain('Agent-created sessions per day, room (0…1000)');
    expect(section.textContent).toContain('not tokens or money');
    expect(section.textContent).toContain('Subagents a CLI starts inside its own session are not counted');
    expect(screen.queryByLabelText(/Spawn depth/)).toBeNull();
  });

  it('человек меняет порог явно: blur зовёт settings.set с ключом и текстом', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({ config: WITH_LIMITS, locked: {} }));
    bridge.setHandler('settings.set', ({ key, value }) => ({ config: { ...WITH_LIMITS, [key]: Number(value) } }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

    switchTo('Agents');
    const input = await screen.findByLabelText(/Running sessions, room/);
    fireEvent.change(input, { target: { value: '4' } });
    fireEvent.blur(input);
    await waitFor(() =>
      expect(bridge.calls).toContainEqual({ method: 'settings.set', params: { key: 'roomConcurrent', value: '4' } }),
    );
  });

  it('отказ хоста по порогу — безопасный текст под полем; порог из окружения заперт', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({ config: WITH_LIMITS, locked: { fanout: 'PARLEY_FANOUT' } }));
    bridge.setHandler('settings.set', () => {
      throw { code: 'bad_request', message: 'fanout: expected an integer from 1 to 100000 /private/path' };
    });
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

    switchTo('Agents');
    expect((await screen.findByLabelText(/Message deliveries per hour/) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(/set by PARLEY_FANOUT/)).toBeTruthy();

    const input = screen.getByLabelText(/Agent messages per hour, workspace/);
    fireEvent.change(input, { target: { value: '0' } });
    fireEvent.blur(input);
    await waitFor(() => expect(screen.getByText(/Couldn't save settings/)).toBeTruthy());
    expect(document.body.textContent).not.toContain('/private/path');
  });

  it('хост прежней версии порогов не отдаёт: подраздела нет', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({ config: CONFIG, locked: {} }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

    switchTo('Agents');
    await screen.findByText('Worktree root');
    expect(screen.queryByRole('region', { name: 'Work limits' })).toBeNull();
  });
});

describe('SettingsDialog — вкладка Voice', () => {
  it('openSettingsDialog("voice") — диалог открывается на вкладке Voice', async () => {
    const bridge = createFakeBridge();
    useUiStore.getState().openSettingsDialog('voice');
    openSettings(bridge);
    expect(await screen.findByRole('switch', { name: S.voice.settings.enable })).toBeTruthy();
  });
});

describe('SettingsDialog — Codex approvals', () => {
  const OPTIONS = S.settings.codexWriteApprovalsOptions;

  const openAgents = async (
    bridge: ReturnType<typeof createFakeBridge>,
    config: Record<string, unknown> = CONFIG,
    locked: Record<string, string> = {},
  ): Promise<void> => {
    bridge.setHandler('settings.get', () => ({ config: config as typeof CONFIG, locked }));
    bridge.setHandler('settings.set', ({ key, value }) => ({ config: { ...config, [key]: value } as typeof CONFIG }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);
    switchTo('Agents');
    await screen.findByText('Worktree root');
  };

  it('shows the three modes, marks the current one and saves the pick', async () => {
    const bridge = createFakeBridge();
    await openAgents(bridge);
    const group = await screen.findByRole('radiogroup', { name: S.settings.codexWriteApprovals });
    expect(within(group).getAllByRole('radio').map((option) => option.textContent)).toEqual([
      "Auto-review (Codex's reviewer decides; nothing to answer)",
      "Ask in Parley (cards on the island and in Telegram; Codex asks once to trust Parley's hooks)",
      'Ask in the terminal',
    ]);
    expect(within(group).getByRole('radio', { name: OPTIONS.auto }).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByText(S.settings.codexWriteApprovalsHookHint)).toBeNull();

    const parley = within(group).getByRole('radio', { name: OPTIONS.parley });
    fireEvent.click(parley);
    await waitFor(() => expect(parley.getAttribute('aria-checked')).toBe('true'));
    expect(bridge.calls).toContainEqual({ method: 'settings.set', params: { key: 'codexWriteApprovals', value: 'parley' } });
    // Подсказка про /hooks — только у «Ask in Parley».
    expect(screen.getByText(S.settings.codexWriteApprovalsHookHint)).toBeTruthy();

    fireEvent.click(within(group).getByRole('radio', { name: OPTIONS.terminal }));
    await waitFor(() => expect(parley.getAttribute('aria-checked')).toBe('false'));
    expect(bridge.calls).toContainEqual({ method: 'settings.set', params: { key: 'codexWriteApprovals', value: 'terminal' } });
    expect(screen.queryByText(S.settings.codexWriteApprovalsHookHint)).toBeNull();
  });

  it('a repeated click on the chosen mode saves nothing', async () => {
    const bridge = createFakeBridge();
    await openAgents(bridge);
    const group = await screen.findByRole('radiogroup', { name: S.settings.codexWriteApprovals });
    fireEvent.click(within(group).getByRole('radio', { name: OPTIONS.auto }));
    expect(bridge.calls.filter((call) => call.method === 'settings.set')).toEqual([]);
  });

  it('shows the env lock and disables the modes', async () => {
    const bridge = createFakeBridge();
    await openAgents(bridge, CONFIG, { codexWriteApprovals: 'PARLEY_CODEX_WRITE_APPROVALS' });
    await screen.findByText(/set by PARLEY_CODEX_WRITE_APPROVALS/);
    const group = screen.getByRole('radiogroup', { name: S.settings.codexWriteApprovals });
    for (const option of within(group).getAllByRole('radio')) expect((option as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows a save error under the group', async () => {
    const bridge = createFakeBridge();
    await openAgents(bridge);
    bridge.setHandler('settings.set', () => {
      throw new Error('boom');
    });
    const group = await screen.findByRole('radiogroup', { name: S.settings.codexWriteApprovals });
    fireEvent.click(within(group).getByRole('radio', { name: OPTIONS.terminal }));
    await screen.findByText(/Couldn't save settings/);
  });

  it('hides the group for an older host', async () => {
    const bridge = createFakeBridge();
    const oldHost: Record<string, unknown> = { ...CONFIG };
    delete oldHost.codexWriteApprovals;
    await openAgents(bridge, oldHost);
    expect(screen.queryByRole('radiogroup', { name: S.settings.codexWriteApprovals })).toBeNull();
  });
});

describe('SettingsDialog — Projects', () => {
  it('has a Projects tab after Agents that lists the trusted folders', async () => {
    const bridge = createFakeBridge();
    bridge.setTrustFolders([{ folder: '/Users/me/Desktop/alpha', grantedAt: '2026-10-21T10:00:00.000Z', by: 'window' }]);
    openSettings(bridge);

    const tabs = screen.getAllByRole('tab').map((tab) => tab.textContent);
    expect(tabs.indexOf('Projects')).toBe(tabs.indexOf('Agents') + 1);

    switchTo('Projects');
    expect(await screen.findByText('/Users/me/Desktop/alpha')).toBeTruthy();
  });
});

describe('SettingsDialog — Lean agent sessions', () => {
  it('defaults on, saves both ways and shows the hint', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({ config: CONFIG, locked: {} }));
    bridge.setHandler('settings.set', ({ key, value }) => ({ config: { ...CONFIG, [key]: value === 'true' } }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);
    switchTo('Agents');
    const toggle = await screen.findByRole('switch', { name: 'Lean agent sessions' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(S.settings.leanAgentsHint)).toBeTruthy();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
    expect(bridge.calls).toContainEqual({ method: 'settings.set', params: { key: 'leanAgents', value: 'false' } });
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
    expect(bridge.calls).toContainEqual({ method: 'settings.set', params: { key: 'leanAgents', value: 'true' } });
  });

  it('shows the env lock and disables the switch', async () => {
    const bridge = createFakeBridge();
    openSettings(bridge, { leanAgents: 'PARLEY_LEAN_AGENTS' });
    switchTo('Agents');
    await screen.findByText(/set by PARLEY_LEAN_AGENTS/);
    expect((screen.getByRole('switch', { name: 'Lean agent sessions' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('hides the field for an older host while keeping other agent settings', async () => {
    const bridge = createFakeBridge();
    const oldHost: Partial<typeof CONFIG> = { ...CONFIG };
    delete oldHost.leanAgents;
    bridge.setHandler('settings.get', () => ({ config: oldHost as typeof CONFIG, locked: {} }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);
    switchTo('Agents');
    await screen.findByText('Worktree root');
    expect(screen.queryByRole('switch', { name: 'Lean agent sessions' })).toBeNull();
    expect(screen.getByRole('switch', { name: 'Skill navigator' })).toBeTruthy();
  });
});

// Сон простаивающих агентов (план сна, задача 3): минуты простоя, 0 — сон выключен.
describe('SettingsDialog — Sleep idle agents after', () => {
  const LABEL = 'Sleep idle agents after (min, 0 = off)';

  it('поле стоит сразу после «Session wake-ups per hour» и показывает значение конфига', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({ config: { ...CONFIG, sleepAfterMinutes: 45 }, locked: {} }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

    switchTo('Agents');
    const input = (await screen.findByLabelText(LABEL)) as HTMLInputElement;
    expect(input.value).toBe('45');
    expect(input.disabled).toBe(false);

    // Соседи по порядку полей: следующее за «Session wake-ups per hour» — это оно.
    const wakeUps = screen.getByLabelText(/Session wake-ups per hour/) as HTMLInputElement;
    const fields = Array.from(screen.getByTestId('settings-pane').querySelectorAll('input'));
    expect(fields.indexOf(input)).toBe(fields.indexOf(wakeUps) + 1);
  });

  it('blur зовёт settings.set с ключом и текстом, ответ хоста применён', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({ config: CONFIG, locked: {} }));
    bridge.setHandler('settings.set', ({ key, value }) => ({ config: { ...CONFIG, [key]: Number(value) } }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

    switchTo('Agents');
    const input = await screen.findByLabelText(LABEL);
    fireEvent.change(input, { target: { value: '60' } });
    fireEvent.blur(input);

    await waitFor(() =>
      expect(bridge.calls).toContainEqual({ method: 'settings.set', params: { key: 'sleepAfterMinutes', value: '60' } }),
    );
  });

  it('задано переменной окружения: неактивно и подписано именем переменной', async () => {
    const bridge = createFakeBridge();
    openSettings(bridge, { sleepAfterMinutes: 'PARLEY_SLEEP_AFTER_MINUTES' });

    switchTo('Agents');
    await screen.findByText(/set by PARLEY_SLEEP_AFTER_MINUTES/);

    expect((screen.getByLabelText(/Sleep idle agents after/) as HTMLInputElement).disabled).toBe(true);
  });

  it('хост прежней версии ключа не знает — поля нет, соседние на месте', async () => {
    const bridge = createFakeBridge();
    const oldHost: Partial<typeof CONFIG> = { ...CONFIG };
    delete oldHost.sleepAfterMinutes;
    bridge.setHandler('settings.get', () => ({ config: oldHost as typeof CONFIG, locked: {} }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

    switchTo('Agents');
    await screen.findByText('Worktree root');
    expect(screen.queryByLabelText(/Sleep idle agents after/)).toBeNull();
    expect(screen.getByLabelText(/Session wake-ups per hour/)).toBeTruthy();
  });
});

// Потолок CLI на машине и сон под давлением (план ёмкости 2, задача 10; спека 4.4): два поля вслед за «Sleep idle agents after».
describe('SettingsDialog — потолок машины и сон под давлением', () => {
  const PRESSURE_LABEL = 'Sleep idle agents sooner when the machine is busy (min, 1–60)';
  const LIMIT_LABEL = 'Agents running at once on this machine (off, auto or 1–128)';
  const LIMIT_HINT = 'Auto is 75% of RAM in GB. At the limit, agent launches wait in a queue; your own launches may go up to 2 over it.';
  const WARNING = 'Sleep is off: idle agents keep their slots, so queued launches may wait a long time.';
  // Как у хоста по умолчанию (спека 4.4): под давлением — 5 минут, потолок выключен.
  const MACHINE = { ...CONFIG, sleepUnderPressureMinutes: 5, machineConcurrent: 'off' };

  it('оба поля показывают значения конфига и стоят сразу после «Sleep idle agents after»; подсказка — под полем потолка', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({
      config: { ...MACHINE, sleepAfterMinutes: 45, sleepUnderPressureMinutes: 10, machineConcurrent: 18 },
      locked: {},
    }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

    switchTo('Agents');
    const pressure = (await screen.findByLabelText(PRESSURE_LABEL)) as HTMLInputElement;
    const limit = screen.getByLabelText(LIMIT_LABEL) as HTMLInputElement;
    expect(pressure.value).toBe('10');
    expect(limit.value).toBe('18');
    expect(pressure.disabled).toBe(false);
    expect(limit.disabled).toBe(false);

    const sleep = screen.getByLabelText('Sleep idle agents after (min, 0 = off)') as HTMLInputElement;
    const fields = Array.from(screen.getByTestId('settings-pane').querySelectorAll('input'));
    expect(fields.indexOf(pressure)).toBe(fields.indexOf(sleep) + 1);
    expect(fields.indexOf(limit)).toBe(fields.indexOf(sleep) + 2);

    // Подсказка — отдельная строка после поля, а не часть его подписи: подпись остаётся точной.
    const hint = screen.getByText(LIMIT_HINT);
    expect(limit.closest('label')?.contains(hint)).toBe(false);
    expect(limit.closest('label')?.nextElementSibling).toBe(hint);
  });

  it('потолок «off» и «auto» показаны словами, как хранит конфиг', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({ config: MACHINE, locked: {} }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

    switchTo('Agents');
    expect(((await screen.findByLabelText(LIMIT_LABEL)) as HTMLInputElement).value).toBe('off');
    cleanup();

    bridge.setHandler('settings.get', () => ({ config: { ...MACHINE, machineConcurrent: 'auto' }, locked: {} }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);
    switchTo('Agents');
    expect(((await screen.findByLabelText(LIMIT_LABEL)) as HTMLInputElement).value).toBe('auto');
  });

  it('blur поля потолка со значением auto зовёт settings.set(machineConcurrent, auto)', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({ config: MACHINE, locked: {} }));
    bridge.setHandler('settings.set', ({ key, value }) => ({ config: { ...MACHINE, [key]: value } }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

    switchTo('Agents');
    const input = await screen.findByLabelText(LIMIT_LABEL);
    fireEvent.change(input, { target: { value: 'auto' } });
    fireEvent.blur(input);

    await waitFor(() =>
      expect(bridge.calls).toContainEqual({ method: 'settings.set', params: { key: 'machineConcurrent', value: 'auto' } }),
    );
  });

  it('blur поля сна под давлением зовёт settings.set с ключом и текстом', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({ config: MACHINE, locked: {} }));
    bridge.setHandler('settings.set', ({ key, value }) => ({ config: { ...MACHINE, [key]: Number(value) } }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

    switchTo('Agents');
    const input = await screen.findByLabelText(PRESSURE_LABEL);
    fireEvent.change(input, { target: { value: '15' } });
    fireEvent.blur(input);

    await waitFor(() =>
      expect(bridge.calls).toContainEqual({ method: 'settings.set', params: { key: 'sleepUnderPressureMinutes', value: '15' } }),
    );
  });

  it('отказ хоста по потолку — безопасный текст под полем, текст хоста в окно не попадает', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({ config: MACHINE, locked: {} }));
    bridge.setHandler('settings.set', () => {
      throw { code: 'bad_request', message: 'machineConcurrent: expected "off", "auto" or an integer /private/path' };
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);
      switchTo('Agents');
      const input = await screen.findByLabelText(LIMIT_LABEL);
      fireEvent.change(input, { target: { value: 'max' } });
      fireEvent.blur(input);

      await screen.findByText("Couldn't save settings: invalid request.");
      expect(document.body.textContent).not.toContain('/private/path');
    } finally {
      warn.mockRestore();
    }
  });

  it('задано переменной окружения: оба поля неактивны и подписаны именем переменной', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('settings.get', () => ({
      config: MACHINE,
      locked: {
        machineConcurrent: 'PARLEY_MACHINE_CONCURRENT',
        sleepUnderPressureMinutes: 'PARLEY_SLEEP_UNDER_PRESSURE_MINUTES',
      },
    }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

    switchTo('Agents');
    await screen.findByText(/set by PARLEY_MACHINE_CONCURRENT/);
    expect(screen.getByText(/set by PARLEY_SLEEP_UNDER_PRESSURE_MINUTES/)).toBeTruthy();
    // Подпись запертого поля несёт ещё и «(set by …)», поэтому ищем по началу.
    expect((screen.getByLabelText(/^Agents running at once on this machine/) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText(/^Sleep idle agents sooner/) as HTMLInputElement).disabled).toBe(true);
  });

  describe('предупреждение «Sleep is off»', () => {
    it('потолок включён, сон выключен — предупреждение есть, и для числа, и для auto', async () => {
      const bridge = createFakeBridge();
      bridge.setHandler('settings.get', () => ({ config: { ...MACHINE, machineConcurrent: 12, sleepAfterMinutes: 0 }, locked: {} }));
      render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

      switchTo('Agents');
      expect(await screen.findByText(WARNING)).toBeTruthy();
      cleanup();

      bridge.setHandler('settings.get', () => ({ config: { ...MACHINE, machineConcurrent: 'auto', sleepAfterMinutes: 0 }, locked: {} }));
      render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);
      switchTo('Agents');
      expect(await screen.findByText(WARNING)).toBeTruthy();
    });

    it('сон включён — предупреждения нет', async () => {
      const bridge = createFakeBridge();
      bridge.setHandler('settings.get', () => ({ config: { ...MACHINE, machineConcurrent: 12, sleepAfterMinutes: 60 }, locked: {} }));
      render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

      switchTo('Agents');
      await screen.findByLabelText(LIMIT_LABEL);
      expect(screen.queryByText(WARNING)).toBeNull();
    });

    it('потолок выключен — предупреждения нет, даже если и сон выключен', async () => {
      const bridge = createFakeBridge();
      bridge.setHandler('settings.get', () => ({ config: { ...MACHINE, machineConcurrent: 'off', sleepAfterMinutes: 0 }, locked: {} }));
      render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

      switchTo('Agents');
      await screen.findByLabelText(LIMIT_LABEL);
      expect(screen.queryByText(WARNING)).toBeNull();
    });

    it('человек включает потолок при выключенном сне — предупреждение появляется по ответу хоста', async () => {
      const bridge = createFakeBridge();
      bridge.setHandler('settings.get', () => ({ config: MACHINE, locked: {} }));
      bridge.setHandler('settings.set', ({ key, value }) => ({ config: { ...MACHINE, [key]: value } }));
      render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

      switchTo('Agents');
      const input = await screen.findByLabelText(LIMIT_LABEL);
      expect(screen.queryByText(WARNING)).toBeNull();
      fireEvent.change(input, { target: { value: 'auto' } });
      fireEvent.blur(input);

      expect(await screen.findByText(WARNING)).toBeTruthy();
    });
  });

  it('хост прежней версии ключей не знает — ни полей, ни подсказки, ни предупреждения; соседние на месте', async () => {
    const bridge = createFakeBridge();
    // CONFIG — как у хоста до плана ёмкости: сон выключен, а ключей потолка и порога давления нет.
    bridge.setHandler('settings.get', () => ({ config: CONFIG, locked: {} }));
    render(<SettingsDialog open bridge={bridge} onOpenChange={() => {}} />);

    switchTo('Agents');
    await screen.findByText('Worktree root');
    expect(screen.queryByLabelText(PRESSURE_LABEL)).toBeNull();
    expect(screen.queryByLabelText(LIMIT_LABEL)).toBeNull();
    expect(screen.queryByText(LIMIT_HINT)).toBeNull();
    expect(screen.queryByText(WARNING)).toBeNull();
    expect(screen.getByLabelText(/Sleep idle agents after/)).toBeTruthy();
  });
});

describe('SettingsDialog — «Let agents use the browser» (спека браузера 4.8; этап B2)', () => {
  it('в секции Browser, включён по умолчанию; клик — app.saveUi с browser.agentsAllowed: false и зеркало ui', async () => {
    const bridge = createFakeBridge();
    const saveUiSpy = vi.spyOn(bridge.app, 'saveUi');
    openSettings(bridge);

    switchTo('Browser');
    const toggle = await screen.findByLabelText('Let agents use the browser');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(S.settings.letAgentsUseBrowserHint)).toBeTruthy();
    fireEvent.click(toggle);

    await waitFor(() => expect(saveUiSpy).toHaveBeenCalledWith({ browser: { ...DEFAULT_UI.browser, agentsAllowed: false } }));
    expect(useUiStore.getState().ui.browser.agentsAllowed).toBe(false);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });

  it('выключенный выключатель из ui.json показан выключенным; высота панели в патче не теряется', async () => {
    const bridge = createFakeBridge();
    await bridge.app.saveUi({ browser: { devtoolsHeight: 320, agentsAllowed: false } });
    const saveUiSpy = vi.spyOn(bridge.app, 'saveUi');
    openSettings(bridge);

    switchTo('Browser');
    const toggle = await screen.findByLabelText('Let agents use the browser');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    await waitFor(() => expect(saveUiSpy).toHaveBeenCalledWith({ browser: { devtoolsHeight: 320, agentsAllowed: true } }));
  });
});

describe('SettingsDialog — MCP footer', () => {
  it('uses the dialog footer, clears selection on leaving, and replaces Done for the form', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('mcp.list', () => ({ records: [] }));
    bridge.setHandler('mcp.discover', () => ({ rows: [{ title: 'demo', fingerprint: 'a'.repeat(64), transport: { kind: 'stdio', command: 'npx', args: ['@example/server'], env: {} }, inRegistry: null, sources: [{ provider: 'claude', file: '/fixture/config.json', name: 'demo', scope: 'user', auth: 'none', fingerprint: 'a'.repeat(64), transport: { kind: 'stdio', command: 'npx', args: ['@example/server'], env: {} }, envKeys: [], headerKeys: [] }] }], diagnostics: [] }));
    useProvidersStore.setState({ providers: [{ id: 'claude', label: 'Claude Code', available: true, version: null, limits: null }] });
    openSettings(bridge);
    switchTo('MCP');
    fireEvent.click(await screen.findByRole('checkbox', { name: /demo/ }));
    const copy = screen.getByRole('button', { name: 'Copy to Parley' });
    expect(copy.closest('[data-dialog-footer]')).toBeTruthy();
    expect(copy.closest('[data-testid="settings-pane"]')).toBeNull();
    switchTo('Appearance');
    expect(screen.queryByRole('button', { name: 'Copy to Parley' })).toBeNull();
    switchTo('MCP');
    await screen.findByRole('checkbox', { name: /demo/ });
    expect(screen.queryByRole('button', { name: 'Copy to Parley' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add manually' }));
    expect(screen.queryByRole('button', { name: 'Done', exact: true })).toBeNull();
    expect(screen.getByRole('button', { name: 'Save server' }).getAttribute('form')).toBe('mcp-record-form');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel', exact: true }));
    expect(screen.getByRole('button', { name: 'Done', exact: true })).toBeTruthy();
    expect(screen.queryByLabelText('Sampling provider')).toBeNull();
  });
});

describe('SettingsDialog — навигация слева (живая проверка 2026-10-17)', () => {
  it('секции — вертикальный список с MCP после Providers, содержимое — в панели с прокруткой', async () => {
    const bridge = createFakeBridge();
    openSettings(bridge);

    const list = screen.getByRole('tablist');
    expect(list.getAttribute('aria-orientation')).toBe('vertical');
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Appearance',
      'Terminal',
      'Agents',
      'Projects',
      'Providers',
      'MCP',
      'Notifications',
      'Browser',
      'Voice',
      'Assistant',
      'Remote access',
      'About',
    ]);

    const pane = screen.getByTestId('settings-pane');
    // Не «Assistant»: та секция зовёт getHostClient(), которого в этом окружении нет.
    switchTo('Browser');
    expect(await within(pane).findByRole('button', { name: S.settings.clearBrowserData })).toBeTruthy();
  });
});

// Самообновление (спека self-update §4.2): строка состояния под переключателем.
describe('SettingsDialog — строка самообновления', () => {
  it('в About: видна и при выключенной автопроверке', async () => {
    const bridge = createFakeBridge();
    bridge.setUpdateState({ phase: 'ready', version: '0.2.0', url: 'https://github.com/Kalmbik61/Parley/releases/tag/v0.2.0' });
    openSettings(bridge);

    switchTo('About');
    expect(await screen.findByText('0.2.0 is ready to install')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Restart to update' })).toBeTruthy();

    // Выключили автопроверку: найденное ручной проверкой остаётся видно.
    fireEvent.click(screen.getByRole('switch', { name: 'Check for updates automatically' }));
    await waitFor(() => expect(useUiStore.getState().ui.checkForUpdates).toBe(false));
    expect(screen.getByText('0.2.0 is ready to install')).toBeTruthy();
  });

  it('в Notifications переключателя и строки обновления нет', async () => {
    const bridge = createFakeBridge();
    bridge.setUpdateState({ phase: 'ready', version: '0.2.0', url: 'https://github.com/Kalmbik61/Parley/releases/tag/v0.2.0' });
    openSettings(bridge);

    switchTo('Notifications');
    await screen.findByText('Not getting notifications? System Settings → Notifications → Parley');
    expect(screen.queryByRole('switch', { name: 'Check for updates automatically' })).toBeNull();
    expect(screen.queryByText(/Looks for a newer Parley release/)).toBeNull();
    expect(screen.queryByText('0.2.0 is ready to install')).toBeNull();
  });

  it('SU-01: нет новой версии — строки нет', async () => {
    const bridge = createFakeBridge();
    openSettings(bridge);

    switchTo('About');
    await screen.findByRole('switch', { name: 'Check for updates automatically' });
    expect(screen.queryByRole('button', { name: 'Restart to update' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Update' })).toBeNull();
  });
});
