import { opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { RolloutRecord } from '@parley/core';
import type { GuestAgentIssue, GuestAgentStatus } from '@parley/protocol';
import { createRolloutTail, type RolloutTail } from '../feed/codex-source.js';
import type { CodexSignal } from '../pty/codex-terminal.js';
import { codexIssue } from './structured.js';

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value: unknown): string | null => typeof value === 'string' && value !== '' ? value : null;

const POLL_MS = 1_000;

/** Порождённый тред (`parent_thread_id`, `source` не `cli` или `thread_source` не `user`) не является корнем гостя. */
function isSpawned(meta: Json): boolean {
  const parent = meta['parent_thread_id'];
  if (typeof parent === 'string' ? parent !== '' : parent !== undefined && parent !== null) return true;
  const source = meta['source'];
  const threadSource = meta['thread_source'];
  return (source !== undefined && source !== null && source !== 'cli')
    || (threadSource !== undefined && threadSource !== null && threadSource !== 'user');
}

/** Rollout-файлы внутри `sessions/<год>/<месяц>/<день>` без перехода по ссылкам в папках. */
async function rolloutFiles(root: string, limit = 200): Promise<string[]> {
  if (await realpath(root).catch(() => null) !== root) return [];
  const found: string[] = [];
  let folders = [root];
  for (let depth = 0; depth < 4 && folders.length > 0; depth += 1) {
    const next: string[] = [];
    for (const folder of folders) {
      const dir = await opendir(folder).catch(() => null);
      if (dir === null) continue;
      for await (const entry of dir) {
        if (found.length + next.length >= limit) break;
        if (entry.isDirectory()) next.push(path.join(folder, entry.name));
        else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) found.push(path.join(folder, entry.name));
      }
    }
    folders = next;
  }
  return found.sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
}

/**
 * Where the guest's rollout comes from: a sandboxed guest writes it under its own `state`, so it is found there by `cwd`;
 * a trusted guest is an ordinary session, whose rollout is the one its feed is already bound to.
 */
export type CodexRolloutSource = { state: string; cwd: string } | { rollout(): string | null };

export function watchGuestCodex(input: CodexRolloutSource & {
  event(body: Json): Promise<Json>;
}): { signal(signal: CodexSignal): void; status(): GuestAgentStatus; close(): void } {
  const root = 'state' in input ? path.join(input.state, 'codex', 'sessions') : undefined;
  let closed = false;
  let startRequested = false;
  let started = false;
  let scheduled = false;
  let prefix: string | undefined;
  let bound: { id: string; file: string; tail: RolloutTail } | null = null;
  const rejected = new Set<string>();
  let activeTurn: string | null = null;
  const seenTurns = new Set<string>();
  let terminalWorking = false;
  let issue: GuestAgentIssue | undefined;
  let chain = Promise.resolve();

  const send = async (body: Json): Promise<void> => {
    if (closed) return;
    await input.event(body);
  };

  const consume = async (records: readonly RolloutRecord[]): Promise<void> => {
    for (const record of records) {
      if (closed) return;
      if (record.type !== 'event_msg' || bound === null) continue;
      const payload = record.payload;
      const turnId = nonEmpty(payload['turn_id']);
      if (payload['type'] === 'item_completed') {
        const item = payload['item'];
        if (payload['thread_id'] !== bound.id || turnId === null || !isRecord(item) || item['type'] !== 'UserMessage'
          || !Array.isArray(item['content']) || seenTurns.has(turnId)) continue;
        const parts: string[] = [];
        for (const block of item['content']) {
          if (!isRecord(block) || block['type'] !== 'text' || typeof block['text'] !== 'string') { parts.length = 0; break; }
          if (block['text'] !== '') parts.push(block['text']);
        }
        const prompt = parts.join('\n');
        if (prompt === '') continue;
        seenTurns.add(turnId);
        activeTurn = turnId;
        terminalWorking = true;
        issue = undefined;
        await send({ hook_event_name: 'UserPromptSubmit', prompt_id: turnId, prompt });
      } else if (turnId !== null && turnId === activeTurn && (payload['type'] === 'task_complete' || payload['type'] === 'turn_aborted')) {
        const failure = payload['type'] === 'turn_aborted'
          ? codexIssue({ status: 'interrupted' })
          : isRecord(payload['error']) ? codexIssue({ status: 'failed', error: payload['error'] }) : undefined;
        activeTurn = null;
        terminalWorking = false;
        if (failure !== undefined) {
          issue = failure;
          await send({ hook_event_name: 'StopFailure', prompt_id: turnId, error: failure });
        } else {
          issue = undefined;
          const message = typeof payload['last_agent_message'] === 'string' ? payload['last_agent_message'] : '';
          await send({ hook_event_name: 'Stop', prompt_id: turnId, last_assistant_message: message });
        }
      }
    }
  };

  const accept = async (file: string): Promise<boolean> => {
    const tail = createRolloutTail(file, root === undefined ? {} : { root });
    const records = await tail.read();
    const meta = records.find(record => record.type === 'session_meta')?.payload;
    if (meta === undefined) return false;
    const id = nonEmpty(meta['id']);
    if (id === null || ('cwd' in input && meta['cwd'] !== input.cwd) || isSpawned(meta)) {
      rejected.add(file);
      return false;
    }
    if (prefix !== undefined && !id.startsWith(prefix)) return false;
    bound = { id, file, tail };
    activeTurn = null;
    seenTurns.clear();
    await consume(records);
    return true;
  };

  const run = async (): Promise<void> => {
    if (closed) return;
    if (startRequested && !started) {
      started = true;
      await send({ hook_event_name: 'SessionStart' });
    }
    if (closed) return;
    if (bound !== null && (prefix === undefined || bound.id.startsWith(prefix))) {
      await consume(await bound.tail.read());
      return;
    }
    const fromFeed = 'rollout' in input ? input.rollout() : null;
    for (const file of root === undefined ? (fromFeed === null ? [] : [fromFeed]) : await rolloutFiles(root)) {
      if (closed) break;
      if (bound?.file === file || rejected.has(file)) continue;
      if (await accept(file)) break;
    }
  };

  const schedule = (): void => {
    if (closed || scheduled) return;
    scheduled = true;
    chain = chain.then(async () => {
      scheduled = false;
      await run();
    }).catch(() => {
      if (!closed) issue = 'provider';
    });
  };
  const timer = setInterval(schedule, POLL_MS);
  timer.unref();

  return {
    signal(signal) {
      if (closed) return;
      if (signal.foregroundThreadPrefix !== undefined) prefix = signal.foregroundThreadPrefix;
      if (signal.kind === 'working') terminalWorking = true;
      else if (signal.kind === 'ready') terminalWorking = false;
      if (signal.kind === 'ready' || signal.kind === 'working') startRequested = true;
      schedule();
    },
    status() {
      if (closed || !started) return { state: 'stopped' };
      return { state: activeTurn !== null || terminalWorking ? 'working' : 'ready', ...(issue === undefined ? {} : { issue }) };
    },
    close() {
      closed = true;
      clearInterval(timer);
    },
  };
}
