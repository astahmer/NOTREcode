# @notrecode/server-clients

Who is connected to this installation's `notre serve` right now, what each client is running, and the history of past
sessions. Answers the user's question "can another machine see which `notre` runs are ongoing here?" from the serving
installation itself: `notre server clients --remote-url <address>` lists every session, `notre server history` reads the rows
it kept, and the owner's inbox gets one item the first time a remote client connects from a machine never seen before.

## Operations

| Operation         | Kind         | CLI (generated)                                       | What it does                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------- | ------------ | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server.clients`  | query        | `notre server clients [--remote-url <address>]`       | Every session of the serving process: participant, transport (`websocket`, `relay`, `http`), how it proved who it is (`token`, `device` peer, `peer`), the client it says it is, address and host, when it opened, calls made, in-flight calls with the thread each touches, and `self` for the caller's own session. `serving: false` + a hint in a process that runs no server. |
| `server.history`  | query        | `notre server history [--limit n] [--participant id]` | Past sessions, newest first, from SQLite: one row per session (never per call), open and closed, with `historyDays` retention (default 30). Works in any process on the installation's home, including one that serves nothing.                                                                                                                                                   |
| `server.activity` | subscription | — (follow with `notre ops watch server.activity`)     | The `server.clients` answer first, then one new answer per change (a session opens or closes, a call starts or ends), at most four per second (`activityThrottleMillis`, default 250).                                                                                                                                                                                            |

One `exposeTools` declaration gives `server.clients` and `server.history` as agent tools, MCP tools, generated `notre`
commands and palette actions; the subscription is internal like `presence.changed` (tools are unary). Recorded session
against a real `notre serve --port 0` on a temp home: [artifacts/server-clients-session.txt](artifacts/server-clients-session.txt).

## Authorization: `@admin` only

All three operations declare the `admin` audience (chunk B1), so only a token whose `server.expose` lists
`@admin` may call them through the transport; `@default` and `@ui` tokens are refused with `OperationDenied`, not served
a shortened list. The reason is rule 11: the answer names every connected participant, the address and host each one
came from, and the id of the thread each in-flight call touches — including the owner's own Mac seen from a phone. The
refusal is pinned two ways: `apps/cli/test/remote-coverage.test.ts` checks the exposure groups, and the plugin test opens
a real `serveSocket` with `exposureOf(['@default','@ui'])` and expects `OperationDenied` for the whole family, then serves
`server.clients` to `@admin`.

A process with no server answers `serving: false` with `No server runs in this process; start it with notre serve, then run
notre server clients --remote-url <address>` instead of an empty list, so a local `notre` never looks like an idle server.

## Cost: nothing while nothing serves

1. The runtime creates one `ConnectionRegistry` only in the `server` profile (and only while this built-in is enabled);
   the transport, and the relay host for its paired devices, report sessions and in-flight calls into it. Every other
   profile and process pays nothing: no registry, no rows, no fiber.
2. Setup in a serving process closes rows a crash left open, then subscribes. Listeners are plain callbacks: they only
   enqueue into a `Queue.sliding(256)`, and one scoped fiber writes. A slow database drops the oldest signal, never the
   transport's call.
3. One row per session, not per call. `calls` and `closedAt` are updated when the session closes; in-flight state is
   memory only and never written.
4. Retention needs no timer: the first session open after an hour prunes closed rows older than `historyDays`.
5. A serving process creates the session table once at boot, because the crash-close needs it; any other process creates
   it on the first `server.history` call, and a process that only calls `server.clients` never touches storage.

## Decision: notify once per new remote (participant, host)

`socket` and `http` sessions whose address is not loopback (a relay channel always is) claim their
`(participant, host)` pair in `server_client_notices` — one conditional insert, so only the first session to arrive from it
wins — and the winner sends the owner one inbox item through `notifications.send`. The claim is the pair, never a session
id, so a dropped idle HTTP record that reopens under the same id, a second transport, and a restart all stay quiet.: title `New remote client`,
body `<client name or transport> on <host or address> as <participant>`, source `{ kind: 'server', id: <session id> }`.
The default is **on** because it is rare (once per new machine), spends no tokens, money or machine time, and is the one
signal that catches a leaked `server.tokens` secret used somewhere else; `notifyNewRemoteClient: false` turns it off.
The owner is the runtime's configured participant, read through `runtime.info` at notify time (importing
`@notrecode/runtime` here would be a workspace cycle: the runtime is what loads this plugin). A missing inbox logs at debug
and never fails the session.

The notification names the participant id only. A token or `secret:` value never enters a row, a log or the inbox body.

## Configuration (`plugins.builtin.server-clients.config`)

| Key                      | Default | Meaning                                                                                                                                                        |
| ------------------------ | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `historyDays`            | `30`    | Days of closed sessions `server.history` keeps; older rows are pruned when a session opens (max once/hour).                                                    |
| `notifyNewRemoteClient`  | `true`  | Inbox item for the first remote session of a `(participant, host)` pair.                                                                                       |
| `activityThrottleMillis` | `250`   | Shortest interval between `server.activity` answers (four per second at the default).                                                                          |
| `httpIdleMillis`         | `60000` | How long an HTTP client's record survives without a call before `server.clients` drops it; the registry is built at boot, so a change applies after a restart. |
| `panel`                  | `true`  | Contribute the status-bar chip and the Clients panel to the web UI.                                                                                            |

## Web UI: the status-bar chip and the Clients panel

Both are typed Effect UI islands (`src/ui/*.ts`, declared in `src/ui-metadata.ts`), bundled by the page and loaded
only when drawn:

1. `src/ui/clients-chip.ts` (`@notrecode/server-clients/ui/clients-chip`, `statusbar.items`): `<remote> remote · <activeTurns> running` while a remote session is
   connected or an agent turn runs; a click lists every session (who, what client, where, since, the calls in flight).
   It renders nothing for a process that serves no server or a token without `@admin` — a denial is not an error in the
   status bar — and stops asking in those cases. Otherwise it follows `server.activity`, which sends nothing while no
   session or call opens or closes, so an idle page asks nothing; a failed follow starts again after 15 s.
2. `src/ui/clients-panel.ts` (`@notrecode/server-clients/ui/clients-panel`, `PanelKind` `server-clients.clients`, "Clients"): one row per device, after GitHub's Sessions,
   Google's "Your devices" and Tailscale's Machines. A device is the sessions sharing a participant, a client, a
   platform and a host (or address), so a browser's reconnects and a CLI's one-shot calls fold into one row. "Connected
   now" comes first (a live dot, "This browser", since when, the threads it holds open by title, running a turn or
   watching); "Seen before" follows newest first ("last seen 3m ago · 48 sessions · 52 calls"). A disclosure lists the
   sessions a row folds; an address outside loopback, a private range or the tailnet reads in the warning colour.
   The live list follows `server.activity` (no timer); `server.history` is read on open, on Refresh and when a live
   session closes; two instances keep their own
   disclosures. A denied token gets the recovery line
   `Add "@admin" to server.expose for this token, or run notre server clients on the server.` instead of an empty list.
3. Phone: rows stack, every control is a 44 px target, nothing scrolls sideways at 390 px; the disclosures, Refresh and
   the chip are keyboard-operable. On a phone the panel opens from the layout's panel action (`page.layout.open`), because
   the phone layout has no panel chooser in v1: the status-bar chip's list is the phone's touch path.

Every image below was captured by the system test against a real `notre serve` and a real remote `notre` call:
`NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run plugins/server-clients/test/server-clients.system.test.ts`.

![The Clients panel: this browser and the remote notre as two connected devices, the CLI's sessions expanded](artifacts/server-clients-desktop-01-live.png)
![The remote notre under Seen before once it stopped](artifacts/server-clients-desktop-02-history.png)
![The Clients panel at 390 px](artifacts/server-clients-phone-01-live.png)
![Seen before at 390 px](artifacts/server-clients-phone-02-history.png)

## Tests

`plugins/server-clients/test/server-clients.test.ts` drives the real plugin on the real kernel, the real transport
`serveSocket` over an in-memory socket pair, a real `ConnectionRegistry` and real SQLite: no server → `serving: false`
and no table; two tracked sessions → `remote`, `activeTurns`, in-flight thread and `self`; close → `server.history`
row and `server.activity` answers after open and after close; the never-seen notification once per pair, off with
`notifyNewRemoteClient: false`, never for loopback; a row past `historyDays` pruned on the next open; and the
`@default`/`@ui` denial with the `@admin` answer. The notification test loads the real inbox, threads and runs plugins,
with a `runtime.info` fixture standing in for the runtime's owner participant.

`plugins/server-clients/test/ui.test.ts` checks the two island contributions on the real plugin.
`clients-chip.effect.test.ts` draws the chip as an Effect UI scene: hidden with nothing remote, then
`2 remote clients · 1 turn running` and its list, a thread and the panel opened from it, hidden and silent after a
denial, and the in-place rename. `clients-panel.effect.test.ts` draws the panel: device rows (live first, closed sessions
folded into one count), two instances with their own disclosures and confirms, Disconnect, Revoke… behind its alert
dialog, and the recovery line when the read is refused. `plugins/server-clients/test/server-clients.system.test.ts` is the cross-process proof: a real `notre serve` on a
scratch home, a real `notre ops watch server.activity --remote-url http://<lan-ip>:<port>` from another home, the page
pointed at that server, and the chip, the live device row with its folded sessions and the same device under "Seen before" asserted at 1280
and 390 px.
