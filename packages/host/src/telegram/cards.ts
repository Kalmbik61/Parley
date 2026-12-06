/** Карточки бота: тексты HTML и inline-клавиатуры. Чистые функции — отправку и состояние ведёт сервис. */

import type { AppLocale } from '@parley/core/i18n';
import { cardDetail } from '@parley/core/card-gist';
import type { FeedCard, FeedDecision, FeedPermissionCard, FeedPermissionOption, FeedQuestionCard, Proposal } from '@parley/core';
import type { ActionVerb, AssistantProposal, ConsentCard } from '@parley/protocol';
import { CALLBACK_CODES } from './callbacks.js';
import { clipText, escapeHtml } from './format.js';
import { telegramButtons, telegramTexts } from './texts.js';
import type { InlineKeyboard } from './types.js';

export interface CardMeta {
  sessionName: string;
  /** `Parley · my_harnas`. */
  where: string;
  projectPath: string;
  shortId: string;
  /** `false` у Codex без хуков: ответить можно только на Mac. */
  buttons: boolean;
}

const BUTTON_MAX = 64;
const DETAIL_MAX = 1500;
/** Карточка помощника целиком: запас до 4096 знаков Telegram остаётся под квитанцию. */
export const ASSISTANT_CARD_MAX = 4000;
/** Ступени сжатия карточки `actions`, когда она не влезает. */
const STEP_TEXT_SHORT = 100;
const STEP_LINE_MAX = 120;

const pre = (text: string, locale: AppLocale, max = DETAIL_MAX): string => `<pre>${escapeHtml(clipText(text, max, locale))}</pre>`;
const button = (text: string, data: string): { text: string; callback_data: string } => ({ text, callback_data: data });
const pc1 = (shortId: string, code: string): string => `pc1:${shortId}:${code}`;
const label = (text: string): string => (text.length > BUTTON_MAX ? `${text.slice(0, BUTTON_MAX - 1)}…` : text);

/**
 * Варианты вопроса, которые бот показывает, с индексом в `options`. У Kimi последняя строка `Other` добавлена хостом
 * (`kimiQuestionMenu`): по ней хост лишь открывает редактор в терминале, а у телефона терминала нет.
 */
function shownQuestionOptions(card: FeedQuestionCard, question: number): Array<{ option: FeedQuestionCard['questions'][number]['options'][number]; index: number }> {
  const options = card.questions[question]?.options ?? [];
  const hideLast = card.cardId.startsWith('kimi:') && options.at(-1)?.label === 'Other';
  return options.flatMap((option, index) => (hideLast && index === options.length - 1 ? [] : [{ option, index }]));
}

/** Вопрос с индексом `question`: сам вопрос и варианты построчно. */
function questionBlock(card: FeedQuestionCard, question: number): string | null {
  const item = card.questions[question];
  if (item === undefined) return null;
  return [item.question, ...shownQuestionOptions(card, question).map(({ option }) => `- ${option.label}`)].join('\n');
}

export function questionKeyboard(card: FeedQuestionCard, shortId: string, question: number, locale: AppLocale = 'en'): InlineKeyboard {
  const B = telegramButtons(locale);
  const item = card.questions[question];
  const rows = shownQuestionOptions(card, question).map(({ option, index }) => [button(label(option.label), pc1(shortId, CALLBACK_CODES.option(index)))]);
  // Структурный вопрос принимает только свои варианты: своего ответа у поля нет.
  return item?.field === undefined ? [...rows, [button(B.other, pc1(shortId, CALLBACK_CODES.other))]] : rows;
}

/**
 * Варианты разрешения провайдера, которые бот показывает, с индексом в `permissionOptions`. Kimi «Reject with feedback»
 * (`reject_always`) хост намеренно оставляет терминалу. Пусто — у карточки нет вариантов провайдера.
 */
function shownPermissionOptions(card: FeedPermissionCard): Array<{ option: FeedPermissionOption; index: number }> {
  const hidden = card.cardId.startsWith('kimi:');
  return (card.permissionOptions ?? []).flatMap((option, index) => (hidden && option.kind === 'reject_always' ? [] : [{ option, index }]));
}

const hasProviderOptions = (card: FeedPermissionCard): boolean => (card.permissionOptions?.length ?? 0) > 0;

/** Может ли Telegram ответить на карточку: иначе она уходит без кнопок, ответ — у Mac. */
export function canAnswerInTelegram(card: FeedCard): boolean {
  if (card.kind === 'permission') return !hasProviderOptions(card) || shownPermissionOptions(card).length > 0;
  if (card.kind === 'plan') return card.review === undefined;
  return card.questions.every((item) => item.field === undefined || (item.field.type === 'choice' && !item.multiSelect));
}

