import { parseGuestTurn } from '@parley/protocol/remote';

/** What a prompt shows: a message of a session link arrives as the frame the agent gets. */
export interface PromptView {
  text: string;
  /** `Guest · Ann` — only for a message a guest wrote. */
  guest: string | null;
  files: number;
}

export function promptView(raw: string): PromptView {
  const frame = parseGuestTurn(raw);
  if (frame === null) return { text: raw, guest: null, files: 0 };
  const name = frame.author.name.trim();
  return {
    text: frame.text,
    guest: frame.author.kind !== 'guest' ? null : name === '' ? 'Guest' : `Guest · ${name}`,
    files: frame.attachmentIds.length,
  };
}
