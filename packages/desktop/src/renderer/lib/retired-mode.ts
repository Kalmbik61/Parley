/**
 * Режим Autonomous снят (этап 9): прежняя комната только читается, а её незакрытый план человек закрывает сам. Режим и
 * план смотрятся раздельно: режим комнаты могли сменить раньше, чем закрыли план.
 */
import type { Room, RoomPlan, WindowWorkMap } from '@parley/core';
import { workKey } from '../../shared/work-keys.js';
import { listedWorks, useWorksStore } from '../store/works.js';

export const isRetiredRoom = (room: Pick<Room, 'mode'> | undefined): boolean => room?.mode === 'autonomous';

export const openRetiredPlan = (map: Pick<WindowWorkMap, 'plans'>, roomId: string): RoomPlan | null =>
  (map.plans ?? []).find((plan) => plan.roomId === roomId && plan.mode === 'autonomous' && (plan.status === 'active' || plan.status === 'completing')) ?? null;

/** Комната работы из снимков окна; меню сайдбара получают только ключ работы и id комнаты. */
export const useRetiredRoom = (key: string, roomId: string | undefined): { retired: boolean; openPlan: boolean } => {
  const map = useWorksStore((state) => listedWorks(state.entries).find((entry) => workKey(entry.projectPath, entry.map.work.id) === key)?.map);
  const room = map?.rooms.find((candidate) => candidate.id === roomId);
  return { retired: isRetiredRoom(room), openPlan: map !== undefined && roomId !== undefined && openRetiredPlan(map, roomId) !== null };
};
