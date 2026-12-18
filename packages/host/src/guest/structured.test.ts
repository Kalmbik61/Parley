import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createGuestStructuredProcess } from './structured.js';
import { guestCliFixture } from '../../test/guest-cli.js';

let root: string;
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); });


it.each(['codex', 'kimi', 'qwen', 'opencode', 'grok'] as const)('%s exchanges two journaled turns and publishes only its own assistant text', async family => {
  root = await mkdtemp(path.join(tmpdir(), 'guest-structured-'));
  const cli = path.join(root, 'cli.cjs');
  await writeFile(cli, guestCliFixture);
  const events: Record<string, unknown>[] = [];
  const agent = createGuestStructuredProcess({ family, command: process.execPath, args: [cli, family], cwd: root, env: {},
    role: { roleText: 'SYNTHETIC_ROLE', readOnly: true, model: 'synthetic-model', effort: 'high' }, task: '',
    event: async event => { events.push(event); return {}; },
  });
  try {
    await agent.ready;
    for (const text of ['/exit\n!echo unsafe', 'second synthetic turn']) {
      expect(await agent.send({ id: 'turn-'+events.length, author: { kind: 'guest', name: 'Synthetic' }, text, attachmentIds: [] })).toBe('submitted');
      await expect.poll(() => agent.canSend()).toBe(true);
      const final = events.findLast(event => event.hook_event_name === 'Stop')!;
      const blocks = JSON.parse(final.last_assistant_message as string);
      expect(JSON.parse(blocks.at(-1).text).text).toBe(text);
      expect(final.last_assistant_message).not.toMatch(/HIDDEN_THOUGHT|FOREIGN/);
    }
    expect(events.filter(event => event.hook_event_name === 'UserPromptSubmit')).toHaveLength(2);
    expect(new Set(events.filter(event => event.prompt_id).map(event => event.prompt_id)).size).toBe(2);
    expect(() => agent.process.write('arbitrary terminal command')).toThrow();
  } finally { await agent.close(); }
});

it('records one failure when Codex disconnects before turn/start replies, without an unhandled rejection', async () => {
  root = await mkdtemp(path.join(tmpdir(), 'guest-structured-exit-'));
  const cli = path.join(root, 'cli.cjs'); await writeFile(cli, guestCliFixture);
  const events: Record<string, unknown>[] = [];
  const agent = createGuestStructuredProcess({ family: 'codex', command: process.execPath, args: [cli, 'codex'], cwd: root,
    env: { SYNTHETIC_EXIT_DURING_START: '1' }, role: { roleText: '', readOnly: true, model: null, effort: null }, task: '',
    event: async event => { events.push(event); return {}; } });
  try {
    await agent.ready;
    await agent.send({ id: 'synthetic-exit', author: { kind: 'guest', name: 'Synthetic' }, text: 'synthetic', attachmentIds: [] });
    await expect.poll(() => events.filter(event => event.hook_event_name === 'StopFailure').length).toBe(1);
    expect(agent.canSend()).toBe(false);
  } finally { await agent.close(); }
});

it.each(['codex', 'kimi', 'qwen', 'opencode', 'grok'] as const)('%s keeps approval local to the active turn and uses only allow-once', async family => {
  root = await mkdtemp(path.join(tmpdir(), 'guest-structured-approval-'));
  const cli = path.join(root, 'cli.cjs'); await writeFile(cli, guestCliFixture);
  const events: Record<string, unknown>[] = [];
  const agent = createGuestStructuredProcess({ family, command: process.execPath, args: [cli, family], cwd: root, env: { SYNTHETIC_APPROVAL: '1' },
    role: { roleText: '', readOnly: false, model: null, effort: null }, task: '', event: async event => {
      events.push(event);
      return event.hook_event_name === 'PermissionRequest' ? { hookSpecificOutput: { decision: { behavior: 'allow' } } } : {};
    } });
  try {
    await agent.ready;
    expect(await agent.send({ id: 'synthetic-approval', author: { kind: 'guest', name: 'Synthetic' }, text: 'synthetic', attachmentIds: [] })).toBe('submitted');
    await expect.poll(() => events.filter(event => event.hook_event_name === 'Stop').length).toBe(1);
    const prompts = events.filter(event => event.hook_event_name === 'UserPromptSubmit');
    const approvals = events.filter(event => event.hook_event_name === 'PermissionRequest');
    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.prompt_id).toBe(prompts[0]!.prompt_id);
    expect(events.find(event => event.hook_event_name === 'Stop')!.last_assistant_message).toBe('approved:once');
  } finally { await agent.close(); }
});
