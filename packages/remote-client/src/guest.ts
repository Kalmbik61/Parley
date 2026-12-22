/** Browser guest entry: no phone state, pairing or owner administration. */
export {
  connectLink, consumeLink, createLinkStore, GuestError, linkStoreId,
  type GuestChannel, type GuestLocation, type LinkInvitation, type LinkRecord, type LinkStore,
} from './session-link.js';
export {
  createGuestAttachments,
  type GuestAttachmentExchange, type GuestAttachment, type GuestAttachmentUpload,
} from './guest-attachments.js';
export type { Platform, GuestStorage, WebSocketLike, Subscribable, AppState, NetworkState } from './platform.js';
export type { GuestClientMessage, GuestServerMessage, GuestChatMessage, GuestBrowserFrame } from '@parley/protocol/remote';
