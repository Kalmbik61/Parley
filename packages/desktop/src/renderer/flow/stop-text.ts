/** Причины остановки команды словами: одни и те же в панели задачи и в «Ждёт вас». */
import { S } from '../../shared/strings.js';

/** Незнакомый код (новый хост) показывается как есть. */
export const stopText = (reason: string): string => (S.flow.team.reason as Record<string, string>)[reason] ?? reason;

/** Что сказать, пока команда стоит, — одними словами на карточке и в панели. */
export const waitText = (reason: string): string => (reason === 'limit' ? S.flow.team.waitsLimit : S.flow.team.waitsYou(stopText(reason)));

/** Агент ждёт в своём терминале: экран запуска, запрос или неотправленный текст. Чат этого не покажет. */
export const waitsOnScreen = (reason: string | null): boolean => reason === 'permission' || reason === 'draft';

/**
 * Где «Продолжить» безопасно прямо в строке: другого выбора у причины нет и смотреть перед ним не на что. У `capture`
 * кнопка тоже одна, но сначала надо увидеть и разобрать спорные файлы.
 */
export const continuesInRow = (reason: string): boolean => reason === 'limit' || reason === 'setup';
