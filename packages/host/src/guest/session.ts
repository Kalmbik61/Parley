import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants, writeFileSync } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import {
  closeConversation, createGuestStore, createPendingSession, deleteSession, findGuestSession, guestLaunchShapeOk, isTrustedGuest, readMap, registerPreparedGuestSession,
  sessionRole, updateMap, workPaths,
} from '@parley/core';
import type { GuestLaunch, GuestSessionRef, ProviderEntry, ResolvedRoleChoice, RoleCatalog, WorkMap, WorkSession } from '@parley/core';
import { guestSessionChoiceSchema, guestSessionCreateSchema } from '@parley/protocol';
import type { GuestAgentStatus, GuestSessionAvailability, GuestSessionChoice, GuestSessionCreate, SessionRef } from '@parley/protocol';
import { checkCopySource, makeCopy, OWN_SECRETS_FILE, removeCopy, STATE_DIR } from '../agents-copy/own-copy.js';
import { hereFolderProblem, type OwnSandboxRun } from '../own-sandbox/run.js';
import type { CodexSignal } from '../pty/codex-terminal.js';
import type { GuestSendOutcome, GuestTurnInput } from './turns.js';
import type { LaunchMode } from '../sessions/sessions-service.js';
import { HostError } from '../errors.js';

export type GuestCheckPhase = 'create' | 'launch' | 'invite';
export interface GuestRuntimeCheck {
  choice: GuestSessionChoice;
  phase: GuestCheckPhase;
  entry: ProviderEntry;
  cliVersion: string;
  role: ResolvedRoleChoice;
}
/** G09 supplies both methods after verifying this provider/role/profile on the real CLI. */
export interface GuestSessionRuntime {
  /** Called synchronously at the authenticated receiver, before feed handling and PTY output. */
  onHook?(ref: SessionRef, body: Record<string, unknown>): void;
  onCodexSignal?(ref: SessionRef, signal: CodexSignal): void;
  hasRun?(ref: SessionRef): boolean;
  containsSecret(ref: SessionRef, bytes: Uint8Array): boolean;
  protectedSuffixBytes?(ref: SessionRef, bytes: Uint8Array): number;
  check(input: GuestRuntimeCheck): Promise<GuestSessionAvailability>;
  isReady(ref: SessionRef): boolean;
  agentStatus?(ref: SessionRef): GuestAgentStatus | undefined;
  canSend?(ref: SessionRef): boolean | undefined;
  send?(ref: SessionRef, input: GuestTurnInput): Promise<GuestSendOutcome> | undefined;
  waitUntilReady(ref: SessionRef): Promise<void>;
  prepareLaunch(input: {
    ref: SessionRef; session: WorkSession; mode: LaunchMode; entry: ProviderEntry;
    command: string; args: string[]; env: NodeJS.ProcessEnv; hookUrl: string;
    roleCatalog?: RoleCatalog;
    providerSessionId?: string | null;
  }): Promise<OwnSandboxRun>;
}
export interface GuestSessionChecks {
  check(choice: GuestSessionChoice, phase: GuestCheckPhase): Promise<void>;
  live(ref: SessionRef): boolean;
  ready(ref: SessionRef): boolean;
}
export const guestUnavailable = (reason: string) => new HostError('conflict', 'Guest session unavailable', { reason });
const preparationFile = 'guest-preparation.json';
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const identity = new RegExp(`^${uuid}$`);
const preparedFields = (session: WorkSession) => ({
  provider: session.provider, role: session.role, agent: session.agent, model: session.model, effort: session.effort,
  // A resumed here round stores its absent workspace as JSON null: both spellings hash the same.
  task: session.task, guestLaunch: session.guestLaunch, workspace: session.workspace ?? undefined,
});
const preparationHash = (session: WorkSession) => createHash('sha256').update(JSON.stringify(preparedFields(session))).digest('hex');

async function recoveryDirectory(dir: string): Promise<void> {
  let current = path.parse(dir).root;
  for (const part of dir.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    if (!(await lstat(current)).isDirectory()) throw guestUnavailable('The guest preparation path was replaced');
  }
  if (await realpath(dir) !== dir) throw guestUnavailable('The guest preparation path was replaced');
}
async function regularFile(file: string): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw guestUnavailable('The guest preparation file was replaced');
    return await handle.readFile('utf8');
  } finally { await handle.close(); }
}
async function privateGitTree(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    const stat = await lstat(file);
    if (stat.isDirectory()) await privateGitTree(file);
    else if (!stat.isFile() || stat.nlink !== 1) throw guestUnavailable('The guest repository was replaced');
  }
}

