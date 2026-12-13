import { describe, expect, it } from 'vitest';
import { qwenExitFault, qwenWaitFault } from './qwen-run.js';

const NOISE = '(node:1) [UNDICI-EHPA] Warning: EnvHttpProxyAgent is experimental, expect them to change at any time.\r\n(Use `node --trace-warnings ...` to show where the warning was created)\r\n';
const retry = (n: number, sec: number) => `Retrying in ${sec}s (attempt ${n}/10): [API Error: fake busy]\r\n`;

describe('причина сбоя Qwen по выводу (12.9)', () => {
  it('429: две попытки ждём, третья — лимит с текстом CLI; ход продолжился — не лимит', () => {
    expect(qwenWaitFault('')).toBeNull();
    expect(qwenWaitFault(NOISE + retry(1, 60) + retry(2, 120))).toBeNull();
    const third = NOISE + retry(1, 60) + retry(2, 120) + retry(3, 240);
    expect(qwenWaitFault(third)).toEqual({ kind: 'limit', line: 'Retrying in 240s (attempt 3/10): [API Error: fake busy]' });
    expect(qwenWaitFault(`${third}Done.\r\n`)).toBeNull();
    expect(qwenWaitFault('the log says Retrying in 240s (attempt 3/10)\r\n')).toBeNull();
  });

  it('выход: предел подписки, вход, отказ службы, предел проекта, инструменты, без report', () => {
    const spent = "You've used up your weekly credits. Your credits are expected to reset in 2 hours. Please try again after the reset.";
    expect(qwenExitFault(1, `${NOISE}[API Error: ${spent}]\r\n`, false)).toEqual({ kind: 'limit', line: spent });
    expect(qwenExitFault(1, '[API Error: Quota exhausted: fake]\r\n', false)).toEqual({ kind: 'limit', line: 'Quota exhausted: fake' });
    expect(qwenExitFault(1, '[API Error: 401 fake]\r\n', true)).toEqual({ kind: 'sign-in' });
    expect(qwenExitFault(1, `${NOISE}[API Error: fake no access]\r\n`, false)).toEqual({ kind: 'exited', code: 1, line: 'fake no access' });
    expect(qwenExitFault(53, 'Reached max session turns for this session.\r\n', false)).toEqual({ kind: 'exited', code: 53, line: 'Reached max session turns for this session.' });
    expect(qwenExitFault(7, '', false)).toEqual({ kind: 'exited', code: 7, line: null });
    expect(qwenExitFault(0, `${NOISE}Warning: MCP server(s) failed to start: parley. Continuing with built-in tools and any servers that did connect.\r\nBye\r\n`, false))
      .toEqual({ kind: 'tools', line: 'MCP server(s) failed to start: parley.' });
    expect(qwenExitFault(0, `${NOISE}Lab turn finished.\r\n`, true)).toEqual({ kind: 'unreported' });
  });
});
