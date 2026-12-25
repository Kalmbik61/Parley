import { hostText } from '../host-text.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  SharedStateError, TASK_HUMAN, TaskStoreError, acceptTaskSuggestion, dismissTaskSuggestion, readTaskByNumber, boardMove, boardTransfer, ensureBoardInbox, planBacklogIds, readBoardItems, inspectSharedIgnore, acceptBacklogSuggestion, addBacklogItem, dismissBacklogSuggestion, listBacklogSuggestions,
  readMap, readProjectPreferences, readSharedFile, readWorksIndex, setBacklogFile, setBacklogRule, sharedProjectPaths,
  updateBacklogItem, removeBacklogItem, dbTaskProject, readTaskBacklog, workDb,
} from '@parley/core';
import type { SharedDiagnostic, TaskProject } from '@parley/core';
import { FLOW_TASKS_FEATURE, BACKLOG_SNAPSHOT_MAX_BYTES, backlogMethodSchemas, backlogSnapshot } from '@parley/protocol';
import type { BacklogAuthor, BacklogMethodName, BacklogMethodParams, BacklogMethodResults, BacklogSnapshot } from '@parley/protocol';
import type { RequestInfo } from '../context.js';
import type { BacklogService } from '../backlog/backlog-service.js';
import { HostError } from '../errors.js';
import { knownMap, takeCard } from '../backlog/take-card.js';
import { taskHostError } from './tasks.js';
import type { BoardDispatcher } from '../board/dispatcher.js';

export type BacklogHandlers = { [M in BacklogMethodName]: (params: BacklogMethodParams<M>, request?: RequestInfo) => Promise<BacklogMethodResults[M]> };

function safeError(error: unknown): HostError {
  if (error instanceof HostError) return error;
  if (error instanceof TaskStoreError) return taskHostError(error);
  const code = error instanceof SharedStateError ? error.code : 'backlog-operation-failed';
  const category = ['backlog-conflict', 'backlog-merge-conflict', 'backlog-lock-timeout', 'backlog-moved'].includes(code) ? 'conflict' :
    ['project-unavailable', 'git-context-unverified', 'main-project-unavailable'].includes(code) ? 'not_found' : 'internal';
  // Do not include the supplied path, Markdown, parser exception, or filesystem error in messages/logs.
  return new HostError(category, hostText('backlogFailed'), { code });
}
function absolute(projectPath: string): void {
  if (!path.isAbsolute(projectPath) || projectPath.includes('\0')) throw new HostError('bad_request', hostText('absoluteProjectPath'));
}

/** Suggestions lack a persisted project identity. Only a unique verified known map proves the author. */
async function authors(sharedProjectPath: string, suggestions: Awaited<ReturnType<typeof listBacklogSuggestions>>): Promise<Map<string, BacklogAuthor>> {
  const result = new Map<string, BacklogAuthor>();
  if (suggestions.length === 0) return result;
  try {
    const { works } = await readWorksIndex();
    if (works.length > 10_000) return result;
    const workIds = new Set(suggestions.map(row => row.workId));
    const candidates = new Map<string, { projectPath: string; workId: string }>();
    for (const row of works) {
      if (!workIds.has(row.id)) continue;
      if (!path.isAbsolute(row.projectPath) || row.projectPath.includes('\0')) return result;
      candidates.set(`${row.projectPath}\0${row.id}`, { projectPath: row.projectPath, workId: row.id });
    }
    // Bound native canonical-context work as well as JSON size/count; incomplete proof supplies no guessed author.
    if (candidates.size > 32) return result;
    const identities = new Map<string, Map<string, BacklogAuthor>>();
    for (const candidate of candidates.values()) {
      const paths = await sharedProjectPaths(candidate.projectPath);
      if (paths.context.projectPath !== sharedProjectPath) continue;
      const current = await knownMap(candidate.projectPath, candidate.workId);
      for (const row of suggestions) {
        if (row.workId !== candidate.workId) continue;
        const session = current.map.sessions.find(item => item.id === row.sessionId);
        if (!session) continue;
        let matches = identities.get(row.id);
        if (!matches) { matches = new Map(); identities.set(row.id, matches); }
        matches.set(`${current.project}\0${candidate.workId}\0${session.id}`, {
          projectPath: current.project, workId: candidate.workId, sessionId: session.id,
          label: session.label, role: session.role ?? null, revision: current.revision });
      }
    }
    for (const [id, matches] of identities) if (matches.size === 1) result.set(id, matches.values().next().value!);
  } catch { /* Deleted, ambiguous or unreadable source: retain only the original work/session IDs. */ }
  return result;
}

