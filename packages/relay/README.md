# @parley/relay

Relay v1 connects the Parley mobile app and optional guest sessions. See the repository README for each role's rights.
It keeps the bridge's control connection per route, lets in only the devices the bridge registered, and splices two
WebSockets into a pipe. Noise encrypts message content end to end. Hosting the guest page also requires trust in
the code served by Relay, as described below.

**One relay per user.** There is no shared relay: you run your own, on your own server, and put its address into
Parley (Settings → Remote access → Relay on the Mac; the address travels to the phone in the pairing QR code, the
phone never asks for it). A route is one Mac; a route serves at most 5 paired phones.

- `/v1/host` (bridge control), `/v1/accept` (bridge stream), `/v1/connect` (phone), `GET /v1/health`.
- State: a JSON file (`DATA_FILE`, default `./data/relay.json`, mode 0600, atomic write) with the sha256 of each
  route secret and of each device token. Writes are deferred by 1 s and flushed on stop; a crash loses at most that
  second, which the bridge restores with its next `hello` and `devices`. Offers and streams live in memory.
- Routes are collected hourly: a route without devices whose bridge has been away for 24 h, and any route whose
  bridge has been away for 30 days. A returning bridge recreates its route with the same `hello`. A route collected
  with devices leaves a tombstone for a year: until then only its old secret can recreate it, because phones and
  the push gateway know the route id.
- At most 10 000 routes. When the table is full, a new route evicts the least recently seen route without an
  attached bridge, routes without devices first. An evicted route with devices leaves the same tombstone, so its
  bridge recreates it with its next `hello` and resends `devices`. Routes with an attached bridge are never
  evicted; if every route has one, `rate_limited`.
- Limits per client address (IPv6: per /64; `::ffff:` mapped addresses count as IPv4): at most 32 open
  connections (upgrades included, beyond that HTTP 429), plus the frame limits of spec §6.4. The first frame on a
  new socket must arrive within 5 s. Everyone behind one carrier-grade NAT or one shared /64 shares these limits;
  that is fine for a personal relay, a public one would need a higher cap.
- Config (environment): `PORT` (8787), `HOST` (`127.0.0.1`), `DATA_FILE`, `TRUST_PROXY=1` (client IP = last
  `x-forwarded-for` entry; only behind a proxy).

## Local dev-relay (no TLS, development only)

```
pnpm --filter @parley/relay dev
```

> **No TLS.** Plain `ws://` only, for development on one Wi-Fi network. The message content is still end-to-end
> encrypted, but the route secret and the device tokens cross the network in clear text, so a neighbour on the same
> Wi-Fi can take the route over (denial of service, not access to your Mac). Do not use it for real work.

It listens on the Mac's LAN address and prints `ws://<IP>:<port>` for the Relay field in Settings → Remote access
(the window marks such an address "Local dev relay, no TLS"). State is in memory unless `DATA_FILE` is set. Only
developer builds of the app accept it: a release build refuses a QR code with a private address and connects over
`wss://` only. The relay is not part of Parley.app; the window and the bridge never start it.

Plain local dev-relay mode does not replace the HTTPS origin required by the guest page. For a local guest check,
use the disposable TLS demo linked below.

## Server

