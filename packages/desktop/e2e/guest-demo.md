# Local guest demo (G19 / G20)

This is a repeatable local scenario with synthetic data and a scripted CLI response, not a production deployment. It uses the real Desktop, built G15 client, Host, Bridge, Relay and macOS sandbox from `guest-stand.ts`. The coordinated builds, dependencies, local Node and supported CLI must already be prepared; the launcher installs and downloads nothing.

## Open and repeat

In Finder, double-click **guest-demo.command** beside this file. macOS opens it in Terminal. The launcher finds the worktree relative to itself, so the current directory and spaces in the path do not matter. It runs `guest-demo.ts --ready` with ordinary `node`.

Browser selection: `PARLEY_GUEST_DEMO_CHROMIUM` takes priority. Otherwise, use Playwright's standard Chromium if present; if it is absent, use an existing executable Chrome for Testing under `~/Library/Caches/ms-playwright/chromium-*/chrome-mac-*/`. No browser profile, global certificate trust or shell configuration is changed.

The owner Desktop opens “Демо · Ошибка сохранения” with Claude/Debugger and a private synthetic preparation prompt. A separate guest window opens the two-hour invitation for “Гость” in Russian and stops before **Войти**. The terminal prints only the public origin and instructions; the invitation stays in memory.

1. In the guest window, click **Войти**. Both sides show the shared conversation; the owner's preparation remains private.
2. In the guest browser panel, open `https://shop.example.test/` and sign in with `demo` / `demo`. Enable Console and Network recording, then click **Сохранить**. The deliberate POST 500 and Console error contain `DEMO-SAVE-500` and `demo-safe-label`.
3. Select the button or error, review the included material and send the report to the shared chat. Send **исправь**. The scripted local CLI proposes a fixed edit to `tracked.txt` in the isolated project copy.
4. Review and allow the permission in Desktop. The owner and guest see the reply. Finish the session through the owner controls to inspect its local result branch. The original project and the Cabinet fixture remain unchanged; the fixture deliberately continues to fail Save.
5. Close either main window or press **Ctrl+C** in Terminal. The existing CLI closes both clients and removes the temporary project, profiles and certificates. Finish this shutdown before repeating: double-click the same `.command` again for a fresh scenario. A result branch inside the temporary project is also deleted on shutdown.

Keep the Terminal window open until the shutdown finishes. Do not include invitations in terminal commands, screenshots, traces or reports. The demo uses only synthetic credentials and a local provider lab; it does not demonstrate external accounts, SSO or public-network deployment.

## Direct CLI and E2E

From the worktree root:

```sh
# The same ready scenario as Finder.
./packages/desktop/e2e/guest-demo.command
# Ordinary manual setup: /demo explains how to create and paste an invitation.
node --import tsx packages/desktop/e2e/guest-demo.ts
node --import tsx packages/desktop/e2e/guest-demo.ts --help
# An explicit existing browser may be supplied to the direct CLI.
node --import tsx packages/desktop/e2e/guest-demo.ts --ready --chromium '/absolute/path/to/Chromium'
```

The ordinary mode performs no automatic preparation, invitation or clicks. `--ready` explicitly selects `manualDemo: true`: only this mode seeds the disposable Desktop in Russian and gives the controlled CLI natural Russian replies, including the received attachment count, permission denial and completed edit. Replies explicitly state that a model did not analyze the materials. For matching screenshots, use `startGuestDemo({ manualDemo: true, headless: true })`; setting `locale` alone changes only the guest language and preserves the ordinary English test scenario. `startGuestDemo({ manualDemo?, headless?, guestDist?, executablePath? })` likewise leaves preparation explicit and returns `{ stand, owner, guest, network, openInvitation, close }`. E2E callers use `stand.prepare()`, `stand.rpc('guest.invite.create', { ref, guestName, expiresAt, webOrigin: network.webOrigin, browser: { startUrl: 'https://shop.example.test/', allowedOrigins: ['https://shop.example.test'] } })`, then `openInvitation(issued.url)` without logging or saving it. Call `close()` in `finally`.

The guest page and its assets are served only by the real Relay in `hosted` mode, using `out/guest` (or `guestDist`). A temporary loopback TLS proxy puts HTTPS, `/v1/health` and WSS on the same host and port and preserves Relay response headers. Only the `/demo` instructions belong to the demo proxy. The source-only network control uses a synthetic bundle; the full demo loads the actual built client.

The guest-only Cabinet handler serves exactly `https://shop.example.test` in `guest-session:*` profiles. HTTPS/WSS use a temporary CA and exact leaf SPKI in isolated clients; only the child Bridge trusts that CA. The TLS forwarder uses the agreed `frontRelay` callback. Other profiles and product network policies stay intact.

Checks without GUI or rebuilding shared packages are `node --import tsx --test packages/desktop/e2e/guest-demo-hosted-test.ts` (real Relay source, synthetic bundle), `node --test packages/desktop/e2e/guest-demo-network-test.mjs`. After the coordinated Relay/Desktop/guest build, run `node --import tsx --test packages/desktop/e2e/guest-stand-test.ts` for the previous non-GUI scenarios (explicit external mode), and `pnpm --filter @parley/desktop e2e e2e/guest-demo.spec.ts e2e/guest-demo-browser.spec.ts --workers=1`. The launcher can be checked with a stub Node and synthetic browser paths, without launching Electron or using the network. The full message test checks matching Relay/page addresses, hosted health headers, document policy headers and a guest message received by the real Host. The coordinated owner runs the live Finder/window/Ctrl+C check; those checks are separate from launcher argument verification. No production compatibility, latency or traffic measurements are claimed here.
