/**
 * Агент меняет Agents: свои агенты, расписания и провайдеров человека (этап 4, задача 4.2в).
 *
 * Действие выполняют те же обработчики, что у окна; здесь решается одно — выполнить или предложить. Выполняется только
 * подтверждённая просьба человека (`human-request.ts`), и даже она не меняет адрес, на который уйдёт сохранённый ключ, и не
 * трогает расписание с полным доступом: на это человек соглашается сам, в окне. Любое сомнение даёт предложение.
 */
import {
  AGENT_CHANGE_PROPOSALS_MAX, AGENT_CHANGE_REQUEST_MAX, agentFileText, agentsDir, baseUrlError, customProviderSecret, dropAgentChange,
  finishAgentChange, getAgentChange, isAccountRecord, isOwnSession, listAgentChanges, listParleyAgents, loseAgentChange, moveAgentChange, parseAgentFile, proposeAgent, proposeAgentChange,
  readCustomProviders, readParleyAgent, readSecret, startAgentChange,
} from '@parley/core';
import type {
  AgentChange, AgentChangeAction, AgentChangeObject, AgentChangeReason, AgentFileInput, CustomEndpointRecord, ManageAgentsRequest,
  ManageAgentsResult, NewAgentChange, ParleyAgent, WorkSession,
} from '@parley/core';
import { FLOW_TASKS_FEATURE, METHODS, type AgentChangeView, type MethodName, type Params, type SessionRef } from '@parley/protocol';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Client } from '../client.js';
import type { AnyHandler, Handler, HostContext, RequestInfo } from '../context.js';
import { hostText, type HostText } from '../host-text.js';
import { HostError } from '../errors.js';
import type { AgentRestore } from '../methods/parley-agents.js';
import type { AgentSchedule } from '../parley-agents/schedule-rules.js';
import type { ScheduleStore } from '../parley-agents/schedules.js';
import type { HumanRequests } from './human-request.js';
import { agentSeen, providerSeen, requireSeen, scheduleSeen } from './record-seen.js';

type Fields = Record<string, unknown>;
type Change = Extract<ManageAgentsRequest, { apply: unknown }>;
type Plan = Pick<NewAgentChange, 'objectId' | 'params' | 'before'> & { method: MethodName; ban?: AgentChangeReason | null };

const FIELDS: Record<AgentChangeObject, readonly string[]> = {
  agent: ['name', 'description', 'instructions', 'tools', 'mode', 'color', 'provider', 'model'],
  schedule: ['agent', 'task', 'provider', 'model', 'when', 'name', 'kind', 'columnKey', 'expiresDays'],
  vendor: ['label', 'preset', 'baseUrl', 'auth', 'models', 'contextWindow', 'linkClaude', 'toolsUpFront'],
};
const RUN_FIELDS = ['task', 'provider', 'model'];
const ACTIONS: Record<AgentChangeObject, readonly AgentChangeAction[]> = {
  agent: ['create', 'edit', 'delete', 'run'],
  schedule: ['create', 'edit', 'delete', 'run', 'pause', 'resume'],
  vendor: ['create', 'edit'],
};
const HUMAN_ONLY = /access|key|secret|token|passw|login|credential/i;

/** Окно агента: рассылок не получает, карточки задач в базе ему доступны. */
const CLIENT: Client = {
  id: 'agent', name: 'agent', features: new Set([FLOW_TASKS_FEATURE]), send: () => true, writableLength: () => 0, close: () => undefined,
};

function refuse(message: string): never { throw new Error(message); }
const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Человек мог вставить ключ прямо в просьбу: длинные слова из букв и цифр в базу не идут. */
const quoted = (text: string): string => text.replace(/[\w.+=-]{28,}/g, (word) => (/\d/.test(word) && /[a-z]/i.test(word) ? '[…]' : word));

