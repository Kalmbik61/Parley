import { describe, expect, it } from 'vitest';
import { testSwitches } from './test-switches.js';

const ALL_ON = {
  PARLEY_DOWNLOADS: 'log',
  PARLEY_DIALOGS: 'log',
  PARLEY_NOTIFICATIONS: 'log',
  PARLEY_DROPS: 'fake',
  PARLEY_SHELL: 'log',
  PARLEY_LOGIN_SHELL: 'skip',
  PARLEY_ISLAND: 'off',
};

describe('testSwitches', () => {
  it('неупакованное окно (E2E, pnpm dev) слушает все семь переключателей набора ALL_ON', () => {
    expect(testSwitches(ALL_ON, false)).toEqual({
      downloads: true,
      dialogs: true,
      notifications: true,
      drops: true,
      shell: true,
      loginShell: true,
      voice: false,
      tts: false,
      islandOff: true,
      servicePages: true,
    });
  });

  it('собранное приложение их не слушает: уведомления, ссылки и загрузки не глохнут молча', () => {
    expect(testSwitches(ALL_ON, true)).toEqual({
      downloads: false,
      dialogs: false,
      notifications: false,
      drops: false,
      shell: false,
      loginShell: false,
      voice: false,
      tts: false,
      islandOff: false,
      servicePages: true,
    });
  });

  it('собранное приложение с явным PARLEY_E2E=1 слушает их — для проверок сборки', () => {
    expect(testSwitches({ ...ALL_ON, PARLEY_E2E: '1' }, true)).toEqual({
      downloads: true,
      dialogs: true,
      notifications: true,
      drops: true,
      shell: true,
      loginShell: true,
      voice: false,
      tts: false,
      islandOff: true,
      servicePages: true,
    });
  });

  it('PARLEY_ISLAND=off выключает остров в неупакованном окне, в сборке без PARLEY_E2E — нет', () => {
    expect(testSwitches({ PARLEY_ISLAND: 'off' }, false).islandOff).toBe(true);
    expect(testSwitches({ PARLEY_ISLAND: 'on' }, false).islandOff).toBe(false);
    expect(testSwitches({ PARLEY_ISLAND: 'off' }, true).islandOff).toBe(false);
    expect(testSwitches({ PARLEY_ISLAND: 'off', PARLEY_E2E: '1' }, true).islandOff).toBe(true);
  });

  it('voice: fake — только в неупакованном окне или с PARLEY_E2E=1', () => {
    expect(testSwitches({ PARLEY_VOICE: 'fake' }, false).voice).toBe(true);
    expect(testSwitches({ PARLEY_VOICE: 'fake' }, true).voice).toBe(false);
    expect(testSwitches({ PARLEY_VOICE: 'fake', PARLEY_E2E: '1' }, true).voice).toBe(true);
    expect(testSwitches({}, false).voice).toBe(false);
  });

  it('tts: fake (PARLEY_TTS=fake) — только в неупакованном окне или с PARLEY_E2E=1', () => {
    expect(testSwitches({ PARLEY_TTS: 'fake' }, false).tts).toBe(true);
    expect(testSwitches({ PARLEY_TTS: 'fake' }, true).tts).toBe(false);
    expect(testSwitches({ PARLEY_TTS: 'fake', PARLEY_E2E: '1' }, true).tts).toBe(true);
    expect(testSwitches({ HARNAS_TTS: 'fake' }, false).tts).toBe(true);
    expect(testSwitches({ PARLEY_TTS: 'on' }, false).tts).toBe(false);
    expect(testSwitches({}, false).tts).toBe(false);
  });

  it('PARLEY_E2E с другим значением не открывает переключатели в сборке', () => {
    expect(testSwitches({ ...ALL_ON, PARLEY_E2E: 'true' }, true).notifications).toBe(false);
  });

  it('прежние имена HARNAS_* читаются как запасные (R3); новое главнее, пустое новое прежнее не перекрывает', () => {
    const legacy = {
      HARNAS_DOWNLOADS: 'log',
      HARNAS_DIALOGS: 'log',
      HARNAS_NOTIFICATIONS: 'log',
      HARNAS_DROPS: 'fake',
      HARNAS_SHELL: 'log',
      HARNAS_LOGIN_SHELL: 'skip',
      HARNAS_ISLAND: 'off',
    };
    const all = {
      downloads: true,
      dialogs: true,
      notifications: true,
      drops: true,
      shell: true,
      loginShell: true,
      voice: false,
      tts: false,
      islandOff: true,
      servicePages: true,
    };
    expect(testSwitches(legacy, false)).toEqual(all);
    // В собранном приложении — только с явным HARNAS_E2E=1, как и с PARLEY_E2E=1.
    expect(testSwitches(legacy, true).notifications).toBe(false);
    expect(testSwitches({ ...legacy, HARNAS_E2E: '1' }, true)).toEqual(all);
    // Новое имя главнее: PARLEY_NOTIFICATIONS=off гасит переключатель, хотя прежнее просит журнал.
    expect(testSwitches({ ...legacy, PARLEY_NOTIFICATIONS: 'off' }, false).notifications).toBe(false);
    expect(testSwitches({ ...legacy, PARLEY_NOTIFICATIONS: '' }, false).notifications).toBe(true);
  });

  it('PARLEY_APP_DATA — каталог данных приложений для userData: слушается в неупакованном окне и при PARLEY_E2E=1, в сборке нет', () => {
    expect(testSwitches({ PARLEY_APP_DATA: '/tmp/appdata' }, false).appData).toBe('/tmp/appdata');
    expect(testSwitches({ PARLEY_APP_DATA: '/tmp/appdata' }, true).appData).toBeUndefined();
    expect(testSwitches({ PARLEY_APP_DATA: '/tmp/appdata', PARLEY_E2E: '1' }, true).appData).toBe('/tmp/appdata');
    // Прежнее имя — запасное, пустое — не задано.
    expect(testSwitches({ HARNAS_APP_DATA: '/tmp/old' }, false).appData).toBe('/tmp/old');
    expect(testSwitches({ PARLEY_APP_DATA: '' }, false).appData).toBeUndefined();
    expect(testSwitches({ PARLEY_BRIDGE_ENTRY: '/stub.mjs' }, false).bridgeEntry).toBe('/stub.mjs');
    expect(testSwitches({ PARLEY_BRIDGE_ENTRY: '/stub.mjs' }, true).bridgeEntry).toBeUndefined();
    expect(testSwitches({}, false).appData).toBeUndefined();
  });

  it('PARLEY_NOTCH=185x32 — подменный вырез: только в неупакованном окне или с PARLEY_E2E=1, не по форме — не задан', () => {
    expect(testSwitches({ PARLEY_NOTCH: '185x32' }, false).notch).toEqual({ width: 185, height: 32 });
    expect(testSwitches({ PARLEY_NOTCH: '185x32' }, true).notch).toBeUndefined();
    expect(testSwitches({ PARLEY_NOTCH: '185x32', PARLEY_E2E: '1' }, true).notch).toEqual({ width: 185, height: 32 });
    expect(testSwitches({ HARNAS_NOTCH: '200x30' }, false).notch).toEqual({ width: 200, height: 30 });
    for (const value of ['', '185', '185x', 'x32', '185×32', '0x32', '185x0', '-185x32', '185.5x32', ' 185x32']) {
      expect(testSwitches({ PARLEY_NOTCH: value }, false).notch).toBeUndefined();
    }
    expect(testSwitches({}, false).notch).toBeUndefined();
  });

  it('servicePages: без переменной страницы агента в main; PARLEY_SERVICE_PAGES=0 выключает только в неупакованном окне или с PARLEY_E2E=1', () => {
    expect(testSwitches({}, false).servicePages).toBe(true);
    expect(testSwitches({}, true).servicePages).toBe(true);
    expect(testSwitches({ PARLEY_SERVICE_PAGES: '0' }, false).servicePages).toBe(false);
    expect(testSwitches({ PARLEY_SERVICE_PAGES: '0', PARLEY_E2E: '1' }, true).servicePages).toBe(false);
    expect(testSwitches({ PARLEY_SERVICE_PAGES: '0' }, true).servicePages).toBe(true);
    for (const value of ['', '1', 'false', 'off']) {
      expect(testSwitches({ PARLEY_SERVICE_PAGES: value }, false).servicePages).toBe(true);
    }
  });

  it('без переменных и в неупакованном окне выключено всё, кроме страниц в main; значение должно совпасть точно', () => {
    expect(testSwitches({}, false)).toEqual({
      downloads: false,
      dialogs: false,
      notifications: false,
      drops: false,
      shell: false,
      loginShell: false,
      voice: false,
      tts: false,
      islandOff: false,
      servicePages: true,
    });
    expect(testSwitches({ PARLEY_DROPS: 'log', PARLEY_SHELL: '1', PARLEY_LOGIN_SHELL: '1' }, false)).toMatchObject({
      drops: false,
      shell: false,
      loginShell: false,
    });
  });
});
