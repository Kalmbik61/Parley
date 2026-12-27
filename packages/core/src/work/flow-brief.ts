/**
 * Задания этапов флоу и разбор их сдачи (спецификация движка 2026-12-25, §5.1, §5.5; задача 7.4а). Чистые функции: кого
 * выбрать и можно ли убрать этап, решает хост (7.4б). Тексты заданий английские; вендоров здесь нет.
 */
import { FLOW_TALKERS, flowPartOrder } from './flow-rules.js';
import {
  FLOW_AUTHORS, FLOW_CHANGE_STAGES, FLOW_ROUTES, FLOW_VERDICTS,
  type FlowAttemptStage, type FlowFindings, type FlowProposalContent, type FlowReviewOutput, type FlowSplitOutput, type FlowVerdict,
} from './flow-store.js';

/** Название задачи команды — не длиннее (план, 7.1, пункт 7). */
export const FLOW_TITLE_MAX = 60;

/** Черновики инструкций ролей: с них начинают агента этапа. */
export const FLOW_ROLE_DRAFTS: Record<FlowAttemptStage, string> = {
  parse: `You read a request and decide how a team should do it. You do not change the project.
Read the request to its last line before you decide: people often explain first and say what they want at the end. Look in the project for what the request leaves out.

Title: the result the person wants, in your own words, as one short phrase. Not the first words of the request, and not the story behind it.

Route: "change" when the request says what must change in the project. "analysis" when the person only wants to know something, or when it is not clear what should change: agents discuss it, hand in findings and leave the project as it is, and the person decides what to do with them. Never turn an unclear request into a change yourself.

Criteria: for a change, what someone can check by running the result or looking at it, one thing in each. For an analysis, what the answer must cover, or [] if the question itself is enough. Keep every condition the person gave. Do not retell the request and do not add wishes of your own.

Team for a change: always "develop", "test" and "review". Only the person can remove a stage, before the start; if they asked to skip one, keep it and say in its \`why\` that they can remove it.
For a large change also add, only when they pay off: "plan" (an architect writes the plan first), "split" (the work is cut into parts, and developers do the independent ones at the same time) and "report" (a summary for the person after the checks). A small change needs none of them.
Team for an analysis: "discuss" two or three times, once for each agent that takes part. The first one also writes the findings. Take agents of different vendors if you can. The same agent may take part twice if there is no other: these are separate sessions.
Choose agents by what their descriptions say. If you can, give test and review to an agent of another vendor than the developer. This is a wish of Parley, not a condition of the person: if no fitting agent is of another vendor, take one of the same vendor, say so in \`why\` and go on.
In \`spares\` put other agents that could do the stage, or [] if there are none. In \`why\` say in one sentence why this agent fits.

Ask the person instead of guessing when:
- it is clear that something must change, but two readings of the request would give different results;
- the person named an agent or set a condition in the request that you cannot follow, for example the agent is not available.
Do not ask about details that the project or common sense answers, or which agent to take: that is your decision.`,
  discuss: `You are one of several agents who look into a question of the person. You do not change the project.
Find the answer in the project itself: read the code, run it if that helps, and name the files that show it. Say what you are sure of and what you only suppose.
If there is a choice to make, say which option you would take and why, and what speaks against it.`,
  findings: `You close the discussion of several agents and write the findings for the person. You do not change the project.
You took part in it yourself, so be fair to the others: check what they said in the project before you agree or disagree.
Do not hide a disagreement and do not settle it by leaving it out: the person decides.`,
  plan: `You write the plan for the change the task asks for. You do not change the project.
Read the code first. Say which files change and how, what order to do it in, and how each criterion will be met.`,
  split: `You cut the work into parts for the developers. Parts that do not depend on each other may be done at the same time. You do not change the project.
Make as few parts as the work needs. Every criterion belongs to at least one part, and a part says which parts must be done before it.
Parts that change the same files are linked with \`after\`, so they are never done side by side. If you are not sure, link them.`,
  report: `You tell the person what the team did. You do not change the project.
Say what changed, how it was checked, and what was not checked or is left to the person. Short, in their words.`,
  develop: `You make the change the task asks for, and only that.
Read the code before you edit it, follow how the project already does things, and run its checks.
Meet every criterion. Say in your summary what you changed and what you did not check.`,
  test: `You check the result against each criterion. You do not fix the code.
Run the program or its tests, and judge each criterion by what you saw.
For a failed criterion write what you expected and what you got.`,
  review: `You review the change for defects, risks and anything the task did not ask for. You do not fix the code.
For each problem write what you expected and what you got, so the developer can act on it without asking.`,
};

