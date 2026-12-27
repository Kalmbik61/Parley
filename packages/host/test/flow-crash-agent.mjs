#!/usr/bin/env node
/** Подставной Claude Code для `src/flow/crash.test.ts`: хуки пишет в журнал сессии, сдаёт настоящим `task_submit`. */
/* global fetch, setInterval, URL */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const { FLOW_LAB: lab, PARLEY_WORK_DIR: workDir, PARLEY_SESSION_ID: session } = process.env;
const flag = (name) => process.argv[process.argv.indexOf(name) + 1];
const resumed = process.argv.includes('--resume');
const memory = `${lab}/memory-${path.basename(workDir)}-${session}.json`;
if (!resumed) {
  const prompt = process.argv.at(-1);
  const id = (name) => new RegExp(`${name} "([^"]+)"`).exec(prompt)[1];
  const stage = prompt.includes('Agents to choose from') ? 'parse' : prompt.includes('"approved"') ? 'review' : prompt.includes('verdict') ? 'test' : 'develop';
  writeFileSync(memory, JSON.stringify({
    stage, taskId: id('taskId'), attemptId: id('attemptId'), criteriaVersion: Number(/criteriaVersion (\d+)/.exec(prompt)[1]),
    criteria: [...prompt.matchAll(/^\d+\. \[([^\]]+)\]/gm)].map(([, one]) => one),
  }));
}
const { stage, taskId, attemptId, criteriaVersion, criteria } = JSON.parse(readFileSync(memory, 'utf8'));
const log = (what) => appendFileSync(`${lab}/agents.log`, `${JSON.stringify({ what, pid: process.pid, stage, attemptId, resumed })}\n`);
log('start');
process.on('exit', () => log('exit'));
for (const name of ['SIGHUP', 'SIGTERM']) process.on(name, () => process.exit(0));
const hook = (name, more = {}) => {
  mkdirSync(`${workDir}/events`, { recursive: true });
  appendFileSync(`${workDir}/events/${session}.jsonl`, `${JSON.stringify({ hook_event_name: name, session_id: resumed ? flag('--resume') : flag('--session-id'), ...more })}\n`);
};

process.stdout.write('\x1b[?2004hready\r\n');
process.stdin.resume();
hook('SessionStart', { source: resumed ? 'resume' : 'startup' });
hook('UserPromptSubmit', { prompt: 'go' });
await sleep(100);
if (stage === 'develop') {
  writeFileSync('b.txt', 'blue\n');
  writeFileSync('notes.txt', 'evidence\n');
}
if (stage === 'develop' && existsSync(`${lab}/hang`)) await new Promise(() => { setInterval(() => {}, 1e6); });
const output = {
  parse: { title: 'Blue button', route: 'change', criteria: [{ text: 'It is blue', author: 'human' }], stages: ['develop', 'test', 'review'].map((one) => ({ stage: one, agent: one, spares: [], why: 'fits', namedByHuman: false })) },
  review: { verdict: 'approved', notes: [] },
}[stage];
const { env } = JSON.parse(readFileSync(flag('--mcp-config'), 'utf8')).mcpServers.parley;
await fetch(new URL('/agent/tools', env.PARLEY_AGENT_URL ?? process.env.PARLEY_AGENT_URL), {
  method: 'POST',
  headers: { authorization: `Bearer ${env.PARLEY_AGENT_TOKEN ?? process.env.PARLEY_AGENT_TOKEN}`, 'content-type': 'application/json' },
  body: JSON.stringify({
    op: 'call', launch: {}, name: 'task_submit', callId: `${process.pid}`,
    args: {
      taskId, attemptId, commandId: `submit-${process.pid}`, criteriaVersion, summary: `${stage} done`, artifacts: stage === 'develop' ? ['notes.txt'] : [],
      ...(output ? { output } : {}), ...(stage === 'test' ? { checks: criteria.map((criterionId) => ({ criterionId, verdict: 'pass', evidence: 'seen' })) } : {}),
    },
  }),
}).catch(() => {});
hook('Stop');
setInterval(() => {}, 1e6);
