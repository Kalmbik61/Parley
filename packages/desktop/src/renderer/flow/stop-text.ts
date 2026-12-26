/** Причины остановки команды словами: одни и те же в панели задачи и в «Ждёт вас». */
import { S } from '../../shared/strings.js';

/** Незнакомый код (новый хост) показывается как есть. */
export const stopText = (reason: string): string => (S.flow.team.reason as Record<string, string>)[reason] ?? reason;

/**
 * Где «Продолжить» безопасно прямо в строке: другого выбора у причины нет и смотреть перед ним не на что. У `capture`
 * кнопка тоже одна, но сначала надо увидеть и разобрать спорные файлы.
 */
export const continuesInRow = (reason: string): boolean => reason === 'limit' || reason === 'setup';