You need a Linux server with Docker and Compose, ports 80 and 443 open, and a domain pointing at it (Caddy gets
the certificate from Let's Encrypt on the first start). TLS is required: iOS refuses a relay without a valid
certificate, so there is no self-signed option.

### Manual install (locally tested)

Build the image from the repository root and start it with Caddy:

```sh
docker build -f packages/relay/Dockerfile -t parley-relay .
cd packages/relay/deploy
RELAY_DOMAIN=relay.example.com docker compose up -d
curl --fail --silent --show-error --include https://relay.example.com/v1/health
```

This builds and loads an image for the current machine's architecture. When building elsewhere, target the server's
architecture and load/export that image before transferring it. Guest access is **off by default**. The image
includes a client built from this source tree. A guest-capable release has not been published.

`compose.yml` keeps the relay's own port off the host (only Caddy publishes 80 and 443) and sets `TRUST_PROXY=1`
for it; the state lives in the `relay-data` volume (`/data/relay.json`). If you build the image on another machine,
copy it to the server (`docker save` / `docker load`) and keep the name `parley-relay`, or edit `image:` in
`compose.yml`. Then enter `relay.example.com` (host, optionally `:port`, no scheme) in Settings → Remote access →
Relay and press Check. Moving to another relay means pairing the phones again and revoking the old entries under
Devices.

If something already holds ports 80 or 443, run the relay behind your existing reverse proxy instead of Caddy: bind
it to `127.0.0.1:8787`, pass WebSocket upgrades (`Upgrade` and `Connection` headers) under `/v1/`, use timeouts
longer than 60 s and set `TRUST_PROXY=1`. In hosted guest mode, also proxy `/` and `/assets/` to that same Relay.
Forwarding only `/v1/` cannot serve the guest page. Preserve the response security headers.

### Guest page modes (unreleased)

These settings require a Relay build with guest support. They do not enable guests on an older Relay.
Use matching Desktop, Relay and client builds. Check their capabilities below before issuing an invitation.

| `RELAY_GUEST_MODE` | Behaviour | `RELAY_GUEST_ORIGINS` |
| --- | --- | --- |
| `off` (default) | No guest negotiation, registration, entry or hosted page. Phones keep working. | Not required. |
| `hosted` | Relay serves its bundled client at `/` and versioned resources at `/assets/`, with WSS on the same public address. | Required. The first origin must be Relay's public HTTPS origin, including any non-default port. |
| `external` | Relay handles guest connections, but serves no guest page. You deploy the client on a trusted HTTPS origin. | Required. List the exact trusted client origins. |

Origins are comma-separated canonical HTTPS origins, for example `https://relay.example.com` or
`https://relay.example.com:8443`, without paths, trailing slashes, credentials or wildcards. The configured origin
must match the one used to issue each invitation. This list grants guest admission from a client origin.
Set the website destinations separately in the guest's remote browser settings.

Trust the page operator because it supplies JavaScript that handles the invitation, guest key and
decrypted conversation. A Relay hosting that page must therefore be trusted to serve its code, even though the
Relay transport carries Noise ciphertext. An external client source must be trusted for the same reason.
Invitations have the form `https://<client-origin>/#<secret>`. The fragment is not sent in an HTTP request.
Do not put invitations in commands, logs, screenshots or support reports. Do not add analytics or third-party scripts
to the guest page. Hosted responses restrict scripts and WSS with CSP, refuse framing and suppress referrers.
the index is not cached and hashed assets are immutable. A broken bundle must not be treated as ready.

For a manual installation, keep the mode in `packages/relay/deploy/.env` alongside `RELAY_DOMAIN` so recreating
containers does not silently change it. These non-secret example values enable the bundled client.

```dotenv
RELAY_DOMAIN=relay.example.com
RELAY_GUEST_MODE=hosted
RELAY_GUEST_ORIGINS=https://relay.example.com
```

Then run `docker compose up -d` from `packages/relay/deploy`. For your own client source, use
`RELAY_GUEST_MODE=external` and `RELAY_GUEST_ORIGINS=https://guest.example.com`. Build the client with
`pnpm --filter @parley/desktop build:guest` in the prepared source tree and deploy only `packages/desktop/out/guest/`
to that trusted source. The standard image contains this directory at `/app/guest`. A source-run Relay resolves its
default guest root as `../guest/` relative to `dist/main.js`. Provide the built directory there when using hosted mode,
or set `RELAY_GUEST_ROOT` to the built client's directory for a source-run Relay.
Never serve the project tree or Desktop's application files as the guest root.

For an external page at `https://guest.example.com` connecting to `wss://relay.example.com`, send these HTTP response
headers. Replace the WSS origin with the Relay's actual address and port. The cache header below applies to `/`.
Hashed assets can use `Cache-Control: public, max-age=31536000, immutable`.

```http
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self' wss://relay.example.com; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'
Referrer-Policy: no-referrer
X-Content-Type-Options: nosniff
Cache-Control: no-store
```

Configure both HTTPS hosts to omit full request URLs and query strings from access and error logs. Disable those
logs if your proxy cannot redact them. Never log WebSocket payloads. The invitation fragment stays out of server
requests, and the client removes it from the address bar after reading it.

#### Quick mode and version check

Use the public address, including the port selected by the wizard or proxy.

```sh
curl --fail --silent --show-error --include https://relay.example.com/v1/health
```

The body stays `{"ok":true}`. HTTP 200 alone confirms neither guest support nor a client bundle.
Header names are case-insensitive.

| Header | Expected value |
| --- | --- |
| `X-Parley-Guest-Mode` | `off`, `hosted` or `external`. Missing on older Relays. |
| `X-Parley-Guest-Protocol` | `1` when guests are enabled. Absent when off. |
| `X-Parley-Guest-Client` | `1` only for hosted mode with a valid bundled client. |

In hosted mode, the wizard also checks `GET /` for HTTP 200 and `X-Parley-Guest-Client: 1`.
Current hosted Relays send `X-Parley-Guest-Entry` on `/` with the verified `/assets/<name>-<hash>.js`
entry module from the bundled `index.html`. The wizard requests that path on the same HTTPS host and port
without credentials or redirects. The path is limited to 256 characters. The response must have HTTP 200
and a `text/javascript` or `application/javascript` content type. Parameters such as `charset` are allowed,
and the script body is not read. A missing script, another content type, a redirect or an invalid entry path
produces a warning naming `/assets/` while phones keep working. An older Relay without the header checks only
the page. A missing or broken entry script is not detected in that case. `off` and `external` modes skip page
and asset requests. A proxy forwarding only `/v1/` or not forwarding `/assets/` to the same Relay produces
a compatibility warning. Check the page response manually with this command.

```sh
curl --fail --silent --show-error --dump-header - --output /dev/null https://relay.example.com/
```

These headers describe protocol capabilities. On macOS, **Parley → About Parley**
shows the Desktop version. In a source checkout,
`node -p "require('./packages/relay/package.json').version"` from the repository root reports the package version.
For an installed Relay, `docker compose images relay` in its deployment directory identifies the actual image.
Record the image digest as well as the Desktop version when checking compatibility. An older Relay without guest
headers can still support previously paired phones. Guest invitations require the headers shown above.
Update the Relay before Desktop so the hosted client and `X-Parley-Guest-Entry` match the wizard. If an older
peer rejects the first extended history read, the guest page reconnects once in basic mode. Standard history
and click-to-pick keep working without reply previews or the hover outline until the page is reloaded.

For a short manual check, open `https://relay.example.com/` in hosted mode (or your external origin), confirm the
guest page loads, then in Desktop use **Settings → Remote access → Check**. Create a guest session from the workspace
menu and open **Guest access…**. In **Trusted guest client origin (HTTPS)** enter the exact client origin from the
table above. Issue a link there. Opening the root page alone grants no session access. For a local demo with synthetic
data, run `./packages/desktop/e2e/guest-demo.command` from a prepared source tree and follow
[guest-demo.md](../desktop/e2e/guest-demo.md). The demo's temporary address is reachable only on the local machine.

#### Disable guests and roll back

Before changing an existing deployment, preserve its `.env`, `compose.yml`, `Caddyfile` and previous image reference
in a private backup. Keep the same `relay-data` volume and Relay address. Change `RELAY_GUEST_MODE=off` in `.env`
and run `docker compose up -d`. Verify the off header and refusal of guest entry. This disables guest routes and
the hosted page, without deleting phone pairs or route state. To stop access for one guest, revoke their invitation
in Desktop. Turning Remote access off stops the whole Bridge, including phones. Neither action discards collected code edits.

To return to the previous deployment, restore the saved files and previous image reference, recreate the service,
and check health and a previously paired phone. Keep its data volume. Do not use `docker compose down -v` as a rollback.
The wizard's **Roll back** restores its previous files and image. Do not change to a different Relay address as part
of this operation. Moving Relays requires new phone pairing. No guest-capable published image tag is assumed here.

### Setup wizard

Settings → Remote access → "Set up on my server…" does the steps above over SSH from the Parley window on the Mac
(the bridge knows nothing about SSH). You enter the host, SSH port and user and choose a key from `~/.ssh`, the SSH
agent or a password. The first connection shows the server's key fingerprint for you to accept; it is kept in
`~/.parley/remote/known_hosts`, and a changed key stops the run before anything is sent. The wizard reads the server
first (OS, architecture, `sudo`, Docker, who listens on 80 and 443, `ufw`), shows the full list of commands and
changes nothing until you press "Run". Each step checks first and acts only when needed: Docker from Docker's apt
repository if missing, `/opt/parley-relay/` (`compose.yml`, `Caddyfile`, `.env`; the relay data lives in Docker
volumes), the relay image pinned by digest, a firewall rule when `ufw` is active, `docker compose up -d`. Then it checks
`https://<address>/v1/health` and sets the Relay field. Without a domain it uses `<ip-with-dashes>.sslip.io` (a
non-public address is refused). If port 80 is taken it installs no Caddy: the relay listens on `127.0.0.1` and the
wizard shows a reverse-proxy snippet for your web server, whose configuration it never edits; if only 443 is taken,
Caddy moves to 8443 and the port becomes part of the address. SSH passwords, key passphrases and the `sudo` password
stay in memory for one run; nothing is stored. A second run updates the image and keeps the data; "Roll back" returns
to the previous files and image and "Remove relay" deletes `/opt/parley-relay` (the data only if you confirm that
separately; Docker stays installed). Ubuntu 22.04/24.04 and Debian 12 only; elsewhere it stops after the survey.

On the install/update form, **Guest page** offers **Keep current setting**, **Off**,
**On this relay** and **My trusted HTTPS origin**. The last choice requires an exact HTTPS origin. Keeping the
current choice preserves an existing guest configuration on update. A fresh installation defaults to off.
For **On this relay**, use the final public address, including a port such as 8443, as the invitation origin.
Review the selected mode in the command plan before **Run**. Guest capability checks after installation and
**Check again** must match that selection. If the guest headers do not match, the wizard shows a warning asking you
to check the image and proxy, use **Check again**, or roll back. Previously paired phones keep working.

The release workflow publishes the relay image to GHCR (`ghcr.io/kalmbik61/parley-relay`, amd64 and arm64) and the
app pins its digest at build time; a dev build keeps a placeholder digest and the wizard refuses to install with it.
One thing is still open: a run on a real server with a real certificate is pending (A18b); the wizard has been tested
against servers in Docker only.

### Not verified

A relay on a real server reached from a phone on a mobile network (Wi-Fi to LTE, a sleeping Mac, a stopped relay) is
the pending acceptance step A18b; until it is done, treat the manual path as built and tested locally only.

Local guest acceptance used a temporary TLS setup and synthetic data with controlled Claude Code API replies.
The agent's edit, sandbox and local result branch were real. Model diagnosis of a real website was not tested.
Local checks covered reconnect, revocation, isolated profiles and existing phone regression. They do not establish
external deployment, cellular performance, external SSO/2FA, Safari/Firefox, a physical phone or every provider/platform
combination. All sleep, power-loss and in-flight revocation combinations have not been verified. Guest browser
policy is not restored after a Host restart. A lost temporary profile requires signing into the website again.
During a shared reply, chat can show a growing preview of confirmed fragments without guaranteeing
every token; only the final reply is saved and may differ from the preview.