/** Общий конец снимка из файлов и из базы: авторы предложений, диагностика, лимиты. Ничего не обрезается. */
async function assemble(projectPath: string, paths: Awaited<ReturnType<typeof sharedProjectPaths>>,
  data: { exists: boolean; version: string; boardVersion: string; items: Awaited<ReturnType<typeof readBoardItems>>['items'];
    suggestions: Awaited<ReturnType<typeof listBacklogSuggestions>>; rule: BacklogSnapshot['rule'] },
  diagnostics: SharedDiagnostic[]): Promise<BacklogSnapshot> {
  const authorById = await authors(paths.context.projectPath, data.suggestions);
  const assembled = { projectPath, sharedProjectPath: paths.context.projectPath,
    file: { relativePath: paths.backlogChoice === 'todos' ? path.basename(paths.backlog) : path.basename(paths.dir) === '.harnas' ? '.harnas/backlog.md' : '.parley/backlog.md',
      exists: data.exists, choice: paths.backlogChoice, todos: paths.todosFile },
    version: data.version, items: data.items, boardVersion: data.boardVersion,
    suggestions: data.suggestions.map(row => ({ id: row.id, kind: row.kind, title: row.title, details: row.details,
      why: row.why, workId: row.workId, sessionId: row.sessionId, createdAt: row.createdAt, status: 'pending' as const,
      ...(authorById.has(row.id) ? { author: authorById.get(row.id)! } : {}) })),
    rule: data.rule, diagnostics: [...new Map([...diagnostics, ...await inspectSharedIgnore(paths)].map(row => [row.code, { code: row.code }])).values()] };
  if (assembled.items.length > 10_000 || assembled.suggestions.length > 10_000 ||
      Buffer.byteLength(JSON.stringify(assembled), 'utf8') > BACKLOG_SNAPSHOT_MAX_BYTES)
    throw new HostError('internal', hostText('backlogSnapshotTooLarge'), { code: 'backlog-snapshot-too-large' });
  const projected = backlogSnapshot.safeParse(assembled);
  if (!projected.success) throw new SharedStateError('backlog-invalid');
  return projected.data;
}

/** Reads are side-effect free. Retry a bounded set of file versions instead of creating a lock/state directory on GET. */
export async function readBacklogSnapshot(projectPath: string, diagnostics: SharedDiagnostic[] = []): Promise<BacklogSnapshot> {
  absolute(projectPath);
  const paths = await sharedProjectPaths(projectPath);
  const inDb = dbTaskProject(workDb(), paths.context.projectPath);
  if (inDb) {
    const tasks = readTaskBacklog(workDb(), inDb.id);
    return assemble(projectPath, paths, { exists: true, version: tasks.version, boardVersion: tasks.version, items: tasks.items,
      suggestions: tasks.suggestions, rule: (await readProjectPreferences(projectPath)).backlogRule }, diagnostics);
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await Promise.all([readSharedFile(paths.backlog), readSharedFile(paths.suggestions), readSharedFile(paths.preferences)]);
    const board = await readBoardItems(projectPath);
    const suggestions = await listBacklogSuggestions(projectPath);
    const preferences = await readProjectPreferences(projectPath);
    const after = await Promise.all([readSharedFile(paths.backlog), readSharedFile(paths.suggestions), readSharedFile(paths.preferences)]);
    if (before.some((file, index) => file.version !== after[index]!.version) || board.version !== before[0]!.version) continue;
    return assemble(projectPath, paths, { exists: before[0]!.version !== 'missing', version: before[0]!.version,
      boardVersion: board.boardVersion, items: board.items, suggestions, rule: preferences.backlogRule }, diagnostics);
  }
  throw new SharedStateError('backlog-conflict');
}

/**
 * Проект, чьи карточки в базе; null — в файлах. Окну, которое не заявило `flowTasksV1`, он открыт только на чтение: взятие
 * и предложения отклоняются здесь, прочие прежние изменения — в самих функциях записи файлов, тоже `backlog-moved`.
 */
async function storedProject(projectPath: string, request: RequestInfo | undefined): Promise<TaskProject | null> {
  const project = dbTaskProject(workDb(), (await sharedProjectPaths(projectPath)).context.projectPath);
  if (project && !request?.client.features.has(FLOW_TASKS_FEATURE)) throw new SharedStateError('backlog-moved');
  return project;
}
const commandOf = (project: TaskProject) => ({ projectId: project.id, commandId: randomUUID(), actor: TASK_HUMAN, generation: project.generation });