/** The receipt is outside the agent's writable roots and precedes the map commit. Never infer ownership from a map flag. */
export async function verifyPreparedGuestRecovery(target: SessionRef, instanceId?: string, terminal = false) {
  if (!path.isAbsolute(target.projectPath) || path.resolve(target.projectPath) !== target.projectPath
    || !/^[A-Za-z0-9_-]{1,128}$/.test(target.workId) || !/^[A-Za-z0-9_-]{1,128}$/.test(target.sessionId)) throw guestUnavailable('Invalid guest preparation');
  const map = await readMap(target.projectPath, target.workId);
  const session = map.sessions.find(s => s.id === target.sessionId);
  const launch = session?.guestLaunch;
  if (!session?.guest || session.worktree != null || launch?.version !== 1 || !new RegExp(`^guest-${uuid}$`).test(launch.copyId)
    || !guestLaunchShapeOk(session)) throw guestUnavailable('Invalid guest preparation');
  const root = workPaths(target.projectPath, target.workId).dir;
  const record = path.join(root, 'agent-copies', launch.copyId);
  const attempt = path.join(record, '1');
  const clone = path.join(attempt, 'clone');
  const gitDir = path.join(record, 'engine.git');
  const here = launch.mode === 'here';
  if (!here && (session.workspace?.kind !== 'clone' || session.workspace.path !== clone || session.workspace.branch !== `parley/guest/${launch.copyId}`)) throw guestUnavailable('The guest preparation copy does not match');
  await recoveryDirectory(here ? record : gitDir);
  const receipt = JSON.parse(await regularFile(path.join(record, preparationFile))) as {
    version: number; ref: GuestSessionRef; sessionHash: string;
  };
  if (receipt.version !== 1 || !receipt.ref || !identity.test(receipt.ref.instanceId)
    || receipt.ref.projectPath !== target.projectPath || receipt.ref.workId !== target.workId || receipt.ref.sessionId !== target.sessionId
    || instanceId !== undefined && receipt.ref.instanceId !== instanceId
    || receipt.sessionHash !== preparationHash(session)) throw guestUnavailable('The guest preparation receipt does not match');
  if (launch.mode === 'here') {
    // No copy, engine or base: the receipt and the attempt folder are the whole preparation.
    if (!terminal) {
      await recoveryDirectory(attempt);
      try { await recoveryDirectory(path.join(attempt, 'state')); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    return { ref: receipt.ref, session, attempt };
  }
  await privateGitTree(gitDir);
  // Do not use the clone's Git configuration or inherit Git variables from the Host environment.
  const git = (args: string[], input?: string) => new Promise<string>((resolve, reject) => {
    const child = execFile('git', [
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', ...args,
    ], { env: { PATH: '/usr/bin:/bin', HOME: path.join(record, 'git-home'), LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' }, timeout: 10000 },
    (error, stdout) => error ? reject(error) : resolve(stdout.trim()));
    child.stdin?.on('error', reject);
    child.stdin?.end(input);
  });
  if (await git([`--git-dir=${gitDir}`, 'rev-parse', '--is-bare-repository']) !== 'true'
    || await git([`--git-dir=${gitDir}`, 'rev-parse', '--verify', 'refs/heads/base-1^{commit}']) !== launch.base
    || await git(['-C', target.projectPath, 'rev-parse', '--verify', `${launch.base}^{commit}`]) !== launch.base) throw guestUnavailable('The guest preparation base does not match');
  if (!terminal) {
    await recoveryDirectory(path.join(clone, '.git'));
    const config = await regularFile(path.join(clone, '.git', 'config'));
    if (await git(['config', '--no-includes', '--file', '-', '--get', 'remote.origin.url'], config) !== gitDir) throw guestUnavailable('The guest preparation is not its Host clone');
    try { await recoveryDirectory(path.join(attempt, 'state')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return { ref: receipt.ref, session, attempt };
}

/** Startup only: restored instances are closed atomically and have no guest admission or CLI continuation. */
export async function recoverPreparedGuestSessions(entries: ReadonlyArray<{ projectPath: string; map: WorkMap }>): Promise<void> {
  let incomplete = false;
  for (const entry of entries) {
    for (const session of entry.map.sessions) {
      const target = { projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: session.id };
      if (!session.guestLaunch || findGuestSession(target)) continue;
      try {
        const prepared = await verifyPreparedGuestRecovery(target);
        registerPreparedGuestSession(target, { instanceId: prepared.ref.instanceId, session: prepared.session });
      } catch { incomplete = true; }
    }
  }
  if (incomplete) throw guestUnavailable('Guest preparation recovery incomplete; copies retained and access closed');
}
export function guestRole(choice: GuestSessionChoice) {
  if (choice.agent !== undefined && choice.role !== undefined) throw guestUnavailable('Choose either an agent or a role');
  return choice.role ?? (choice.agent === undefined ? null : { source: 'claude' as const, name: choice.agent });
}
export function guestChoice(ref: SessionRef, session: WorkSession): GuestSessionChoice {
  return { projectPath: ref.projectPath, workId: ref.workId, provider: session.provider,
    role: sessionRole(session), ...(session.model === undefined ? {} : { model: session.model }),
    ...(session.effort === undefined ? {} : { effort: session.effort }),
    ...(session.guestLaunch?.trusted === true ? { trusted: true as const } : {}) };
}
export async function guestAvailability(raw: GuestSessionChoice, checks: GuestSessionChecks): Promise<GuestSessionAvailability> {
  const choice = guestSessionChoiceSchema.parse(raw);
  try {
    guestRole(choice);
    const map = await readMap(choice.projectPath, choice.workId);
    if (map.work.status === 'archived') throw guestUnavailable('The workspace is archived');
    // Here works in the folder itself: no copy source and no base to report.
    // A trusted guest works in the owner's own folders by the owner's choice: the sandbox folder rules do not apply.
    const closedFolder = choice.mode === 'here' && choice.trusted !== true ? hereFolderProblem(await realpath(choice.projectPath), userInfo().homedir) : null;
    if (closedFolder !== null) throw guestUnavailable(closedFolder);
    const baseCommit = choice.mode === 'here' ? undefined : await checkCopySource({ projectPath: choice.projectPath, root: workPaths(choice.projectPath, choice.workId).dir });
    await checks.check(choice, 'create');
    return { available: true, ...(baseCommit === undefined ? {} : { baseCommit }) };
  } catch (error) {
    const reason = error instanceof HostError && typeof error.data?.reason === 'string' ? error.data.reason : error instanceof Error ? error.message : 'The guest profile is unavailable';
    return { available: false, reason };
  }
}
/**
 * The attempt of a new round: a copy gets its clone from `base` (HEAD by default); here gets only the empty attempt
 * folder, without a workspace, because the agent works in the project folder.
 */
async function prepareAttempt(projectPath: string, root: string, copyRoot: string, here: boolean, base?: string, trusted = false)
  : Promise<{ guestLaunch: GuestLaunch; workspace?: NonNullable<WorkSession['workspace']> }> {
  const copyId = path.basename(copyRoot);
  const mark = trusted ? { trusted: true as const } : {};
  // A trusted guest has no sandbox run to make these: the `state` folder (guest input) and an empty secrets file
  // (the launch fills it) exist from the start, so the result and attachment checks see the same attempt as for a sandboxed one.
  const trustedFiles = async (attempt: string) => {
    if (!trusted) return;
    await mkdir(path.join(attempt, STATE_DIR), { mode: 0o700 });
    await writeFile(path.join(attempt, OWN_SECRETS_FILE), '', { flag: 'wx', mode: 0o600 });
  };
  if (here) {
    await mkdir(path.join(copyRoot, '1'), { mode: 0o700 });
    await trustedFiles(path.join(copyRoot, '1'));
    return { guestLaunch: { version: 1, copyId, mode: 'here', ...mark } };
  }
  const copy = await makeCopy({ projectPath, root, recordId: copyId, attempt: 1, ...(base === undefined ? {} : { base }) });
  await trustedFiles(path.dirname(copy.clonePath));
  return { guestLaunch: { version: 1, copyId, base: copy.base, ...mark },
    workspace: { kind: 'clone', path: copy.clonePath, sha: copy.base, branch: `parley/guest/${copyId}` } };
}
/** A trusted guest starts like an ordinary session, which may wait for a decision or a free slot: the guest chat cannot wait, so it says why. */
function refuseUnstarted(outcome: string): void {
  if (outcome === 'held') throw guestUnavailable('The agent waits for a decision (folder trust or project servers). Answer it in an ordinary session first, then start the trusted guest again');
  if (outcome === 'queued') throw guestUnavailable('The machine is at its session limit. Close an unused session and start the trusted guest again');
}
/** Host alone assigns the copy identity, base and workspace. No existing session can enter this path. */
export async function createGuestSession(raw: GuestSessionCreate, deps: GuestSessionChecks & {
  launch(ref: SessionRef, mode: LaunchMode): Promise<string>;
  stop(ref: SessionRef): Promise<void>;
  reapFailure(ref: SessionRef): string | null;
  waitUntilReady(ref: SessionRef): Promise<void>;
}): Promise<SessionRef> {
  const input = guestSessionCreateSchema.parse(raw);
  const { label, prompt, ...choice } = input;
  const availability = await guestAvailability(choice, deps);
  if (!availability.available) throw guestUnavailable(availability.reason);
  const root = workPaths(input.projectPath, input.workId).dir;
  const copyId = `guest-${randomUUID()}`;
  const instanceId = randomUUID();
  const copyRoot = path.join(root, 'agent-copies', copyId);
  let ref: SessionRef | undefined;
  let prepared: GuestSessionRef | undefined;
  let ownsCopy = false;
  try {
    await mkdir(path.join(root, 'agent-copies'), { recursive: true });
    if (!(await lstat(path.join(root, 'agent-copies'))).isDirectory()) throw guestUnavailable('The guest copy root is unavailable');
    await mkdir(copyRoot);
    ownsCopy = true;
    const copy = await prepareAttempt(input.projectPath, root, copyRoot, choice.mode === 'here', undefined, choice.trusted === true);
    await deps.check(choice, 'create');
    const sessionId = await createPendingSession(input.projectPath, input.workId, {
      provider: input.provider, label, task: prompt, role: guestRole(choice),
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.effort === undefined ? {} : { effort: input.effort }),
      ...(copy.workspace === undefined ? {} : { workspace: copy.workspace }),
    }, (map, id) => {
      if (map.work.status === 'archived') throw guestUnavailable('The workspace is archived');
      ref = { projectPath: input.projectPath, workId: input.workId, sessionId: id };
      const session = map.sessions.find(s => s.id === id)!;
      session.guest = { state: 'prepared' };
      session.guestLaunch = copy.guestLaunch;
      writeFileSync(path.join(copyRoot, preparationFile), JSON.stringify({ version: 1, ref: { ...ref, instanceId }, sessionHash: preparationHash(session) }), { flag: 'wx', mode: 0o600 });
    });
    ref = { projectPath: input.projectPath, workId: input.workId, sessionId };
    await verifyGuestSession(ref, deps, 'launch', false);
    const outcome = await deps.launch(ref, 'launch');
    if (choice.trusted === true) refuseUnstarted(outcome);
    if (outcome !== 'started' || !deps.live(ref)) throw guestUnavailable('The isolated agent did not start');
    await deps.waitUntilReady(ref);
    await verifyGuestSession(ref, deps, 'invite', false);
    prepared = registerPreparedGuestSession(ref);
    if (prompt !== '') createGuestStore(prepared).append({ author: { kind: 'owner', name: 'Owner' }, clientMsgId: 'owner-preparation', text: prompt, attachmentIds: [] });
    return ref;
  } catch (error) {
    if (ref !== undefined) {
      let stopError: unknown;
      try { await deps.stop(ref); } catch (caught) { stopError = caught; }
      const reapFailure = deps.reapFailure(ref);
      if (stopError || deps.live(ref) || reapFailure !== null) {
        let prepared = findGuestSession(ref);
        if (!prepared) {
          try {
            const retained = await verifyPreparedGuestRecovery(ref);
            prepared = registerPreparedGuestSession(ref, { instanceId: retained.ref.instanceId, session: retained.session });
          } catch { /* A replaced copy stays retained without acquiring an owner instance. */ }
        }
        if (prepared) createGuestStore(prepared).revoke();
        await updateMap(ref.projectPath, ref.workId, map => {
          const session = map.sessions.find(s => s.id === ref!.sessionId);
          if (session) session.guest = { state: 'closed' };
        });
        throw new HostError('conflict', 'Guest session cleanup incomplete; the copy was retained for recovery', {
          reason: 'cleanup_incomplete', ref, detail: reapFailure ?? (stopError instanceof Error ? stopError.message : 'The isolated agent is still running'),
        });
      }
      // Only this failed creation can discard its unpublished registration, after confirmed stop/reap.
      if (prepared && findGuestSession(ref)?.instanceId === prepared.instanceId) createGuestStore(prepared).delete();
      await updateMap(ref.projectPath, ref.workId, map => {
        const session = map.sessions.find(s => s.id === ref!.sessionId);
        // Confirmed rollback releases only the copy allocated by this invocation.
        if (session?.guestLaunch?.copyId === copyId) delete session.guestLaunch;
      });
      await deleteSession(ref.projectPath, ref.workId, ref.sessionId);
    }
    if (ownsCopy) await removeCopy({ root, path: copyRoot });
    throw error;
  }
}
/** Rechecked before launch, invitation, delivery and admission; a G04 row by itself grants nothing. */
export async function verifyGuestSession(ref: SessionRef, deps: GuestSessionChecks, phase: GuestCheckPhase = 'invite', registered = true): Promise<WorkSession> {
  const prepared = findGuestSession(ref);
  if (registered && prepared && createGuestStore(prepared).operation()) throw guestUnavailable('A guest lifecycle operation is in progress');
  const map = await readMap(ref.projectPath, ref.workId);
  const session = map.sessions.find(s => s.id === ref.sessionId);
  const launch = session?.guestLaunch;
  if (map.work.status === 'archived' || !session?.guest || session.lifecycle === 'closed'
    || ['revoked', 'closed'].includes(session.guest.state) || launch?.version !== 1
    || !/^guest-[0-9a-f-]{36}$/.test(launch.copyId) || !guestLaunchShapeOk(session)
    || session.worktree != null || registered && !findGuestSession(ref)) throw guestUnavailable('The isolated guest session is not prepared');
  const root = workPaths(ref.projectPath, ref.workId).dir;
  const clone = path.join(root, 'agent-copies', launch.copyId, '1', 'clone');
  const here = launch.mode === 'here';
  if (!here && (session.workspace?.kind !== 'clone' || session.workspace.path !== clone || session.workspace.branch !== `parley/guest/${launch.copyId}`)) throw guestUnavailable('The guest copy does not match this session');
  // Here has no clone: the attempt folder is the deepest Host-owned directory.
  const deepest = here ? `agent-copies/${launch.copyId}/1` : `agent-copies/${launch.copyId}/1/clone`;
  for (const dir of ['agent-copies', `agent-copies/${launch.copyId}`, `agent-copies/${launch.copyId}/1`, ...(here ? [] : [deepest])]) {
    if (!(await lstat(path.join(root, dir))).isDirectory()) throw guestUnavailable('The guest copy is unavailable');
  }
  if (await realpath(path.join(root, deepest)) !== path.join(await realpath(root), deepest)) throw guestUnavailable('The guest copy was replaced');
  await deps.check(guestChoice(ref, session), phase);
  const latest = await readMap(ref.projectPath, ref.workId);
  const current = latest.sessions.find(s => s.id === ref.sessionId);
  const fields = ['provider', 'role', 'agent', 'model', 'effort', 'task', 'workspace', 'worktree', 'guest', 'guestLaunch', 'lifecycle'] as const;
  if (latest.work.status === 'archived' || !current || fields.some(key => JSON.stringify(current[key]) !== JSON.stringify(session[key]))) throw guestUnavailable('The guest session changed during verification');
  // Только живой Codex завершает внутреннее создание/возобновление на экране входа/доверия; публичное приглашение и прочие провайдеры требуют Ready.
  if (phase === 'invite' && (!deps.live(ref) || ((registered || current.provider !== 'codex') && !deps.ready(ref)) || current.lifecycle !== 'active')) throw guestUnavailable('The isolated agent is not running');
  return session;
}

const CONVERSATION_FIELDS = [
  'providerSessionId', 'codexThreadBinding', 'codexHistoryThreadId', 'qwenTranscript', 'kimiNativeBinding', 'kimiTerminal',
  'kimiChatCheckpoint', 'kimiNativeBootstrap', 'grokBinding', 'previousConversations',
] as const satisfies readonly (keyof WorkSession)[];
type SavedConversation = Pick<WorkSession, typeof CONVERSATION_FIELDS[number]>;

/**
 * A resumed trusted round is a new provider conversation: the old id and every binding of it (Codex thread, Kimi, Qwen,
 * Grok) would make the provider continue it, or refuse it in the new copy's folder. The old conversation stays in the
 * session history. Returns the cleared values so a failed resume can put them back.
 */
export async function startFreshConversation(target: SessionRef): Promise<SavedConversation> {
  let saved: SavedConversation = { providerSessionId: null };
  await updateMap(target.projectPath, target.workId, map => {
    const row = map.sessions.find(s => s.id === target.sessionId);
    if (!row) return;
    saved = Object.fromEntries(CONVERSATION_FIELDS.filter(key => row[key] !== undefined).map(key => [key, row[key]])) as SavedConversation;
    if (row.providerSessionId !== null) row.previousConversations = closeConversation(row, new Date().toISOString(), 'rotation');
    row.providerSessionId = null;
    for (const key of CONVERSATION_FIELDS) if (key !== 'providerSessionId' && key !== 'previousConversations') delete row[key];
  });
  return saved;
}

export async function restoreConversation(target: SessionRef, saved: SavedConversation): Promise<void> {
  await updateMap(target.projectPath, target.workId, map => {
    const row = map.sessions.find(s => s.id === target.sessionId);
    if (!row) return;
    for (const key of CONVERSATION_FIELDS) delete row[key];
    Object.assign(row, saved);
  });
}

/** Trusted guest only: the round is still open but its agent process is gone; relaunch it with `--resume`. */
export async function restartGuestSession(target: SessionRef, deps: GuestSessionChecks & {
  launch(ref: SessionRef, mode: LaunchMode): Promise<string>;
  waitUntilReady(ref: SessionRef): Promise<void>;
}): Promise<SessionRef> {
  const prepared = findGuestSession(target);
  if (!prepared) throw guestUnavailable('The guest session is not prepared');
  const store = createGuestStore(prepared);
  const snapshot = store.state();
  if (['revoked', 'closed'].includes(snapshot.state) || snapshot.result.state !== 'none' || store.operation()) {
    throw guestUnavailable('The guest round is not open for a restart');
  }
  const session = (await readMap(target.projectPath, target.workId)).sessions.find(s => s.id === target.sessionId);
  if (!session || !isTrustedGuest(session)) throw guestUnavailable('Only a trusted guest agent can be restarted');
  if (deps.live(target)) throw guestUnavailable('The guest agent is already running');
  // The dead process never answers its turn in flight: end it, or the queue would wait on it forever.
  for (const turn of store.turns()) if (['sending', 'submitted', 'unknown'].includes(turn.outcome)) store.setTurnOutcome(turn.id, 'interrupted', true);
  const outcome = await deps.launch(target, 'resume');
  refuseUnstarted(outcome);
  if (outcome !== 'started' || !deps.live(target)) throw guestUnavailable('The guest agent did not start');
  await deps.waitUntilReady(target);
  return target;
}

/**
 * Owner-only G26: a finished card re-enters `prepared` with a fresh isolated copy based on the preserved
 * result commit (or the original base), the same provider and role, no repeated task prompt, and a guest
 * boundary that keeps the old invitation and old messages closed to the new guest.
 */
export async function resumeGuestSession(target: SessionRef, deps: GuestSessionChecks & {
  launch(ref: SessionRef, mode: LaunchMode): Promise<string>;
  stop(ref: SessionRef): Promise<void>;
  reapFailure(ref: SessionRef): string | null;
  waitUntilReady(ref: SessionRef): Promise<void>;
}): Promise<SessionRef> {
  if (!path.isAbsolute(target.projectPath) || path.resolve(target.projectPath) !== target.projectPath
    || !/^[A-Za-z0-9_-]{1,128}$/.test(target.workId) || !/^[A-Za-z0-9_-]{1,128}$/.test(target.sessionId)) throw guestUnavailable('Invalid guest session ref');
  const prepared = findGuestSession(target);
  if (!prepared) throw guestUnavailable('The guest session is not prepared');
  const store = createGuestStore(prepared);
  const snapshot = store.state();
  if (snapshot.state !== 'closed' || !['published', 'empty', 'in-place'].includes(snapshot.result.state) || snapshot.result.cleanup !== 'done') {
    throw guestUnavailable('Finish and preserve the guest result before resuming it');
  }
  const map = await readMap(target.projectPath, target.workId);
  const session = map.sessions.find(s => s.id === target.sessionId);
  const launch = session?.guestLaunch;
  if (map.work.status === 'archived' || !session?.guest || session.guest.state !== 'closed' || session.lifecycle === 'closed'
    || launch?.version !== 1 || !/^guest-[0-9a-f-]{36}$/.test(launch.copyId) || !guestLaunchShapeOk(session)
    // Only here finishes in place, and here never captures a copy.
    || (launch.mode === 'here') !== (snapshot.result.state === 'in-place') || session.worktree != null
    || deps.live(target) || deps.reapFailure(target) !== null) {
    throw guestUnavailable('The finished guest session cannot be resumed');
  }
  const result = snapshot.result;
  const base = launch.mode === 'here' ? undefined : result.state === 'published' && result.commit ? result.commit : launch.base;
  const root = workPaths(target.projectPath, target.workId).dir;
  const copyId = `guest-${randomUUID()}`;
  const copyRoot = path.join(root, 'agent-copies', copyId);
  let token: string;
  try { token = store.claimOperation('resume', { session, copyId }); }
  catch { throw guestUnavailable('Another guest lifecycle operation is in progress'); }
  let ownsCopy = false;
  let resumed = false;
  let launching = false;
  let retained = false;
  let conversation: SavedConversation | undefined;
  try {
    await deps.check(guestChoice(target, session), 'create');
    await mkdir(path.join(root, 'agent-copies'), { recursive: true });
    if (!(await lstat(path.join(root, 'agent-copies'))).isDirectory()) throw guestUnavailable('The guest copy root is unavailable');
    await mkdir(copyRoot);
    ownsCopy = true;
    const { guestLaunch, workspace } = await prepareAttempt(target.projectPath, root, copyRoot, launch.mode === 'here', base, launch.trusted === true);
    writeFileSync(path.join(copyRoot, preparationFile), JSON.stringify({
      version: 1, ref: prepared, sessionHash: preparationHash({ ...session, guestLaunch, ...(workspace === undefined ? {} : { workspace }) }),
    }), { flag: 'wx', mode: 0o600 });
    // The copy and the durable round checkpoint change in the same SQLite transaction.
    store.resumeRound(token, { guestLaunch, ...(workspace === undefined ? {} : { workspace }) });
    resumed = true;
    if (launch.trusted === true) conversation = await startFreshConversation(target);
    await verifyGuestSession(target, deps, 'launch', false);
    if (deps.live(target)) throw guestUnavailable('Another isolated agent is already running');
    launching = true;
    const outcome = await deps.launch(target, 'launch');
    if (launch.trusted === true) refuseUnstarted(outcome);
    if (outcome !== 'started' || !deps.live(target)) throw guestUnavailable('The isolated agent did not start');
    await deps.waitUntilReady(target);
    await verifyGuestSession(target, deps, 'invite', false);
    return target;
  } catch (error) {
    if (resumed) {
      if (!store.ownsResume(token)) throw guestUnavailable('The guest resume no longer owns this copy; retained for recovery');
      let stopError: unknown;
      if (launching) {
        try { await deps.stop(target); } catch (caught) { stopError = caught; }
      }
      const reapFailure = deps.reapFailure(target);
      if (stopError || deps.live(target) || reapFailure !== null) {
        store.beginResultCapture(path.join(copyRoot, '1', 'clone'));
        store.abandonOperation(token);
        retained = true;
        throw new HostError('conflict', 'Guest resume cleanup incomplete; the copy and previous round were retained for recovery', {
          reason: 'cleanup_incomplete', ref: target, detail: reapFailure ?? (stopError instanceof Error ? stopError.message : 'The isolated agent is still running'),
        });
      }
      store.rollbackResume(token);
      if (conversation !== undefined) await restoreConversation(target, conversation);
    }
    if (ownsCopy) await removeCopy({ root, path: copyRoot });
    throw error;
  } finally {
    if (!retained) store.releaseOperation(token);
  }
}