/**
 * Итоговое решение по вопросу с полями: `values[field.id]` — `value ?? label` варианта, чья подпись равна ответу
 * (как в окне). Карточка без полей и чужое решение возвращаются как есть.
 */
export function withFieldValues(card: FeedCard, decision: FeedDecision): FeedDecision {
  if (card.kind !== 'question' || decision.kind !== 'question') return decision;
  const values: NonNullable<Extract<FeedDecision, { kind: 'question' }>['values']> = {};
  for (const item of card.questions) {
    const answer = decision.answers[item.question];
    const option = item.field === undefined || answer === undefined ? undefined : item.options.find((candidate) => candidate.label === answer);
    if (item.field !== undefined && option !== undefined) values[item.field.id] = option.value ?? option.label;
  }
  return Object.keys(values).length === 0 ? decision : { ...decision, values };
}

function feedKeyboard(card: FeedCard, shortId: string, question: number, locale: AppLocale): InlineKeyboard {
  const B = telegramButtons(locale);
  if (card.kind === 'permission' && hasProviderOptions(card)) {
    return shownPermissionOptions(card).map(({ option, index }) => [button(label(option.name), pc1(shortId, CALLBACK_CODES.permissionOption(index)))]);
  }
  if (card.kind === 'permission') {
    const row = [button(B.allow, pc1(shortId, CALLBACK_CODES.allow)), button(B.deny, pc1(shortId, CALLBACK_CODES.deny))];
    return card.suggestions.length > 0 ? [row, [button(B.allowAlways, pc1(shortId, CALLBACK_CODES.allowAlways))]] : [row];
  }
  if (card.kind === 'plan') {
    return [[button(B.accept, pc1(shortId, CALLBACK_CODES.planAuto))], [button(B.approveEach, pc1(shortId, CALLBACK_CODES.planManual))]];
  }
  return questionKeyboard(card, shortId, question, locale);
}

export function feedCardMessage(card: FeedCard, meta: CardMeta, question = 0, locale: AppLocale = 'en'): { text: string; keyboard: InlineKeyboard | null } {
  const T = telegramTexts(locale);
  let title: string;
  let detail: string | null;
  if (card.kind === 'permission') {
    title = T.permissionTitle(card.toolName);
    detail = cardDetail(card, DETAIL_MAX);
  } else if (card.kind === 'plan') {
    title = T.planTitle;
    detail = cardDetail(card, DETAIL_MAX);
  } else {
    title = card.questions.length > 1 ? T.questionOf(question + 1, card.questions.length) : T.questionTitle;
    detail = questionBlock(card, question);
  }
  const lines = [`<b>${escapeHtml(meta.sessionName)}</b> · ${escapeHtml(meta.where)}`, escapeHtml(title)];
  if (detail !== null) lines.push(pre(detail, locale));
  if (!meta.buttons) {
    lines.push(escapeHtml(T.waitingAtMac(meta.sessionName)));
    return { text: lines.join('\n'), keyboard: null };
  }
  lines.push(escapeHtml(T.expiresWithTurn));
  return { text: lines.join('\n'), keyboard: feedKeyboard(card, meta.shortId, question, locale) };
}

export function roomCardMessage(input: { roomTitle: string; where: string; proposal: Proposal; shortId: string }, locale: AppLocale = 'en'): { text: string; keyboard: InlineKeyboard } {
  const T = telegramTexts(locale);
  const B = telegramButtons(locale);
  const { proposal } = input;
  const title = proposal.kind === 'completion' ? T.completionTitle : T.decisionTitle;
  const lines = [`<b>${escapeHtml(input.roomTitle)}</b> · ${escapeHtml(input.where)}`, escapeHtml(`${title} · ${proposal.from}${proposal.rev > 0 ? ` · ${T.revised}` : ''}`), pre(proposal.text, locale)];
  return {
    text: lines.join('\n'),
    keyboard: [[button(B.acceptDecision, pc1(input.shortId, CALLBACK_CODES.accept)), button(B.returnNote, pc1(input.shortId, CALLBACK_CODES.returnNote))]],
  };
}

/**
 * Карточка согласия (спека 2026-10-21, 4.4): на папку — Trust и Deny, просьба агента продолжить сессию на другом
 * провайдере — Allow и Deny; коды те же `a` и `d`, что у разрешения в ленте.
 */