function readRequest(raw: unknown): ManageAgentsRequest {
  if (!isFields(raw) || typeof raw['what'] !== 'string' || !Object.hasOwn(ACTIONS, raw['what'])) refuse('what must be agent, schedule or vendor.');
  const what = raw['what'] as AgentChangeObject;
  const { do: action, id, seen, fields, apply, why } = raw;
  if (id !== undefined && (typeof id !== 'string' || id === '')) refuse('id must be a non-empty string.');
  if (action === 'list') return { do: 'list', what, ...(id === undefined ? {} : { id: id as string }) };
  if (!(ACTIONS[what] as readonly unknown[]).includes(action)) refuse(`${what} supports: ${ACTIONS[what].join(', ')}.`);
  if (apply !== 'execute' && apply !== 'propose') refuse('apply must be execute or propose.');
  if (typeof why !== 'string' || why.trim() === '' || why.length > 1000) refuse('why must be 1 to 1000 characters.');
  if (seen !== undefined && typeof seen !== 'string') refuse('seen must be a string.');
  if (fields !== undefined && !isFields(fields)) refuse('fields must be an object.');
  const allowed = action === 'create' || action === 'edit' ? FIELDS[what] : what === 'agent' && action === 'run' ? RUN_FIELDS : [];
  const strange = [...Object.keys(raw).filter((key) => !['do', 'what', 'id', 'seen', 'fields', 'apply', 'why'].includes(key)),
    ...Object.keys(fields ?? {}).filter((key) => !allowed.includes(key))];
  // Значения и чужие имена полей в отказ не идут: там может быть ключ.
  if (strange.some((key) => HUMAN_ONLY.test(key))) refuse('Keys, sign-in and full access are set only by the human in the Parley window.');
  if (strange.length > 0) refuse(allowed.length === 0 ? `${String(action)} takes no fields.` : `Unknown field. Allowed fields: ${allowed.join(', ')}.`);
  if ((action === 'edit' || action === 'delete') && seen === undefined) refuse(`${String(action)} needs seen from the list.`);
  if (action === 'edit' && Object.keys(fields ?? {}).length === 0) refuse('edit needs fields.');
  if (what === 'agent' || action !== 'create') { if (id === undefined) refuse('id is required.'); }
  else if (id !== undefined) refuse('A new record gets its id from Parley.');
  return raw as unknown as Change;
}

const keyStored = (id: string): Promise<boolean> =>
  readSecret(customProviderSecret(id)).then((key) => key !== null, () => { throw new HostError('internal', hostText('keyStoreUnreadable')); });
const isEndpoint = (record: Awaited<ReturnType<typeof readCustomProviders>>[number]): record is CustomEndpointRecord => !isAccountRecord(record);
const agentFields = (agent: ParleyAgent): Fields => Object.fromEntries(FIELDS.agent.map((field) => [field, agent[field as keyof ParleyAgent]]));

/** Что увидит человек: каждое изменённое поле «было» и «стало». */
export interface AgentChangeDiff {
  fields: { field: string; before: unknown; after: unknown }[];
  /** Сохранённый ключ провайдера уйдёт на другой адрес. */
  keyAddress: { before: string; after: string } | null;
  /** Принять можно только с согласием на полный доступ. */
  fullAccess: boolean;
}

export function agentChangeDiff(change: Pick<AgentChange, 'action' | 'object' | 'objectId' | 'params' | 'before'> & { reason?: AgentChangeReason | null }): AgentChangeDiff {
  const { action, object, params } = change;
  let before: Fields = change.before ?? {};
  if (object === 'agent' && change.before !== null) {
    // Имя файла нужно: из него берётся цвет агента, у которого он не задан.
    const file = parseAgentFile(`${String(change.objectId)}.md`, String(change.before['file']));
    before = file.status === 'valid' ? agentFields(file.agent) : {};
  }
  if (object === 'vendor' && change.before !== null) before = change.before['record'] as Fields;
  let after = params;
  let names = action === 'run' ? RUN_FIELDS : FIELDS[object];
  if (action === 'run') before = {};
  if (action === 'delete') after = {};
  if (object === 'schedule' && (action === 'edit' || action === 'pause' || action === 'resume')) {
    // Сохранение расписания снимает его с паузы: человек должен это видеть.
    after = { ...(action === 'edit' ? params : before), state: action === 'pause' ? 'paused' : 'active' };
    names = [...names, 'state'];
  }
  const fields = names.map((field) => ({ field, before: before[field] ?? null, after: after[field] ?? null }))
    .filter((row) => !isDeepStrictEqual(row.before, row.after));
  const address = object === 'vendor' && change.before?.['hasKey'] === true ? fields.find((row) => row.field === 'baseUrl') : undefined;
  return {
    fields, fullAccess: change.reason === 'full-access',
    keyAddress: address === undefined ? null : { before: String(address.before), after: String(address.after) },
  };
}

