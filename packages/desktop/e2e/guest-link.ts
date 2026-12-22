/** What the owner and a person of a link press, shared by the specs of session links. */
import { expect, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import type { SessionRef } from '@parley/protocol';
import { panelPageId } from '../src/shared/browser-panels.js';
import { workKey as workKeyOf } from '../src/shared/work-keys.js';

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

/** Switches the shared browser of the live link in the Share window. */
export async function setBrowser(owner: Page, on: boolean): Promise<void> {
  const dialog = await openShare(owner);
  await sharedBrowser(dialog).click();
  await expect(sharedBrowser(dialog)).toBeChecked({ checked: on });
  await closeShare(owner, dialog);
}

export async function choose(owner: Page, dialog: Locator, label: string, option: string): Promise<void> {
  await dialog.getByRole('combobox', { name: label, exact: true }).click();
  await owner.getByRole('option', { name: option, exact: true }).click();
  await expect(owner.getByRole('listbox')).toHaveCount(0);
}

const sharedBrowser = (dialog: Locator): Locator => dialog.getByRole('checkbox', { name: 'Shared browser' });

/** A link with the offered term, number of people and rights: nothing else is asked, unless the shared browser is wanted. Never print it. */
export async function createLink(owner: Page, options: { browser?: boolean } = {}): Promise<string> {
  const dialog = await openShare(owner);
  if (options.browser === true) {
    await dialog.getByText('Advanced', { exact: true }).click();
    await sharedBrowser(dialog).click();
    await expect(sharedBrowser(dialog)).toBeChecked();
  }
  const create = dialog.getByRole('button', { name: 'Create link' });
  await expect(create).toBeEnabled({ timeout: 30_000 });
  await create.click();
  const link = dialog.getByRole('textbox', { name: 'Link', exact: true });
  await expect(link).toBeVisible({ timeout: 30_000 });
  const url = await link.inputValue();
  await closeShare(owner, dialog);
  return url;
}

type BrowserWindow = typeof globalThis & {
  parley: {
    browser: {
      pageOpen(workKey: string, owner: string, page: { id: string; url: string }): Promise<{ ok: boolean }>;
      pageCommand(workKey: string, pageId: string, command: { kind: 'navigate'; url: string }): Promise<{ ok: boolean }>;
      pagesOf(workKey: string): Promise<{ panels: Record<string, { pages: Array<{ id: string; url: string }> }> }>;
    };
  };
};

/** The browser panel of a session in the owner's window: what the owner presses there and what a spec reads from it. */
export function ownerBrowser(demo: { window: Page; owner: ElectronApplication }, ref: SessionRef) {
  const workKey = workKeyOf(ref.projectPath, ref.workId);
  const owner = `session:${ref.sessionId}`;
  const panel = demo.window.locator(`[data-testid="browser-panel"][data-panel-owner="${owner}"]`);
  const pages = async () => (await demo.window.evaluate(key => (globalThis as BrowserWindow).parley.browser.pagesOf(key), workKey)).panels[owner]?.pages ?? [];
  return {
    panel,
    urls: async (): Promise<string[]> => (await pages()).map(page => page.url),
    /** A new tab with this address; returns its id. */
    async open(url: string): Promise<string> {
      const id = panelPageId();
      const result = await demo.window.evaluate(([key, panelOwner, page]) => (globalThis as BrowserWindow).parley.browser.pageOpen(key!, panelOwner!, page as { id: string; url: string }), [workKey, owner, { id, url }] as const);
      expect(result.ok).toBe(true);
      return id;
    },
    async navigate(pageId: string, url: string): Promise<void> {
      const result = await demo.window.evaluate(([key, id, address]) => (globalThis as BrowserWindow).parley.browser.pageCommand(key!, id!, { kind: 'navigate', url: address! }), [workKey, pageId, url] as const);
      expect(result.ok).toBe(true);
    },
    /** A tab loads in the owner's window only while its panel is on the screen. */
    async show(): Promise<void> {
      if (!(await panel.isVisible())) await demo.window.getByRole('button', { name: 'Browser', exact: true }).first().click();
      await expect(panel).toBeVisible();
    },
    /** Runs code in the live page whose address starts so; `null` — there is no such page. */
    inPage: (prefix: string, code: string, world = 0) => demo.owner.evaluate(async ({ webContents }, target) => {
      const contents = webContents.getAllWebContents().find(value => value.getURL().startsWith(target.prefix));
      if (!contents) return null;
      return (target.world === 0 ? await contents.executeJavaScript(target.code) : await contents.executeJavaScriptInIsolatedWorld(target.world, [{ code: target.code }])) as unknown;
    }, { prefix, code, world }),
  };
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

/** Enters by the link and waits for the shared browser: from then on the owner's new tabs are in the shared panel. */
export async function enterBrowser(page: Page, url: string, name: string): Promise<void> {
  await enter(page, url, name);
  await expect(status(page)).toHaveText('Connected', { timeout: 30_000 });
  await expect(page.locator('.guest-browser-view')).toBeVisible({ timeout: 30_000 });
}

export async function send(page: Page, text: string): Promise<void> {
  await input(page).fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(input(page)).toHaveValue('', { timeout: 30_000 });
}
