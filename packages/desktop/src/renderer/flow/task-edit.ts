/** Правка задачи из блока панели: ключ, версию и отказ берёт на себя панель. */
export type Edit = (call: (change: { projectId: string; commandId: string; taskId: string; version: number }) => Promise<unknown>) => Promise<boolean>;
