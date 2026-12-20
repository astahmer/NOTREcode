# @notrecode/portals

A portal is one local port of a thread owner's machine, reachable by every participant who may read the thread, with an
expiry, a revoke and an audit trail. Amp Portals parity without a central server: the target is always `127.0.0.1`, a
caller names a port and never a host, and the plugin composes with `members` and `processes` instead of assuming them.

Off by default: a portal exposes a local server, so the built-in wiring is opt-in (`notre plugins enable portals`). Nothing
is opened, forwarded or exposed unless someone asks, and a public link is one more ask: `portals.publish` runs a tunnel
command you configured (`portals.publish.command`, unset by default).

The operations, the SQLite store, the settings, the audit and the two carriers live here: the `notre serve` browser gateway
and `notre portals attach` over the relay's `portal` channel. The web panel and the TUI slash command are a later chunk; the
contracts already name what they call (`portals.connect` is the single access check).

## What a portal is

| Field       | Meaning                                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------------------------ |
| `id`        | `ptl_` plus 12 base32 characters.                                                                            |
| `thread`    | The thread whose readers may reach it.                                                                       |
| `owner`     | The participant that opened it (an agent acting for a manager records the agent, not installed as owner).    |
| `port`      | The local TCP port on the owner's machine; always `127.0.0.1`.                                               |
| `process`   | The `processes.list` name the port was resolved through, or `null` when the port was given.                  |
| `title`     | What the portal carries; defaults to `127.0.0.1:<port>`.                                                     |
| `publicUrl` | The URL a tunnel printed for it (`portals.publish`), `null` while the portal has no public link.             |
| `createdAt` | Open time (epoch ms).                                                                                        |
| `expiresAt` | Lifetime end (epoch ms).                                                                                     |
| `closedAt`  | Set by `portals.close`; `null` while open.                                                                   |
| `status`    | Derived on every read: `closed` when `closedAt` is set, else `expired` when `expiresAt <= now`, else `open`. |

No sweeper runs: an expired portal is refused and listed as `expired` by derivation, so a stopped process can never
leave a live portal behind.

## Port rules

1. **Loopback only.** The target host is `127.0.0.1`, never a caller-chosen host. Ports are `1024`–`65535`.
2. **Probed first.** `portals.open` establishes a TCP connection to `127.0.0.1:<port>` (1 s timeout) and closes it at
   once. Nothing listening → `PortalRefused` with `reason: 'not-listening'` and the port in the message.
3. **Never notrecode's own ports.** The runtime passes `reservedPorts` (its server and transport listeners); opening one is
   refused with `reason: 'reserved'` before any probe runs.
4. **Processes.** Without a port, `portals.open { process, portName? }` resolves through `processes.list`
   (`ports[portName]`, the first exported port when `portName` is omitted). Processes not loaded or no such process →
   `PortalRefused` with `reason: 'invalid'` and the exact recovery (`notre plugins enable processes`, or `--port`).
   A process placed on a fleet worker (its record names `worker`) listens on that worker: the portal's `port` is the
   loopback end of `fleet.tunnel`, which carries the connection over the worker's own outbound fleet session. The probe
   then reaches the tunnel's listener, not the worker's server, and the port is a new one after a host restart.

## Rights

Every operation checks the members guard's decision for the caller on the portal's thread, by calling
`threads.access` as that caller. Because the members policy follows `onBehalfOf`, an agent acting for a manager holds the
manager's rights and none other; a guest on a browser holds the invitation's grant.

