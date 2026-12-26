/**
 * Закрытие плана снятого режима Autonomous. Движка больше нет, а от плана остались сессии и временные копии проекта:
 * останавливает и удаляет их хост, по кнопке человека. Порядок шагов — сессии, копии, запись. Любой шаг можно повторить:
 * после обрыва план остаётся незакрытым, и повторное нажатие проходит то, что не успело.
 */
import { lstat, rm } from 'node:fs/promises';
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
 * Временные копии плана, которые есть на диске: `attempts/<попытка>/clone` и `integration`. Каждая папка от проекта до
 * копии обязана быть настоящей, начиная с каталога состояния: через ссылку удаление ушло бы за пределы Workspace. Одна
 * ссылка — отказ по всем копиям. Саму копию не сверяем: `rm` снимет ссылку и по ней не пойдёт.
 */
async function planCopies(projectPath: string, workId: string, plan: RoomPlan): Promise<string[]> {
  const refuse = (folder: string) => new HostError('internal', hostText('retiredPlanFolder', { folder }));
  if (!/^pl-\d+$/.test(plan.id)) throw refuse(plan.id);
  const found: string[] = [];
  for (const parts of [['integration'], ...plan.autonomous!.attempts.map((attempt) => ['attempts', attempt.id, 'clone'])]) {
    if (parts.length > 1 && !/^at-\d+$/.test(parts[1]!)) throw refuse(parts[1]!);
    const copy = path.join(workPaths(projectPath, workId).dir, 'autonomous', plan.id, ...parts);
    let current = projectPath;
    try {
      for (const name of path.relative(projectPath, copy).split(path.sep)) {
        current = path.join(current, name);
        if ((await lstat(current)).isSymbolicLink() && current !== copy) throw refuse(current);
      }
      found.push(copy);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return found;
}

/** Человек закрывает план. Работает и в архивном Workspace. Повтор для закрытого плана — тоже успех. */
export async function closeRetiredPlan(input: RetiredPlanInput, sessions: Pick<SessionsService, 'close'>): Promise<void> {
  const { projectPath, workId, planId, rev } = input;
  const map = await readMap(projectPath, workId);
  const plan = map.plans?.find((row) => row.id === planId);
  if (plan === undefined || plan.rev !== rev || (!openRetiredPlan(plan) && plan.status !== 'cancelled')) throw new PlanConflictError();
  if (openRetiredPlan(plan)) {
    // Отказ из-за ссылки приходит раньше первого шага; перед каждым удалением место сверяется заново.
    await planCopies(projectPath, workId, plan);
    for (const sessionId of retiredPlanSessions(map, plan)) await sessions.close({ projectPath, workId, sessionId });
    for (let [copy] = await planCopies(projectPath, workId, plan); copy !== undefined; [copy] = await planCopies(projectPath, workId, plan)) {
      await rm(copy, { recursive: true });
    }
    await updateMap(projectPath, workId, (current, letters) => {
      recordClosedPlan(current, letters, planId, rev);
      reservePlanEffects(current, letters);
    });
  }
  // Карточки держал план: свободны они только теперь. Сбой не отменяет закрытие, то же повторит тик диспетчера.
  await releaseEndedRuns(workDb()).catch(() => {});
}