export function consentCardMessage(input: { card: Exclude<ConsentCard, { kind: 'project-mcp' | 'mcp-call' | 'mcp-elicitation' }>; projectName: string; requestedByLabel: string; shortId: string }, locale: AppLocale = 'en'): { text: string; keyboard: InlineKeyboard } {
  const T = telegramTexts(locale);
  const B = telegramButtons(locale);
  const { card } = input;
  const lines =
    card.kind === 'agent-switch'
      ? [
          `<b>${escapeHtml(T.switchTitle)}</b>`,
          escapeHtml(T.switchAsks(card)),
          // Смена роли — своей строкой (спека 2026-11-12, 2.4).
          ...(card.roleChange === undefined ? [] : [escapeHtml(card.roleChange.text)]),
          escapeHtml(T.consentRequestedBy(input.requestedByLabel, input.projectName)),
        ]
      : [`<b>${escapeHtml(T.consentTitle)}</b>`, escapeHtml(card.folder), escapeHtml(T.consentRequestedBy(input.requestedByLabel, input.projectName))];
  return {
    text: lines.join('\n'),
    keyboard: [[button(card.kind === 'agent-switch' ? B.allow : B.trust, pc1(input.shortId, CALLBACK_CODES.allow)), button(B.deny, pc1(input.shortId, CALLBACK_CODES.deny))]],
  };
}

function decisionVerb(decision: FeedDecision, B: ReturnType<typeof telegramButtons>): string {
  if (decision.kind === 'permission') return decision.behavior === 'deny' ? B.deny : B.allow;
  if (decision.kind === 'question') return B.answer;
  return decision.choice === 'manual' ? B.approveEach : B.accept;
}

/** Подпись кнопки подтверждения — те же слова, что у карточки помощника в окне. */
function confirmLabel(proposal: AssistantProposal, B: ReturnType<typeof telegramButtons>): string {
  switch (proposal.action) {
    case 'room':
      return B.create;
    case 'decision': {
      const { decision } = proposal;
      if (decision.kind === 'permission') return decision.behavior === 'deny' ? B.deny : decision.always === true ? B.allowAlways : B.allow;
      return decision.kind === 'question' ? B.answer : decision.choice === 'manual' ? B.approveEach : B.accept;
    }
    case 'room-decision':
      return proposal.choice === 'accept' ? B.acceptDecision : B.return;
    case 'actions': {
      const only = proposal.steps.length === 1 ? proposal.steps[0] : undefined;
      return only === undefined ? B.doAll(proposal.steps.length) : verbLabel(only.verb, B);
    }
    default:
      return 'wake' in proposal && proposal.wake ? B.wakeAndSend : B.send;
  }
}

/** Кнопка карточки из одного шага — глагол шага, как на острове. */
function verbLabel(verb: ActionVerb, B: ReturnType<typeof telegramButtons>): string {
  switch (verb) {
    case 'create_work':
    case 'create_session':
    case 'create_room':
      return B.create;
    case 'wake':
      return B.wake;
    case 'interrupt':
      return B.stop;
    case 'sleep':
      return B.putToSleep;
    case 'close':
      return B.close;
    case 'add_to_room':
      return B.add;
    case 'message':
      return B.send;
  }
}

/** Заголовок плана и шаги. `textMax` — до скольких знаков резать текст шага (`null` — текстов нет), `lineMax` — строки шагов (`null` — как есть). */
function planLines(proposal: Extract<AssistantProposal, { action: 'actions' }>, textMax: number | null, lineMax: number | null, locale: AppLocale): string[] {
  const T = telegramTexts(locale);
  const out = [escapeHtml(T.assistantPlan(proposal.where))];
  proposal.steps.forEach((step, index) => {
    const line = lineMax !== null && step.line.length > lineMax ? `${step.line.slice(0, lineMax - 1)}…` : step.line;
    // Предупреждение дописывается после среза строки: оно не должно потеряться.
    out.push(`<b>${index + 1}.</b> ${escapeHtml(line)}${step.danger ? escapeHtml(` — ${T.closesForGood}`) : ''}`);
    if (step.text !== null && textMax !== null) out.push(pre(step.text, locale, textMax));
  });
  return out;
}

/** План целиком; не влез в `ASSISTANT_CARD_MAX` — тексты шагов режутся, затем пропадают, затем режутся строки. */
function actionsBody(proposal: Extract<AssistantProposal, { action: 'actions' }>, locale: AppLocale): string[] {
  const tiers: Array<[number | null, number | null]> = [
    [DETAIL_MAX, null],
    [STEP_TEXT_SHORT, null],
    [null, null],
    [null, STEP_LINE_MAX],
  ];
  let body: string[] = [];
  for (const [textMax, lineMax] of tiers) {
    body = planLines(proposal, textMax, lineMax, locale);
    if (body.join('\n').length <= ASSISTANT_CARD_MAX) break;
  }
  return body;
}

