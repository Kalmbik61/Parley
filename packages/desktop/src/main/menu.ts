import { Menu, type BrowserWindow, type MenuItemConstructorOptions } from 'electron';
import { appI18n } from '../shared/app-locale.js';
import { nativeWindowStrings } from '../shared/catalogs/system.js';
import { ACTIONS, type ActionDef, type ActionId, type MenuName } from '../shared/keybindings.js';
import { S } from '../shared/strings.js';

/**
 * Пункт реестра (кусок 6.1b, спека 9.6). Сочетание показывается, но сочетаниями владеет
 * обработчик рендерера (`renderer/keys/handler.ts`). `registerAccelerator: false` на macOS
 * не действует (`@platform linux,win32`): ⌘-сочетание сначала получает страница, а пункт —
 * только необработанное ею, то есть отданное полю или не узнанное. Такой клик приходит с
 * `triggeredByAccelerator` и ничего не шлёт: иначе ⌘K в сайдбаре чистил бы терминал в обход
 * правил фокуса. Мышью — `menu:action`, как раньше.
 */
function registryItem(action: ActionDef, send: (id: ActionId) => void): MenuItemConstructorOptions {
  return {
    label: action.title,
    ...(action.keys === null ? {} : { accelerator: action.keys }),
    registerAccelerator: false,
    click: (_item, _window, event) => {
      if (event.triggeredByAccelerator !== true) send(action.id);
    },
  };
}

function itemsOf(menu: MenuName, send: (id: ActionId) => void): MenuItemConstructorOptions[] {
  return ACTIONS.filter((action) => action.menu === menu).map((action) => registryItem(action, send));
}

/** id пункта-флажка «Let agents use the browser» в меню приложения. */
export const AGENTS_MENU_ID = 'browser-agents';

/**
 * Выключатель агентов в меню: доступен и при закрытом главном окне, а агент со страницами
 * сервиса работает без окна. `allowed` — начальное состояние флажка, `set` зовётся с новым.
 */
export interface AgentsMenu {
  allowed: boolean;
  set(allowed: boolean): void;
}

/** Системное меню из реестра: порядок пунктов — порядок `ACTIONS`. Без `agents` — прежний шаблон. */
export function buildMenuTemplate(send: (id: ActionId) => void, agents?: AgentsMenu): MenuItemConstructorOptions[] {
  const native = nativeWindowStrings[appI18n.locale];
  return [
    {
      label: 'Parley',
      // Подписи ролей about и quit заданы явно: свои Electron строит из `app.name`, а это `name` из package.json.
      submenu: [
        { role: 'about', label: native.about },
        { type: 'separator' },
        ...itemsOf('app', send),
        ...(agents === undefined
          ? []
          : [
              { type: 'separator' } satisfies MenuItemConstructorOptions,
              {
                id: AGENTS_MENU_ID,
                type: 'checkbox',
                label: S.settings.letAgentsUseBrowser,
                checked: agents.allowed,
                click: (item) => agents.set(item.checked),
              } satisfies MenuItemConstructorOptions,
            ]),
        { type: 'separator' },
        { role: 'quit', label: native.quit },
      ],
    },
    {
      label: S.menu.edit,
      // Родные роли — с зарегистрированными сочетаниями: работают в любом сфокусированном поле.
      submenu: [
        { role: 'undo', label: native.undo },
        { role: 'redo', label: native.redo },
        { type: 'separator' },
        { role: 'cut', label: native.cut },
        { role: 'copy', label: native.copy },
        { role: 'paste', label: native.paste },
        { role: 'selectAll', label: native.selectAll },
        { type: 'separator' },
        ...itemsOf('edit', send),
      ],
    },
    { label: S.menu.view, submenu: itemsOf('view', send) },
    { label: S.menu.workspace, submenu: itemsOf('workspace', send) },
    { label: S.menu.tab, submenu: itemsOf('tab', send) },
    { label: S.menu.terminal, submenu: itemsOf('terminal', send) },
  ];
}

export function createAppMenu(getFocusedWindow: () => BrowserWindow | null, agents?: AgentsMenu): Menu {
  const send = (id: ActionId): void => {
    getFocusedWindow()?.webContents.send('menu:action', id);
  };
  const menu = Menu.buildFromTemplate(buildMenuTemplate(send, agents));
  Menu.setApplicationMenu(menu);
  return menu;
}
