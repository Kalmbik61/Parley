import { expect, it, vi } from 'vitest';
import type { GuestSessionRef } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { guestAgentStatus, guestInterruptKey, guestSenderCanDeliver, trustedNativeReady } from './host-wiring.js';

const ref = { projectPath: '/synthetic', workId: 'w-1', sessionId: 's-1' } as SessionRef;

it('asks each vendor its own native readiness', () => {
  let vendor: string | undefined = 'kimi';
  const ready = trustedNativeReady(() => vendor, () => true, () => false);
  expect(ready(ref)).toBe(true);
  vendor = 'grok';
  expect(ready(ref)).toBe(false);
  expect(trustedNativeReady(() => 'grok', () => false, () => true)(ref)).toBe(true);
  expect(trustedNativeReady(() => 'claude', () => true, () => true)(ref)).toBe(false);
});

it('interrupts a sandboxed agent with Ctrl+C and a trusted one with its vendor key', () => {
  expect(guestInterruptKey(false, 'claude', () => false)).toBe('\x03');
  expect(guestInterruptKey(true, 'kimi', () => true)).toBe('\x1b');
  expect(guestInterruptKey(true, 'grok', () => true)).toBe('\x03');
  expect(guestInterruptKey(true, 'grok', () => false)).toBeNull();
});

it('tells a trusted agent without a process as stopped, and nothing else', () => {
  expect(guestAgentStatus(undefined, true, false)).toEqual({ state: 'stopped' });
  expect(guestAgentStatus(undefined, true, true)).toBeUndefined();
  expect(guestAgentStatus(undefined, false, false)).toBeUndefined();
  expect(guestAgentStatus({ state: 'working' }, true, false)).toEqual({ state: 'working' });
});

it('passes the pasted window of the guest sender on and refreshes the access state on each check', () => {
  const canDeliver = vi.fn((_ref: GuestSessionRef, _id: string, pasted?: boolean) => pasted === true);
  const refresh = vi.fn();
  const check = guestSenderCanDeliver(() => ({ canDeliver }), refresh);
  const input = { id: 't-1', author: { kind: 'guest' as const, name: 'Guest' }, text: 'hi', attachmentIds: [] };
  expect(check(ref as GuestSessionRef, input)).toBe(false);
  expect(check(ref as GuestSessionRef, input, true)).toBe(true);
  expect(canDeliver).toHaveBeenLastCalledWith(ref, 't-1', true);
  expect(refresh).toHaveBeenCalledTimes(2);
});
