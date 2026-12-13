/**
 * Настройки хоста, как их последний раз отдал `settings.get` (или сохранил диалог настроек): `App` кладёт их сюда, а
 * читают не только терминал (шрифт), но и глубокие виды — подсказка про хуки Codex в Chat зависит от
 * `codexWriteApprovals`. До первого ответа хоста — `null`.
 */

import { create } from 'zustand';
import type { ParleyConfig } from '@parley/core';

export interface HostConfigState {
  config: ParleyConfig | null;
  set: (config: ParleyConfig) => void;
}

export const useHostConfigStore = create<HostConfigState>((set) => ({
  config: null,
  set: (config) => set({ config }),
}));

/**
 * Запасные `fontFamily`/`fontSize` панели терминала до первого ответа
 * `settings.get` — копия значений по умолчанию `core/src/config.ts`
 * (кусок 1.3 плана окна, спека 4.3): рантайм `core` в песочницу рендерера не
 * собирается, импортировать саму константу нельзя, только типы.
 */
export const DEFAULT_FONT_FAMILY = "'SF Mono', Menlo, monospace";
export const DEFAULT_FONT_SIZE = 14;
