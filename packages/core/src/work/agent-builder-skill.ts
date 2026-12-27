/**
 * Скилл `parley-agent-builder` (план агентов, задача 5.3; спека, Р13): что такое агент Parley, формат его файла,
 * группы инструментов, как писать узкую инструкцию и как предложить агента человеку через `propose_agent`.
 * Пятый встроенный скилл: ставится `skill-install.ts` рядом с `research-swarm`.
 *
 * Текст — английский, тело до 120 строк. Пределы и имена скилл пересказывает, а не вводит: тест сверяет их с
 * `file.ts` и `run-tools.ts`. Файл в доме Parley создаёт только окно по слову человека.
 */

export const AGENT_BUILDER_SKILL_NAME = 'parley-agent-builder';

/** Когда подключаться — в начале: описания в списке навыков стоят контекста сессии. До 300 символов. */
const DESCRIPTION =
  'Load it when the human asks for an agent of their own that watches, checks or reports on the project, or when you ' +
  'consider propose_agent. Covers the Parley agent file, its tool groups, a narrow instruction and the proposal.';

export const AGENT_BUILDER_SKILL_MD = `---
name: ${AGENT_BUILDER_SKILL_NAME}
description: ${JSON.stringify(DESCRIPTION)}
---

# Parley agent builder

## What a Parley agent is

A Parley agent is a reusable description kept as a file in the Parley home. Each agent has a mode, which the human chooses in the form: Reads and reports, Works in a session, or Works on its own.

A Reads-and-reports run is not a session. It has no terminal and no human to ask. It sees only the tools of its groups, it has a time limit (10 minutes unless the run says otherwise, 60 at most) and it ends with one written result. A Reads-and-reports run does not change files or run commands: it reads and reports.

## The file

A file \`<stem>.md\` in the agents folder of the Parley home: front matter, then the instruction as the body.
- \`<stem>\`: letters, digits, \`_\` and \`-\`, starts with a letter or digit, up to 64 characters.
- \`name\`: one line, up to 80 characters.
- \`description\`: one line, up to 300 characters; says what the agent does and when to use it.
- \`tools\`: a list of tool groups; may be empty.
- The form writes \`mode\`, \`color\` and \`provider\`. No other front matter keys are allowed.
- The body is the instruction: not empty, up to 30 KB. The whole file is up to 64 KB.

\`\`\`
---
name: "Commit watcher"
description: "Reads the commits of the last day and reports the ones that touch the public API."
tools: ["git", "files"]
---
Job: report commits of the last 24 hours that change files under src/api.
...
\`\`\`

## Tool groups

A Reads-and-reports run gets only the groups the agent lists, and always \`finish\`. All tools are read-only and see tracked files of the project.
- \`files\`: \`read_file\` (numbered lines, optional window), \`list_files\` (tracked files, optionally under one folder), \`search_files\` (extended regular expression, hits as path:line:text).
- \`git\`: \`git_log\` (recent commits, optionally by path and since a date), \`git_show\` (one commit with its patch).
- \`finish\`: ends the run. Call it once, last. Its \`outcome\` is one of \`done\`, \`nothing\`, \`needs_human\`; its \`summary\` is up to 2000 characters and is all the human sees.

Ask for the smallest set. An agent that reads commits needs \`git\`; add \`files\` only if it has to open the code.

## A narrow instruction

The agent starts with nothing but its instruction. Write it so that a stranger could do the job:
1. One job. If you can say it only with "and", it is two agents.
2. What to read: which tool first, which folders, how far back (for example, \`git_log\` with \`since\`).
3. What counts as nothing to do, in terms the agent can check. Then it finishes with \`nothing\` and one line, without padding.
4. When to stop and ask for the human: a missing file, a conflict, a finding it cannot judge. It finishes with \`needs_human\` and says what it needs. A schedule pauses after that, so use it for real blockers only.
5. What the result contains: findings first, each with its source (path:line or commit hash), then what was not read. Keep it short.
6. The limits: a Reads-and-reports run cannot write, run commands or reach the network; do not promise any of that for this mode.

A run can also end as \`failed\` (the time limit, the turn limit, no result, a provider refusal) or \`interrupted\` (the human cancelled). Do not write instructions that depend on those.

## Propose it

The proposal describes the work the agent should do. The human sees every field before accepting and can change it. Call \`propose_agent\` with:
- \`stem\`, \`name\`, \`description\`, \`tools\`, \`instructions\`: the job and its tool groups, without form-owned keys;
- \`why\`: one or two sentences for the human on why this agent is useful (up to 1000 characters);
- optional \`provider\`, \`model\` and \`mode\` (\`reads\`, \`session\` or \`own\`): only when the work calls for them, otherwise leave them out;
- optional \`schedule\`, only when the human wants repeated runs: \`{task, every}\` in minutes, or \`{task, at, days}\` with "HH:MM" and weekdays 1-7. It runs in this Workspace and does not grant full access: the human decides that.

The human may return a proposal with a remark. Then call \`propose_agent\` again with the same \`stem\`: the new version replaces the card.

The answers:
- "proposed: ap-NN; it waits for the human in the Agents tab": done, now it is the human's turn;
- "replaced: ap-NN": the new version of a returned proposal is waiting;
- "already proposed: ap-NN": a proposal with this \`stem\` is already waiting, whoever made it; if yours is a different agent, pick another \`stem\`;
- the file name is taken: an agent with this \`stem\` exists; pick another stem;
- the list of proposals is full: the human has to review it first;
- "invalid": the text names the field to fix.

The human accepts, edits or dismisses the proposal in the Agents tab. Tell them the name of the proposal and where to look.

## Change what already exists

\`agents_list\` shows the agents, schedules and vendors with \`seen\`; \`agents_change\` creates, edits, deletes, runs, pauses and resumes them. Set \`apply\` to "execute" only when the human asked for exactly this in their own message; for options and your own ideas use "propose". \`execute\` can still come back as a proposal: keys, sign-in and full access are always the human's. Tell the human what was done or what waits for them in Agents.

## The boundary

The file in the Parley home is created only by the window, on the human's word. Do not write into the Parley home and do not look for another way to create the file. If \`propose_agent\` is refused, say so and give the human the text of the file to place themselves.
`;
