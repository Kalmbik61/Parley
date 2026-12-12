import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Три маленькие выдуманные сессии Claude в раскладке `~/.claude/projects` — вместо записей настоящих сессий.
 * Форма записей (поля, вложенность, id ответа общий у записей одного ответа) повторяет то, что читает разбор;
 * текст, id, пути и время выдуманы.
 *
 * | каталог            | сессия      | подсессий | что покрывает                                      |
 * | ------------------ | ----------- | --------: | -------------------------------------------------- |
 * | `-work-project-1`  | `session-1` |         1 | обычный субагент с полной `meta.json`              |
 * | `-work-project-2`  | `session-2` |         4 | workflow: каталог `wf_*` + `journal.jsonl`         |
 * | `-work-project-3`  | `session-3` |         0 | сессия без подсессий, заголовок от `ai-title`      |
 */

export const SESSION_1_ID = 'session-1';
export const SESSION_2_ID = 'session-2';
export const SESSION_3_ID = 'session-3';

export const CWD = '/work/project';
export const VERSION = '2.1.0';
export const WORKFLOW_RUN = 'wf_run1';
/** Шаг времени между записями с `timestamp`. */
const STEP_MS = 15_000;

const START = {
  [SESSION_1_ID]: Date.UTC(2030, 0, 1),
  [SESSION_2_ID]: Date.UTC(2030, 0, 2),
  [SESSION_3_ID]: Date.UTC(2030, 0, 3),
} as const;

/**
 * Каждый ответ модели — две записи с общим `message.id` и одинаковым `usage` (так Claude Code пишет блоки
 * `content`). Ответ № i (с единицы): input 2, output 100·i, cacheRead 1000·i, cacheWrite 500 у первого и 100 у остальных.
 * Итог n ответов, учтённых по одному разу: input 2n, output 50·n(n+1), cacheRead 500·n(n+1), cacheWrite 400+100n.
 */
function usageOf(response: number): Record<string, number> {
  return {
    input_tokens: 2,
    output_tokens: 100 * response,
    cache_read_input_tokens: 1000 * response,
    cache_creation_input_tokens: response === 1 ? 500 : 100,
  };
}

/** Токены `n` ответов по правилу `usageOf`, каждый учтён один раз. */
export function tokensOfResponses(n: number): { input: number; output: number; cacheRead: number; cacheWrite: number } {
  return { input: 2 * n, output: 50 * n * (n + 1), cacheRead: 500 * n * (n + 1), cacheWrite: 400 + 100 * n };
}

/** Сессия 1: восемь ответов (семь с инструментом, один итоговый). */
export const SESSION_1_TOOLS = ['Bash', 'Bash', 'Agent', 'ToolSearch', 'Bash', 'SendMessage', 'Bash'];
export const SESSION_1 = {
  tokens: tokensOfResponses(8),
  toolCalls: { Bash: 4, Agent: 1, ToolSearch: 1, SendMessage: 1 },
  /** 24 записи с временем: запрос, семь раз (2 записи ответа + результат инструмента), две записи итога. */
  durationMs: 23 * STEP_MS,
  lastRecordAt: new Date(START[SESSION_1_ID] + 23 * STEP_MS).toISOString(),
  /** Подагент: три ответа по правилу `usageOf`, в итог `usage` родителя они входят, в `tokens` — нет. */
  subagentResponses: 3,
};

interface SessionOptions {
  sessionId: string;
  /** Есть у записей подагента: они несут `isSidechain` и свой `agentId`. */
  agentId?: string;
  model?: string;
  firstPrompt: string;
  /** По одному ответу на инструмент; затем один итоговый ответ без инструмента. */
  tools: string[];
  /** Записи без `timestamp` в начале файла (заголовки, режимы). */
  head?: Record<string, unknown>[];
  /** Сдвиг начала относительно начала сессии, в шагах. */
  offsetSteps?: number;
}

/** Строки одного файла `.jsonl`: родительской сессии, подагента или агента workflow. */
function sessionLines({
  sessionId,
  agentId,
  model = 'claude-opus-5',
  firstPrompt,
  tools,
  head = [],
  offsetSteps = 0,
}: SessionOptions): string[] {
  const start = START[sessionId as keyof typeof START] + offsetSteps * STEP_MS;
  const tag = agentId ?? 'main';
  let step = 0;
  let uuidNo = 0;
  let parent: string | null = null;
  const common = () => ({
    isSidechain: agentId !== undefined,
    ...(agentId === undefined ? {} : { agentId }),
    userType: 'external',
    entrypoint: 'cli',
    cwd: CWD,
    sessionId,
    version: VERSION,
    gitBranch: 'main',
  });
  const next = (): { uuid: string; timestamp: string; parentUuid: string | null } => {
    uuidNo += 1;
    const uuid = `${sessionId}-${tag}-u${uuidNo}`;
    const timestamp = new Date(start + step * STEP_MS).toISOString();
    step += 1;
    const record = { uuid, timestamp, parentUuid: parent };
    parent = uuid;
    return record;
  };

  const records: Record<string, unknown>[] = [...head];
  records.push({
    type: 'user',
    ...next(),
    ...common(),
    message: { role: 'user', content: firstPrompt },
  });

  const responses = [...tools, null];
  responses.forEach((tool, at) => {
    const response = at + 1;
    const message = { id: `msg-${tag}-${response}`, role: 'assistant', model, usage: usageOf(response) };
    const toolId = `call-${response}`;
    records.push({
      type: 'assistant',
      ...next(),
      ...common(),
      message: { ...message, content: [{ type: 'text', text: tool === null ? 'All done.' : `Step ${response}.` }] },
    });
    records.push({
      type: 'assistant',
      ...next(),
      ...common(),
      message: {
        ...message,
        content: tool === null ? [{ type: 'text', text: 'Summary of the work.' }] : [{ type: 'tool_use', id: toolId, name: tool, input: {} }],
      },
    });
    if (tool !== null) {
      records.push({
        type: 'user',
        ...next(),
        ...common(),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'ok' }] },
      });
    }
  });
  return records.map((record) => JSON.stringify(record));
}

