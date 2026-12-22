/**
 * The parts of session links put together: what a person asks goes to the view, the files or the queue, and the events
 * of a shared session wake them. Access is decided by `access.ts`; nothing here asks about people, terms or rights.
 */
import { listSessionLinks, recoverLinkMessages } from '@parley/core';
import type { LinkPerson, ShareLink } from '@parley/core';
import { refKey } from '@parley/protocol';
import type { SessionRef } from '@parley/protocol';
import type { GuestClientMessage, GuestServerMessage } from '@parley/protocol/remote';
import type { ActivityService } from '../activity/activity-service.js';
import type { FeedService } from '../feed/feed-service.js';
import type { Log } from '../log.js';
import type { PtyManager } from '../pty/pty-manager.js';
import type { createSender } from '../pty/send.js';
import type { LaunchOutcome } from '../sessions/sessions-service.js';
import { createLinkAttachments } from './attachments.js';
import { createFeedMirror } from './feed-mirror.js';
import { createLinkQueue } from './queue.js';
import { createLinkView } from './view.js';

const bad: GuestServerMessage = { type: 'guest.error', code: 'bad_request' };

export interface LinkConversationOptions {
  feed: Pick<FeedService, 'subscribe' | 'unsubscribe' | 'snapshot' | 'history' | 'historyPage'>;
  pty: Pick<PtyManager, 'get' | 'on'>;
  activity: Pick<ActivityService, 'get' | 'onChange'>;
  send: ReturnType<typeof createSender>;
  compacting(ref: SessionRef): boolean;
  /** Resumes the agent of a stopped session. */
  launch(ref: SessionRef): Promise<LaunchOutcome>;
  /** A launch of the session is under way or waits for a slot of the machine. */
  starting(ref: SessionRef): boolean;
  /** The epoch of remote access now, as `remoteAccessEpoch` tells it. */
  accessEpoch(): string | null | undefined;
  /** The values of the keys the session is launched with; rejects when one cannot be read. */
  secrets(ref: SessionRef): Promise<readonly string[]>;
  session(ref: SessionRef): { provider: string; label: string } | undefined;
  log: Log;
}

/** Built once per Host, before it takes requests; `start` once it can launch and type. */
export function createLinkConversation(options: LinkConversationOptions) {
  // What an earlier Host was typing when it died may or may not have reached the agent.
  recoverLinkMessages();
  const address = ({ projectPath, workId, sessionId }: SessionRef): SessionRef => ({ projectPath, workId, sessionId });
  /** The sessions with a live link, so that the events of the others cost nothing. */
  const shared = new Map<string, string>(listSessionLinks().map(link => [refKey(link), link.linkId]));

  const mirror = createFeedMirror({ feed: options.feed, live: ref => options.pty.get(ref) !== undefined, changed: ref => queue.kick(ref) });

  /** Read once per process: a restarted one may carry another key, and the conversation may still hold the earlier one. */
  const secrets = new Map<string, { run: string; values: Promise<readonly string[]> }>();
  const secretsOf = (ref: SessionRef): Promise<readonly string[]> => {
    const handle = options.pty.get(ref);
    const run = JSON.stringify([handle?.pid, handle?.startedAt, handle?.generation, options.session(ref)?.provider]);
    const known = secrets.get(refKey(ref));
    if (known?.run === run) return known.values;
    const next = { run, values: Promise.all([known?.values ?? [], options.secrets(ref)]).then(lists => [...new Set(lists.flat())]) };
    secrets.set(refKey(ref), next);
    next.values.catch(() => { if (secrets.get(refKey(ref)) === next) secrets.delete(refKey(ref)); });
    return next.values;
  };

  const view = createLinkView({
    mirror,
    history: options.feed,
    secrets: secretsOf,
    provider: ref => options.session(ref)?.provider,
    names: ref => ({ owner: 'Owner', agent: options.session(ref)?.label || 'Agent' }),
    agent: ref => ({ running: options.pty.get(ref) !== undefined, activity: options.activity.get(ref)?.activity }),
  });
  const attachments = createLinkAttachments();
  const queue = createLinkQueue({
    mirror,
    send: options.send,
    process: ref => options.pty.get(ref),
    activity: ref => {
      const live = options.activity.get(ref);
      return live && { activity: live.activity, compacting: options.compacting(ref) };
    },
    resume: async ref => {
      // `held` waits for the owner to trust the folder; `queued` starts by itself when the machine has room.
      if (await options.launch(ref) === 'held') throw new Error('the launch waits for the owner');
    },
    starting: options.starting,
    materials: attachments.materials,
    reachable: link => link.accessEpoch === options.accessEpoch(),
    log: options.log,
  });

  const wake = (ref: SessionRef): void => { if (shared.has(refKey(ref))) queue.kick(ref); };
  const unlink = [
    options.activity.onChange(wake),
    options.pty.on('exit', ref => {
      mirror.drop(ref);
      wake(ref);
    }),
  ];

  const request = async (link: ShareLink, person: LinkPerson, message: GuestClientMessage): Promise<GuestServerMessage> => {
    switch (message.type) {
      case 'link.feed':
        return view.read(link, person, { epoch: message.epoch, after: message.after });
      case 'chat.send':
        return attachments.complete(link, person, message.attachmentIds) ? queue.accept(link, person, message) : bad;
      case 'attachment.start':
      case 'attachment.chunk':
      case 'attachment.complete':
      case 'attachment.cancel':
      case 'attachment.get':
        return attachments.request(link, person, message);
      default:
        return bad;
    }
  };

  return {
    request,
    /** A link appeared, or what its people may do changed. */
    changed(link: ShareLink): void {
      shared.set(refKey(link), link.linkId);
      queue.kick(address(link));
    },
    ended(link: ShareLink): void {
      const key = refKey(link);
      // A link that replaced this one is already known.
      if (shared.get(key) === link.linkId) shared.delete(key);
      secrets.delete(key);
      view.drop(link.linkId);
      mirror.drop(link);
      queue.drop(link);
    },
    /** Delivers what was left waiting by an earlier Host. */
    start(): void {
      for (const link of listSessionLinks()) queue.kick(address(link));
    },
    stop(): void {
      queue.stop();
      for (const off of unlink) off();
    },
  };
}
