/**
 * Идентификаторы вкладок и узлов раскладки (спека 5.2, кусок 2.1). Адресуемые
 * виды вкладок (терминал, комната, дифф, файл) строят id из своего же ключа —
 * `openOrFocus` находит уже открытую вкладку сравнением id, а не обходом полей.
 * Только у вкладки браузера и у узлов дерева (`g-`/`s-`) естественного ключа
 * нет — им нужен `random`, подставной в тестах и `Math.random` по умолчанию.
 */

import { randomHex } from '../../shared/browser-panels.js';
import type { BrowserOwner, FileRootSpec } from '../../shared/layout-types.js';

export { ownerKey, ownerOfKey, panelPageId } from '../../shared/browser-panels.js';

export const tabId: {
  terminal(sessionId: string): string;
  mail(): 'mail';
  board(): 'board';
  agents(): 'agents';
  room(roomId: string): string;
  diff(sessionId: string, commit: string | null): string;
  repoDiff(repo: string, commit: string | null): string;
  file(root: FileRootSpec, path: string): string;
  browser(random?: () => number): string;
} = {
  terminal: (sessionId) => `terminal:${sessionId}`,
  mail: () => 'mail',
  board: () => 'board',
  agents: () => 'agents',
  room: (roomId) => `room:${roomId}`,
  diff: (sessionId, commit) => (commit === null ? `diff:${sessionId}` : `diff:${sessionId}:${commit}`),
  repoDiff: (repo, commit) => (commit === null ? `repo-diff:${repo}` : `repo-diff:${repo}:${commit}`),
  file: (root, path) =>
    root.kind === 'project' ? `file:p:${path}` : root.kind === 'external' ? `file:x:${path}` : `file:w:${root.sessionId}:${path}`,
  browser: (random = Math.random) => `browser:${randomHex(6, random)}`,
};

/** Вкладка вида хозяина: терминал сессии (Chat и терминал — одна вкладка) или комната. Закрыта — панель остаётся. */
export function ownerTabId(owner: BrowserOwner): string {
  return owner.kind === 'session' ? tabId.terminal(owner.sessionId) : tabId.room(owner.roomId);
}

/** `g-<6 hex>` для группы, `s-<6 hex>` для сплита. */
export function nodeId(prefix: 'g' | 's', random: () => number = Math.random): string {
  return `${prefix}-${randomHex(6, random)}`;
}