| Operation           | Right on the thread  | Exposed as                                                         |
| ------------------- | -------------------- | ------------------------------------------------------------------ |
| `portals.open`      | `manage`             | tool, CLI `notre portals open`, palette (runs only when asked)     |
| `portals.close`     | `manage`             | tool, CLI `notre portals close --confirm`, destructive             |
| `portals.extend`    | `manage`             | tool, CLI `notre portals extend`                                   |
| `portals.publish`   | `manage`             | tool, CLI `notre portals publish --confirm`, destructive           |
| `portals.unpublish` | `manage`             | tool, CLI `notre portals unpublish --confirm`, destructive         |
| `portals.audit`     | `manage`             | tool, CLI `notre portals audit`                                    |
| `portals.list`      | `read`               | tool, CLI `notre portals list`; `port`/`process` only for managers |
| `portals.ticket`    | `read`               | tool, CLI `notre portals ticket` (browser gateway)                 |
| `portals.link`      | `read`               | tool, CLI `notre portals link` (`notre-portal:<id>`)               |
| `portals.connect`   | `read` as the viewer | internal: every carrier calls it, never offered as a tool          |

1. **`portals.connect` is the single access check.** Carriers invoke it as the viewer participant (a device's did, a
   guest's `guest:<invite>:<n>`, a federated participant), so the members guard decides `read` on the portal's thread.
   Closed and expired portals are refused there too, and the refusal carries the reason.
2. **Opening needs `manage`, or the agent acting for its holder.** `portals.list` is `read` so every reader sees the
   portal; a reader without `manage` gets the record **without** `port` or `process`, so the owner's machine layout
   never leaks to a viewer.
3. **Membership off.** When the members plugin is not loaded, only the installation owner participant (or an agent
   acting for it) may open, list, connect or extend; everyone else gets `PortalRefused { reason: 'members-off' }`.
   Turning membership on (`notre orgs create <id>`) delegates the decision back to the members guard.

Every refusal is a `PortalRefused` with `reason`, `message` and `hint`, or a `PortalNotFound` with a `hint`; storage and
row-decode failures are `PortalStorageFailure` so a domain refusal never masquerades as a database error.

## Lifetime

1. **8 hours by default** (`portals.defaultTtlSeconds`).
2. **7 days by default is the maximum** (`portals.maxTtlSeconds`). `portals.open` refuses a `ttlSeconds` past it; the
   refusal names the setting to raise.
3. **`portals.extend` pushes the expiry out** to `ttlSeconds` from now, never backwards. It refuses a closed or expired
   portal (open a new one; reopening a dead portal is not a thing).
4. **Past `portals.maxTtlSeconds` an approval is needed.** The plugin adds one `admit` guard to `portals.extend` only:
   within the maximum it allows, past it it asks (`Verdict.ask`). A person's grant for exactly that call admits it; a
   hand-built grant does not, because the kernel only recognizes its own issuer's grants.

## Operations

```
portals.open     { thread, port?, process?, portName?, title?, ttlSeconds? } → Portal
portals.close    { id, confirm: true }                                      → Portal   (idempotent on closed)
portals.publish  { id, confirm: true }                                      → Portal   (records `publicUrl`)
portals.unpublish { id, confirm: true }                                     → Portal   (stops the tunnel)
portals.extend   { portal, ttlSeconds }                                     → Portal
portals.list     { thread }                                                 → PortalListed[]
portals.ticket   { id }                                                      → { url }  (60 s, single use)
portals.link     { id }                                                      → { link }
portals.audit    { thread }                                                  → PortalEvent[] (newest 1000)
portals.connect  { id }                                                      → { port } (internal)
portals.attach   { link, port? }                                             → { url, address } (stream; local CLI)
```

## Carriers

1. **Browser gateway (`notre serve`).** `portals.ticket` mints a single-use, 60-second ticket and returns an absolute
   `/__notre_portal/enter?t=<ticket>` URL on a listener that portal owns (one listener per open portal, a distinct origin
   from the served UI). The exchange sets `notre_portal_<id>` (`HttpOnly`, `SameSite=Lax`, `Path=/`) and every later request
   is forwarded to `127.0.0.1:<port>` as the cookie's participant, re-checking `portals.connect` each time the members
   guard could have changed. Tickets are SHA-256 hashes in process memory: the listener and the mint are one generation,
   so a table would add a round trip without adding a caller. `portals.ticket` refuses outside the server profile,
   because a CLI process would mint a URL for a listener that dies with the command.
2. **Paired installation (`notre portals attach`).** `portals.link` carries the owner's `relays://…/<did>` peer URL (from
   `relay.status`), so the viewer needs no team record. The link also lists the owner's direct reaches (`relay.status`'s
   `direct`: `{ kind: 'lan', addresses }` when `carrier-lan` is on), and attach races them before the relay with the
   carriers its own installation registered, so two installations on one network forward the page over the LAN while
   both keep the relay as the fallback. Attach dials as this installation's key, resumes with
   `Resume { channel: 'portal', portal }`, and serves `http://<id>.portal.localhost:<port>` (plus the printed
   `127.0.0.1:<port>` form) by pumping each browser connection as one mux stream. The plugin registers its relay server
   in its setup: `admit` runs `portals.connect` as the paired device and records the carrier it arrived on, and an open
   channel ends when the portal closes or its expiry passes.
