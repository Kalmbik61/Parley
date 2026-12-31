/** Вход в план из-за пределов вкладки сессии (комната): вкладка этой сессии с раскрытой панелью плана. */

import type { SessionRef } from '@parley/protocol';
import { toast } from 'sonner';
import { S } from '../../shared/strings.js';
import { applyFocusTarget, buildFocusTargetDeps } from '../attention/focus-target.js';
import { setPlanOpen } from '../layout/panels.js';
import { useLayoutStore } from '../layout/store.js';
import { workKey } from '../lib/tree-order.js';

/** Вид вкладки (Chat или терминал) остаётся тем, что был. */
export function openPlanInChat(ref: SessionRef): void {
  if (!applyFocusTarget({ kind: 'session', ref }, buildFocusTargetDeps())) {
    toast(S.notifications.targetGone);
    return;
  }
  useLayoutStore.getState().apply(workKey(ref.projectPath, ref.workId), (layout) => setPlanOpen(layout, ref.sessionId, true));
}
