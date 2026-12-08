import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { agentsDir, readParleyAgent } from './catalog.js';
import { AGENT_TOOL_GROUPS, type AgentToolGroup } from './file.js';

export const AGENT_PROPOSALS_MAX = 20;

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
}

export type ProposeResult =
  | { status: 'pending'; id: string }
  | { status: 'duplicate'; id: string }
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
    && (by === null || (typeof by === 'object' && isString(by.workId) && isString(by.sessionId)));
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

export function proposeAgent(input: Omit<AgentProposal, 'id' | 'createdAt'>, home?: string): Promise<ProposeResult> {
  return serial(async () => {
    if ((await readParleyAgent(input.stem, home)) !== null) return { status: 'exists' };
    const store = await readStore(home);
    const same = store.proposals.find(row => row.stem === input.stem);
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
