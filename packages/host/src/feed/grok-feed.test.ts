import { emptyFeedState, type FeedTool } from '@parley/core';
import { describe, expect, it } from 'vitest';
import type { GrokSessionUpdate } from '../grok/transport.js';
import { grokUpdate, type GrokFeedRun } from './grok-feed.js';

const at = '2026-12-01T00:00:00.000Z';

function run(): GrokFeedRun {
  return {
    id: 'run-1',
    sessionId: 'sess',
    seen: new Set(),
    pending: new Map(),
    textId: undefined,
    promptActive: false,
    turnSeq: 0,
  };
}

function frame(update: GrokSessionUpdate['update']): GrokSessionUpdate {
  return { sessionId: 'sess', phase: 'live', update };
}

function toolOf(state = emptyFeedState(), event: GrokSessionUpdate, feedRun = run()): FeedTool {
  const next = grokUpdate(state, feedRun, event, at);
  const tool = next?.state.items.find((item) => item.kind === 'tool');
  if (tool?.kind !== 'tool') throw new Error('expected a tool row');
  return tool;
}

describe('grokUpdate diff blocks', () => {
  it('stores hunks and summarizes the path, not the bodies', () => {
    const tool = toolOf(emptyFeedState(), frame({
      sessionUpdate: 'tool_call_update',
      status: 'completed',
      toolCallId: 'call-1',
      content: [{ type: 'diff', path: 'notes.md', oldText: 'before\n', newText: 'after\n' }],
      rawOutput: { old_string: 'before', new_string: 'after' },
    }));
    expect(tool.status).toBe('done');
    expect(tool.patch?.some((hunk) => hunk.lines.some((line) => line.startsWith('-')))).toBe(true);
    expect(tool.patch?.some((hunk) => hunk.lines.some((line) => line.startsWith('+')))).toBe(true);
    expect(tool.response?.text).toContain('notes.md');
    expect(tool.response?.text).not.toContain('before');
    expect(tool.response?.text).not.toContain('after');
  });

  it('sets the patch on a running tool_call and keeps it when a later frame has no diff', () => {
    const feedRun = run();
    let state = emptyFeedState();
    const started = grokUpdate(state, feedRun, frame({
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      content: [{ type: 'diff', path: 'notes.md', oldText: 'before\n', newText: 'after\n' }],
    }), at);
    state = started!.state;
    const running = state.items.find((item) => item.kind === 'tool');
    expect(running?.kind === 'tool' && running.status).toBe('running');
    expect(running?.kind === 'tool' ? running.patch?.some((hunk) => hunk.lines.some((line) => line.startsWith('-'))) : false).toBe(true);
    const finished = toolOf(state, frame({
      sessionUpdate: 'tool_call_update',
      status: 'completed',
      toolCallId: 'call-1',
      content: [{ type: 'content', content: { type: 'text', text: 'wrote notes' } }],
      rawOutput: { old_string: 'before', new_string: 'after' },
    }), feedRun);
    expect(finished.response?.text).toContain('wrote notes');
    expect(finished.response?.text).not.toContain('before');
    expect(finished.patch?.some((hunk) => hunk.lines.some((line) => line.startsWith('+')))).toBe(true);
  });

  it('accepts a diff nested under block.content', () => {
    const tool = toolOf(emptyFeedState(), frame({
      sessionUpdate: 'tool_call_update',
      status: 'completed',
      toolCallId: 'call-2',
      content: [{ type: 'content', content: { type: 'diff', path: 'notes.md', oldText: 'before\n', newText: 'after\n' } }],
    }));
    expect(tool.response?.text).toBe('notes.md');
    expect(tool.patch?.[0]?.lines).toEqual(expect.arrayContaining([expect.stringMatching(/^-/), expect.stringMatching(/^\+/)]));
  });
});
