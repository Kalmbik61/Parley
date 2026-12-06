import { execFile } from 'node:child_process';

export function parseElicitationUrl(input: string): URL | null {
  try {
    const url = new URL(input);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

/** Сообщения этой ошибки не содержат команду, URL, stdout или stderr. */
export class McpElicitationOpenError extends Error {}

export async function openElicitationUrl(input: string, signal: AbortSignal, platform = process.platform): Promise<void> {
  signal.throwIfAborted();
  const url = parseElicitationUrl(input);
  if (url === null) throw new McpElicitationOpenError('MCP elicitation can only open an HTTP(S) URL without credentials.');
  const command = platform === 'darwin' ? '/usr/bin/open' : platform === 'linux' ? 'xdg-open' : null;
  if (command === null) throw new McpElicitationOpenError('Opening the system browser is not supported on this host platform.');
  return new Promise((resolve, reject) => {
    execFile(command, [url.href], { signal, shell: false }, error => {
      if (error === null) resolve();
      else reject(new McpElicitationOpenError('Could not open the system browser for MCP elicitation.'));
    });
  });
}
