import { expect, test } from '@playwright/test';
import { startGuestDemo } from './guest-demo.js';
import { createLink, enter, log, send, status } from './guest-link.js';

// The link holds its secret: it must never reach a Playwright artifact.
test.use({ trace: 'off', screenshot: 'off', video: 'off', actionTimeout: 15_000 });

test('the same link and the same entry go on after a Host restart and a reload', async () => {
  test.setTimeout(240_000);
  const demo = await startGuestDemo();
  try {
    await demo.session('Synthetic recovery session');
    const url = await createLink(demo.window);
    const ann = await demo.person();
    await enter(ann, url, 'Ann');
    await expect(status(ann)).toHaveText('Connected', { timeout: 30_000 });
    await send(ann, 'Synthetic before restart');
    await expect(log(ann)).toContainText('Reply to Ann: Synthetic before restart', { timeout: 60_000 });

    await demo.stopHost();
    await expect(ann.getByText('The owner’s computer is offline, trying again')).toBeVisible({ timeout: 30_000 });
    // The window starts Host again and the Bridge comes back: nothing to press, no name to give.
    await expect(status(ann)).toHaveText('Connected', { timeout: 90_000 });
    await send(ann, 'Synthetic after restart');
    await expect(log(ann)).toContainText('Reply to Ann: Synthetic after restart', { timeout: 90_000 });
    await expect(log(ann).getByText('Reply to Ann: Synthetic before restart')).toHaveCount(1);

    await ann.reload();
    await expect(status(ann)).toHaveText('Connected', { timeout: 30_000 });
    await expect(log(ann)).toContainText('Reply to Ann: Synthetic after restart', { timeout: 30_000 });
  } finally { await demo.close(); }
});
