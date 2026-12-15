/** Browser guest entry: no phone state, pairing or owner administration. */
export {
  connectGuest, consumeGuestInvitation, createGuestKeyStore, GuestError,
  type GuestChannel, type GuestInvitation, type GuestRecord, type GuestKeyStore, type GuestLocation,
} from './guest-client.js';
export {
  createGuestAttachments,
  type GuestAttachmentExchange, type GuestAttachment, type GuestAttachmentUpload,
} from './guest-attachments.js';
export type { Platform, GuestStorage, WebSocketLike, Subscribable, AppState, NetworkState } from './platform.js';
export type { GuestClientMessage, GuestServerMessage, GuestChatMessage, GuestBrowserFrame } from '@parley/protocol/remote';
