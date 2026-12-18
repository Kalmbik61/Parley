import { access, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createGuestOpenCodeProcess, createOpenCodeEndpoint, openCodeModel } from './opencode.js';
import { openCodeCliFixture } from '../../test/opencode-cli.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture({ readOnly = false, allow = true, task = '', pauseApproval }: { readOnly?: boolean; allow?: boolean; task?: string; pauseApproval?: Promise<void> } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opencode-runtime-')));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'data', 'opencode'), { recursive: true });
  await writeFile(path.join(root, 'data', 'opencode', 'auth.json'), JSON.stringify({ fixture: { type: 'api', key: 'fixture-key' } }));
  const endpoint = await createOpenCodeEndpoint();
  const cli = path.join(root, 'fixture.mjs');
  await writeFile(cli, openCodeCliFixture(endpoint.port, readOnly));
  const events: Record<string, unknown>[] = [];
  const runtime = createGuestOpenCodeProcess({ command: process.execPath, args: [cli], cwd: root, state: root,
    env: { PATH: process.env.PATH, OPENCODE_PASSWORD: endpoint.password }, ...endpoint,
    role: { roleText: 'Fixture role', readOnly, model: 'fixture/test-model', effort: null }, task,
    redact: text => text.replaceAll('fixture-key', '[protected]'),
    event: async body => { events.push(body); if (body.hook_event_name === 'PermissionRequest') await pauseApproval;
      return { hookSpecificOutput: { decision: { behavior: allow ? 'allow' : 'deny' } } }; },
  });
  cleanup.push(runtime.close);
  await runtime.ready;
  return { runtime, events, decisions: () => readFile(path.join(root, 'decisions.log'), 'utf8') };
}

it('preserves model and effort without silently substituting a choice', () => {
  expect(openCodeModel('fixture/family/model#high', null)).toEqual({ providerID: 'fixture', id: 'family/model', variant: 'high' });
  expect(() => openCodeModel('fixture/model#high', 'low')).toThrow('effort');
  expect(() => openCodeModel('model', null)).toThrow('provider/model');
});

it.each([
  { fixture: { type: 'oauth', access: 'fixture-access', expires: 1 } },
  { unrelated: { type: 'api', key: 'OTHER_PROTECTED_KEY' } },
  { fixture: { type: 'api', key: 'fixture-key' }, unrelated: { type: 'api', key: 'OTHER_PROTECTED_KEY' } },
  { fixture: { type: 'unknown', secret: 'PROTECTED_UNKNOWN_FORMAT' } },
])('rejects an unusable or ambiguous sign-in before spawning a CLI (%#)', async record => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opencode-invalid-')));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'data', 'opencode'), { recursive: true });
  await writeFile(path.join(root, 'data', 'opencode', 'auth.json'), JSON.stringify(record));
  const endpoint = await createOpenCodeEndpoint();
  const marker = path.join(root, 'spawned');
  expect(() => createGuestOpenCodeProcess({ command: '/usr/bin/touch', args: [marker], cwd: root, state: root,
    env: { OPENCODE_PASSWORD: endpoint.password }, ...endpoint,
    role: { roleText: '', readOnly: false, model: 'fixture/test-model', effort: null }, task: '', redact: text => text, event: async () => ({}),
  })).toThrow(/OpenCode guest:/);
  await expect(access(marker)).rejects.toThrow();
});

it('binds two journaled authors, ignores foreign/stale events and publishes only final text', async () => {
  const { runtime, events } = await fixture();
  expect(await runtime.send({ id: 'guest_turn', author: { kind: 'guest', name: 'Visitor' }, text: 'First', attachmentIds: [] })).toBe('submitted');
  await expect.poll(() => events.filter(row => row.hook_event_name === 'Stop').length).toBe(1);
  expect(await runtime.send({ id: 'owner_turn', author: { kind: 'owner', name: 'Owner' }, text: 'Second', attachmentIds: [] })).toBe('submitted');
  await expect.poll(() => events.filter(row => row.hook_event_name === 'Stop').length).toBe(2);
  expect(events.filter(row => row.hook_event_name === 'Stop').map(row => row.last_assistant_message)).toEqual(['Answer 1 [protected]', 'Answer 2 [protected]']);
  const prompts = events.filter(row => row.hook_event_name === 'UserPromptSubmit');
  expect(prompts[0]?.prompt).toContain('guest_turn');
  expect(prompts[1]?.prompt).toContain('owner_turn');
  expect(events.filter(row => row.hook_event_name === 'PermissionRequest')).toHaveLength(2);
  expect(JSON.stringify(events)).not.toMatch(/FOREIGN|PRIVATE TOOL COMMENTARY|fixture-key/);
  await runtime.close();
  expect(runtime.canSend()).toBe(false);
  expect(await runtime.send({ id: 'closed_turn', author: { kind: 'owner', name: 'Owner' }, text: 'No', attachmentIds: [] })).toBe('refused');
}, 10000);

it('never asks the owner to allow an edit in a read-only role', async () => {
  const { runtime, events, decisions } = await fixture({ readOnly: true });
  expect(await runtime.send({ id: 'readonly_turn', author: { kind: 'guest', name: 'Visitor' }, text: 'Edit', attachmentIds: [] })).toBe('submitted');
  await expect.poll(() => events.some(row => row.hook_event_name === 'Stop')).toBe(true);
  expect(events.some(row => row.hook_event_name === 'PermissionRequest')).toBe(false);
  expect(await decisions()).toContain('"decision":"reject"');
}, 10000);

it('translates an owner refusal into a native one-time rejection', async () => {
  const { runtime, events, decisions } = await fixture({ allow: false });
  await runtime.send({ id: 'denied_turn', author: { kind: 'guest', name: 'Visitor' }, text: 'Probe', attachmentIds: [] });
  await expect.poll(() => events.some(row => row.hook_event_name === 'Stop')).toBe(true);
  expect(await decisions()).toBe('{"decision":"reject"}\n');
}, 10000);

it('keeps owner preparation private and closes while approval is pending', async () => {
  let resume!: () => void;
  const pauseApproval = new Promise<void>(resolve => { resume = resolve; });
  const { runtime, events } = await fixture({ task: 'PRIVATE_PREPARATION', pauseApproval });
  await expect.poll(() => events.some(row => row.hook_event_name === 'PermissionRequest')).toBe(true);
  expect(events.find(row => row.hook_event_name === 'UserPromptSubmit')?.prompt).toBe('Owner preparation:\nPRIVATE_PREPARATION');
  expect(await runtime.send({ id: 'busy_turn', author: { kind: 'guest', name: 'Visitor' }, text: 'Blocked', attachmentIds: [] })).toBe('refused');
  await runtime.close(); resume();
  expect(runtime.canSend()).toBe(false);
  expect(events.filter(row => row.hook_event_name === 'Stop')).toHaveLength(0);
  expect(events.filter(row => row.hook_event_name === 'StopFailure')).toHaveLength(1);
}, 10000);
