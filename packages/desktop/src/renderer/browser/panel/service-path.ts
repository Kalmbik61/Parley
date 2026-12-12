/**
 * Путь страниц сервиса в окне: включён ли он (main подтвердил `browser:service-pages`) и какие страницы открывает само окно.
 * Модуль не импортирует других модулей окна: его читают `actions.ts`, `agent-registry.ts` и `service-feed.ts`, цикл их сломает.
 * Значение лежит в маленьком сторе `zustand`, как остальные сторы окна: компонент подписывается через `useServicePath`.
 */
import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import type { ParleyBridge } from '../../../shared/bridge.js';

interface ServicePathState {
  bridge: ParleyBridge | null;
}

const useServicePathStore: UseBoundStore<StoreApi<ServicePathState>> = create<ServicePathState>(() => ({ bridge: null }));

/** Путь страниц сервиса в окне: мост, когда main подтвердил путь (`browser:service-pages`), иначе `null`. */
export function servicePath(): ParleyBridge | null {
  return useServicePathStore.getState().bridge;
}

export function setServicePath(bridge: ParleyBridge | null): void {
  useServicePathStore.setState({ bridge });
}

/** То же для компонента: перерисовывает его, когда путь включился или выключился. */
export function useServicePath(): ParleyBridge | null {
  return useServicePathStore((state) => state.bridge);
}

/** Страницы, которые открывает это окно: появившись в снимке main, такая становится активной (`withServicePanels`). */
export const wantedPages = new Set<string>();
