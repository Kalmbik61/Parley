/** Отпечатки: одна команда через `~` и через абсолют, один URL с разным регистром хоста, разные args (приёмка T1.1). */

import { describe, expect, it } from 'vitest';
import { fingerprint } from './fingerprint.js';
import type { HttpTransport, SseTransport, StdioTransport } from './types.js';

const home = '/home/тест';

const stdio = (command: string, args: string[]): StdioTransport => ({
  kind: 'stdio',
  command,
  args,
  env: {},
});

const http = (url: string): HttpTransport => ({ kind: 'http', url, headers: {} });
const sse = (url: string): SseTransport => ({ kind: 'sse', url, headers: {} });

describe('fingerprint: stdio', () => {
  it('одна команда, записанная через ~ и через абсолютный путь, даёт один отпечаток', () => {
    const viaHome = fingerprint(stdio('~/bin/srv', ['--x']), { userHome: home });
    const viaAbsolute = fingerprint(stdio(`${home}/bin/srv`, ['--x']), { userHome: home });
    expect(viaHome).toBe(viaAbsolute);
  });

  it('одиночное ~ и путь с .. дают тот же абсолют', () => {
    const bare = fingerprint(stdio('~', []), { userHome: home });
    const dotted = fingerprint(stdio(`${home}/../тест`, []), { userHome: home });
    expect(bare).toBe(dotted);
  });

  it('разные args дают разные отпечатки, порядок аргументов значим', () => {
    const a = fingerprint(stdio('/usr/bin/srv', ['x', 'y']), { userHome: home });
    const b = fingerprint(stdio('/usr/bin/srv', ['x', 'z']), { userHome: home });
    const c = fingerprint(stdio('/usr/bin/srv', ['y', 'x']), { userHome: home });
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
  });

  it('пустые args — отдельная личность от наличия аргумента', () => {
    expect(fingerprint(stdio('/usr/bin/srv', []), { userHome: home })).not.toBe(
      fingerprint(stdio('/usr/bin/srv', ['']), { userHome: home }),
    );
  });

  it('env и cwd в отпечаток не входят (личность — команда и аргументы, §4.1)', () => {
    const withEnv: StdioTransport = { kind: 'stdio', command: '/usr/bin/srv', args: [], env: { KEY: 'value' } };
    const withCwd: StdioTransport = { ...withEnv, cwd: '/tmp' };
    expect(fingerprint(withEnv, { userHome: home })).toBe(fingerprint(stdio('/usr/bin/srv', []), { userHome: home }));
    expect(fingerprint(withCwd, { userHome: home })).toBe(fingerprint(stdio('/usr/bin/srv', []), { userHome: home }));
  });

  it('имя из PATH без разделителя остаётся как есть', () => {
    expect(fingerprint(stdio('npx', ['-y', 'srv']), { userHome: home })).toBe(
      fingerprint(stdio('npx', ['-y', 'srv']), { userHome: '/другой/дом' }),
    );
  });
});

describe('fingerprint: http и sse', () => {
  it('один URL с разным регистром хоста даёт один отпечаток', () => {
    expect(fingerprint(http('https://API.Example.com/v1'))).toBe(fingerprint(http('https://api.example.com/v1')));
  });

  it('query и фрагмент отбрасываются, схема приводится к нижнему регистру', () => {
    const plain = fingerprint(http('https://api.example.com/v1'));
    expect(fingerprint(http('HTTPS://api.example.com/v1?token=секрет#часть'))).toBe(plain);
    expect(fingerprint(http('https://api.example.com/v1?x=1'))).toBe(plain);
    expect(fingerprint(http('https://api.example.com/v1#frag'))).toBe(plain);
  });

  it('стандартный порт не отличает запись, нестандартный отличает', () => {
    const base = fingerprint(http('https://api.example.com/v1'));
    expect(fingerprint(http('https://api.example.com:443/v1'))).toBe(base);
    expect(fingerprint(http('https://api.example.com:8443/v1'))).not.toBe(base);
  });

  it('разные пути — разные отпечатки, путь чувствителен к регистру', () => {
    expect(fingerprint(http('https://api.example.com/v1'))).not.toBe(fingerprint(http('https://api.example.com/v2')));
    expect(fingerprint(http('https://api.example.com/v1'))).not.toBe(fingerprint(http('https://api.example.com/V1')));
  });

  it('http и sse по одному адресу — один сервер', () => {
    expect(fingerprint(http('https://api.example.com/mcp'))).toBe(fingerprint(sse('https://api.example.com/mcp')));
  });

  it('неразобравшийся url (шаблон ${VAR}) участвует целиком и детерминирован', () => {
    expect(fingerprint(http('https://${HOST}/mcp'))).toBe(fingerprint(http('https://${HOST}/mcp')));
    expect(fingerprint(http('https://${HOST}/mcp'))).not.toBe(fingerprint(http('https://${HOST}/mcp/')));
  });
});

describe('fingerprint: транспорт разных видов', () => {
  it('stdio не совпадает с http и sse', () => {
    const urlish = fingerprint(http('https://api.example.com/mcp'));
    const stdioish = fingerprint(stdio('https://api.example.com/mcp', []));
    expect(urlish).not.toBe(stdioish);
  });
});
