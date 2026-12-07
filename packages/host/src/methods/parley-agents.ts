import { randomUUID } from 'node:crypto';
import { chmod, link, lstat, mkdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { agentFileText, agentsDir, listParleyAgents, parseAgentFile, readParleyAgent } from '@parley/core';
import type { ParleyAgent } from '@parley/core';
import type { AgentDetail, AgentSummary } from '@parley/protocol';
import type { AnyHandler, Handler } from '../context.js';
import { HostError } from '../errors.js';
import { hostText } from '../host-text.js';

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

/** Методы `agents.*` (задача 1.4): файлы `<дом>/agents/<stem>.md` — папка 0700, файлы 0600, запись через временный файл. */
export function createParleyAgentsHandlers(home: string): Record<string, AnyHandler> {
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

  return { 'agents.list': list as AnyHandler, 'agents.get': get as AnyHandler, 'agents.save': save as AnyHandler, 'agents.delete': remove as AnyHandler };
}