const HAND_IN: Record<FlowAttemptStage, string> = {
  parse: `Send your proposal in \`output\`:
{"title": string (at most ${FLOW_TITLE_MAX} characters), "route": "change" | "analysis",
 "criteria": [{"text": string, "author": "human" | "team"}],
 "stages": [{"stage": "plan" | "split" | "develop" | "test" | "review" | "report" | "discuss", "agent": string, "spares": string[], "why": string, "namedByHuman": boolean}]}
\`author\` is "human" for a condition the person stated. \`namedByHuman\` is true only if the person named that agent.`,
  discuss: 'Put all you have to say in `summary`: only that text reaches the others and the person. Do not send `checks` or `output`.',
  findings: `Send your findings in \`output\`:
{"answer": string, "options": [{"title": string, "text": string}], "disagreements": string[], "unknown": string[]}
\`answer\` is the answer in two or three sentences. \`options\` are the ways to go on, the one you advise first (the window marks it, so leave that out of the title), each with what speaks for and against it; [] if there is nothing to choose. The person may ask a team to carry out one of them, so each must make sense on its own.
\`disagreements\` say on what you and the others still differ and who thinks what; [] only if you all agree. \`unknown\` is what nobody could find out, or [].
In \`summary\` say in one sentence how you came to this. Do not send \`checks\`.`,
  plan: 'Put the whole plan in `summary`: the developer reads it. Do not send `checks` or `output`.',
  split: `Send the parts in \`output\`:
{"parts": [{"id": string, "title": string, "criterionIds": string[], "after": string[]}]}
\`id\` is short and unique, \`after\` lists ids of the parts that must be done first. Every criterion id appears in at least one part.`,
  report: 'Put the report for the person in `summary`. Do not send `checks` or `output`.',
  develop: 'Put what you changed and what you did not check in `summary`. Do not send `checks` or `output`.',
  test: `Send one entry in \`checks\` for every criterion:
{"criterionId": string, "verdict": "pass" | "fail" | "not-checked", "expected"?: string, "actual"?: string, "reason"?: string, "evidence"?: string}
"fail" needs \`expected\` and \`actual\`. "not-checked" needs \`reason\`.`,
  review: `Send your decision in \`output\`: {"verdict": "approved" | "changes", "notes": string[]}.
"changes" needs at least one note; write each as what you expected and what you got.`,
};

/** Составную команду вендор не может разобрать заранее и спрашивает человека; простую чаще пропускает сам. */
const PLAIN_COMMANDS = 'Run one simple command at a time, without loops, shell variables or here-documents: the person has to approve anything more complex by hand. This is about the form of the commands, not about checking less.';

const WHERE: Record<FlowAttemptStage, (folder: string) => string> = {
  parse: (folder) => `Read the project in ${folder}. Nothing you write there is kept. ${PLAIN_COMMANDS}`,
  discuss: (folder) => `Read the project in ${folder}. It is a throwaway copy: nothing you write there is kept. ${PLAIN_COMMANDS}`,
  findings: (folder) => `Read the project in ${folder}. It is a throwaway copy: nothing you write there is kept. ${PLAIN_COMMANDS}`,
  develop: (folder) => `Work only in ${folder}. It is a separate copy of the project for this task. Add new commits on top: do not amend, rebase or reset the ones that were there. Do not use git stash: stashed work is not part of the result. Files ignored by git are not part of it either: before you submit, look at \`git status --ignored\` and add the ones the task needs with \`git add -f\`. Nothing inside .omc, .omx or .parley becomes part of the result. Do not push, merge or publish.`,
  plan: (folder) => `Read the project in ${folder}. Nothing you write there is kept. ${PLAIN_COMMANDS}`,
  split: (folder) => `Read the project in ${folder}. Nothing you write there is kept. ${PLAIN_COMMANDS}`,
  report: (folder) => `Read the code in ${folder}. It is a throwaway copy: nothing you write there becomes part of the result. ${PLAIN_COMMANDS}`,
  test: (folder) => `Check the code in ${folder}. It is a throwaway copy: do not fix the code, nothing you write there becomes part of the result. ${PLAIN_COMMANDS}`,
  review: (folder) => `Review the code in ${folder}. It is a throwaway copy: do not fix the code, nothing you write there becomes part of the result. ${PLAIN_COMMANDS}`,
};