async function put(file: string, lines: string[]): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${lines.join('\n')}\n`);
}

/** Раскладывает три сессии под `root` (как `~/.claude/projects`). */
export async function writeClaudeSessions(root: string): Promise<void> {
  // Сессия 1: обычный субагент, запущенный инструментом Agent (`call-3`) с полной meta.json.
  const dir1 = path.join(root, '-work-project-1');
  await put(
    path.join(dir1, `${SESSION_1_ID}.jsonl`),
    sessionLines({
      sessionId: SESSION_1_ID,
      firstPrompt: 'Fix the build',
      tools: SESSION_1_TOOLS,
      head: [{ type: 'permission-mode', permissionMode: 'auto', sessionId: SESSION_1_ID }],
    }),
  );
  const sub1 = path.join(dir1, SESSION_1_ID, 'subagents');
  await put(
    path.join(sub1, 'agent-a1.jsonl'),
    sessionLines({
      sessionId: SESSION_1_ID,
      agentId: 'a1',
      firstPrompt: 'Check the audio devices',
      tools: ['Bash', 'Bash'],
      offsetSteps: 6,
    }),
  );
  await writeFile(
    path.join(sub1, 'agent-a1.meta.json'),
    JSON.stringify({ agentType: 'devops', description: 'Diagnose audio', name: 'audio-diag', toolUseId: 'call-3', spawnDepth: 1 }),
  );

  // Сессия 2: workflow из четырёх агентов; у них meta без описания, поэтому задача — первая реплика.
  const dir2 = path.join(root, '-work-project-2');
  await put(
    path.join(dir2, `${SESSION_2_ID}.jsonl`),
    sessionLines({
      sessionId: SESSION_2_ID,
      firstPrompt: 'Review the modules',
      tools: ['Bash', 'Workflow', 'Bash', 'Read', 'Read', 'Bash', 'Grep'],
    }),
  );
  const wf = path.join(dir2, SESSION_2_ID, 'subagents', 'workflows', WORKFLOW_RUN);
  const agents = ['a1', 'a2', 'a3', 'a4'];
  for (const [at, agentId] of agents.entries()) {
    await put(
      path.join(wf, `agent-${agentId}.jsonl`),
      sessionLines({
        sessionId: SESSION_2_ID,
        agentId,
        firstPrompt: `Review module ${agentId}`,
        tools: ['Read', 'Grep'],
        offsetSteps: 3 + at,
      }),
    );
    await writeFile(path.join(wf, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: 'workflow-subagent', spawnDepth: 1 }));
  }
  // Журнал workflow лежит рядом с агентами, но подсессией не является.
  await put(
    path.join(wf, 'journal.jsonl'),
    agents.flatMap((agentId, at) => [
      JSON.stringify({ type: 'started', key: `k${at + 1}`, agentId }),
      JSON.stringify({ type: 'result', key: `k${at + 1}`, agentId, result: 'ok' }),
    ]),
  );

  // Сессия 3: без подсессий, заголовок от модели (`ai-title`).
  await put(
    path.join(root, '-work-project-3', `${SESSION_3_ID}.jsonl`),
    sessionLines({
      sessionId: SESSION_3_ID,
      firstPrompt: 'Tidy the release notes',
      tools: ['Read', 'Edit', 'Bash', 'Read', 'Edit', 'Bash', 'Read'],
      head: [
        { type: 'mode', mode: 'normal', sessionId: SESSION_3_ID },
        { type: 'ai-title', aiTitle: 'Tidy release notes', sessionId: SESSION_3_ID },
        // Мапа с путями в ключах: отчёт по схеме обязан схлопнуть такие ключи (`schema` в cli.test.ts).
        {
          type: 'file-history-snapshot',
          messageId: 'msg-main-1',
          snapshot: { messageId: 'msg-main-1', trackedFileBackups: { '/work/project/notes.md': { version: 1 } }, timestamp: '2030-01-03T00:00:00.000Z' },
          isSnapshotUpdate: false,
        },
      ],
    }),
  );
}
