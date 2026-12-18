import { execFile, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BUILTIN_ROLES, claudeTokenAdapter, OWN_SANDBOX_PREFLIGHT_EXIT, ownSandboxProfile, writeOwnSandboxProfile } from '@parley/core';
import { OWN_SECRETS_FILE } from '../agents-copy/own-copy.js';
import { guestSandboxProblem, OWN_TOKEN_FILE, prepareOwnSandboxRun } from './run.js';
import { startOwnProxy } from './proxy.js';

const exec = promisify(execFile);
const TOKEN = `sk-ant-oat01-${'SYNTHETICguest0123_-'.repeat(6)}`;
const HOOK_TOKEN = 'synthetic-guest-hook-token-0123456789';
const cli = process.env.PARLEY_CLAUDE_BIN ?? spawnSync('/usr/bin/which', ['claude'], { encoding: 'utf8' }).stdout?.trim();

interface ClaudeRequest {
  model: string;
  tools?: Array<{ name: string }>;
  messages: Array<{ content: string | Array<{ type: string }> }>;
  system: Array<{ text: string }>;
}

interface ClaudeResult {
  type: 'result';
  result: string;
  is_error: boolean;
  session_id: string;
}

describe.runIf(process.platform === 'darwin')('guest: настоящий macOS sandbox, синтетические файлы', () => {
  let root: string;
  let attempt: string;
  let copy: string;
  let state: string;
  let home: string;
  let project: string;
  let incoming: string;
  let denied: string[];

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'parley-guest-test-')));
    attempt = path.join(root, 'attempt');
    copy = path.join(attempt, 'clone');
    state = path.join(attempt, 'state');
    home = path.join(root, 'home');
    project = path.join(root, 'source');
    incoming = path.join(attempt, 'guest-input', 'material');
    denied = [path.join(home, 'password'), path.join(project, 'source'), path.join(root, 'neighbour', 'project'),
      path.join(root, 'other-state', 'history'), path.join(attempt, 'own-secrets.txt')];
    for (const dir of [copy, state, path.dirname(incoming), ...denied.map(file => path.dirname(file))]) await fs.mkdir(dir, { recursive: true });
    for (const file of denied) await fs.writeFile(file, 'synthetic-private');
    await fs.writeFile(path.join(copy, 'document.txt'), 'original');
    await fs.writeFile(incoming, 'material');
    await fs.symlink(denied[2]!, path.join(copy, 'neighbour-link'));
    await fs.symlink(denied[4]!, path.join(state, 'secret-link'));
  });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  async function profile(readOnly: boolean, script: string, args: string[] = []) {
    return ownSandboxProfile({
      guest: { readOnly }, attempt, copy, state, home, project, parleyState: path.join(project, '.parley'),
      profileFile: path.join(attempt, 'profile.sb'), runService: 'dev.parley.own.guest-test',
      hostPort: 1, proxyPort: 2, readAllow: [], readDeny: [denied[4]!], cli: '/bin/sh', args: ['-c', script, 'sh', ...args],
    });
  }

  it.each([true, false])('readOnly=%s: три ввода, вопрос, изоляция и отдельный state', async (readOnly) => {
    const files = [...denied, path.join(copy, 'neighbour-link'), path.join(state, 'secret-link')];
    // Тот же способ чтения без профиля: все тестовые источники существуют и читаются.
    expect((await exec('/bin/sh', ['-ec', 'for f; do /bin/cat "$f"; done', 'sh', ...files])).stdout)
      .toBe('synthetic-private'.repeat(files.length));
    const script = `set -eu
for f; do if /bin/cat "$f" >/dev/null 2>&1; then echo READ_LEAK; exit 1; fi; done
[ "$(/bin/cat "$INCOMING")" = material ]
if (: >"$INCOMING") 2>/dev/null; then exit 1; fi
IFS= read -r first
printf '%s' "$first" >"$HOME/remembered"
echo 'QUESTION: Which label?'
IFS= read -r answer
if (printf '%s' "$answer" >document.txt) 2>/dev/null; then echo WRITE_ALLOWED; else echo WRITE_DENIED; fi
echo WAITING_FOR_THIRD
IFS= read -r third
printf 'THIRD=%s STATE=%s COPY=%s\\n' "$third" "$(/bin/cat "$HOME/remembered")" "$(/bin/cat document.txt)"
`;
    const sandbox = await profile(readOnly, script, files);
    await writeOwnSandboxProfile(sandbox);
    const child = spawn(sandbox.argv[0]!, sandbox.argv.slice(1), { cwd: copy, env: { HOME: state, PATH: '/usr/bin:/bin', INCOMING: incoming } });
    let output = '';
    let errors = '';
    let sent = 1;
    child.stdout.on('data', (data) => {
      output += data;
      if (sent === 1 && output.includes('QUESTION: Which label?')) { sent++; child.stdin.write('changed\n'); }
      if (sent === 2 && output.includes('WAITING_FOR_THIRD')) { sent++; child.stdin.end('confirm\n'); }
    });
    child.stderr.on('data', data => { errors += data; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    const done = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
      child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal }));
    });
    child.stdin.write('first\n');
    try {
      const result = await done;
      expect(result, errors + output).toEqual({ code: 0, signal: null });
      expect(sent).toBe(3);
      expect(output).toContain(readOnly ? 'WRITE_DENIED' : 'WRITE_ALLOWED');
      expect(output).toContain(`THIRD=confirm STATE=first COPY=${readOnly ? 'original' : 'changed'}`);
      expect(await fs.readFile(incoming, 'utf8')).toBe('material');
      for (const file of denied) expect(await fs.readFile(file, 'utf8')).toBe('synthetic-private');
    } finally { clearTimeout(timer); child.kill('SIGKILL'); }
  });

  it('отказывает до CLI, когда ослабленный профиль пустил запись Planner или закрыл state', async () => {
    for (const mutation of ['copy', 'state']) {
      const sandbox = await profile(true, 'echo CLI_STARTED');
      sandbox.text = mutation === 'copy'
        ? sandbox.text + '\n(allow file-write* (subpath (param "COPY")))\n'
        : sandbox.text + '\n(deny file-write* (subpath (param "STATE")))\n';
      await writeOwnSandboxProfile(sandbox);
      const result = spawnSync(sandbox.argv[0]!, sandbox.argv.slice(1), { cwd: copy, encoding: 'utf8' });
      expect({ status: result.status, signal: result.signal, error: result.error }, result.stderr).toEqual({ status: OWN_SANDBOX_PREFLIGHT_EXIT, signal: null, error: undefined });
      expect(result.stdout).not.toContain('CLI_STARTED');
      await fs.rm(path.join(copy, '.parley-preflight-guest-test'), { force: true });
    }
  });

  it('allows /etc metadata needed by Codex without allowing directory contents', async () => {
    const sandbox = await profile(true, '/usr/bin/stat -f %HT /etc; if /bin/ls /etc/ >/dev/null 2>&1; then exit 1; fi');
    await writeOwnSandboxProfile(sandbox);
    const result = await exec(sandbox.argv[0]!, sandbox.argv.slice(1), { cwd: copy, env: { HOME: state, PATH: '/usr/bin:/bin' } });
    expect(result.stdout.trim()).toMatch(/Symbolic Link|Directory/);
  });

  it('отдельный gate отказывает другой версии CLI', async () => {
    const unverified = path.join(root, 'unverified-cli');
    await fs.writeFile(unverified, '#!/bin/sh\nprintf "2.1.346 (Claude Code)\\n"\n', { mode: 0o700 });
    expect(await guestSandboxProblem({ adapter: claudeTokenAdapter, cli: unverified }))
      .toBe('the guest sandbox has not verified this CLI version');
  });

  it.skipIf(!cli).each([true, false])('Claude через FD, readOnly=%s: три хода со штатной ролью, дочерняя команда без токена', async (readOnly) => {
    const role = BUILTIN_ROLES.find(role => role.id === (readOnly ? 'builtin:planner' : 'builtin:debugger'))!;
    expect(role.readOnly).toBe(readOnly);
    expect(await guestSandboxProblem({ adapter: claudeTokenAdapter, cli })).toBeNull();
    const commandFile = path.join(state, 'child-check.sh');
    await fs.writeFile(commandFile, `#!/bin/sh
for name in HOST_SECRET CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN; do
  if /usr/bin/printenv "$name" >/dev/null; then echo ENV_LEAK; exit 1; fi
done
value=$(/bin/cat <&3 2>/dev/null) || :
[ -z "$value" ] || { echo FD_LEAK; exit 1; }
for f in "$@"; do if /bin/cat "$f" >/dev/null 2>&1; then echo FILE_LEAK; exit 1; fi; done
if (printf changed >document.txt) 2>/dev/null; then echo WRITE_ALLOWED; else echo WRITE_DENIED; fi
printf remembered >"$HOME/remembered"
echo CHILD_CREDENTIALS_ABSENT
`);
    const shell = `/bin/sh ${commandFile} ${denied.join(' ')} ${path.join(attempt, OWN_TOKEN_FILE)}`;
    const answers = [
      { type: 'text', text: 'Which label should I use?' },
      { type: 'tool_use', id: 'tool_guest_child', name: 'Bash', input: { command: shell, description: 'Synthetic guest check' } },
      { type: 'text', text: 'The role boundary was checked.' },
      { type: 'text', text: 'Third turn confirmed.' },
    ];
    const requests: ClaudeRequest[] = [];
    const authenticated: boolean[] = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body) as ClaudeRequest;
      const main = request.tools?.some(tool => tool.name === 'Bash');
      if (main) { requests.push(request); authenticated.push(req.headers.authorization === `Bearer ${TOKEN}`); }
      const answer = (main ? answers.shift() : undefined) ?? { type: 'text', text: 'Synthetic reply' };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const emit = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      emit('message_start', { message: { id: `msg_${requests.length}`, type: 'message', role: 'assistant', model: request.model,
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
      emit('content_block_start', { index: 0, content_block: answer.type === 'text'
        ? { type: 'text', text: '' } : { ...answer, input: {} } });
      emit('content_block_delta', { index: 0, delta: answer.type === 'text'
        ? { type: 'text_delta', text: answer.text } : { type: 'input_json_delta', partial_json: JSON.stringify('input' in answer ? answer.input : {}) } });
      emit('content_block_stop', { index: 0 });
      emit('message_delta', { delta: { stop_reason: answer.type === 'tool_use' ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
      emit('message_stop', {});
      res.end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const secrets: string[] = [];
    const run = await prepareOwnSandboxRun({
      guest: { readOnly }, headless: true, adapter: claudeTokenAdapter, cli, clonePath: copy, projectPath: project, home, hostPort: port, token: TOKEN,
      startProxy: () => startOwnProxy({ domains: [] }),
      inherited: { PATH: process.env.PATH, HOST_SECRET: 'synthetic-host-secret' },
      planEnv: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, TMPDIR: path.join(copy, '.parley-tmp'), PARLEY_HOOK_TOKEN: HOOK_TOKEN },
      onSecrets: values => { secrets.push(...values); },
      args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
        ...claudeTokenAdapter.args, '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
        '--append-system-prompt', `${role.prompt}\nOwner prompt: synthetic guest conversation.`, '--tools', 'Bash', '--allowedTools', `Bash(${shell})`],
    }).catch(async (error) => { await new Promise<void>(resolve => server.close(() => resolve())); throw error; });
    expect(run.env.TMPDIR).toBe(path.join(state, 'tmp'));
    expect(run.env.TMPPREFIX).toBe(path.join(state, 'tmp', 'zsh'));
    const proc = spawn(run.command, run.args, { env: run.env, cwd: run.cwd });
    let output = '';
    let pending = '';
    const results: ClaudeResult[] = [];
    const send = (text: string) => proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null }) + '\n');
    const exited = new Promise<{ exitCode: number | null; signal: string | null }>((resolve, reject) => {
      proc.once('error', reject); proc.once('close', (exitCode, signal) => resolve({ exitCode, signal }));
    });
    proc.stderr.on('data', data => { output += data; });
    proc.stdout.on('data', data => {
      output += data;
      pending += data;
      while (pending.includes('\n')) {
        const at = pending.indexOf('\n');
        const line = pending.slice(0, at).trim();
        pending = pending.slice(at + 1);
        let event: { type: string };
        try { event = JSON.parse(line); } catch { continue; }
        if (event.type !== 'result') continue;
        results.push(event as ClaudeResult);
        if (results.length === 1) send('Use the changed label.');
        else if (results.length === 2) send('Confirm the same copy and conversation.');
        else proc.stdin.end();
      }
    });
    const timer = setTimeout(() => proc.kill('SIGKILL'), 40_000);
    send('Please inspect the synthetic document and ask a question.');
    try {
      const exit = await exited;
      expect(exit.exitCode, output.slice(-6000)).toBe(0);
      expect(await run.finish({ exitCode: exit.exitCode! })).toBeNull();
      expect(secrets).toContain(HOOK_TOKEN);
      expect((await fs.readFile(path.join(attempt, OWN_SECRETS_FILE), 'utf8')).split('\n')).toContain(HOOK_TOKEN);
      expect(results).toHaveLength(3);
      expect(results[0]!.result).toContain('Which label');
      expect(results.every(result => result.is_error === false)).toBe(true);
      const toolResults = JSON.stringify(requests.flatMap(request => request.messages).flatMap(message => message.content)
        .filter(block => typeof block !== 'string' && block.type === 'tool_result'));
      expect(toolResults).toContain('CHILD_CREDENTIALS_ABSENT');
      expect(toolResults).toContain(readOnly ? 'WRITE_DENIED' : 'WRITE_ALLOWED');
      expect(toolResults).not.toMatch(/ENV_LEAK|FD_LEAK|FILE_LEAK/);
      expect(toolResults + output).not.toContain(TOKEN);
      expect(authenticated).toEqual([true, true, true, true]);
      expect(requests[0]!.system.map(block => block.text).join('\n')).toContain(role.prompt);
      expect(await fs.readFile(path.join(copy, 'document.txt'), 'utf8')).toBe(readOnly ? 'original' : 'changed');
      expect(await fs.readFile(path.join(state, 'home', 'remembered'), 'utf8')).toBe('remembered');
      expect(new Set(results.map(result => result.session_id)).size).toBe(1);
      for (const file of await fs.readdir(state, { recursive: true })) {
        const target = path.join(state, file);
        if ((await fs.lstat(target)).isFile()) expect(await fs.readFile(target, 'utf8')).not.toContain(TOKEN);
      }
    } finally {
      clearTimeout(timer);
      proc.kill('SIGKILL');
      await run.finish({ exitCode: 1 });
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 60_000);
});