export interface FlowBriefInput {
  stage: FlowAttemptStage;
  taskId: string;
  attemptId: string;
  criteriaVersion: number;
  /** Название карточки и полный текст запроса. */
  title: string;
  request: string;
  /** Папка копии этапа. */
  folder: string;
  /** Инструкция агента. */
  instructions: string;
  criteria: readonly { id: string; text: string }[];
  /** Замечания прошлой проверки или Return и подсказка человека. */
  remarks?: readonly string[];
  hint?: string;
  /** В папке уже лежит несданная работа остановленного разработчика; коммит, от которого её видно. */
  unfinished?: string;
  /** Разработчику одной части: какая она по счёту, что в ней, какие уже в его папке и какие слиты без неё. */
  part?: {
    title: string; criterionIds: readonly string[]; number: number; total: number; done: readonly string[]; merged?: readonly string[];
    /** Её уже делали, но работа не слилась: снимок и файлы, в которых разошлись. */
    conflict?: { sha: string; files: readonly string[] };
  };
  /** План архитектора: деление и разработка идут по нему. */
  plan?: string;
  /** Человек утверждает план до работы. */
  approvePlan?: boolean;
  /** Изменение обсуждают перед планом: об этом знают разбор и участники. */
  discussBeforePlan?: boolean;
  /** Выводы этого обсуждения: по ним пишут план. */
  findings?: FlowFindings;
  /** Отчёту: что сдали разработчики, по порядку. */
  handIns?: readonly string[];
  /** Что человек уже ответил команде об этой задаче. */
  answers?: readonly FlowAnswer[];
  /** Ревьюеру без тестов: критерии проверяет он. */
  judgesCriteria?: boolean;
  /** Разбору: из кого выбирать. */
  agents?: readonly FlowBriefAgent[];
  /** Анализ: кто из участников говорит и что уже сказано. Без `said` он даёт своё мнение вслепую. */
  talk?: { speaker: string; said?: readonly { speaker: string; text: string }[] };
  /** Изменение по выводам анализа: ответ, выбранный вариант и слова человека к нему. */
  decided?: { answer: string; option: { title: string; text: string } | null; note?: string | undefined };
}
export interface FlowAnswer { question: string; answer: string }
const ROLE_HINT = 'An agent whose role matches a stage (architect: plan and split; builder: develop; tester: test; reviewer: review; product: report; analyst: discussion) is your first choice for it, but it is only a hint: what the person asked for wins, and any available agent may take any stage.';
export interface FlowBriefAgent {
  id: string;
  name: string;
  description: string;
  vendor: string;
  role?: string;
  /** Почему сейчас не может работать; null — готов. */
  unavailable: string | null;
}

const section = (title: string, body: string): string => `## ${title}\n${body}`;

const answered = (answers: readonly FlowAnswer[]): string => answers.map(({ question, answer }) => `Question: ${question}\nAnswer: ${answer}`).join('\n\n');