3. **Isolation, both carriers.** `src/forward.ts` rewrites `Host` to `127.0.0.1:<port>`, drops hop-by-hop headers and
   every `notre_*` cookie and `authorization`, asks upstream for `accept-encoding: identity`, rewrites absolute
   `Location` back to the portal origin, and adds `X-Forwarded-*` plus `X-Notre-Portal-Viewer` (the kind, never the id).

## Public links

`portals.publish` exposes one open portal through the tunnel command in `portals.publish.command`: the command's
`{url}` is replaced with that portal's own `http://127.0.0.1:<port>`, the child is started, and the first https URL it
prints becomes the portal's `publicUrl` (recorded on the row, in `portals.list` and in the audit trail). Publishing is a
person's decision twice over: the call needs `confirm: true`, and a configured publish asks for an approval before it
starts (`Verdict.ask`). With no `portals.publish.command` the call refuses and names the setting. The command itself is
never echoed in output, so a tunnel credential passed through it stays out of the transcript.

1. **Never outlives its portal.** `portals.close`, `portals.unpublish` or the portal's expiry stops the child; a watcher
   on `watchEnd` handles the expiry, the same signal every carrier watches. A closed portal forgets its URL, so the list
   never offers a dead link.
2. **Never outlives its process.** Every child is a child of the plugin generation's scope, and a one-shot command
   process refuses to publish at all (its tunnel would die with it): publish from `notre serve` or an agent there.
3. **Fails loud.** A command with no `{url}`, one that prints no URL within 30 s, or one that exits first refuses with
   the recovery path instead of a `publicUrl` nothing serves.

## Audit

`portal_events` keeps `portal, thread, at, kind, participant, carrier, streams, bytes_in, bytes_out`; `portals.audit`
returns the newest 1000 for a thread. Kinds: `opened`, `closed`, `extended`, `published`, `unpublished`, `expired`, `connected`, `refused`. This
chunk records the plugin's own events (`opened`, `closed`, `extended`, `expired`, and a `connected` that names the
`carrier` the channel arrived on — `lan`, `iroh-direct`, `iroh-relayed` or `relay`); carriers fill `streams` and the byte
counters. Spans are `portal open`, `portal close`, `portal extend`,
`portal list`, `portal audit`, `portal ticket`, `portal publish`, `portal unpublish` and `portal connect`, with ids and counts only.

## Configuration (`plugins.builtin.portals.config`)

