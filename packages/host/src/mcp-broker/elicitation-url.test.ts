import { execFile } from 'node:child_process';
import { beforeEach, expect, it, vi } from 'vitest';
import { openElicitationUrl } from './elicitation-url.js';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
beforeEach(() => { vi.mocked(execFile).mockReset(); });

it.each([['darwin', '/usr/bin/open'], ['linux', 'xdg-open']] as const)(
  'передаёт URL одним аргументом без оболочки на %s', async (platform, command) => {
    vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
      const callback = args[3];
      if (typeof callback !== 'function') throw new Error('expected launch callback');
      callback(null);
      return {} as ReturnType<typeof execFile>;
    });
    const signal = new AbortController().signal;
    const url = 'https://example.test/path?token=fixture';
    await openElicitationUrl(url, signal, platform);
    expect(vi.mocked(execFile).mock.calls[0]).toEqual([command, [url], { signal, shell: false }, expect.any(Function)]);
  },
);

it('отклоняет неподдерживаемые платформы и схемы до запуска', async () => {
  const signal = new AbortController().signal;
  await expect(openElicitationUrl('https://example.test/', signal, 'win32')).rejects.toThrow('not supported');
  await expect(openElicitationUrl('file:///tmp/test', signal, 'darwin')).rejects.toThrow('HTTP(S)');
  expect(execFile).not.toHaveBeenCalled();
});

it('не раскрывает URL из ошибки запуска', async () => {
  vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
    const callback = args[3];
    if (typeof callback !== 'function') throw new Error('expected launch callback');
    callback(new Error('secret query string'));
    return {} as ReturnType<typeof execFile>;
  });
  const signal = new AbortController().signal;
  await expect(openElicitationUrl('http://example.test/?test=secret', signal, 'linux'))
    .rejects.toThrow(/^Could not open the system browser for MCP elicitation\.$/);
});