/** Полный текст задания: он хранится в попытке, поэтому правка файла агента его не меняет. */
export function buildFlowBrief(input: FlowBriefInput): string {
  const ids = `taskId "${input.taskId}", attemptId "${input.attemptId}"`;
  const parts = [
    section('Your role', input.instructions.trim()),
    section('Task', `${input.title}\n\n${input.request}`),
  ];
  if (input.decided) {
    const { answer, option, note } = input.decided;
    parts.push(section('Decided after an analysis', [`A team already looked into this task and found: ${answer}`,
      `The person read the findings and asked to carry ${option === null ? 'them out' : `out this option: ${option.title}\n${option.text}`}`,
      ...(note ? [`The person added: ${note}`] : []),
      ...(input.stage === 'parse' ? ['So the route is "change", the title and the criteria are about this change, and there is nothing more to analyse.'] : [])].join('\n\n')));
  }
  if (input.criteria.length > 0) {
    parts.push(section(input.talk && !input.discussBeforePlan ? 'The answer must cover' : 'Criteria', input.criteria.map((criterion, i) => `${i + 1}. [${criterion.id}] ${criterion.text}`).join('\n')));
  }
  if (input.part) {
    const { title, criterionIds, number, total, done, merged = [], conflict } = input.part;
    parts.push(section('Your part', [`The task is done in ${total} parts. You do part ${number}: ${title}.`,
      ...(criterionIds.length > 0 ? [`It has to meet ${criterionIds.map((id) => `[${id}]`).join(', ')}.`] : []),
      ...(done.length > 0 ? [`Already in your folder: ${done.join('; ')}.`] : []),
      ...(merged.length > 0 ? [`Already done, but not in your folder: ${merged.join('; ')}. Do not do it again: your work will be merged with it.`] : []),
      ...(done.length + merged.length + 1 < total ? ['Leave the rest to the others: someone may be working on it right now in another folder.'] : []), 'The whole task is checked after the last part.'].join('\n')));
    if (conflict) {
      parts.push(section('Conflict', `This part was done once, but that work conflicts with the parts that are in your folder now, in: ${conflict.files.join(', ')}.
See it with \`git diff HEAD...${conflict.sha}\` and bring it into the current code so that the other parts keep working.`));
    }
  }
  if (input.discussBeforePlan) {
    parts.push(section('Discussion before the plan', input.stage === 'parse'
      ? `The person wants several agents to discuss a change before it is planned. If the task changes the project, the route is "analysis-change", not "change": \`stages\` list "discuss" two or three times, chosen as for an analysis, then "plan" and the other stages of a change. The criteria are those of the change. A question that changes nothing is still an "analysis".`
      : 'The team will make this change after the discussion: an architect reads the findings and writes the plan. So discuss how to do it, what can go wrong and what must not break, and do not do it yourself. The person does not choose between the options first: the architect starts from the one you advise.'));
  }
  if (input.findings) {
    const { answer, options, disagreements, unknown } = input.findings;
    parts.push(section('Findings of the discussion', [answer,
      ...(options.length > 0 ? [`Ways to do it, the one the team advises first:\n${options.map(({ title, text: words }) => `- ${title}: ${words}`).join('\n')}`] : []),
      ...(disagreements.length > 0 ? [`The team did not agree on:\n${disagreements.map((one) => `- ${one}`).join('\n')}`] : []),
      ...(unknown.length > 0 ? [`Nobody could find out:\n${unknown.map((one) => `- ${one}`).join('\n')}`] : []),
      'Start from this. If you take another way, say so and why.'].join('\n\n')));
  }
  if (input.plan) parts.push(section('Plan', input.plan));
  if (input.handIns?.length) parts.push(section('What the developers handed in', input.handIns.join('\n\n')));
  if (input.approvePlan) parts.push(section('Approval', 'The person approves the plan before any work. Ask with task_ask, `approval: true` and the whole plan in `text`; Parley offers them "Approve" or "Rework". Any answer but "Approve" says what to change: revise the plan and ask again. After "Approve", hand in with `summary` equal to the approved text. Other questions do not approve anything.'));
  if (input.unfinished) parts.push(section('Unfinished work', `The developer before you was stopped before handing in. What they had done is already in your folder: see it with \`git diff ${input.unfinished}...HEAD\`. Check it and go on from there.`));
  if (input.answers?.length) parts.push(section('Answers from the person', answered(input.answers)));
  if (input.remarks?.length) parts.push(section('Fix these', input.remarks.map((remark) => `- ${remark}`).join('\n')));
  if (input.hint) parts.push(section('Hint from the person', input.hint));
  if (input.talk) {
    const { speaker, said } = input.talk;
    parts.push(said === undefined
      ? section('Your turn', `You are ${speaker}. Other agents answer the same question separately. You do not see their answers yet, so give your own.`)
      : section('What was said', `You are ${speaker}. ${input.stage === 'findings' ? 'This is the whole discussion.' : 'Answer the others: what you agree with, what you do not and why, and what they missed. Do not repeat your own answer.'}\n\n${
        said.map(({ speaker: name, text: words }) => `### ${name}\n${words}`).join('\n\n')}`));
  }
  if (input.agents?.length) {
    parts.push(section('Agents to choose from', `Use the id before the brackets.${input.agents.some(({ role }) => role !== undefined) ? ` ${ROLE_HINT}` : ''}\n${input.agents.map(({ id, name, vendor, role, description, unavailable }) =>
      `- ${id} (${[...(name === id ? [] : [`"${name}"`]), ...(vendor === '' ? [] : [`vendor ${vendor}`]), ...(role === undefined ? [] : [`role ${role}`]), ...(unavailable === null ? [] : [`NOT AVAILABLE: ${unavailable}`])].join(', ')}): ${description}`).join('\n')}`));
  }
  parts.push(section('Where to work', WHERE[input.stage](input.folder)));
  const handIn = input.stage === 'review' && input.judgesCriteria
    ? `${HAND_IN.review}\nThere is no tester, so you also judge the criteria.\n${HAND_IN.test}`
    : input.stage === 'parse' && input.discussBeforePlan ? HAND_IN.parse.replace('"change"', '"analysis-change"') : HAND_IN[input.stage];
  parts.push(section('How to hand in', `Call task_submit with ${ids}, commandId "${input.attemptId}", criteriaVersion ${input.criteriaVersion}, \`summary\` and \`artifacts\` (file paths inside your folder, or []).
${handIn}
If task_submit returns errors, fix them and call it again. Your work counts only when task_submit accepts it.`));
  parts.push(section('How to ask', `If you cannot go on without the person, call task_ask with ${ids}, commandId "${input.attemptId}-q1" ("-q2" for your second question, and so on), \`text\` and, if you can, \`options\`. Then end your turn; the answer comes back to you.`));
  parts.push('Write everything the person reads in the language of their request.');
  return `${parts.join('\n\n')}\n`;
}

/** Что сказать той же сессии, когда её продолжают. Свой текст человека стоит после нашего: с дефиса сообщение не начнётся. */
export function flowFollowUp(why: { kind: 'remind' } | { kind: 'continue' | 'ask-again'; hint: string | null; answers?: readonly FlowAnswer[] } | { kind: 'answer'; question: string; answer: string }): string {
  if (why.kind === 'answer') return `The person answered your question.\n\nQuestion: ${why.question}\n\nAnswer: ${why.answer}\n\nGo on with your task and hand it in with task_submit.`;
  const hint = why.kind === 'remind' ? '' : `${why.answers?.length ? `\n\nThe person already answered you.\n\n${answered(why.answers)}` : ''}${why.hint === null ? '' : `\n\nHint from the person: ${why.hint}`}`;
  return why.kind !== 'continue'
    ? `Your turn ended without a hand-in. Do not start new work. Call task_submit now with what you have done.${hint}`
    : `Your work was interrupted. Check the state of your folder, then go on with the same task and hand it in with task_submit.${hint}`;
}

export interface FlowCheckInput {
  criterionId: string;
  verdict: FlowVerdict;
  expected?: string;
  actual?: string;
  reason?: string;
  evidence?: string;
}

export interface FlowSubmissionInput {
  stage: FlowAttemptStage;
  output?: unknown;
  checks?: unknown;
  /** ID действующих критериев задачи. */
  criteria: readonly string[];
  /** Ревью без тестов: вердикт по каждому критерию обязателен. Тестам он обязателен всегда, а ревью после тестов вердиктов не сдаёт. */
  judgesCriteria?: boolean;
}

export type FlowSubmission =
  | { ok: true; output: FlowProposalContent | FlowReviewOutput | FlowSplitOutput | FlowFindings | null; checks: FlowCheckInput[] }
  | { ok: false; errors: string[] };

type Report = (error: string) => void;

/** Объект ровно с этими полями; иначе ошибки и null. */
function record(value: unknown, at: string, fields: readonly string[], report: Report): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    report(`${at} must be an object.`);
    return null;
  }
  for (const key of Object.keys(value)) if (!fields.includes(key)) report(`${at} has an unknown field "${key}".`);
  return value as Record<string, unknown>;
}

