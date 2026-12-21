import { feedSupported } from '@parley/core';

/** Самая старая проверенная версия Claude Code для гостевой сессии; новее — допускается. */
export const GUEST_CLAUDE_MIN_VERSION = '2.1.347';

export function guestClaudeVersionSupported(version: string | null): boolean {
  return version !== null && feedSupported(version, GUEST_CLAUDE_MIN_VERSION);
}
