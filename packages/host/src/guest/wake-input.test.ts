import { expect, it, vi } from 'vitest';
import type { PtyManager } from '../pty/pty-manager.js';
import { wakeTerminal } from './wake-input.js';

const ref = { projectPath: '/proj', workId: 'w-1', sessionId: 's-1' };

function rig(trusted: boolean, busy: boolean) {
  const write = vi.fn();
  const pty = { write, get: () => undefined } as unknown as PtyManager;
  return { write, terminal: wakeTerminal(pty, { isTrusted: () => trusted, busy: () => busy }) };
}

it('types the mail pointer into a trusted guest as verified guest input', () => {
  const { write, terminal } = rig(true, false);
  terminal.write(ref, 'pointer');
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0]!.slice(0, 2)).toEqual([ref, 'pointer']);
  expect(typeof write.mock.calls[0]![2]).toBe('symbol');
});

it('types nothing into a trusted guest while a guest round is in progress', () => {
  const { write, terminal } = rig(true, true);
  expect(() => terminal.write(ref, 'pointer')).toThrow('A guest round is in progress');
  expect(write).not.toHaveBeenCalled();
});

it('leaves every other session, a sandboxed guest included, to the terminal as it is', () => {
  const { write, terminal } = rig(false, false);
  terminal.write(ref, 'pointer');
  expect(write).toHaveBeenCalledWith(ref, 'pointer', undefined);
});