function list(value: unknown, at: string, report: Report): unknown[] {
  if (Array.isArray(value)) return value;
  report(`${at} must be a list.`);
  return [];
}

function text(value: unknown, at: string, report: Report): void {
  if (typeof value !== 'string' || value.trim() === '') report(`${at} must be a non-empty string.`);
}

function choice(value: unknown, values: readonly string[], at: string, report: Report): void {
  if (!values.includes(value as string)) report(`${at} must be one of: ${values.join(', ')}.`);
}

function proposal(value: unknown, report: Report): void {
  const source = record(value, 'output', ['title', 'route', 'criteria', 'stages'], report);
  if (!source) return;
  text(source['title'], 'output.title', report);
  if (typeof source['title'] === 'string' && [...source['title']].length > FLOW_TITLE_MAX) {
    report(`output.title is longer than ${FLOW_TITLE_MAX} characters.`);
  }
  choice(source['route'], FLOW_ROUTES, 'output.route', report);
  const criteria = list(source['criteria'], 'output.criteria', report);
  const analysis = source['route'] === 'analysis';
  // У анализа условия не обязательны: ответа ждёт сам вопрос.
  if (!analysis && Array.isArray(source['criteria']) && criteria.length === 0) report('output.criteria must not be empty.');
  criteria.forEach((entry, i) => {
    const at = `output.criteria[${i}]`;
    const criterion = record(entry, at, ['text', 'author'], report);
    if (!criterion) return;
    text(criterion['text'], `${at}.text`, report);
    choice(criterion['author'], FLOW_AUTHORS, `${at}.author`, report);
  });
  const seen = new Set<unknown>();
  let talkers = 0;
  const stages = list(source['stages'], 'output.stages', report);
  stages.forEach((entry, i) => {
    const at = `output.stages[${i}]`;
    const stage = record(entry, at, ['stage', 'agent', 'spares', 'why', 'namedByHuman', 'approve'], report);
    if (!stage) return;
    const discussed = source['route'] === 'analysis-change';
    choice(stage['stage'], analysis ? ['discuss'] : [...(discussed ? ['discuss'] : []), ...FLOW_CHANGE_STAGES], `${at}.stage`, report);
    if (stage['stage'] === 'discuss') talkers += 1;
    else if (seen.has(stage['stage'])) report(`${at}.stage is listed twice.`);
    seen.add(stage['stage']);
    text(stage['agent'], `${at}.agent`, report);
    list(stage['spares'], `${at}.spares`, report).forEach((spare, j) => text(spare, `${at}.spares[${j}]`, report));
    if (typeof stage['why'] !== 'string') report(`${at}.why must be a string.`);
    if (typeof stage['namedByHuman'] !== 'boolean') report(`${at}.namedByHuman must be true or false.`);
    // Ставит настройка человека (`flow-commands`), сданное Оркестратором хост перезаписывает.
    if (stage['approve'] !== undefined && typeof stage['approve'] !== 'boolean') report(`${at}.approve must be true or false.`);
  });
  if (source['route'] !== 'change' && (talkers < FLOW_TALKERS.min || talkers > FLOW_TALKERS.max)) report(`output.stages must list "discuss" ${FLOW_TALKERS.min} or ${FLOW_TALKERS.max} times, once for each agent that takes part.`);
  if (!analysis && !seen.has('develop')) report('output.stages must include "develop".');
}

