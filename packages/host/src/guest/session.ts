import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  createGuestStore, createPendingSession, deleteSession, findGuestSession, readMap, registerPreparedGuestSession,
  sessionRole, updateMap, workPaths,
} from '@parley/core';
import type { ProviderEntry, ResolvedRoleChoice, WorkSession } from '@parley/core';
import { guestSessionChoiceSchema, guestSessionCreateSchema } from '@parley/protocol';
import type { GuestSessionAvailability, GuestSessionChoice, GuestSessionCreate, SessionRef } from '@parley/protocol';
import { checkCopySource, makeCopy, removeCopy } from '../agents-copy/own-copy.js';
import type { OwnSandboxRun } from '../own-sandbox/run.js';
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
  hasRun?(ref: SessionRef): boolean;
  containsSecret(ref: SessionRef, bytes: Uint8Array): boolean;
  check(input: GuestRuntimeCheck): Promise<GuestSessionAvailability>;
  isReady(ref: SessionRef): boolean;
  waitUntilReady(ref: SessionRef): Promise<void>;
  prepareLaunch(input: {
    ref: SessionRef; session: WorkSession; mode: LaunchMode;
    command: string; args: string[]; env: NodeJS.ProcessEnv; hookUrl: string;
  }): Promise<OwnSandboxRun>;
}
export interface GuestSessionChecks {
  check(choice: GuestSessionChoice, phase: GuestCheckPhase): Promise<void>;
  live(ref: SessionRef): boolean;
  ready(ref: SessionRef): boolean;
}
export const guestUnavailable = (reason: string) => new HostError('conflict', 'Guest session unavailable', { reason });
export function guestRole(choice: GuestSessionChoice) {
  if (choice.agent !== undefined && choice.role !== undefined) throw guestUnavailable('Choose either an agent or a role');
  return choice.role ?? (choice.agent === undefined ? null : { source: 'claude' as const, name: choice.agent });
}
export function guestChoice(ref: SessionRef, session: WorkSession): GuestSessionChoice {
  return { projectPath: ref.projectPath, workId: ref.workId, provider: session.provider,
    role: sessionRole(session), ...(session.model === undefined ? {} : { model: session.model }),
    ...(session.effort === undefined ? {} : { effort: session.effort }) };
}
export async function guestAvailability(raw: GuestSessionChoice, checks: GuestSessionChecks): Promise<GuestSessionAvailability> {
  const choice = guestSessionChoiceSchema.parse(raw);
  try {
    guestRole(choice);
    const map = await readMap(choice.projectPath, choice.workId);
    if (map.work.status === 'archived') throw guestUnavailable('The workspace is archived');
    await checkCopySource({ projectPath: choice.projectPath, root: workPaths(choice.projectPath, choice.workId).dir });
    await checks.check(choice, 'create');
    return { available: true };
  } catch (error) {
    const reason = error instanceof HostError && typeof error.data?.reason === 'string' ? error.data.reason : error instanceof Error ? error.message : 'The guest profile is unavailable';
    return { available: false, reason };
  }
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
  const copyRoot = path.join(root, 'agent-copies', copyId);
  let ref: SessionRef | undefined;
  let ownsCopy = false;
  try {
    await mkdir(path.join(root, 'agent-copies'), { recursive: true });
    if (!(await lstat(path.join(root, 'agent-copies'))).isDirectory()) throw guestUnavailable('The guest copy root is unavailable');
    await mkdir(copyRoot);
    ownsCopy = true;
    const copy = await makeCopy({ projectPath: input.projectPath, root, recordId: copyId, attempt: 1 });
    await deps.check(choice, 'create');
    const sessionId = await createPendingSession(input.projectPath, input.workId, {
      provider: input.provider, label, task: prompt, role: guestRole(choice),
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.effort === undefined ? {} : { effort: input.effort }),
      workspace: { kind: 'clone', path: copy.clonePath, sha: copy.base, branch: `parley/guest/${copyId}` },
    }, (map, id) => {
      if (map.work.status === 'archived') throw guestUnavailable('The workspace is archived');
      ref = { projectPath: input.projectPath, workId: input.workId, sessionId: id };
      const session = map.sessions.find(s => s.id === id)!;
      session.guest = { state: 'prepared' };
      session.guestLaunch = { version: 1, copyId, base: copy.base };
    });
    ref = { projectPath: input.projectPath, workId: input.workId, sessionId };
    await verifyGuestSession(ref, deps, 'launch', false);
    if (await deps.launch(ref, 'launch') !== 'started' || !deps.live(ref)) throw guestUnavailable('The isolated agent did not start');
    await deps.waitUntilReady(ref);
    await verifyGuestSession(ref, deps, 'invite', false);
    const prepared = registerPreparedGuestSession(ref);
    if (prompt !== '') createGuestStore(prepared).append({ author: { kind: 'owner', name: 'Owner' }, clientMsgId: 'owner-preparation', text: prompt, attachmentIds: [] });
    return ref;
  } catch (error) {
    if (ref !== undefined) {
      let stopError: unknown;
      try { await deps.stop(ref); } catch (caught) { stopError = caught; }
      const reapFailure = deps.reapFailure(ref);
      if (stopError || deps.live(ref) || reapFailure !== null) {
        const prepared = findGuestSession(ref);
        if (prepared) createGuestStore(prepared).revoke();
        await updateMap(ref.projectPath, ref.workId, map => {
          const session = map.sessions.find(s => s.id === ref!.sessionId);
          if (session) session.guest = { state: 'closed' };
        });
        throw new HostError('conflict', 'Guest session cleanup incomplete; the copy was retained for recovery', {
          reason: 'cleanup_incomplete', ref, detail: reapFailure ?? (stopError instanceof Error ? stopError.message : 'The isolated agent is still running'),
        });
      }
      await deleteSession(ref.projectPath, ref.workId, ref.sessionId);
    }
    if (ownsCopy) await removeCopy({ root, path: copyRoot });
    throw error;
  }
}
/** Rechecked before launch, invitation, delivery and admission; a G04 row by itself grants nothing. */
export async function verifyGuestSession(ref: SessionRef, deps: GuestSessionChecks, phase: GuestCheckPhase = 'invite', registered = true): Promise<WorkSession> {
  const map = await readMap(ref.projectPath, ref.workId);
  const session = map.sessions.find(s => s.id === ref.sessionId);
  const launch = session?.guestLaunch;
  if (map.work.status === 'archived' || !session?.guest || session.lifecycle === 'closed'
    || ['revoked', 'closed'].includes(session.guest.state) || launch?.version !== 1
    || !/^guest-[0-9a-f-]{36}$/.test(launch.copyId) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(launch.base)
    || session.workspace?.kind !== 'clone' || session.workspace.sha !== launch.base
    || session.worktree != null || registered && !findGuestSession(ref)) throw guestUnavailable('The isolated guest session is not prepared');
  const root = workPaths(ref.projectPath, ref.workId).dir;
  const clone = path.join(root, 'agent-copies', launch.copyId, '1', 'clone');
  if (session.workspace.path !== clone || session.workspace.branch !== `parley/guest/${launch.copyId}`) throw guestUnavailable('The guest copy does not match this session');
  for (const dir of ['agent-copies', `agent-copies/${launch.copyId}`, `agent-copies/${launch.copyId}/1`, `agent-copies/${launch.copyId}/1/clone`]) {
    if (!(await lstat(path.join(root, dir))).isDirectory()) throw guestUnavailable('The guest copy is unavailable');
  }
  if (await realpath(clone) !== path.join(await realpath(root), 'agent-copies', launch.copyId, '1', 'clone')) throw guestUnavailable('The guest copy was replaced');
  await deps.check(guestChoice(ref, session), phase);
  const latest = await readMap(ref.projectPath, ref.workId);
  const current = latest.sessions.find(s => s.id === ref.sessionId);
  const fields = ['provider', 'role', 'agent', 'model', 'effort', 'task', 'workspace', 'worktree', 'guest', 'guestLaunch', 'lifecycle'] as const;
  if (latest.work.status === 'archived' || !current || fields.some(key => JSON.stringify(current[key]) !== JSON.stringify(session[key]))) throw guestUnavailable('The guest session changed during verification');
  if (phase === 'invite' && (!deps.live(ref) || !deps.ready(ref) || current.lifecycle !== 'active')) throw guestUnavailable('The isolated agent is not running');
  return session;
}