function assistantBody(proposal: AssistantProposal, locale: AppLocale): string[] {
  const T = telegramTexts(locale);
  switch (proposal.action) {
    case 'room':
      return [
        escapeHtml(T.assistantNewRoom(proposal.where)),
        escapeHtml(T.assistantRoomLine(proposal.title, proposal.members.join(', '), proposal.lead)),
        ...(proposal.task === null ? [] : [pre(proposal.task, locale)]),
      ];
    case 'decision': {
      const verb = decisionVerb(proposal.decision, telegramButtons(locale));
      const head = proposal.decision.kind === 'plan' ? T.assistantPlanTitle(verb, proposal.target) : T.assistantAskTitle(verb, proposal.target);
      return [
        escapeHtml(head),
        escapeHtml(proposal.card.summary),
        ...(proposal.card.detail === null ? [] : [pre(proposal.card.detail, locale)]),
        ...(proposal.decision.kind === 'question'
          ? Object.entries(proposal.decision.answers).map(([question, answer]) => escapeHtml(T.assistantAnswerLine(question.split('\n')[0] ?? '', answer)))
          : []),
      ];
    }
    case 'room-decision':
      return [
        escapeHtml(proposal.choice === 'accept' ? T.assistantAcceptDecision(proposal.target) : T.assistantReturnDecision(proposal.proposal.from)),
        pre(proposal.proposal.text, locale),
        ...(proposal.note === null ? [] : [escapeHtml(T.assistantNote(proposal.note))]),
      ];
    case 'actions':
      return actionsBody(proposal, locale);
    default:
      return [escapeHtml(T.assistantTo(proposal.target, proposal.where)), pre(proposal.text, locale)];
  }
}

export function assistantCardMessage(proposal: AssistantProposal, locale: AppLocale = 'en'): { text: string; keyboard: InlineKeyboard } {
  const B = telegramButtons(locale);
  return {
    text: assistantBody(proposal, locale).join('\n'),
    keyboard: [[button(confirmLabel(proposal, B), `pa1:${proposal.id}:send`), button(B.cancel, `pa1:${proposal.id}:cancel`)]],
  };
}

/** Текст карточки без кнопок, пустая строка и строка итога. */
export function receiptText(originalHtml: string, line: string): string {
  return `${originalHtml}\n\n${line}`;
}

/**
 * Код кнопки → решение ленты. `question` — вопрос, на который нажали (у карточки с несколькими вопросами);
 * `o` без `answer` → `'other'` (сервис ждёт текст ответом), с `answer` — готовый ответ своими словами.
 * Код не из этой карточки → `null`.
 */
export function feedDecisionFor(card: FeedCard, code: string, answer?: string, question = 0): FeedDecision | 'other' | null {
  if (card.kind === 'permission' && hasProviderOptions(card)) {
    const match = /^x(\d+)$/.exec(code);
    const shown = match === null ? undefined : shownPermissionOptions(card).find(({ index }) => index === Number(match[1]));
    if (shown === undefined) return null;
    return { kind: 'permission', behavior: shown.option.kind.startsWith('allow_') ? 'allow' : 'deny', optionId: shown.option.optionId };
  }
  if (card.kind === 'permission') {
    if (code === CALLBACK_CODES.allow) return { kind: 'permission', behavior: 'allow' };
    if (code === CALLBACK_CODES.allowAlways) return card.suggestions.length > 0 ? { kind: 'permission', behavior: 'allow', always: true } : null;
    if (code === CALLBACK_CODES.deny) return { kind: 'permission', behavior: 'deny' };
    return null;
  }
  if (card.kind === 'plan') {
    if (code === CALLBACK_CODES.planAuto) return { kind: 'plan', choice: 'auto-accept' };
    if (code === CALLBACK_CODES.planManual) return { kind: 'plan', choice: 'manual' };
    return null;
  }
  const item = card.questions[question];
  if (item === undefined) return null;
  if (code === CALLBACK_CODES.other) return item.field !== undefined ? null : answer === undefined ? 'other' : { kind: 'question', answers: { [item.question]: answer } };
  const match = /^q(\d+)$/.exec(code);
  const option = match === null ? undefined : shownQuestionOptions(card, question).find(({ index }) => index === Number(match[1]))?.option;
  return option === undefined ? null : { kind: 'question', answers: { [item.question]: option.label } };
}
