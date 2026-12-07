/**
 * Провайдер и модель роли: одно правило для окна и для помощника на хосте. Модуль чистый — ни Node-импортов, ни
 * значений из других файлов core (тип `RoleSummary` стирается при сборке), поэтому его берёт и окно через подпуть
 * `@parley/core/role-choice`, как `@parley/core/session-state`. Основной вход core окно не берёт: он тянет Node.
 */

import type { RoleSummary } from './agents.js';
import type { SessionRole } from './types.js';

/** Роль не привязана к провайдеру: встроенная и агент Parley. У ролей Claude Code и Codex провайдер свой. */
export function roleIsPortable(source: SessionRole['source']): boolean {
  return source === 'builtin' || source === 'parley';
}

/**
 * Провайдер строки агента. Роль из Claude Code или Codex навязывает свой провайдер; у встроенной роли выбранный
 * провайдер главнее своего, а своего нет — берётся умолчание. Роль Parley провайдера не подсказывает: без выбора
 * берётся умолчание, как без роли.
 */
export function roleProvider(role: Pick<RoleSummary, 'source' | 'provider'> | undefined, chosen: string | null, fallback: string | null): string | null {
  if (role?.source === 'parley') return chosen ?? fallback;
  return role !== undefined && !roleIsPortable(role.source) ? role.provider : chosen ?? role?.provider ?? fallback;
}

/**
 * Модель роли на провайдере. У встроенной роли своя модель для Claude Code и Codex; у Qwen Code, OpenCode и Kimi
 * модели роли нет. У остальных ролей — модель из самой роли.
 */
export function roleModel(role: Pick<RoleSummary, 'source' | 'model' | 'models'> | undefined, provider: string | null): string | null {
  if (role === undefined) return null;
  // Qwen Code has no model tiers (`modelForTier` → null): its built-in roles run on the session's model, never Claude's.
  // The module stays import-free, so the built-in id is matched here.
  // OpenCode and Kimi likewise: built-in roles use the session's model without Claude tiers.
  if ((provider === 'qwen' || provider === 'opencode' || provider === 'kimi') && role.source === 'builtin') return null;
  if (role.source === 'builtin') return (provider === 'codex' ? role.models?.codex : role.models?.claude) ?? null;
  return role.model ?? null;
}
