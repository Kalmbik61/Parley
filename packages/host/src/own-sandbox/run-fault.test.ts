import { describe, expect, it } from 'vitest';
import { cliErrorLine } from './run-fault.js';

describe('строка ошибки CLI из хвоста терминала (12.7)', () => {
  it('последняя Error: после кодов экрана и заголовка, без цвета и последовательностей, с пределом длины', () => {
    expect(cliErrorLine('old\x1b[2;1H› Ask\x1b]0;Ready\x07\x1b[?1049l\x1b[5n\x1b[31mError:\x1b[0m required MCP servers failed: parley\r\n\r\nStartup warnings:\r\nx\r\n'))
      .toBe('required MCP servers failed: parley');
    expect(cliErrorLine('Error: thread/start failed: error creating thread: required MCP servers failed to initialize: parley: closed\r\n'))
      .toBe('required MCP servers failed to initialize: parley: closed');
    expect(cliErrorLine('Error: first\r\nError: second\r\n')).toBe('second');
    expect(cliErrorLine(`Error: ${'x'.repeat(1000)}`)).toHaveLength(320);
    // Kimi: своя строка, строка входа и необработанное исключение Node; вложенная причина (`[cause]`) не в счёт.
    expect(cliErrorLine('kimi version 2.8.1\r\nerror: failed to run prompt: x\r\nSee log: /l\r\n')).toBe('failed to run prompt: x');
    expect(cliErrorLine('Login failed: fetch failed\r\n')).toBe('Login failed: fetch failed');
    expect(cliErrorLine('main.cjs:1\r\nStorageError$1: Invalid TOML\r\n    at x\r\n  [cause]: TomlError: y\r\n')).toBe('Invalid TOML');
    expect(cliErrorLine('Error2: must be an array\r\n    at x\r\n')).toBe('must be an array');
    expect(cliErrorLine('say Error: inside\r\n')).toBeNull();
    expect(cliErrorLine('')).toBeNull();
  });
});