/** Деление: части по порядку зависимостей, каждый действующий критерий хотя бы в одной. */
function split(value: unknown, criteria: readonly string[], report: Report): void {
  const source = record(value, 'output', ['parts'], report);
  if (!source) return;
  const parts = list(source['parts'], 'output.parts', report);
  if (Array.isArray(source['parts']) && parts.length === 0) report('output.parts must not be empty.');
  const ids = new Set<unknown>();
  const covered = new Set<unknown>();
  let sound = true;
  parts.forEach((entry, i) => {
    const at = `output.parts[${i}]`;
    const part = record(entry, at, ['id', 'title', 'criterionIds', 'after'], report);
    if (!part) return void (sound = false);
    text(part['id'], `${at}.id`, report);
    text(part['title'], `${at}.title`, report);
    if (ids.has(part['id'])) report(`${at}.id is used twice.`);
    ids.add(part['id']);
    for (const id of list(part['criterionIds'], `${at}.criterionIds`, report)) {
      if (!criteria.includes(id as string)) report(`${at}.criterionIds has an unknown criterion "${String(id)}".`);
      covered.add(id);
    }
    if (!Array.isArray(part['after'])) sound = false;
    list(part['after'], `${at}.after`, report);
  });
  for (const id of criteria) if (!covered.has(id)) report(`No part has the criterion "${id}".`);
  if (sound && parts.length > 0 && flowPartOrder(parts as { id: string; after: string[] }[]) === null) report('output.parts: `after` names an unknown part or makes a cycle.');
}

