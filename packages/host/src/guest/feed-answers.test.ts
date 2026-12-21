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

it('tells a prompt once and its end once, with the last thing the agent said', () => {
  const { events, answers } = rig();
  answers.apply([prompt('p1', 'q')], []);
  answers.apply([text('t1', 'draft')], []);
  answers.apply([text('t1', 'draft and more')], []);
  answers.apply([turn('e1')], []);
  answers.apply([turn('e1')], []);
  expect(events).toEqual([
    { hook_event_name: 'UserPromptSubmit', prompt_id: 'p1', prompt: 'q' },
    { hook_event_name: 'Stop', prompt_id: 'p1', last_assistant_message: 'draft and more' },
  ]);
});

it('keeps two turns apart and ignores tools and a retried error', () => {
  const { events, answers } = rig();
  answers.apply([prompt('p1', 'a'), error('r1', { retry: { attempt: 1 } }), text('t1', 'one'), turn('e1')], []);
  answers.apply([prompt('p2', 'b'), text('t2', 'two'), turn('e2')], []);
  expect(events.map(event => [event.hook_event_name, event.prompt_id, event.last_assistant_message])).toEqual([
    ['UserPromptSubmit', 'p1', undefined], ['Stop', 'p1', 'one'], ['UserPromptSubmit', 'p2', undefined], ['Stop', 'p2', 'two'],
  ]);
});

it('an interrupted turn, and a failed one without an answer, end as a failure', () => {
  const { events, answers } = rig();
  answers.apply([prompt('p1', 'a'), text('t1', 'half'), turn('e1', { interrupted: true })], []);
  answers.apply([prompt('p2', 'b'), error('x1'), turn('e2')], []);
  expect(events.filter(event => event.hook_event_name === 'StopFailure')).toEqual([
    { hook_event_name: 'StopFailure', prompt_id: 'p1', error: 'interrupted' },
    { hook_event_name: 'StopFailure', prompt_id: 'p2', error: 'provider' },
  ]);
});

it('a snapshot that arrives late is not told twice, and a delta that came first stays', () => {
  const { events, answers } = rig();
  answers.apply([prompt('p2', 'b')], []);
  answers.prime([prompt('p1', 'a'), text('t1', 'one'), turn('e1'), prompt('p2', 'b')]);
  answers.apply([text('t2', 'two'), turn('e2')], []);
  expect(events.map(event => [event.hook_event_name, event.prompt_id])).toEqual([
    ['UserPromptSubmit', 'p2'], ['UserPromptSubmit', 'p1'], ['Stop', 'p1'], ['Stop', 'p2'],
  ]);
});
