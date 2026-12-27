import { measureElement } from '@tanstack/react-virtual';

/**
 * Замер карточки или строки для виртуального списка. Нулевая высота — ещё не разложено, а не замер: приняв её,
 * список при следующем замере счёл бы верхнюю карточку ушедшей выше края и прокрутил колонку на её высоту.
 */
export const laidOut = (estimate: number): typeof measureElement => (element, entry, instance) => measureElement(element, entry, instance) || estimate;
