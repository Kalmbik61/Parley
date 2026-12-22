/** What the owner and a person of a link press, shared by the specs of session links. */
import { expect, type Locator, type Page } from '@playwright/test';

export const ownerChat = (owner: Page): Locator => owner.getByTestId('chat-view');

export async function ownerSend(owner: Page, text: string): Promise<void> {
  const field = ownerChat(owner).getByRole('textbox', { name: 'Message to Claude' });
  await field.fill(text);
  await field.press('Enter');
  await expect(field).toHaveValue('');
}

export async function openShare(owner: Page): Promise<Locator> {
  await owner.getByRole('button', { name: 'Share', exact: true }).first().click();
  const dialog = owner.getByRole('dialog', { name: 'Share this session' });
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function closeShare(owner: Page, dialog: Locator): Promise<void> {
  await owner.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  // By markup too: an open list hides the window from roles while it is still on the screen.
  await expect(owner.locator('[role="dialog"]')).toHaveCount(0);
}

export async function choose(owner: Page, dialog: Locator, label: string, option: string): Promise<void> {
  await dialog.getByRole('combobox', { name: label, exact: true }).click();
  await owner.getByRole('option', { name: option, exact: true }).click();
  await expect(owner.getByRole('listbox')).toHaveCount(0);
}

/** A link with the offered term, number of people and rights: nothing else is asked. Never print it. */
export async function createLink(owner: Page): Promise<string> {
  const dialog = await openShare(owner);
  const create = dialog.getByRole('button', { name: 'Create link' });
  await expect(create).toBeEnabled({ timeout: 30_000 });
  await create.click();
  const link = dialog.getByRole('textbox', { name: 'Link', exact: true });
  await expect(link).toBeVisible({ timeout: 30_000 });
  const url = await link.inputValue();
  await closeShare(owner, dialog);
  return url;
}

export const status = (page: Page): Locator => page.locator('.guest-status');
export const log = (page: Page): Locator => page.getByRole('log', { name: 'Conversation' });
export const input = (page: Page): Locator => page.getByRole('textbox', { name: 'Message', exact: true });
export const heading = (page: Page, name: string): Locator => page.getByRole('heading', { name });

/** Opens the link and gives a name: the only two things a person of a link does. */
export async function enter(page: Page, url: string, name: string): Promise<void> {
  await page.goto(url);
  await page.getByRole('textbox', { name: 'Your name' }).fill(name);
  await page.getByRole('button', { name: 'Enter', exact: true }).click();
}

export async function send(page: Page, text: string): Promise<void> {
  await input(page).fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(input(page)).toHaveValue('', { timeout: 30_000 });
}
