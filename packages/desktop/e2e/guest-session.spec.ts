import { expect, test } from '@playwright/test';
import { startGuestDemo } from './guest-demo.js';
import { choose, closeShare, createLink, enter, heading, input, log, openShare, ownerChat, ownerSend, send, status } from './guest-link.js';

// The link holds its secret: it must never reach a Playwright artifact.
test.use({ trace: 'off', screenshot: 'off', video: 'off', actionTimeout: 15_000 });

test('a link to a running session: two people and the owner in one conversation, one watches, one is removed, access closes', async () => {
  test.setTimeout(240_000);
  const demo = await startGuestDemo();
  try {
    const owner = demo.window;
    await demo.session('Synthetic shared session');
    await ownerSend(owner, 'Synthetic private start');
    await expect(ownerChat(owner)).toContainText('Reply to the owner: Synthetic private start', { timeout: 60_000 });

    const url = await createLink(owner);
    // The owner approves nothing: the link and a name are enough.
    const ann = await demo.person();
    await enter(ann, url, 'Ann');
    await expect(status(ann)).toHaveText('Connected', { timeout: 30_000 });
    // The whole conversation was not asked to be shown.
    await expect(log(ann)).not.toContainText('Synthetic private start');

    const bob = await demo.person();
    await enter(bob, url, 'Bob');
    await expect(heading(bob, 'No places left')).toBeVisible({ timeout: 30_000 });

    let dialog = await openShare(owner);
    await expect(dialog).toContainText('Joined: 1 of 1');
    await choose(owner, dialog, 'People who can join', '2');
    await expect(dialog).toContainText('Joined: 1 of 2');
    await closeShare(owner, dialog);
    await bob.getByRole('button', { name: 'Try again' }).click();
    await expect(status(bob)).toHaveText('Connected', { timeout: 30_000 });

    await send(ann, 'Synthetic from Ann');
    await expect(log(ann)).toContainText('Reply to Ann: Synthetic from Ann', { timeout: 60_000 });
    await send(bob, 'Synthetic from Bob');
    await expect(log(bob)).toContainText('Reply to Bob: Synthetic from Bob', { timeout: 60_000 });
    await ownerSend(owner, 'Synthetic from the owner');
    for (const reply of ['Reply to Ann: Synthetic from Ann', 'Reply to Bob: Synthetic from Bob', 'Reply to the owner: Synthetic from the owner']) {
      for (const feed of [log(ann), log(bob), ownerChat(owner)]) await expect(feed).toContainText(reply, { timeout: 60_000 });
    }

    // The owner reads who wrote and what, never the frame the agent gets.
    for (const name of ['Ann', 'Bob']) {
      const message = ownerChat(owner).locator('[data-guest-author]').filter({ hasText: `Synthetic from ${name}` });
      await expect(message).toContainText(`Guest · ${name}`);
    }
    await expect(ownerChat(owner)).not.toContainText('parley.guest.turn');

    dialog = await openShare(owner);
    await choose(owner, dialog, 'Rights: Bob', 'Only watch');
    await closeShare(owner, dialog);
    await expect(bob.getByText('You can only watch')).toBeVisible({ timeout: 30_000 });
    await expect(input(bob)).toHaveCount(0);
    await send(ann, 'Synthetic while Bob watches');
    await expect(log(bob)).toContainText('Reply to Ann: Synthetic while Bob watches', { timeout: 60_000 });

    dialog = await openShare(owner);
    await dialog.getByRole('button', { name: 'Remove Bob' }).click();
    await dialog.getByRole('alertdialog').getByRole('button', { name: 'Remove', exact: true }).click();
    await closeShare(owner, dialog);
    await expect(heading(bob, 'The owner closed your access')).toBeVisible({ timeout: 30_000 });
    await bob.reload();
    await expect(heading(bob, 'The owner closed your access')).toBeVisible({ timeout: 30_000 });
    await expect(status(ann)).toHaveText('Connected');

    await send(ann, 'Please SYNTHETIC_EDIT');
    await expect(ann.getByText('The agent is waiting for the owner to decide')).toBeVisible({ timeout: 60_000 });

    dialog = await openShare(owner);
    await dialog.getByRole('button', { name: 'Close access' }).click();
    await dialog.getByRole('alertdialog').getByRole('button', { name: 'Close access' }).click();
    await expect(dialog.getByRole('button', { name: 'Create link' })).toBeVisible();
    await expect(heading(ann, 'The link has expired or access is closed')).toBeVisible({ timeout: 30_000 });
    // A new visit finds no route at all, which the page cannot tell from a computer that is offline; nothing is shown.
    await ann.reload();
    await expect(ann.getByText('If this lasts, access may already be closed: ask the owner.')).toBeVisible({ timeout: 30_000 });
    await expect(log(ann)).toHaveCount(0);
  } finally { await demo.close(); }
});
