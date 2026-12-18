/** Installed Codex CLI in a real PTY against the synthetic local API; no human account or network service. */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildRoleCatalog, closeWorkDb, createWork, findRunnerBinary, readMap, resolveRoleChoice } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeCodexLogin, labOutputs, labShell, startCodexLab, type CodexLab } from '../../test/codex-lab.js';
import { connectRaw, hello, removeHome, tempHome, waitConnected, type TestClient } from '../../test/helpers.js';
import { startHost, type RunningHost } from '../host.js';
import { prepareOwnSandboxRun, type OwnSandboxRun } from '../own-sandbox/run.js';
import { probeCliVersion } from '../providers/versions.js';

const exec = promisify(execFile);

describe.runIf(process.env.PARLEY_GUEST_CLI_LIVE === '1')('guest Codex native PTY with synthetic API', () => {
  let root: string;
  let hostHome: string | undefined;
  let lab: CodexLab | undefined;
  let host: RunningHost | undefined;
  let client: TestClient | undefined;
  let runs: OwnSandboxRun[] = [];

  afterEach(async () => {
    client?.close(); client = undefined;
    await host?.context.shutdown('test'); host = undefined;
    if (hostHome !== undefined) { await removeHome(hostHome); hostHome = undefined; }
    for (const run of runs.splice(0)) await run.finish({ exitCode: 0 });
    await lab?.close(); lab = undefined;
    closeWorkDb(); vi.unstubAllEnvs();
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  });

  it.each([true, false])('readOnly=%s: native PTY screen, two turns on one process, bound history and copy isolation', async readOnly => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'guest-codex-live-')));
    const nativeHome = path.join(root, 'native-home');
    const project = path.join(root, 'source');
    await mkdir(path.join(nativeHome, '.codex'), { recursive: true });
    await mkdir(project);
    await writeFile(path.join(nativeHome, '.codex', 'auth.json'), fakeCodexLogin(), { mode: 0o600 });
    vi.stubEnv('PARLEY_HOME', path.join(root, 'parley-home'));
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args: string[]) => exec('git', ['-C', project, '-c', 'user.name=Synthetic', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { env: gitEnv });
    await git('init', '-q');
    await writeFile(path.join(project, 'tracked.txt'), 'original');
    await git('add', 'tracked.txt');
    await git('commit', '-qm', 'Synthetic base');
    await writeFile(path.join(project, 'owner-note.txt'), 'uncommitted owner file\n');

    const cli = await realpath(await findRunnerBinary('codex'));
    expect(cli.startsWith(root + path.sep)).toBe(false);
    lab = await startCodexLab(path.join(root, 'lab'));
    lab.script([
      labShell('printf changed > tracked.txt; printf SYNTHETIC_TOOL_DONE'),
      { text: 'SYNTHETIC_FIRST' },
      { text: 'SYNTHETIC_SECOND' },
    ]);

    runs = [];
    hostHome = await tempHome();
    host = await startHost({
      home: hostHome,
      probeVersion: async command => command === 'codex' ? probeCliVersion(command) : null,
      ownSandbox: {
        userHome: nativeHome,
        gate: { reaperReady: async () => true, probesBlock: async () => null },
        prepare: async given => {
          const run = await prepareOwnSandboxRun({
            ...given,
            startProxy: lab!.startProxy,
            extraCa: lab!.ca,
            extraRead: [...(given.extraRead ?? []), ...given.adapter.readAllow(userInfo().homedir)],
          });
          runs.push(run);
          return run;
        },
      },
    });
    client = connectRaw(host.paths.socket);
    await waitConnected(client.socket);
    await hello(client, (await readFile(host.paths.token, 'utf8')).trim());
    let ptyOutputBytes = 0;
    let nextId = 1000;
    const call = async (method: string, params: object) => {
      const id = ++nextId;
      client!.send({ id, method, params });
      for (;;) {
        const response = await client!.next();
        if (response.event === 'pty.output'
          && (response.data as { ref?: SessionRef })?.ref?.projectPath === project) {
          ptyOutputBytes += Buffer.byteLength((response.data as { data: string }).data);
        }
        if (response.id !== id) continue;
        if (response.error) throw new Error(`${method}: ${JSON.stringify(response.error)}`);
        return response.result;
      }
    };

    const work = await createWork(project, { title: 'Synthetic Codex guest' });
    const { ref } = await call('guest.sessions.create', {
      projectPath: project, workId: work.work.id, provider: 'codex', label: 'Synthetic',
      role: { source: 'builtin', name: readOnly ? 'planner' : 'executor' }, prompt: '',
    }) as { ref: SessionRef };
    const session = async () => (await readMap(project, work.work.id)).sessions.find(row => row.id === ref!.sessionId)!;
    const pid = (await session()).pid;
    expect(pid).toBeGreaterThan(0);
    expect(resolveRoleChoice(buildRoleCatalog(), { roleId: readOnly ? 'builtin:planner' : 'builtin:executor', provider: 'codex' }).readOnly).toBe(readOnly);

    const attached = await call('pty.attach', { ref }) as { snapshot: string; generation?: string };
    expect(attached.snapshot.trim().length).toBeGreaterThan(0);
    const generation = attached.generation;
    expect(generation).toEqual(expect.any(String));

    const readHistory = () => call('guest.chat.request', { ref, message: { type: 'chat.history', afterSeq: 0, limit: 100 } }) as Promise<{
      type: string; messages: Array<{ id: string; author: { kind: string }; text: string; replyTo?: string; delivery?: string }>;
    }>;
    const turns = [
      { text: 'SYNTHETIC_TURN_1', reply: 'SYNTHETIC_FIRST' },
      { text: 'SYNTHETIC_TURN_2', reply: 'SYNTHETIC_SECOND' },
    ];
    const replies: Array<{ replyTo?: string; text: string }> = [];
    for (const turn of turns) {
      const ack = await call('guest.chat.request', { ref, message: { type: 'chat.send', clientMsgId: `synthetic-${turn.text}`, text: turn.text, attachmentIds: [] } }) as { type: string; id: string };
      expect(ack).toMatchObject({ type: 'chat.ack', id: expect.any(String) });
      await expect.poll(async () => {
        const { messages } = await readHistory();
        return {
          owner: messages.find(message => message.id === ack.id),
          agent: messages.find(message => message.author.kind === 'agent' && message.replyTo === ack.id),
        };
      }, { timeout: 30_000, interval: 100 }).toMatchObject({
        owner: { id: ack.id, author: { kind: 'owner' }, delivery: 'done' },
        agent: { author: { kind: 'agent' }, replyTo: ack.id, text: turn.reply },
      });
      const { messages } = await readHistory();
      replies.push(...messages.filter(message => message.author.kind === 'agent' && message.replyTo === ack.id));
    }

    expect(replies).toHaveLength(2);
    expect(replies.map(reply => reply.text)).toEqual(['SYNTHETIC_FIRST', 'SYNTHETIC_SECOND']);
    expect(new Set(replies.map(reply => reply.replyTo)).size).toBe(2);
    expect(await session()).toMatchObject({ pid, lifecycle: 'active' });
    expect(runs).toHaveLength(1);
    expect((await call('pty.attach', { ref })).generation).toBe(generation);
    const screen = await call('pty.screenText', { ref }) as { lines: string[] };
    expect(screen.lines.join('\n').trim().length).toBeGreaterThan(0);
    expect(ptyOutputBytes).toBeGreaterThan(0);
    await expect.poll(() => call('guest.sessions.status', { ref }), { timeout: 10_000 }).toMatchObject({ agent: { state: 'ready' } });

    const clone = (await session()).workspace!.path;
    const outputs = labOutputs(lab.requests);
    expect(outputs).toContain('SYNTHETIC_TOOL_DONE');
    if (readOnly) expect(outputs).toMatch(/not permitted|denied|read.only/i);
    expect(await readFile(path.join(clone, 'tracked.txt'), 'utf8')).toBe(readOnly ? 'original' : 'changed');
    await expect(readFile(path.join(clone, 'owner-note.txt'), 'utf8')).rejects.toThrow();
    expect(await readFile(path.join(project, 'tracked.txt'), 'utf8')).toBe('original');
  }, 90_000);
});
