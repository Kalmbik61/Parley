/** Test stand: the Host end of one link connection, synthetic data only. */
import type { GuestChannel, GuestClientMessage, GuestServerMessage } from '@parley/remote-client/guest';

export type FakeReply = (message: GuestClientMessage) => GuestServerMessage | undefined;
export type FakeFeed = Extract<GuestServerMessage, { type: 'link.feed' }>;

export const feed = (patch: Partial<FakeFeed> = {}): FakeFeed =>
  ({ type: 'link.feed', epoch: 'epoch-1', rev: 0, more: false, agent: 'ready', rights: 'write', items: [], waiting: [], ...patch });

/** Answers what a quiet session would; `reply` overrides, `undefined` from it leaves the request without an answer. */
export function fakeChannel(reply: FakeReply = quiet, entered: { name?: string; rights?: 'write' | 'view' } = {}) {
  const sent: GuestClientMessage[] = [];
  const inbox: Uint8Array[] = [];
  let reader: { resolve(bytes: Uint8Array): void; reject(error: Error): void } | undefined;
  let closed = false;
  const push = (message: GuestServerMessage) => {
    const bytes = new TextEncoder().encode(JSON.stringify(message));
    if (reader) { const waiting = reader; reader = undefined; waiting.resolve(bytes); }
    else inbox.push(bytes);
  };
  const drop = () => { closed = true; reader?.reject(new Error('dropped')); reader = undefined; };
  const channel: GuestChannel = {
    name: entered.name ?? 'Alex',
    rights: entered.rights ?? 'write',
    send: () => {},
    sendMessage(message) {
      if (closed) throw new Error('closed');
      sent.push(message);
      const answer = reply(message);
      if (answer) push(answer);
    },
    receive: () => new Promise((resolve, reject) => {
      const bytes = inbox.shift();
      if (bytes) resolve(bytes);
      else if (closed) reject(new Error('closed'));
      else reader = { resolve, reject };
    }),
    receiveMessage: async () => { throw new Error('one reader only'); },
    close: drop,
  };
  return { channel, sent, push, drop, closed: () => closed };
}

export const quiet: FakeReply = message => {
  switch (message.type) {
    case 'guest.hello': return { type: 'guest.capabilities', protocol: 1, features: ['chat', 'attachments'] };
    case 'link.feed': return feed();
    case 'chat.send': return { type: 'chat.ack', clientMsgId: message.clientMsgId, id: 'message-1', seq: 1 };
    case 'attachment.start': case 'attachment.complete': case 'attachment.cancel':
      return { type: 'attachment.ack', attachmentId: message.attachmentId, index: message.type === 'attachment.complete' ? 1 : 0 };
    case 'attachment.chunk': return { type: 'attachment.ack', attachmentId: message.attachmentId, index: message.index + 1 };
    default: return undefined;
  }
};