async function take({ version, ...params }: BacklogMethodParams<'backlog.take'>, request: RequestInfo | undefined): Promise<SharedDiagnostic[]> {
  // В базе занятость решает резерв, а повтор — ключ: версия снимка изменилась бы уже от самого взятия.
  const stored = await storedProject(params.projectPath, request);
  return takeCard({ ...params, ...(stored ? {} : { version }), actor: 'human' });
}

/** Card ids that belong to plans of works sharing this project's state directory; such cards are not transferred. */
async function planIdsOf(sharedDir: string): Promise<Set<string>> {
  const ids = new Set<string>();
  const { works } = await readWorksIndex();
  const sameDir = new Map<string, boolean>();
  for (const row of works) {
    if (!sameDir.has(row.projectPath)) {
      sameDir.set(row.projectPath, await sharedProjectPaths(row.projectPath).then(paths => paths.dir === sharedDir, () => false));
    }
    if (!sameDir.get(row.projectPath)) continue;
    // A work whose map cannot be read cannot run its plan and must not block the board.
    try {
      for (const id of planBacklogIds(await readMap(row.projectPath, row.id))) ids.add(id);
    } catch { continue; }
  }
  return ids;
}

/** Which methods change a card the dispatcher may be waiting on or running (the window's moves, edits, takes, transfers). */
const CARD_METHODS = new Set<BacklogMethodName>(['backlog.move', 'backlog.remove', 'backlog.transfer', 'backlog.take', 'backlog.update']);

