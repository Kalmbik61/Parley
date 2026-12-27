import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { agentsDir, readParleyAgent } from './catalog.js';
import { AGENT_MODES, AGENT_TOOL_GROUPS, type AgentMode, type AgentToolGroup } from './file.js';

export const AGENT_PROPOSALS_MAX = 20;

/** Расписание из предложения: та же форма `when`, что у расписаний хоста; полный доступ сюда не входит — его даёт только человек. */
export interface ProposedSchedule {
  when: { every: number } | { at: string; days: number[] };
  task: string;
  projectPath: string;
  workId: string;
}

export interface AgentProposal {
  /** `ap-NN`: номер из счётчика файла, после `takeAgentProposal` не повторяется. */
  id: string;
  stem: string;
  name: string;
  description: string;
  tools: AgentToolGroup[];
  instructions: string;
  why: string;
  /** `null` — предложение не из сессии (например, сквозной тест). */
  by: { workId: string; sessionId: string } | null;
  createdAt: string;
  /** Поля ниже у старых предложений отсутствуют. */
  provider?: string;
  model?: string;
  mode?: AgentMode;
  schedule?: ProposedSchedule;
  /** 1 — первая версия; растёт, когда автор заменил возвращённое предложение. */
  version?: number;
  /** Человек вернул с замечанием; снимается новой версией. */
  returned?: { note: string; at: string };
  /** Stem файла, который Accept уже начал писать: повтор после обрыва продолжает с него, а не создаёт второго агента. */
  written?: string;
}

export type ProposeResult =
  | { status: 'pending'; id: string }
  | { status: 'duplicate'; id: string }
  | { status: 'replaced'; id: string }
  | { status: 'exists' }
  | { status: 'full' };

interface Store { version: 1; counter: number; proposals: AgentProposal[] }

const proposalsFile = (home?: string): string => path.join(agentsDir(home), 'proposals.json');