/**
 * Выполнить записанное действие и закрыть его строку (`running`). Отказ обработчика ничего не изменил — строку возвращает
 * `refused`; сбой посреди записи оставляет исход неизвестным.
 */
async function perform(
  deps: { handlers: () => Record<string, AnyHandler | undefined>; host: () => HostContext; db: DatabaseSync },
  id: string,
  change: Pick<NewAgentChange, 'method' | 'action' | 'objectId'>,
  params: Record<string, unknown>,
  refused: () => void,
): Promise<{ id: string; seen: string | null; result: Record<string, unknown> | null }> {
  let done: Fields;
  try {
    const handler = deps.handlers()[change.method];
    if (handler === undefined) throw new HostError('conflict', hostText('actionUnavailable'));
    done = await handler(params as never, { client: CLIENT, host: deps.host() }) as Fields;
    if (done['status'] === 'exists') throw new HostError('conflict', hostText('agentChangeExists', { name: String(change.objectId) }));
  } catch (error) {
    if (error instanceof HostError && error.code !== 'internal') {
      refused();
      throw error;
    }
    // Сбой посреди записи: могло и записаться.
    loseAgentChange(id, deps.db);
    throw Object.assign(new HostError('internal', hostText('changeUnknownResult', { id })), { cause: error });
  }
  const objectId = change.objectId ?? (done['id'] as string);
  const seen = (done['seen'] as string | null | undefined) ?? null;
  const result = change.action === 'run' ? done : null;
  finishAgentChange(id, { objectId, afterSeen: seen, result }, deps.db);
  return { id: objectId, seen, result };
}

