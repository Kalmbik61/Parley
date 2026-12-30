/** Карточка через окно: рабочее пространство переводит проект в базу, и `backlog.add`, пишущий в файл, там отказывает. */
import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';

const call = (window: Page, method: string, params: unknown): Promise<unknown> => window.evaluate(([m, p]) => (globalThis as unknown as {
  parley: { call(m: string, p: unknown): Promise<unknown> } }).parley.call(m as string, p), [method, params] as const);

/** Номер новой задачи (`b-001`). */
export async function addTask(window: Page, projectPath: string, title: string): Promise<string> {
  const { projectId } = await call(window, 'tasks.list', { projectPath }) as { projectId: string };
  const { task } = await call(window, 'tasks.create', { projectId, commandId: randomUUID(), title }) as { task: { number: string } };
  return task.number;
}
