/**
 * Закрытие плана снятого режима Autonomous. Движка больше нет, а от плана остались сессии и временные копии проекта:
 * останавливает и удаляет их хост, по кнопке человека. Порядок шагов — сессии, копии, запись. Любой шаг можно повторить:
 * после обрыва план остаётся незакрытым, и повторное нажатие проходит то, что не успело.
 */
import { lstat, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  closeRetiredPlan as recordClosedPlan, openRetiredPlan, PlanConflictError, readMap, releaseEndedRuns, reservePlanEffects,
  retiredPlanSessions, updateMap, workDb, workPaths, type RoomPlan,
} from '@parley/core';
import { HostError } from '../errors.js';
import { hostText } from '../host-text.js';
import type { SessionsService } from '../sessions/sessions-service.js';

export interface RetiredPlanInput { projectPath: string; workId: string; planId: string; rev: number }

/**
 * Временные копии плана: `attempts/<попытка>/clone` и `integration`. Сдачи, итоги проверок и `engine.git` с ветками
 * остаются. Папка, в которой лежит копия, обязана быть на своём месте: через ссылку удаление ушло бы за пределы Workspace.
 */
async function removeCopies(workDir: string, plan: RoomPlan): Promise<void> {
  if (!/^pl-\d+$/.test(plan.id)) throw new HostError('internal', hostText('retiredPlanFolder', { folder: plan.id }));
  const copies = [['integration'], ...plan.autonomous!.attempts.map((attempt) => ['attempts', attempt.id, 'clone'])];
  for (const parts of copies) {
    const copy = path.join(workDir, 'autonomous', plan.id, ...parts);
    const parent = path.dirname(copy);
    if (parts.length > 1 && !/^at-\d+$/.test(parts[1]!)) throw new HostError('internal', hostText('retiredPlanFolder', { folder: parent }));
    try {
      await lstat(copy);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (await realpath(parent) !== path.join(await realpath(workDir), path.relative(workDir, parent))) {
      throw new HostError('internal', hostText('retiredPlanFolder', { folder: parent }));
    }
    // Сама копия может оказаться ссылкой: `rm` снимет ссылку и по ней не пойдёт.
    await rm(copy, { recursive: true, force: true });
  }
}

/** Человек закрывает план. Работает и в архивном Workspace. Повтор для закрытого плана — тоже успех. */
export async function closeRetiredPlan(input: RetiredPlanInput, sessions: Pick<SessionsService, 'close'>): Promise<void> {
  const { projectPath, workId, planId, rev } = input;
  const map = await readMap(projectPath, workId);
  const plan = map.plans?.find((row) => row.id === planId);
  if (plan === undefined || plan.rev !== rev || (!openRetiredPlan(plan) && plan.status !== 'cancelled')) throw new PlanConflictError();
  if (openRetiredPlan(plan)) {
    for (const sessionId of retiredPlanSessions(map, plan)) await sessions.close({ projectPath, workId, sessionId });
    await removeCopies(workPaths(projectPath, workId).dir, plan);
    await updateMap(projectPath, workId, (current, letters) => {
      recordClosedPlan(current, letters, planId, rev);
      reservePlanEffects(current, letters);
    });
  }
  // Карточки держал план: свободны они только теперь. Сбой не отменяет закрытие, то же повторит тик диспетчера.
  await releaseEndedRuns(workDb()).catch(() => {});
}