export function createManageAgents(deps: {
  /** Готовый набор обработчиков хоста. */
  handlers: () => Record<string, AnyHandler | undefined>;
  host: () => HostContext;
  humanRequests: Pick<HumanRequests, 'begin'>;
  schedules: Pick<ScheduleStore, 'get' | 'list'>;
  /** Сессия по карте работы; нет — `undefined`. */
  session: (ref: SessionRef) => WorkSession | undefined;
  /** База хоста: та же, что у расписаний. Рабочую может не открыть, и старт хоста от этого не падает. */
  db: DatabaseSync;
  home?: string;
}): (ref: SessionRef, request: unknown) => Promise<ManageAgentsResult> {
  const { home, db } = deps;
  loseAgentChange(undefined, db);

  const readAgent = async (stem: string): Promise<{ text: string; agent: ParleyAgent }> => {
    // Имя файла проверяет каталог; текст читается отдельно ради отпечатка и отмены.
    const found = await readParleyAgent(stem, home);
    if (found === null) refuse(`There is no agent ${stem}.`);
    if (found.status !== 'valid') refuse(`The file of agent ${stem} is broken; the human has to fix it.`);
    const text = await readFile(path.join(agentsDir(home), `${stem}.md`), 'utf8');
    const parsed = parseAgentFile(`${stem}.md`, text);
    return parsed.status === 'valid' ? { text, agent: parsed.agent } : refuse(`Agent ${stem} is being changed. Try again.`);
  };

  async function planAgent(ref: SessionRef, session: WorkSession, request: Change): Promise<Plan> {
    const id = request.id!;
    const fields = request.fields ?? {};
    // `null` в правке снимает провайдера или модель.
    const given = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, value ?? undefined]));
    if (request.do === 'create') {
      if ((await readParleyAgent(id, home)) !== null) refuse(`There is already a file for agent ${id}, or this name cannot be used.`);
      if (fields['color'] !== undefined) refuse('A new agent gets its color from Parley.');
      return { method: 'agents.save', objectId: id, before: null, params: { tools: [], ...given, stem: id, replace: false, seen: null } };
    }
    const { text, agent } = await readAgent(id);
    const now = agentSeen(text);
    requireSeen(request.seen, now);
    if (request.do === 'delete') return { method: 'agents.delete', objectId: id, before: { file: text }, params: { stem: id, seen: now } };
    if (request.do === 'run') {
      return { method: 'agents.runNow', objectId: id, before: null, params: {
        provider: agent.provider ?? session.provider, ...given, stem: id, projectPath: ref.projectPath, workId: ref.workId, accept: ['run', 'card'], seen: now,
      } };
    }
    return { method: 'agents.save', objectId: id, before: { file: text }, params: {
      // Роли в полях инструмента нет: правка агентом сохраняет ту, что в файле.
      ...agentFields(agent), ...(agent.role === undefined ? {} : { role: agent.role }), ...given, stem: id, replace: true, seen: now,
    } };
  }

  /** Сессионный агент по таймеру работает только с полным доступом. */
  const needsAccess = async (kind: unknown, stem: unknown): Promise<boolean> => {
    if (kind === 'column' || typeof stem !== 'string') return false;
    const found = await readParleyAgent(stem, home);
    return found?.status === 'valid' && found.agent.mode === 'session';
  };

  async function planSchedule(ref: SessionRef, session: WorkSession, request: Change): Promise<Plan> {
    const fields = request.fields ?? {};
    if (request.do === 'create') {
      const params = { provider: session.provider, model: null, kind: 'timer', ...fields, id: null, projectPath: ref.projectPath, workId: ref.workId, seen: null };
      return { method: 'agents.saveSchedule', objectId: null, before: null, params, ban: (await needsAccess(params.kind, fields['agent'])) ? 'full-access' : null };
    }
    const id = request.id!;
    const row: AgentSchedule = deps.schedules.get(id) ?? refuse(`There is no schedule ${id}.`);
    const now = scheduleSeen(row);
    requireSeen(request.seen, now);
    const base = { objectId: id, before: { ...row } as Fields };
    if (request.do === 'delete') return { ...base, method: 'agents.deleteSchedule', params: { id, seen: now } };
    if (request.do === 'pause') return { ...base, method: 'agents.setSchedule', params: { id, state: 'paused', seen: now } };
    const params: Fields = { ...Object.fromEntries(FIELDS.schedule.map((field) => [field, row[field as keyof AgentSchedule]])), ...fields };
    const ban = row.sessionAccess === 'full' || await needsAccess(params['kind'], params['agent']) ? 'full-access' : null;
    if (request.do === 'run') return { ...base, method: 'agents.runScheduleNow', params: { id, seen: now }, ban };
    if (request.do === 'resume') return { ...base, method: 'agents.setSchedule', params: { id, state: 'active', seen: now }, ban };
    return { ...base, method: 'agents.saveSchedule', ban, params: {
      ...params, id, projectPath: row.projectPath, workId: row.workId, startWithoutMe: row.startWithoutMe, seen: now,
    } };
  }

  async function planVendor(request: Change): Promise<Plan> {
    const fields = request.fields ?? {};
    // Адрес с паролем внутри не должен дойти и до предложения.
    if (typeof fields['baseUrl'] === 'string') {
      const problem = baseUrlError(fields['baseUrl'].trim());
      if (problem !== null) refuse(problem);
    }
    if (request.do === 'create') {
      return { method: 'providers.saveCustom', objectId: null, before: null, params: { preset: null, contextWindow: null, linkClaude: false, ...fields, kind: 'endpoint', id: null, seen: null } };
    }
    const id = request.id!;
    const record = (await readCustomProviders()).filter(isEndpoint).find((row) => row.id === id)
      ?? refuse(`There is no custom vendor ${id}. Built-in vendors and accounts are set up by the human.`);
    const hasKey = await keyStored(id);
    const now = providerSeen(record, hasKey);
    requireSeen(request.seen, now);
    const params: Fields = { ...record, ...fields, ...(isFields(fields['models']) ? { models: { ...record.models, ...fields['models'] } } : {}), kind: 'endpoint', id, seen: now };
    return { method: 'providers.saveCustom', objectId: id, before: { record, hasKey }, params };
  }

  /** Форма — по схеме метода: своих правил здесь нет. */
  function checked(plan: Plan): Plan {
    const parsed = METHODS[plan.method].safeParse(plan.params);
    if (!parsed.success) refuse(`Invalid or missing: ${[...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? 'fields')))].join(', ')}.`);
    const params = parsed.data as Fields;
    if (plan.method === 'agents.save') {
      const input = { ...params, description: params['description'] ?? '' } as unknown as AgentFileInput;
      const file = parseAgentFile(`${String(params['stem'])}.md`, agentFileText(input));
      if (file.status !== 'valid') refuse(`The agent is invalid (${file.code}): check the name, description, tools and instructions.`);
    }
    const before = plan.before;
    const record = before?.['record'] as Fields | undefined;
    // После схемы: она обрезает пробелы, и сравнивается ровно то, что запишется.
    const ban = before?.['hasKey'] === true && (record?.['baseUrl'] !== params['baseUrl'] || record?.['auth'] !== params['auth']) ? 'key-address' : plan.ban ?? null;
    return { ...plan, params, ban };
  }

  async function propose(change: NewAgentChange, reason: AgentChangeReason): Promise<ManageAgentsResult> {
    if (change.object === 'agent' && change.action === 'create') {
      const { stem, name, description, tools, instructions, provider, model, mode } = change.params as unknown as AgentFileInput & { stem: string };
      const made = await proposeAgent({
        stem, name, description, tools, instructions, why: change.why, by: { workId: change.by.workId, sessionId: change.by.sessionId },
        ...(provider === undefined ? {} : { provider }), ...(model === undefined ? {} : { model }), ...(mode === undefined ? {} : { mode }),
      }, home);
      if (made.status === 'exists') refuse(`Agent ${stem} already exists.`);
      if (made.status === 'full') refuse('Too many agent proposals already wait for the human.');
      deps.host().broadcast('agents.changed', { what: 'agents' });
      return { status: 'proposed', change: made.id, reason, duplicate: made.status === 'duplicate' };
    }
    const made = proposeAgentChange(change, reason, db);
    if (made === null) refuse(`${AGENT_CHANGE_PROPOSALS_MAX} proposals already wait for the human.`);
    if (!made.duplicate) deps.host().broadcast('agents.changed', { what: 'changes' });
    return { status: 'proposed', change: made.change.id, reason, duplicate: made.duplicate };
  }

  async function execute(change: NewAgentChange, words: string): Promise<ManageAgentsResult> {
    const { id } = startAgentChange(change, quoted(words).slice(0, AGENT_CHANGE_REQUEST_MAX), db);
    const done = await perform(deps, id, change, change.params, () => dropAgentChange(id, db));
    deps.host().broadcast('agents.changed', { what: 'changes' });
    return { status: 'applied', change: id, ...done };
  }

  async function list(what: AgentChangeObject, id: string | undefined): Promise<Fields[]> {
    if (what === 'schedule') {
      return deps.schedules.list().filter((row) => id === undefined || row.id === id).map((row) => ({ ...row, seen: scheduleSeen(row) }));
    }
    if (what === 'vendor') {
      const records = (await readCustomProviders()).filter(isEndpoint).filter((row) => id === undefined || row.id === id);
      return Promise.all(records.map(async (record) => {
        const hasKey = await keyStored(record.id);
        return { ...record, hasKey, seen: providerSeen(record, hasKey) };
      }));
    }
    const stems = id === undefined ? (await listParleyAgents(home)).agents.map((agent) => agent.stem) : [id];
    return Promise.all(stems.map(async (stem) => {
      const { text, agent } = await readAgent(stem);
      const { instructions, ...rest } = agentFields(agent);
      return { id: stem, ...rest, ...(id === undefined ? {} : { instructions }), seen: agentSeen(text) };
    }));
  }

  return async (ref, raw) => {
    const session = deps.session(ref);
    if (session === undefined || session.lifecycle === 'closed' || session.guest !== undefined || isOwnSession(session)) refuse('Agents can be changed only from a live Parley session.');
    // До первого ожидания: подтвердить вызов может только ход, в котором он сделан.
    const humanRequest = deps.humanRequests.begin(ref);
    const request = readRequest(raw);
    if (request.do === 'list') return { status: 'list', items: await list(request.what, request.id) };
    const { ban, ...plan } = checked(await (request.what === 'agent' ? planAgent(ref, session, request)
      : request.what === 'schedule' ? planSchedule(ref, session, request) : planVendor(request)));
    const change: NewAgentChange = {
      ...plan, action: request.do, object: request.what, why: quoted(request.why.trim()),
      by: { projectPath: ref.projectPath, workId: ref.workId, sessionId: ref.sessionId },
    };
    if (request.do === 'edit' && agentChangeDiff(change).fields.length === 0) refuse('Nothing changes: the record already has these values.');
    if (ban) return propose(change, ban);
    if (request.apply === 'propose') return propose(change, 'asked');
    const human = await humanRequest();
    return human === null ? propose(change, 'not-confirmed') : execute(change, human.text);
  };
}

