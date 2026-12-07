import { randomUUID } from 'node:crypto';
import { chmod, link, lstat, mkdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { agentFileText, agentsDir, listParleyAgents, modelChoiceError, parseAgentFile, readParleyAgent } from '@parley/core';
import type { ParleyAgent, ProviderEntry } from '@parley/core';
import type { AgentDetail, AgentRunDetail, AgentRunView, AgentSummary } from '@parley/protocol';
import type { AnyHandler, Handler } from '../context.js';
import { HostError } from '../errors.js';
import { hostText } from '../host-text.js';
import { RUN_MINUTES_DEFAULT } from '../parley-agents/run-executor.js';
import type { AgentRun, AgentRuns } from '../parley-agents/runs.js';

/** Запись и удаление идут по одному: два `save` подряд не теряют друг друга, `exists` не гонится с записью. */
let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

const summary = (agent: ParleyAgent): AgentSummary => ({
  stem: agent.stem, id: agent.id, name: agent.name, description: agent.description, tools: [...agent.tools], hash: agent.hash,
});

/** Длина задания «Run now» после обрезки пробелов: 1–2000 знаков. */
export const AGENT_RUN_TASK_MAX = 2000;
/** Знак NUL в задании: процесс с ним в аргументе не стартует. Тем же правилом задание проверят методы расписаний. */
export const agentRunTaskHasNul = (task: string): boolean => task.includes('\0');

/** Что методам запусков нужно от хоста; без этого методы запусков не регистрируются. */
export interface AgentRunMethodDeps {
  runs: Pick<AgentRuns, 'submit' | 'get' | 'list' | 'cancel' | 'aliveManual'>;
  providers(): Promise<Record<string, ProviderEntry>>;
  /** `agentRunReady`: причина отказа или `null`. */
  ready(entry: ProviderEntry): Promise<string | null>;
  /** Проект есть в снимке работ хоста (тот же признак, что у проверок телефона). */
  projectKnown(projectPath: string): boolean;
}

/** Явный список полей: новое поле записи наружу само не уйдёт, а `toolRefs` в списке не бывает никогда. */
const runView = (run: AgentRun): AgentRunView => ({
  id: run.id, scheduleId: run.scheduleId, agent: run.agent, agentHash: run.agentHash, projectPath: run.projectPath, task: run.task,
  provider: run.provider, model: run.model, trigger: run.trigger, state: run.state, reason: run.reason, summary: run.summary,
  toolCalls: run.toolCalls, usage: run.usage === null ? null : { ...run.usage }, maxMinutes: run.maxMinutes,
  createdAt: run.createdAt, startedAt: run.startedAt, endedAt: run.endedAt,
});
const runDetail = (run: AgentRun): AgentRunDetail => ({ ...runView(run), toolRefs: run.toolRefs.map((ref) => ({ ...ref })) });

/** Методы `agents.*` (задача 1.4): файлы `<дом>/agents/<stem>.md` — папка 0700, файлы 0600, запись через временный файл. */
export function createParleyAgentsHandlers(home: string, runMethods?: AgentRunMethodDeps): Record<string, AnyHandler> {
  const dir = agentsDir(home);

  const list: Handler<'agents.list'> = async () => {
    const found = await listParleyAgents(home);
    return { dir, agents: found.agents.map(summary), invalid: found.invalid.map(({ file, code }) => ({ file, code })) };
  };

  const get: Handler<'agents.get'> = async ({ stem }) => {
    const parsed = await readParleyAgent(stem, home);
    if (parsed === null || parsed.status !== 'valid') return { agent: null };
    const detail: AgentDetail = { ...summary(parsed.agent), instructions: parsed.agent.instructions };
    return { agent: detail };
  };

  const save: Handler<'agents.save'> = (params, request) =>
    serialized(async () => {
      const file = path.join(dir, `${params.stem}.md`);
      const text = agentFileText({ name: params.name, description: params.description, tools: params.tools, instructions: params.instructions });
      // Файл должен пройти ту же проверку, что и при чтении каталога: иначе агент записался бы и не появился в списке.
      const parsed = parseAgentFile(`${params.stem}.md`, text);
      if (parsed.status !== 'valid') throw new HostError('bad_request', hostText('invalidAgentFile', { code: parsed.code }));
      const temporary = path.join(dir, `.${params.stem}.${randomUUID()}.tmp`);
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        // Ссылка вместо папки: каталог агентов её не читает, а chmod и запись ушли бы в цель ссылки.
        if (!(await lstat(dir)).isDirectory()) throw new HostError('bad_request', hostText('agentsDirNotDirectory'));
        await chmod(dir, 0o700);
        await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        if (params.replace) await rename(temporary, file);
        else {
          // Жёсткая ссылка не затирает чужой файл: занятое имя даёт EEXIST, и файл остаётся нетронутым.
          try { await link(temporary, file); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { status: 'exists' as const };
            throw error;
          }
        }
      } catch (error) {
        if (error instanceof HostError) throw error;
        throw new HostError('internal', hostText('agentSaveFailed'));
      } finally {
        await rm(temporary, { force: true });
      }
      request.host.broadcast('agents.changed', { what: 'agents' });
      return { status: 'saved' as const, id: parsed.agent.id };
    });

  const remove: Handler<'agents.delete'> = ({ stem }, request) =>
    serialized(async () => {
      const file = path.join(dir, `${stem}.md`);
      try {
        // Не обычный файл (папка, ссылка) не трогаем.
        const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
        if (stat === null) return { ok: true as const };
        if (!stat.isFile()) throw new HostError('bad_request', hostText('agentNotRegularFile'));
        await unlink(file);
      } catch (error) {
        if (error instanceof HostError) throw error;
        throw new HostError('internal', hostText('agentDeleteFailed'));
      }
      request.host.broadcast('agents.changed', { what: 'agents' });
      return { ok: true as const };
    });

  const handlers: Record<string, AnyHandler> = { 'agents.list': list as AnyHandler, 'agents.get': get as AnyHandler, 'agents.save': save as AnyHandler, 'agents.delete': remove as AnyHandler };
  if (runMethods === undefined) return handlers;
  const { runs } = runMethods;

  // Порядок проверок договорный (задача 3.4), у каждой своя ошибка; процесс здесь не стартует — только запись в очереди.
  const runNow: Handler<'agents.runNow'> = async (params) => {
    const parsed = await readParleyAgent(params.stem, home);
    if (parsed === null) throw new HostError('not_found', hostText('agentNotFound', { stem: params.stem }));
    if (parsed.status !== 'valid') throw new HostError('bad_request', hostText('invalidAgentFile', { code: parsed.code }));
    if (!runMethods.projectKnown(params.projectPath)) throw new HostError('bad_request', hostText('agentRunProjectUnknown'));
    const registry = await runMethods.providers();
    const entry = Object.hasOwn(registry, params.provider) ? registry[params.provider] : undefined;
    if (entry === undefined) throw new HostError('bad_request', hostText('agentRunProviderUnknown', { provider: params.provider }));
    // Модель, которой у провайдера нет, отказывает здесь, а не падает позже внутри исполнителя; без модели — по умолчанию провайдера.
    const modelError = params.model === undefined ? null : modelChoiceError(entry, params.model);
    if (modelError !== null) throw new HostError('bad_request', modelError);
    const notReady = await runMethods.ready(entry);
    if (notReady !== null) throw new HostError('bad_request', notReady);
    const task = params.task.trim();
    if (task.length < 1 || task.length > AGENT_RUN_TASK_MAX) throw new HostError('bad_request', hostText('agentRunTaskLength', { max: AGENT_RUN_TASK_MAX }));
    if (agentRunTaskHasNul(task)) throw new HostError('bad_request', hostText('agentRunTaskNul'));
    // Проверка и запись в очередь идут без `await` между ними: два запроса подряд не пройдут оба.
    if (runs.aliveManual(params.stem)) throw new HostError('conflict', hostText('agentRunAlreadyActive'));
    const run = runs.submit({
      scheduleId: null, agent: params.stem, expectedHash: null, projectPath: params.projectPath, task,
      provider: params.provider, model: params.model ?? null, trigger: 'manual', maxMinutes: RUN_MINUTES_DEFAULT,
    });
    return { runId: run.id };
  };
  const listRuns: Handler<'agents.runs'> = async (params) => ({
    runs: runs.list({ ...(params.scheduleId === undefined ? {} : { scheduleId: params.scheduleId }), ...(params.limit === undefined ? {} : { limit: params.limit }) }).map(runView),
  });
  const getRun: Handler<'agents.run'> = async ({ runId }) => {
    const run = runs.get(runId);
    return { run: run === null ? null : runDetail(run) };
  };
  const cancelRun: Handler<'agents.cancelRun'> = async ({ runId }) => ({ ok: runs.cancel(runId) });
  return { ...handlers, 'agents.runNow': runNow as AnyHandler, 'agents.runs': listRuns as AnyHandler, 'agents.run': getRun as AnyHandler, 'agents.cancelRun': cancelRun as AnyHandler };
}