export function createBacklogHandlers(service?: BacklogService, dispatcher?: Pick<BoardDispatcher, 'cardChanged'> & Partial<Pick<BoardDispatcher, 'ruleAfterMove'>>): BacklogHandlers {
  const validate = <M extends BacklogMethodName>(method: M, params: BacklogMethodParams<M>): BacklogMethodParams<M> => {
    const parsed = backlogMethodSchemas[method].safeParse(params);
    if (!parsed.success) throw new HostError('bad_request', hostText('invalidBacklog'));
    absolute(parsed.data.projectPath); return parsed.data as BacklogMethodParams<M>;
  };
  const run = async <M extends Exclude<BacklogMethodName, 'backlog.unsubscribe' | 'backlog.prepareTake'>>(method: M, params: BacklogMethodParams<M>,
    body: (input: BacklogMethodParams<M>) => Promise<SharedDiagnostic[] | void>): Promise<BacklogSnapshot> => {
    try {
      const input = validate(method, params);
      const diagnostics = await body(input);
      return await readBacklogSnapshot(params.projectPath, diagnostics ?? []);
    } catch (error) { throw safeError(error); }
  };
  const handlers: BacklogHandlers = {
    'backlog.subscribe': async (params, request) => {
      try {
        const input = validate('backlog.subscribe', params);
        if (!service || !request) throw new HostError('internal', hostText('backlogWatchUnavailable'), { code: 'backlog-watch-unavailable' });
        return await service.subscribe(input.projectPath, request.client.id, data => request.client.send({ event: 'backlog.changed', data }));
      } catch (error) { throw safeError(error); }
    },
    'backlog.unsubscribe': async (params, request) => {
      try {
        const input = validate('backlog.unsubscribe', params);
        if (!service || !request) throw new HostError('internal', hostText('backlogWatchUnavailable'), { code: 'backlog-watch-unavailable' });
        service.unsubscribe(input.projectPath, request.client.id); return { ok: true };
      } catch (error) { throw safeError(error); }
    },
    'backlog.prepareTake': async (params, request) => {
      try {
        const input = validate('backlog.prepareTake', params);
        const stored = await storedProject(input.projectPath, request);
        if (stored) {
          // Номер в базе есть у каждой карточки; место в списке прежнего файла ничего не значит.
          if (input.id === undefined || !readTaskByNumber(workDb(), stored.id, input.id)) throw new SharedStateError('backlog-conflict');
          return { id: input.id, snapshot: await readBacklogSnapshot(input.projectPath) };
        }
        const prepared = await updateBacklogItem(input.projectPath, input.id ?? input.index!, {}, { expectedVersion: input.version });
        return { id: prepared.id, snapshot: await readBacklogSnapshot(input.projectPath, prepared.diagnostics) };
      } catch (error) { throw safeError(error); }
    },
    'backlog.get': params => run('backlog.get', params, async () => {}),
    'backlog.add': params => run('backlog.add', params, async input => (await addBacklogItem(input.projectPath,
      { title: input.title, ...(input.details === undefined ? {} : { details: input.details }),
        ...(input.section === undefined ? {} : { section: input.section }) },
      { actor: 'human', ...(input.version === undefined ? {} : { expectedVersion: input.version }) })).diagnostics),
    'backlog.update': params => run('backlog.update', params, async input => (await updateBacklogItem(input.projectPath, input.id ?? input.index!,
      { ...(input.patch.title === undefined ? {} : { title: input.patch.title }),
        ...(input.patch.details === undefined ? {} : { details: input.patch.details }),
        ...(input.patch.checked === undefined ? {} : { checked: input.patch.checked, done: input.patch.checked ? new Date().toISOString().slice(0, 10) : null }) },
      { actor: 'human', expectedVersion: input.version })).diagnostics),
    'backlog.remove': params => run('backlog.remove', params, async input =>
      (await removeBacklogItem(input.projectPath, input.id ?? input.index!, { actor: 'human', expectedVersion: input.version })).diagnostics),
    'backlog.move': params => run('backlog.move', params, async input => {
      const move = await boardMove(input.projectPath, input.id, input.to, { actor: 'human', expectedVersion: input.version });
      // The move is written: a refused rule is logged and noticed by the dispatcher, never the answer of the method.
      if (dispatcher?.ruleAfterMove && input.to === 'review' && (move.from === 'in-progress' || move.from === 'review')) {
        await dispatcher.ruleAfterMove(input.id, input.projectPath, move.from);
      }
      return move.diagnostics;
    }),
    'backlog.transfer': async params => {
      try {
        const input = validate('backlog.transfer', params);
        absolute(input.toProjectPath);
        const [from, to] = await Promise.all([sharedProjectPaths(input.projectPath), sharedProjectPaths(input.toProjectPath)]);
        if (from.dir === to.dir) throw new HostError('bad_request', 'The target project is the same.');
        const moved = await boardTransfer(input.projectPath, input.id, input.toProjectPath, { actor: 'human', version: input.version, planIds: await planIdsOf(from.dir) });
        return { id: moved.id, snapshot: await readBacklogSnapshot(input.toProjectPath) };
      } catch (error) { throw safeError(error); }
    },
    'backlog.inbox': async params => {
      try {
        const parsed = backlogMethodSchemas['backlog.inbox'].safeParse(params);
        if (!parsed.success) throw new HostError('bad_request', 'Invalid backlog request.');
        return { projectPath: await ensureBoardInbox() };
      } catch (error) { throw safeError(error); }
    },
    'backlog.take': (params, request) => run('backlog.take', params, input => take(input, request)),
    'backlog.suggestions.accept': (params, request) => run('backlog.suggestions.accept', params, async input => {
      const stored = await storedProject(input.projectPath, request);
      if (stored) { await acceptTaskSuggestion(workDb(), commandOf(stored), input.id, { title: input.title, details: input.details }); return; }
      return (await acceptBacklogSuggestion(input.projectPath, input.id, {
        ...(input.title === undefined ? {} : { title: input.title }), ...(input.details === undefined ? {} : { details: input.details }) }, { actor: 'human' })).diagnostics;
    }),
    'backlog.suggestions.dismiss': (params, request) => run('backlog.suggestions.dismiss', params, async input => {
      const stored = await storedProject(input.projectPath, request);
      if (stored) await dismissTaskSuggestion(workDb(), commandOf(stored), input.id);
      else await dismissBacklogSuggestion(input.projectPath, input.id);
    }),
    'backlog.preferences.set': params => run('backlog.preferences.set', params, async input => { await setBacklogRule(input.projectPath, input.rule); }),
    'backlog.file.set': params => run('backlog.file.set', params, async input => setBacklogFile(input.projectPath, input.file)),
  };
  if (dispatcher === undefined) return handlers;
  // After a SUCCESSFUL write only; the dispatcher's own failure never changes the answer of the method.
  // The older `index` way names no card id, so it tells the dispatcher nothing; the window sends ids.
  const notify = async (params: { projectPath: string; id?: string | undefined }): Promise<void> => {
    try {
      if (params.id === undefined) return;
      dispatcher.cardChanged((await sharedProjectPaths(params.projectPath)).context.projectPath, params.id);
    } catch { /* ignored */ }
  };
  const wrapped = { ...handlers };
  for (const method of CARD_METHODS) {
    const inner = handlers[method as keyof BacklogHandlers] as (params: never, request?: RequestInfo) => Promise<unknown>;
    (wrapped as Record<string, unknown>)[method] = async (params: { projectPath: string; id?: string }, request?: RequestInfo) => {
      const result = await inner(params as never, request);
      await notify(params);
      return result;
    };
  }
  return wrapped;
}