/** Имя берётся из самой строки журнала: после переименования старые строки не должны называться по-новому. */
function changeName({ object, objectId, params, before }: AgentChange): string | null {
  const record = before?.['record'] as Fields | undefined;
  const file = object === 'agent' && typeof before?.['file'] === 'string' ? parseAgentFile(`${String(objectId)}.md`, before['file']) : null;
  const name = object === 'vendor' ? params['label'] ?? record?.['label']
    : object === 'agent' ? params['name'] ?? (file?.status === 'valid' ? file.agent.name : undefined)
    : params['name'] ?? before?.['name'];
  return typeof name === 'string' && name !== '' ? name : null;
}

const changeView = (change: AgentChange): AgentChangeView => ({
  id: change.id, name: changeName(change), state: change.state as AgentChangeView['state'], action: change.action, object: change.object,
  objectId: change.objectId, why: change.why, request: change.request, reason: change.reason, by: change.by,
  createdAt: change.createdAt, updatedAt: change.updatedAt, ...agentChangeDiff(change),
});

/** Сколько строк получает окно. */
const CHANGES_SHOWN = 100;

/**
 * Строки Agents для человека: что агент сделал или предложил, отмена и решение по предложению (задача 4.3а). Всё, что
 * пишет, идёт теми же обработчиками и очередями, что и окно; отказ ничего не меняет и возвращает причину.
 */
