import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import { parleyHome } from '../home.js';
import {
  AGENT_DOCUMENT_MAX_BYTES, AGENT_FILE_STEM, AGENTS_MAX, parseAgentFile,
  type AgentFileCode, type ParleyAgent, type ParsedAgent,
} from './file.js';

/** Верхняя граница чтения имён: папка с мусором не должна держать хост. */
const DIR_ENTRIES_MAX = 5000;

export function agentsDir(home: string = parleyHome()): string {
  return path.join(home, 'agents');
}

const invalid = (file: string, code: AgentFileCode): ParsedAgent => {
  const stem = file.endsWith('.md') ? file.slice(0, -3) : null;
  return { status: 'invalid', stem: stem !== null && AGENT_FILE_STEM.test(stem) ? stem : null, file, code };
};

/** `null` — файла нет. Ссылка, не обычный файл и сбой чтения дают `unreadable`. */
async function readAgentFile(dir: string, file: string): Promise<ParsedAgent | null> {
  const full = path.join(dir, file);
  try {
    const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat();
      if (!before.isFile()) return invalid(file, 'unreadable');
      const bytes = Buffer.alloc(AGENT_DOCUMENT_MAX_BYTES + 1);
      let length = 0;
      while (length < bytes.length) {
        const result = await handle.read(bytes, length, bytes.length - length, null);
        if (!result.bytesRead) break;
        length += result.bytesRead;
      }
      if (length > AGENT_DOCUMENT_MAX_BYTES) return invalid(file, 'file-too-large');
      const current = await lstat(full), after = await handle.stat();
      if (!current.isFile() || before.ino !== current.ino || before.dev !== current.dev || before.size !== after.size
        || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) return invalid(file, 'unreadable');
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length)); }
      catch { return invalid(file, 'invalid-utf8'); }
      return parseAgentFile(file, text);
    } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return invalid(file, 'unreadable');
  }
}

/** Файлы `*.md` прямо в папке агентов, по имени. Папки нет — пусто. */
export async function listParleyAgents(home?: string): Promise<{ agents: ParleyAgent[]; invalid: Array<{ file: string; code: AgentFileCode }> }> {
  const result: { agents: ParleyAgent[]; invalid: Array<{ file: string; code: AgentFileCode }> } = { agents: [], invalid: [] };
  const dir = agentsDir(home);
  const names: string[] = [];
  try {
    if (!(await lstat(dir)).isDirectory()) return result;
    const stream = await opendir(dir);
    try {
      for (let seen = 0; seen < DIR_ENTRIES_MAX; seen += 1) {
        const entry = await stream.read();
        if (!entry) break;
        if (entry.name.endsWith('.md')) names.push(entry.name);
      }
    } finally { await stream.close(); }
  } catch { return result; }
  names.sort();
  if (names.length > AGENTS_MAX) {
    names.length = AGENTS_MAX;
    result.invalid.push({ file: '', code: 'discovery-limit' });
  }
  for (const name of names) {
    const parsed = await readAgentFile(dir, name);
    if (parsed === null) continue;
    if (parsed.status === 'valid') result.agents.push(parsed.agent);
    else result.invalid.push({ file: parsed.file, code: parsed.code });
  }
  return result;
}

/** `null` — файла нет. Имя не по образцу не доходит до файловой системы. */
export async function readParleyAgent(stem: string, home?: string): Promise<ParsedAgent | null> {
  if (!AGENT_FILE_STEM.test(stem)) return { status: 'invalid', stem: null, file: `${stem}.md`, code: 'invalid-id' };
  return readAgentFile(agentsDir(home), `${stem}.md`);
}