| Key                 | Default     | Meaning                                                                                                                                                 |
| ------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaultTtlSeconds` | `28800`     | Lifetime of a new portal (8 hours).                                                                                                                     |
| `maxTtlSeconds`     | `604800`    | Longest lifetime and the `extend` bound before an approval (7 days).                                                                                    |
| `publish.command`   | unset (off) | Tunnel command `portals.publish` runs, `{url}` = the portal's loopback URL (for example `cloudflared tunnel --url {url}`). Unset: public links are off. |

The host seams are not configuration: `reservedPorts` (the runtime's own listeners), `owner` (the installation owner
participant, for the members-off fallback) and `now` (a test clock) are plugin options, filled by `portals-builtin.ts`.

## Design: the panel

After VS Code's Ports view and ngrok's endpoints: running processes' named ports are listed (this thread's first),
each with Share; a shared port reads Shared instead of offering a second portal; Share a port opens one inline field
for a port nothing detected; a shared row is its address, process, owner, a time-left chip and its actions; ended portals
fold under one "N ended" line. Ports opened outside the process supervisor are not detected.

## Tests

`pnpm exec vitest run plugins/portals/test/portals.test.ts` — a real loopback listener and a real SQLite file, no mocks:

1. open probes the port and records the default 8 hour TTL;
2. a closed port is `not-listening`;
3. a reserved port is `reserved` (never notrecode's own server);
4. `TestClock` past `expiresAt` makes `connect` `expired`, and `list` marks it;
5. `close` without `confirm: true` is an `InvalidInput`, and closing twice is idempotent;
6. a participant without a members grant is `forbidden`;
7. with members off, a non-owner is `members-off`;
8. a reader without `manage` sees no `port`/`process` in `list`;
9. `extend` moves the expiry forward within `maxTtlSeconds`;
10. `extend` past `maxTtlSeconds` is `ApprovalRequired`, then reaches the requested lifetime with the issuer's grant;
11. an agent acting for a manager opens, an agent acting for a reader does not.

Each guard was removed once to prove its test can fail (2026-11-26, this workspace):

| Guard removed                         | Test that failed                                    |
| ------------------------------------- | --------------------------------------------------- |
| the TCP probe                         | a closed port is `not-listening`                    |
| the `reservedPorts` check             | a reserved port is `reserved`                       |
| the `expiresAt` check                 | `connect` after `TestClock` is `expired`            |
| the `threads.access` right check      | a participant without a grant is `forbidden`        |
| the members-off fallback              | a non-owner with members off is `members-off`       |
| `port`/`process` stripped for readers | a reader without `manage` sees no port              |
| the `maxTtlSeconds` admit guard       | `extend` past `maxTtlSeconds` is `ApprovalRequired` |
| the close/expiry tunnel stop          | `portals.close` stops the tunnel process            |

## What is not built here

1. **No carrier yet.** The relay `portal` channel (`Resume { channel: 'portal' }`), `portals.attach` and the
   `raceCarriers` dial are chunks C and E.
2. **No gateway yet.** `portals.ticket` mints the ticket; the listener, cookie and 302 are chunk E, wired by
   `plugins/portals/src/builtin.ts`.
3. **No web panel or TUI slash.** Chunk F.
4. **No multi-port services file.** One portal per port in v1; an app's own proxy reaches its backend locally.
5. **The wire protocol, mux and forwarder live in chunk B**, not here.

## Provenance

The behavior is modeled on [Amp Portals](https://ampcode.com/docs/orbs/portals) (authenticated per-port URLs scoped to
thread access, explicit expiry) and its runner portals, reimplemented on NOTREcode operations, the kernel's own approval issuer and the members guard; no central server, and a
public link is opt-in through the person's own tunnel command.

`pnpm exec vitest run plugins/portals/test/gateway.test.ts` proves the browser gateway end to end against a real HTTP app
and real `fetch` calls: a guest ticket buys an `HttpOnly` cookie once (a second use is 401), the page reaches the local
app with the viewer kind and none of NOTREcode's cookies, an expired portal answers 410, and a viewer whose thread grant
went away answers 403 on its next request.

`pnpm exec vitest run plugins/portals/test/attach.test.ts` proves attach over a real loopback relay and a real paired
installation: the page of the owner's local app arrives through the portal channel, closing the portal ends the open
channel and refuses a fresh attach, and revoking the viewer ends it with `revoked` and refuses a new one.

`pnpm exec vitest run plugins/portals/test/publish.test.ts` proves a public link end to end with a real loopback
listener, a real SQLite file and a real child process: the tunnel command is handed the portal's loopback URL and its
printed `https://` URL is recorded, listed and audited; `portals.close` and `portals.unpublish` stop the process (seen
through `ps`); unpublishing leaves the portal open and publishable again; and with no `portals.publish.command` the call
refuses and names the setting.
