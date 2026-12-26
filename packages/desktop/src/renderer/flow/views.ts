/** Сохранённые виды и лимиты колонок (этап 6, 6.5в). Их держит хост: они переживают перезапуск и видны во втором окне. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { TaskMethodResults } from '@parley/protocol';
import type { TaskColumn } from '@parley/core';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { DEFAULT_DISPLAY, type CardFields, type FlowDisplay, type FlowFilters } from './filters.js';
import type { FlowBridge } from './task-store.js';

type Views = TaskMethodResults['tasks.views'];
export type SavedView = Views['views'][number];
export type ViewSettings = SavedView['settings'];
export type ColumnLimits = Views['limits'];

export const NO_LIMITS: ColumnLimits = { backlog: null, 'in-progress': null, review: null, done: null };

export const viewSettings = (display: FlowDisplay, filters: FlowFilters): ViewSettings => ({
  layout: display.layout, rows: display.rows, sort: display.sort, fields: { ...display.fields },
  filters: {
    priorities: [...filters.priorities], labelIds: [...filters.labelIds], who: filters.who, query: filters.query,
    ...(filters.goalId == null ? {} : { goalId: filters.goalId }), ...(filters.cycleId == null ? {} : { cycleId: filters.cycleId }),
  },
});

/** Поле состава, которого это окно не знает, пропускается; которого нет в виде — берётся по умолчанию. */
export function fromSettings(settings: ViewSettings): { display: FlowDisplay; filters: FlowFilters } {
  const fields = { ...DEFAULT_DISPLAY.fields };
  for (const name of Object.keys(fields) as (keyof CardFields)[]) fields[name] = settings.fields[name] ?? fields[name];
  return { display: { layout: settings.layout, rows: settings.rows, sort: settings.sort, fields }, filters: { ...settings.filters } };
}

export interface ViewsControl {
  views: readonly SavedView[];
  limits: ColumnLimits;
  /** Настройки Flow проекта; `undefined` — ещё не прочитаны или хост старый. */
  flow?: Views['flow'] | undefined;
  create(name: string, settings: ViewSettings): Promise<string | null>;
  update(view: SavedView, patch: { name?: string; settings?: ViewSettings }): Promise<unknown>;
  remove(view: SavedView): Promise<unknown>;
  setLimit(column: TaskColumn, limit: number | null): Promise<unknown>;
}

/** `seq` — позиция журнала проекта: чужая правка двигает её, и список читается заново. */
export function useViews(bridge: FlowBridge, projectId: string | null, seq: number): ViewsControl {
  const [read, setRead] = useState<Views | null>(null);
  const [retry, setRetry] = useState(0);
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    if (projectId === null) return;
    let stale = false;
    // Отказ чтения оставляет прежнее.
    void bridge.call('tasks.views', { projectId }).then(result => { if (!stale) setRead(result); }, () => {});
    return () => { stale = true; };
  }, [bridge, projectId, seq, retry]);
  return useMemo((): ViewsControl => {
    const write = async (call: (command: { projectId: string; commandId: string }) => Promise<Views>): Promise<Views | null> => {
      if (projectId === null) return null;
      try {
        const result = await call({ projectId, commandId: crypto.randomUUID() });
        setRead(result);
        return result;
      } catch (error) {
        toast(decodeIpcError(error).data?.['code'] === 'task-conflict' ? S.flow.panel.conflict : S.flow.panel.failed);
        setRetry(value => value + 1);
        return null;
      }
    };
    return {
      views: read?.views ?? [],
      limits: read?.limits ?? NO_LIMITS,
      flow: read?.flow,
      async create(name, settings) {
        const known = new Set((latest.current?.views ?? []).map(view => view.id));
        const result = await write(command => bridge.call('tasks.view.create', { ...command, name, settings }));
        return result?.views.find(view => !known.has(view.id))?.id ?? null;
      },
      update: (view, patch) => write(command => bridge.call('tasks.view.update', { ...command, viewId: view.id, version: view.version, ...patch })),
      remove: view => write(command => bridge.call('tasks.view.remove', { ...command, viewId: view.id, version: view.version })),
      // `previous` — лимит, который человек видел: его успели сменить — отказ.
      setLimit: (column, limit) => write(command => bridge.call('tasks.column.limit', { ...command, column, limit, previous: latest.current?.limits[column] ?? null })),
    };
  }, [bridge, projectId, read]);
}
