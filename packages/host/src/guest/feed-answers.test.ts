import { expect, it } from 'vitest';
import type { FeedItem } from '@parley/protocol';
import { createFeedAnswers } from './feed-answers.js';

const at = '2030-01-01T00:00:00.000Z';
const prompt = (id: string, text: string) => ({ kind: 'prompt', id, text, images: 0, at }) as FeedItem;
const text = (id: string, value: string) => ({ kind: 'text', id, text: value, at }) as FeedItem;
const turn = (id: string, extra: Record<string, unknown> = {}) => ({ kind: 'turn', id, durationMs: 1, at, ...extra }) as FeedItem;
const error = (id: string, extra: Record<string, unknown> = {}) => ({ kind: 'error', id, message: 'boom', at, ...extra }) as FeedItem;

function rig() {
  const events: Array<Record<string, unknown>> = [];
  return { events, answers: createFeedAnswers(body => events.push(body)) };
}
/** The events with each `prompt_id` named by the order it first appeared in: the ids themselves are random. */
const named = (events: Array<Record<string, unknown>>) => {
  const ids = [...new Set(events.map(event => event.prompt_id))];
  return events.map(event => ({ ...event, prompt_id: `n${ids.indexOf(event.prompt_id)}` }));
};

it('tells a prompt once and its end once, with the last thing the agent said', () => {
  const { events, answers } = rig();
  answers.apply([prompt('p1', 'q')], []);
  answers.apply([text('t1', 'draft')], []);
  answers.apply([text('t1', 'draft and more')], []);
  answers.apply([turn('e1')], []);
  answers.apply([turn('e1')], []);
  expect(named(events)).toEqual([
    { hook_event_name: 'UserPromptSubmit', prompt_id: 'n0', prompt: 'q' },
    { hook_event_name: 'Stop', prompt_id: 'n0', last_assistant_message: 'draft and more' },
  ]);
});

it('keeps two turns apart and ignores tools and a retried error', () => {
  const { events, answers } = rig();
  answers.apply([prompt('p1', 'a'), error('r1', { retry: { attempt: 1 } }), text('t1', 'one'), turn('e1')], []);
  answers.apply([prompt('p2', 'b'), text('t2', 'two'), turn('e2')], []);
  expect(named(events).map(event => [event.hook_event_name, event.prompt_id, event.last_assistant_message])).toEqual([
    ['UserPromptSubmit', 'n0', undefined], ['Stop', 'n0', 'one'], ['UserPromptSubmit', 'n1', undefined], ['Stop', 'n1', 'two'],
  ]);
});

it('an interrupted turn, and a failed one without an answer, end as a failure', () => {
  const { events, answers } = rig();
  answers.apply([prompt('p1', 'a'), text('t1', 'half'), turn('e1', { interrupted: true })], []);
  answers.apply([prompt('p2', 'b'), error('x1'), turn('e2')], []);
  expect(named(events).filter(event => event.hook_event_name === 'StopFailure')).toEqual([
    { hook_event_name: 'StopFailure', prompt_id: 'n0', error: 'interrupted' },
    { hook_event_name: 'StopFailure', prompt_id: 'n1', error: 'provider' },
  ]);
});

it('a snapshot that arrives late is not told twice, and a delta that came first stays', () => {
  const { events, answers } = rig();
  answers.apply([prompt('p2', 'b')], []);
  answers.prime([prompt('p1', 'a'), text('t1', 'one'), turn('e1'), prompt('p2', 'b')]);
  answers.apply([text('t2', 'two'), turn('e2')], []);
  expect(named(events).map(event => [event.hook_event_name, event.prompt_id])).toEqual([
    ['UserPromptSubmit', 'n0'], ['UserPromptSubmit', 'n1'], ['Stop', 'n1'], ['Stop', 'n0'],
  ]);
});

it('tells each prompt under an id of its own: the feed counter starting again does not repeat one', () => {
  const { events, answers } = rig();
  answers.apply([prompt('p#1', 'one'), text('t#2', 'first'), turn('e#3')], []);
  // The feed was read anew (another transcript): the same ids stand for other prompts.
  answers.apply([prompt('p#1', 'two'), text('t#2', 'second'), turn('e#3')], []);
  const told = events.map(event => [event.hook_event_name, event.prompt_id, event.last_assistant_message ?? event.prompt]);
  expect(told.map(row => row[0])).toEqual(['UserPromptSubmit', 'Stop', 'UserPromptSubmit', 'Stop']);
  expect(told[0]![1]).toBe(told[1]![1]);
  expect(told[2]![1]).toBe(told[3]![1]);
  expect(told[0]![1]).not.toBe(told[2]![1]);
  expect(told.map(row => row[2])).toEqual(['one', 'first', 'two', 'second']);
});

it('a second reader of the same session starts with ids of its own', () => {
  const first = rig(), second = rig();
  first.answers.apply([prompt('p#1', 'q')], []);
  second.answers.apply([prompt('p#1', 'q')], []);
  expect(first.events[0]!.prompt_id).not.toBe(second.events[0]!.prompt_id);
});

it('skips the prompts a resumed transcript retells from before this process began', () => {
  const events: Array<Record<string, unknown>> = [];
  const answers = createFeedAnswers(body => events.push(body), Date.parse(at) + 1001);
  // Within the second of slack: a journal that keeps whole seconds still counts this prompt as this process's own.
  const later = new Date(Date.parse(at) + 2).toISOString();
  answers.prime([prompt('p1', 'old task'), text('t1', 'old answer'), turn('e1'),
    { kind: 'prompt', id: 'p2', text: 'new', images: 0, at: later } as FeedItem, { kind: 'turn', id: 'e2', durationMs: 1, at: later } as FeedItem]);
  expect(named(events)).toEqual([
    { hook_event_name: 'UserPromptSubmit', prompt_id: 'n0', prompt: 'new' },
    { hook_event_name: 'Stop', prompt_id: 'n0', last_assistant_message: '' },
  ]);
});

it('never closes a new prompt with the answer of a skipped one whose id a feed read anew reuses', () => {
  const events: Array<Record<string, unknown>> = [];
  const answers = createFeedAnswers(body => events.push(body), Date.parse(at) + 60_000);
  answers.prime([prompt('p1', 'old question'), text('t1', 'OLD PRIVATE ANSWER'), turn('e1')]);
  expect(events).toEqual([]);
  const later = new Date(Date.parse(at) + 65_000).toISOString();
  answers.apply([{ kind: 'prompt', id: 'p1', text: 'new question', images: 0, at: later } as FeedItem], []);
  expect(named(events)).toEqual([{ hook_event_name: 'UserPromptSubmit', prompt_id: 'n0', prompt: 'new question' }]);
});