const isString = (value: unknown): value is string => typeof value === 'string';
function isProposal(value: unknown): value is AgentProposal {
  if (value === null || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  const by = row.by as Record<string, unknown> | null;
  return isString(row.id) && /^ap-\d{2,}$/.test(row.id) && isString(row.stem) && isString(row.name) && isString(row.description)
    && Array.isArray(row.tools) && row.tools.every(tool => (AGENT_TOOL_GROUPS as readonly unknown[]).includes(tool))
    && isString(row.instructions) && isString(row.why) && isString(row.createdAt)
    && (by === null || (typeof by === 'object' && isString(by.workId) && isString(by.sessionId)))
    && (row.provider === undefined || isString(row.provider)) && (row.model === undefined || isString(row.model))
    && (row.mode === undefined || (AGENT_MODES as readonly unknown[]).includes(row.mode))
    && (row.schedule === undefined || isSchedule(row.schedule))
    && (row.version === undefined || Number.isInteger(row.version))
    && (row.returned === undefined || isReturned(row.returned))
    && (row.written === undefined || isString(row.written));
}
function isSchedule(value: unknown): value is ProposedSchedule {
  if (value === null || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  const when = row.when as Record<string, unknown> | null | undefined;
  return isString(row.task) && isString(row.projectPath) && isString(row.workId) && when !== null && typeof when === 'object'
    && (typeof when.every === 'number' || (isString(when.at) && Array.isArray(when.days) && when.days.every(day => typeof day === 'number')));
}
function isReturned(value: unknown): boolean {
  const row = value as Record<string, unknown> | null;
  return row !== null && typeof row === 'object' && isString(row.note) && isString(row.at);
}

/** Битый, чужой или нечитаемый файл — пустое хранилище; следующее предложение его перезапишет. */
async function readStore(home?: string): Promise<Store> {
  try {
    const data: unknown = JSON.parse(await readFile(proposalsFile(home), 'utf8'));
    if (data === null || typeof data !== 'object') return { version: 1, counter: 0, proposals: [] };
    const record = data as Record<string, unknown>;
    if (record.version !== 1 || !Number.isInteger(record.counter) || !Array.isArray(record.proposals)) return { version: 1, counter: 0, proposals: [] };
    const proposals = record.proposals.filter(isProposal);
    const counter = Math.max(record.counter as number, ...proposals.map(row => Number(row.id.slice(3))));
    return { version: 1, counter, proposals };
  } catch {
    return { version: 1, counter: 0, proposals: [] };
  }
}

/** Атомарно: временный файл и `rename`, режим 0600, как `writeCustomProviders`. */
async function writeStore(store: Store, home?: string): Promise<void> {
  const file = proposalsFile(home);
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(store, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * Записи одного процесса идут по одной. Два процесса (хост и локальный исполнитель MCP) всё ещё могут столкнуться между
 * чтением и `rename`: замка нет, решено сознательно.
 */
let chain: Promise<unknown> = Promise.resolve();
function serial<T>(job: () => Promise<T>): Promise<T> {
  const run = chain.then(job, job);
  chain = run.catch(() => undefined);
  return run;
}

export function proposeAgent(input: Omit<AgentProposal, 'id' | 'createdAt' | 'version' | 'returned' | 'written'>, home?: string): Promise<ProposeResult> {
  return serial(async () => {
    if ((await readParleyAgent(input.stem, home)) !== null) return { status: 'exists' };
    const store = await readStore(home);
    const same = store.proposals.find(row => row.stem === input.stem);
    if (same?.returned !== undefined) {
      // Новая версия встаёт на место возвращённой: та же карточка и тот же номер.
      const next: AgentProposal = { ...input, id: same.id, createdAt: new Date().toISOString(), version: (same.version ?? 1) + 1 };
      await writeStore({ ...store, proposals: store.proposals.map(row => (row === same ? next : row)) }, home);
      return { status: 'replaced', id: same.id };
    }
    if (same) return { status: 'duplicate', id: same.id };
    if (store.proposals.length >= AGENT_PROPOSALS_MAX) return { status: 'full' };
    const counter = store.counter + 1;
    const id = `ap-${String(counter).padStart(2, '0')}`;
    await writeStore({ version: 1, counter, proposals: [...store.proposals, { ...input, id, createdAt: new Date().toISOString() }] }, home);
    return { status: 'pending', id };
  });
}

export async function listAgentProposals(home?: string): Promise<AgentProposal[]> {
  return (await readStore(home)).proposals;
}

/** Удаляет предложение и возвращает его; неизвестный номер — `null`. Счётчик не откатывается. */
export function takeAgentProposal(id: string, home?: string): Promise<AgentProposal | null> {
  return serial(async () => {
    const store = await readStore(home);
    const found = store.proposals.find(row => row.id === id);
    if (!found) return null;
    await writeStore({ ...store, proposals: store.proposals.filter(row => row !== found) }, home);
    return found;
  });
}

/** Помечает предложение возвращённым на доработку; неизвестный номер — `null`. */
export function returnAgentProposal(id: string, note: string, home?: string): Promise<AgentProposal | null> {
  return serial(async () => {
    const store = await readStore(home);
    const found = store.proposals.find(row => row.id === id);
    if (!found) return null;
    const next = { ...found, returned: { note, at: new Date().toISOString() } };
    await writeStore({ ...store, proposals: store.proposals.map(row => (row === found ? next : row)) }, home);
    return next;
  });
}

/** Помнит (или забывает) файл агента, который пишет Accept. */
export function markAgentProposal(id: string, written: string | undefined, home?: string): Promise<void> {
  return serial(async () => {
    const store = await readStore(home);
    await writeStore({ ...store, proposals: store.proposals.map((row) => {
      if (row.id !== id) return row;
      const rest = { ...row };
      delete rest.written;
      return written === undefined ? rest : { ...rest, written };
    }) }, home);
  });
}
