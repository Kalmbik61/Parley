/** Что сдала команда по каждой строке результата в «Ждёт вас»: читается тем же `tasks.flow.get`, что и панель задачи. */
import { useEffect, useState } from 'react';
import type { TaskFlowView } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import type { NeedsYouItem } from './NeedsYou.js';

export type ResultReport = NonNullable<NeedsYouItem['report']>;

export function resultReport({ run, criteria, checks, result, criteriaVersion }: TaskFlowView): ResultReport | undefined {
  if (run === null) return undefined;
  const live = criteria.filter(item => item.removedAt === null);
  // Как в панели: считается последняя проверка этого кода и этого списка условий.
  const met = live.filter(({ id }) => checks.findLast(check => check.criterionId === id && check.codeSha === run.headSha && check.criteriaVersion === criteriaVersion)?.verdict === 'pass');
  return { text: result, met: met.length, total: live.length, branch: run.branch };
}

/** `taskIds` — задачи команды со сданным результатом; `seq` растёт с каждым перечитыванием «Ждёт вас». */
export function useResultReports(bridge: Pick<ParleyBridge, 'call'>, projectId: string, taskIds: readonly string[], fresh: unknown): ReadonlyMap<string, ResultReport> {
  const [reports, setReports] = useState<ReadonlyMap<string, ResultReport>>(new Map());
  const key = taskIds.join(' ');
  useEffect(() => {
    let stale = false;
    for (const taskId of key === '' ? [] : key.split(' ')) {
      void bridge.call('tasks.flow.get', { projectId, taskId }).then(view => {
        const report = resultReport(view);
        if (!stale && report !== undefined) setReports(current => new Map(current).set(taskId, report));
      }, () => {});
    }
    return () => { stale = true; };
  }, [bridge, projectId, key, fresh]);
  return reports;
}
