import { expect, type ElectronApplication, type Page } from '@playwright/test';

/** The owner of a guest session sees the ordinary chat: these are its parts the guest specs look at. */
export const ownerChat = (owner: Page) => owner.getByTestId('chat-view');
export const ownerFeed = (owner: Page) => owner.getByTestId('chat-feed');
export const ownerPrompts = (owner: Page) => ownerFeed(owner).getByTestId('chat-prompt');
export const ownerReplies = (owner: Page) => ownerFeed(owner).getByTestId('chat-text');
/** The line above the composer: who the next message goes to. */
export const ownerAudience = (owner: Page) => owner.getByTestId('guest-chat-audience');
export const ownerInput = (owner: Page) => ownerChat(owner).getByRole('textbox', { name: /^(Message to Claude|Сообщение для Claude)$/ });

/** Enter, not the button: while the agent is busy the button is called «Queue». */
export async function sendOwner(owner: Page, text: string): Promise<void> {
  await ownerInput(owner).fill(text);
  await ownerInput(owner).press('Enter');
}

/** Sending is paused: the composer keeps the draft and nothing reaches the conversation. */
export async function expectOwnerPaused(owner: Page): Promise<void> {
  await expect(ownerAudience(owner)).toHaveText(/^(Sending is paused|Отправка приостановлена)$/, { timeout: 15_000 });
  await sendOwner(owner, 'Synthetic refused owner message');
  await expect(ownerInput(owner)).toHaveValue('Synthetic refused owner message');
  await expect(ownerFeed(owner)).not.toContainText('Synthetic refused owner message');
  await ownerInput(owner).fill('');
}

/**
 * The feed is a virtual list, so only rows near the viewport are in the DOM. A small zoom fits the whole synthetic
 * conversation for the time of `read`.
 */
async function withWholeFeed<T>(app: ElectronApplication, owner: Page, read: () => Promise<T>): Promise<T> {
  const zoom = (factor: number) => app.evaluate(({ BrowserWindow }, value) => BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(value), factor);
  await zoom(0.3);
  try {
    await owner.waitForTimeout(500);
    return await read();
  } finally { await zoom(1); }
}

/** Prompts and replies in feed order. */
export function ownerRows(app: ElectronApplication, owner: Page): Promise<{ kind: string; text: string }[]> {
  return withWholeFeed(app, owner, () => ownerFeed(owner).locator('[data-testid="chat-prompt"], [data-testid="chat-text"]')
    .evaluateAll(nodes => nodes.map(node => ({ kind: node.getAttribute('data-testid')!, text: (node as HTMLElement).innerText }))));
}

export function ownerFeedText(app: ElectronApplication, owner: Page): Promise<string> {
  return withWholeFeed(app, owner, () => ownerFeed(owner).innerText());
}
