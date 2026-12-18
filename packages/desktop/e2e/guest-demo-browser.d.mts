import type { Browser, BrowserContext, ElectronApplication, Page } from '@playwright/test';
export function installGuestDemoCabinet(app: ElectronApplication): Promise<void>;
export function launchGuestDemoBrowser(network: { webOrigin: string; spki: string }, options?: { headless?: boolean; executablePath?: string; locale?: string; proxy?: string }): Promise<{
  browser: Browser;
  context: BrowserContext;
  page: Page;
  close(): Promise<void>;
}>;