export function createAgentChangeMethods(deps: {
  handlers: () => Record<string, AnyHandler | undefined>;
  host: () => HostContext;
  schedules: Pick<ScheduleStore, 'get' | 'list'>;
  restore: AgentRestore;
  db: DatabaseSync;
  home?: string;
}): Record<'agents.changes' | 'agents.undoChange' | 'agents.acceptChange' | 'agents.dismissChange', AnyHandler> {
  const { db, home, schedules, restore } = deps;
  const changed = (): void => deps.host().broadcast('agents.changed', { what: 'changes' });
  const found = (id: string): AgentChange => {
    const row = getAgentChange(id, db);
    if (row === null) throw new HostError('not_found', hostText('changeNotFound'));
    return row;
  };
  /** Отмена и решения идут по одному: два нажатия дают один возврат. */
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  };
  const call = async (method: MethodName, params: unknown, request: RequestInfo): Promise<void> => {
    const handler = deps.handlers()[method];
    if (handler === undefined) throw new HostError('conflict', hostText('actionUnavailable'));
    await handler(params as never, request);
  };
  const conflict = (message: HostText): never => { throw new HostError('conflict', message); };
  /** «Прочитайте её снова» — это совет агенту; человеку говорим, что запись изменили позже. */
  const forHuman = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (error instanceof HostError && error.display?.stored?.key === 'recordChangedSince') conflict(hostText('changeStale'));
      throw error;
    }
  };

  async function revert(change: AgentChange, request: RequestInfo): Promise<number> {
    const id = change.objectId!;
    const before = change.before;
    if (change.action === 'run') return conflict(hostText('changeRunNoUndo'));
    if (change.object === 'agent') {
      if (change.action === 'create') {
        if (schedules.list().some((row) => row.agent === id)) conflict(hostText('changeAgentScheduled'));
        await call('agents.delete', { stem: id, seen: change.afterSeen }, request);
        return 0;
      }
      const file = restore.file ?? conflict(hostText('actionUnavailable'));
      await file(id, String(before!['file']), change.afterSeen, request);
      return change.action === 'edit' ? schedules.list().filter((row) => row.agent === id && row.pauseReason === 'agent-changed').length : 0;
    }
    if (change.object === 'schedule') {
      if (change.action === 'create') {
        await call('agents.deleteSchedule', { id, seen: change.afterSeen }, request);
        return 0;
      }
      const row = before as unknown as AgentSchedule;
      if (change.action === 'delete' && (await readParleyAgent(row.agent, home))?.status !== 'valid') conflict(hostText('changeAgentGone'));
      const put = restore.schedule ?? conflict(hostText('actionUnavailable'));
      put(row, change.afterSeen, request);
      return 0;
    }
    if (change.action === 'create') {
      const used = (await listParleyAgents(home)).agents.some((agent) => agent.provider === id) || schedules.list().some((row) => row.provider === id);
      if (used) conflict(hostText('changeVendorUsed'));
      // Живые сессии и изменённую запись (в том числе введённый ключ) отклоняет сам обработчик.
      await call('providers.deleteCustom', { id, removeFolder: true, seen: change.afterSeen }, request);
      return 0;
    }
    const record = before!['record'] as Fields;
    const moved = record['baseUrl'] !== change.params['baseUrl'] || record['auth'] !== change.params['auth'];
    // Ключ, введённый или принятый уже для нового адреса, на прежний не уходит.
    if (moved && await keyStored(id)) conflict(hostText('changeKeySaved'));
    await call('providers.saveCustom', { ...record, kind: 'endpoint', id, seen: change.afterSeen }, request);
    return 0;
  }

  const changes: Handler<'agents.changes'> = async () => ({
    changes: listAgentChanges(undefined, db).filter((row) => row.state !== 'dismissed').slice(0, CHANGES_SHOWN).map(changeView),
  });

  /** Сколько расписаний осталось на паузе: повторный Undo отвечает тем же. */
  const undone = new Map<string, number>();
  const undo: Handler<'agents.undoChange'> = ({ id }, request) => serialized(async () => {
    const change = found(id);
    if (change.state === 'undone') return { ok: true as const, resume: undone.get(id) ?? 0 };
    if (change.state !== 'applied') conflict(hostText('changeNothingToUndo'));
    const resume = await forHuman(() => revert(change, request));
    moveAgentChange(id, 'applied', 'undone', db);
    undone.set(id, resume);
    changed();
    return { ok: true as const, resume };
  });

  const accept: Handler<'agents.acceptChange'> = ({ id, fullAccess }: Params<'agents.acceptChange'>) => serialized(async () => {
    const change = found(id);
    if (change.state !== 'proposed') conflict(hostText('changeDecided'));
    if (change.reason === 'full-access' && fullAccess !== true) conflict(hostText('changeNeedsConsent'));
    moveAgentChange(id, 'proposed', 'running', db);
    // Полный доступ расписанию даёт только согласие человека.
    const params = fullAccess === true && change.method === 'agents.saveSchedule' ? { ...change.params, sessionAccess: 'full' } : change.params;
    try {
      await forHuman(() => perform(deps, id, change, params, () => { moveAgentChange(id, 'running', 'proposed', db); }));
    } finally {
      changed();
    }
    return { ok: true as const };
  });

  const dismiss: Handler<'agents.dismissChange'> = ({ id }) => serialized(async () => {
    found(id);
    if (!moveAgentChange(id, 'proposed', 'dismissed', db)) conflict(hostText('changeDecided'));
    changed();
    return { ok: true as const };
  });

  return {
    'agents.changes': changes as AnyHandler, 'agents.undoChange': undo as AnyHandler,
    'agents.acceptChange': accept as AnyHandler, 'agents.dismissChange': dismiss as AnyHandler,
  };
}