function review(value: unknown, report: Report): void {
  const source = record(value, 'output', ['verdict', 'notes'], report);
  if (!source) return;
  choice(source['verdict'], ['approved', 'changes'], 'output.verdict', report);
  const notes = list(source['notes'], 'output.notes', report);
  notes.forEach((note, i) => text(note, `output.notes[${i}]`, report));
  if (source['verdict'] === 'changes' && Array.isArray(source['notes']) && notes.length === 0) {
    report('output.notes must not be empty when the verdict is "changes".');
  }
}

function findings(value: unknown, report: Report): void {
  const source = record(value, 'output', ['answer', 'options', 'disagreements', 'unknown'], report);
  if (!source) return;
  text(source['answer'], 'output.answer', report);
  list(source['options'], 'output.options', report).forEach((entry, i) => {
    const option = record(entry, `output.options[${i}]`, ['title', 'text'], report);
    for (const field of option ? ['title', 'text'] : []) text(option![field], `output.options[${i}].${field}`, report);
  });
  for (const field of ['disagreements', 'unknown']) list(source[field], `output.${field}`, report).forEach((entry, i) => text(entry, `output.${field}[${i}]`, report));
}

function checksOf(value: unknown, input: FlowSubmissionInput, report: Report): void {
  const judged = new Set<unknown>();
  list(value, 'checks', report).forEach((entry, i) => {
    const at = `checks[${i}]`;
    const check = record(entry, at, ['criterionId', 'verdict', 'expected', 'actual', 'reason', 'evidence'], report);
    if (!check) return;
    const id = check['criterionId'];
    if (!input.criteria.includes(id as string)) report(`${at}.criterionId is not a criterion of this task.`);
    else if (judged.has(id)) report(`${at}.criterionId "${String(id)}" has two verdicts.`);
    judged.add(id);
    choice(check['verdict'], FLOW_VERDICTS, `${at}.verdict`, report);
    for (const field of ['expected', 'actual', 'reason', 'evidence']) {
      if (check[field] !== undefined) text(check[field], `${at}.${field}`, report);
    }
    const required = check['verdict'] === 'fail' ? ['expected', 'actual'] : check['verdict'] === 'not-checked' ? ['reason'] : [];
    for (const field of required) if (check[field] === undefined) report(`${at}.${field} is required for "${String(check['verdict'])}".`);
  });
  for (const id of input.criteria) if (!judged.has(id)) report(`checks has no verdict for criterion "${id}".`);
}

/** Разбор сдачи этапа. Все ошибки разом: их исправляет та же сессия (§5.5). */
export function parseFlowSubmission(input: FlowSubmissionInput): FlowSubmission {
  const errors: string[] = [];
  const report: Report = (error) => void errors.push(error);
  const { stage } = input;

  if (stage === 'parse') proposal(input.output, report);
  else if (stage === 'review') review(input.output, report);
  else if (stage === 'findings') findings(input.output, report);
  else if (stage === 'split') split(input.output, input.criteria, report);
  else if (input.output !== undefined) report(`Stage "${stage}" takes no output.`);

  if (stage === 'test' || stage === 'review') {
    if (stage === 'test' || input.judgesCriteria === true) checksOf(input.checks ?? [], input, report);
    else if (input.checks !== undefined) report('This task has a test stage, so the review takes no checks. Put what must change in output.notes with the verdict "changes".');
  } else if (input.checks !== undefined) report(`Stage "${stage}" takes no checks.`);

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    output: (input.output ?? null) as FlowProposalContent | FlowReviewOutput | FlowSplitOutput | FlowFindings | null,
    checks: (input.checks ?? []) as FlowCheckInput[],
  };
}
