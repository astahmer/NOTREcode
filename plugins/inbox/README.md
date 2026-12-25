# @notrecode/inbox

Attention inbox and notifications: every run that needs a human, every mention, and every notification in one
per-participant queue, plus a delivery contribution point. Rows are derived from real run and message events through
`observe` contributions, so the inbox never polls.

Ported from the first milestone's gap rows M6–M8 / G19 ([plan 14](../../plans/14-gap-audit.md), [plan 11](../../plans/11-feature-gap.md)).

## What it provides

| Entry                        | Exports                                                                                                                                                                                                                      |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@notrecode/inbox`           | `inboxPlugin`, `makeInboxPlugin(options?)`, `parseMentions`, `resolveMentions`, every contract                                                                                                                               |
| `@notrecode/inbox/contracts` | Operation definitions, Schemas (`AttentionItem`, `InboxEvent`, `InboxCounts`, `AttentionKind`, `ItemStatus`, `NotificationSource`, `NotificationCategory`, `NotificationChannel`, `NotificationRoute`), errors, `operations` |
| `@notrecode/inbox/osc`       | `makeOscScanner`, `scanOsc`: the terminal notification escape parser (OSC 9, 99, 777) other plugins run over program output                                                                                                  |
| `@notrecode/inbox/web-push`  | The `push.*` operation definitions and their views/errors, for a plugin implementing or exposing them                                                                                                                        |
| `@notrecode/inbox/tui/inbox` | The TUI's Inbox screen (`/inbox`): Enter opens the row's thread, `r` reads it, `a`/`d` answer a notice's one-press action, `u` runs its confirmed action on the second press                                                 |

The status-line badge is two `StatusItem`s on `inbox.counts` (`✉ {unread}`, `!{needsYou}`), drawn by the TUI and
`notre status`; hidden on the web, where the rail's bell counts the same rows.

Other plugins import `contracts` only; they never import the implementation. Delivery plugins observe
`notifications.deliver`; mention routing can reuse `parseMentions`/`resolveMentions`.

| Operation                  | Kind         | What                                                                                                                                       |
| -------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `inbox.list`               | query        | The calling participant's rows, "needs you" first then newest; `status: "unread"` (default) or `"all"`; optional `thread`; `limit` 1–200   |
| `inbox.watch`              | subscription | Snapshot of the current rows, then one `Upserted`/`Removed` per change; reconnect with the last `cursor`                                   |
| `inbox.markRead`           | mutation     | Mark rows read by id; an unknown id or another participant's id fails with `InboxItemNotFound` and changes nothing                         |
| `inbox.markAllRead`        | mutation     | Mark every unread row read, or only one thread's or one `view`'s (the same views `inbox.list` takes)                                       |
| `inbox.counts`             | query        | `{ unread, needsYou, forYou, needsAction, agents, byKind }`; badges count `unread`                                                         |
| `notifications.send`       | mutation     | Record `{ participant, title, body, url?, thread?, source? }` in a participant's inbox and hand it to delivery plugins                     |
| `notifications.terminal`   | mutation     | `{ source, thread?, participant?, notifications }`: what a program asked for with OSC 9/99/777, for the human behind the call              |
| `notifications.deliver`    | mutation     | Internal delivery point: `{ item, notify, route }`; delivery plugins contribute an `observe` tap on its `Succeeded` event                  |
| `notifications.categories` | query        | The effective categories in match order: kinds, sources, channels and sound (see [Categories](#categories))                                |
| `notifications.route`      | query        | `{ kind, source? }` → the `{ category, channels, sound }` a row of that kind and source would take                                         |
| `push.publicKey`           | query        | The VAPID application server key, base64url (the bytes `PushManager.subscribe` takes as `applicationServerKey`)                            |
| `push.subscribe`           | mutation     | Store the calling participant's browser subscription `{ endpoint, keys: { p256dh, auth }, label? }`; re-subscribing updates it by endpoint |
| `push.list`                | query        | The caller's devices: `{ id, origin, label, createdAt, lastDeliveredAt, failures }` — never the endpoint or keys                           |
| `push.unsubscribe`         | mutation     | Remove one of the caller's subscriptions (`{ id }` → `{ removed }`)                                                                        |
| `push.test`                | mutation     | Send a "notrecode test" push to every device of the caller; reports `{ delivered, gone, failed }`                                          |

### Notification actions

Use `inbox.get` to find an item's current `notification.eventId` and offered action IDs, then run
`notre inbox act <id> <action> --event-id <event-id>`. If an action has confirmation metadata, explicitly confirm with
`--confirm`. The event reference refuses clicks on replaced rows; the action definition, fixed inputs and target
operation come from the producer's registered kind, not the click. The target still applies its own current grants and
resource checks. OS channels send the event reference through the internal `notify.act` seam instead of calling targets
from the preview.

A mutation claims its recipient's event once before dispatch, including when two buttons race. A failed dispatch can
leave a claim: a source operation may already have committed, so inspect the source before trying again there. The
source is responsible for atomic decisions shared across multiple recipients and for publishing any resolution. `open`
only dispatches a registered query; it never runs links or commands from the row.

### Attention rows

One row is one ask for one recipient. `kind` (and its `needsYou` flag) says what it is:

| Derived from                                        | Kind            | Needs you | Recipients                                                              |
| --------------------------------------------------- | --------------- | --------- | ----------------------------------------------------------------------- |
| a run parks on an approval (`runs.start/approve/…`) | `needsApproval` | yes       | the human behind the caller and the thread's human creator              |
| an agent CLI's run asks and goes on (`runs.asked`)  | `needsApproval` | yes       | as above; the row clears once the request is answered                   |
| a run fails                                         | `failed`        | no        | the human behind the caller and the thread's human creator              |
| a run completes in a thread a human created         | `finished`      | no        | the thread's human creator (external delivery skipped while they watch) |
| `messages.send` with `@id` or `@name` in the text   | `mentioned`     | no        | the mentioned participant (human or agent), never the author            |
| a reply in a comment discussion (`comments.add`)    | `replied`       | no        | the people already in the discussion who still read the thread          |
| `notifications.send`                                | `notification`  | no        | the participant the notification names                                  |

The three tabs split decisions from agent traffic: For you holds mentions, replies in your comment discussions and mail
addressed to you, Needs action holds only rows waiting on your decision (approvals, questions and decide asks), and
Agents holds finished and failed runs plus agent and system notices. `needsYou` is true only for `needsApproval`, so
`inbox.counts.needsYou` equals the Needs action count.

A notice's row says what it is about: its kind declares `look: { icon, label }` (`NotificationKinds.define`, or the same field in
a manifest's `notifications`), an icon from a closed list and one or two words. A kind that declares none reads as a bell
and "Notice". The row has a colour only when the publisher passes `urgency`: `danger` when something stopped, `warning`
when it soon will. A changed urgency is news, so an archived row comes back. The step a row offers on the page (Open
Settings, or a thread's Pick a model) is a button in the bell too.

A run keeps one row per recipient: the row follows the run's state (`needsApproval` → `finished`) instead of piling up,
and leaving those states (cancel, pause, resume, a new start) removes it. Re-observing the same ask does not resurrect a
read row; a different approval reason does re-open it. The state is read when the row is written, because observers finish
in any order: a late notice of an earlier approval neither re-opens its row nor removes the one that says the run failed.

### Categories

Categories are data: an ordered list where the first match wins, each naming the channels a matching row reaches
(`desktop`, `push`, `inApp`) and the OS sound it plays (`null` = silent). The seven defaults:

| Id             | Matches                                             | Channels                   | Sound     |
| -------------- | --------------------------------------------------- | -------------------------- | --------- |
| `approval`     | `needsApproval`                                     | `desktop`, `push`, `inApp` | `Glass`   |
| `failure`      | `failed`                                            | `desktop`, `push`, `inApp` | `Basso`   |
| `mention`      | `mentioned`                                         | `desktop`, `push`, `inApp` | `Ping`    |
| `reply`        | `replied`                                           | `desktop`, `push`, `inApp` | `Ping`    |
| `finished`     | `finished`                                          | `desktop`, `inApp`         | (silent)  |
| `terminal`     | `notification` from a `process`, `shell` or `agent` | `desktop`, `inApp`         | (silent)  |
| `notification` | any other `notification`                            | `desktop`, `push`, `inApp` | `default` |

Configure them with `inbox.categories` (installation, project or thread scope). Config entries come first, so a
narrower rule wins over the default it overlaps; an entry whose `id` matches a default replaces that default rather than
adding a second copy:

```sh
notre config set inbox.categories '[{"id":"quiet-shell","title":"Quiet shells","kinds":["notification"],"sources":["shell"],"channels":["inApp"],"sound":null}]'
```

What a route means:

1. **The row is always recorded.** History is not a channel; `inbox.list { status: "all" }` keeps every row.
2. **`inApp` absent** records the row with `status: "read"`, so it never counts in the badge or the unread list.
3. **`desktop` absent** skips the OS popup; **`push` absent** skips Web Push (the channel a `web-push` subscription
   tap provides). The desktop popup is the `notification-os` plugin's: enable it (`notre plugins enable notification-os`)
   and it shows the rows a category routes there, plus the events producers publish.
4. **`sound: null`** passes no `sound name` to `osascript`; a push payload sends `silent: true`. Browsers cannot pick a
   push sound, so it honors silent vs default only.
5. **Nothing matches** routes to `other`: in-app only, silent, so a new kind never disappears.

The routes are visible without guessing: `notifications.categories` lists them (CLI/MCP render one line per category) and
`notifications.route` answers what one kind and source would take. `makeInboxPlugin({ categories })` takes the same list
in code. The desktop channel has one delivery system, `@notrecode/notification-os`; the inbox itself spawns nothing.

## Use

```ts
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { inboxCounts, inboxList, inboxMarkAllRead, inboxPlugin, inboxWatch, notificationsSend } from '@notrecode/inbox'
import { Effect, Stream } from 'effect'

// The inbox observes `runs.*` and `messages.send`, so both plugins must be in the same generation.
const program = Effect.gen(function* () {
  const kernel = yield* makeKernel([threadsPlugin, runsPlugin(), inboxPlugin])
  const invocation: Invocation = { participant: { id: 'alice', kind: 'human' }, scope: {}, correlationId: 'local' }
  const call = <A, E>(effect: Effect.Effect<A, E>) => effect.pipe(withInvocation(invocation))

  const { items } = yield* call(kernel.invoke(inboxList, {}))
  const { unread, needsYou } = yield* call(kernel.invoke(inboxCounts, {}))
  yield* call(kernel.invoke(inboxMarkAllRead, {}))

  yield* call(kernel.invoke(notificationsSend, { participant: { id: 'alice', kind: 'human', installation: null }, title: 'Build done', body: 'All green' }))

  // A transport provides CurrentInvocation on the whole stream, not just on the effect that builds it.
  const stream = kernel.stream(inboxWatch, {}).pipe(Stream.provideService(CurrentInvocation, invocation))
}).pipe(Effect.provide(SqlitePlatform.node({ filename: 'notre.db' })), Effect.scoped)
```

### Watchers and resume

`inbox.watch` declares `resume: { cursor, from }` and `onGenerationChange: 'restart'`: a dropped socket or a plugin
reload resumes from the last delivered `cursor`, and the first element is always a snapshot of the current rows. The
snapshot replaces state, so nothing committed while disconnected is lost; deltas after the snapshot's cursor are new.
`after` is also accepted directly for a client that stores the cursor itself.

### Mentions

```ts
import { parseMentions, resolveMentions } from '@notrecode/inbox'

parseMentions('hey @alice, ping @Claude.') // ['alice', 'Claude']
resolveMentions({ text: '@Claude', candidates: [{ id: 'claude', kind: 'agent', name: 'Claude' }] }) // [{ id: 'claude', … }]
```

A mention must start a word (`bob@example.com` is not one), matches a candidate id exactly or a display name
case-insensitively, and an unknown token is ignored. Inside the plugin the candidates are the thread's creator, the
authors of its last 100 messages, its current watchers, and `makeInboxPlugin({ directory })` entries, so an agent can be
mentioned by name before it posts.

### Terminal notifications (OSC 9 / 99 / 777)

Programs ask for attention with terminal escapes (cmux CM1): `ESC ] 9 ; body BEL` (iTerm2), `ESC ] 777 ; notify ; title ; body
ST` (urxvt, Ghostty) and `ESC ] 99 ; i=id:d=0:p=title|body:e=1 ; payload ST` (kitty, chunked and base64). `@notrecode/inbox/osc`
parses them incrementally (a sequence split across chunks, even one byte at a time, is held until its terminator), strips
them from the text and returns the notifications; every other escape (window titles, hyperlinks, colours, ConEmu
`9;4` progress) passes through. A sequence over 8 KiB is passed through as text.

The plugins that read program output run it: `processes` (logs and follow, plus a background scan that notifies the
participant who started the process), `tools-core` (`shell.run` stdout and stderr) and `agent-runtimes` (an external
agent CLI's stdout and stderr). Each calls `notifications.terminal` with its source (`process`/name, `shell`/command,
`agent`/agent id) and the thread; the row is a `notification` with `source` set, so a UI can badge the thread or the
process. The recipient is `participant`, else the human behind the call (an agent's `onBehalfOf`); a call with neither
records nothing. `makeInboxPlugin({ terminalNotifications: false })` (`plugins.builtin.inbox.config.terminalNotifications`)
records nothing; the escapes are still stripped from what is displayed.

### Desktop notifications

The inbox does not spawn a notifier. `@notrecode/notification-os` is the one desktop delivery system: it observes
`notifications.deliver` and shows a human recipient's row whose category routed it to the `desktop` channel, with the
same title, body and routed sound. Enable it with `notre plugins enable notification-os`; with it off the row is still
recorded and nothing errors.

### Web Push (browsers and installed phones, off by default)

A browser or an installed PWA subscribes to its owner's notifications, and the server sends to it with the encryption of
RFC 8291 (`aes128gcm`) and the VAPID authorization of RFC 8292 — on `effect/crypto` and `effect/http`, so the same code runs
on Node, workerd and a browser. Off by default: nothing can be sent until a key pair exists.

```sh
# One P-256 key pair, exported as its private JWK. Keep the JSON in a secret, never in config.json.
node -e 'crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]).then(async pair =>
  console.log(JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey))))' > vapid.jwk
export NOTRECODE_SECRET_VAPID="$(cat vapid.jwk)" && rm vapid.jwk

notre config set inbox.webPush '{"vapidKey":"secret:VAPID","subject":"mailto:you@example.com"}'
```

`inbox.webPush`: `vapidKey` is a `secret:ALIAS` holding the private JWK `{ kty, crv, d, x, y }`; `subject` is the `mailto:`
or `https:` URL a push service can contact about this sender; `allowedEndpoints` adds origins beyond the four browser push
services (a local test server, a self-hosted service); `ttlSeconds` (default 86400) is how long a push service keeps an
undelivered message. The key resolves per send, so a rotated secret takes effect without a restart.

With it configured the `web-push` plugin joins the plan: Settings › Notifications gets a per-device switch
(`src/ui/push.ts`, an Effect UI island that `src/ui-metadata.ts` contributes as a `SlotItem` with
`source: { _tag: 'Island', module: '@notrecode/inbox/ui/push' }`, so this package stays free of a layout dependency),
`push.*` exists on every channel, and the inbox's delivery tap sends an item whose route names
`push`:

1. **The endpoint allowlist is an SSRF guard.** A subscription's endpoint is an outbound POST target, so only `https` to
   FCM, Apple, Windows or Mozilla — or an origin in `allowedEndpoints` — is accepted. It is checked when a subscription
   arrives _and_ again before every send, so tightening the list stops sends stored earlier.
2. **A row is pushed once per device, off the result path.** The tap sends only when `notify` is true, the recipient is a
   human and `route.channels` includes `push`; `route.sound: null` becomes `silent: true` (browsers cannot pick a push
   sound, so a category's sound is silent vs default only). Like the desktop popup it is gated by the route alone: a row
   whose category left `inApp` out still pushes. Failures only log a warning with the recovery path; the row is already
   recorded.
3. **What reaches the device** is `{ title, body, tag, url, thread, category, silent }`, clipped to one 4096-byte
   `aes128gcm` record (body first, then title, then url). `tag` is the inbox row id, so a repeat push replaces the
   notification; `url` is what `notificationclick` opens. `apps/web/public/sw.js` handles both events.
4. **404/410 deletes the row; any other refusal counts a failure.** `push.list` shows the count, and `push.test` sends a
   "notrecode test" push so a user can see which devices still receive. The view never carries the endpoint (a capability
   URL) or the keys.
5. **A subscription moves with a re-subscribe.** It is keyed by endpoint: the same endpoint stored by another participant
   moves to that participant, and `push.unsubscribe` removes only the caller's own.

iOS needs the app added to the Home Screen (16.4+) before a web push subscription is possible at all; Android Chrome and
desktop browsers subscribe directly.

## Requirements

1. **Load `threads` and `runs` in the same generation.** `observe` contributions must name operations that exist in the
   generation, so `inbox` (which extends `runs.*` and `messages.send`) is rejected without them. That is deliberate: the
   inbox has nothing to derive attention from without runs and threads.
2. Provide one `SqlClient` for the kernel's lifetime (as every storage plugin expects). The change feed is keyed by that
   client, so reloading the inbox keeps open watches alive.

## Design

1. **Derivation, not polling.** `observe` taps on `runs.start`, `runs.resume`, `runs.retry`, `runs.approve`, `runs.reject`,
   `runs.pause`, `runs.cancel`, `runs.recover` reconcile the run's rows from the returned `RunSummary`, and one on
   `runs.rested` does so for a run the engine continued by itself (a timer, an event, a finished child run, a run taken
   back from a process that ended); a tap on `messages.send` resolves mentions. Nothing reads run state on a timer, and the observed operation's result never
   depends on the inbox.
2. **Per participant and per thread.** Rows carry the recipient and the thread, and a unique `(recipient, dedupeKey)`
   makes derivation idempotent: `run:<participant>:<runId>` for a run (one row that follows its state),
   `mention:<participant>:<messageId>` for a mention, a fresh key per `notifications.send`.
3. **Ordering is one indexed column.** `needs_you DESC, created_at DESC, id DESC`, with `needs_you` precomputed from the
   kind at write time, so `inbox.list` and `inbox.watch` never sort in memory and the id tie-break is stable.
4. **One change cursor.** A one-row `inbox_state.seq` allocates a monotonic cursor per change in the same transaction as
   the row write. A snapshot reads the cursor and the rows in one transaction, so a watcher drops exactly the changes the
   snapshot already reflects. Writes go through a per-database semaphore, so published cursors stay in commit order.
5. **One row per run, not per state.** An approval that completes becomes a finished row for the same id and keeps its
   `createdAt`; a cancel removes it. A read row stays read when the same ask is observed again, but a new approval reason
   re-opens it.
6. **Presence-aware delivery, not presence-aware recording.** When a `finished` run's creator currently watches the thread
   (`presence.get`), the row is still recorded for the activity history but `notifications.deliver` is called with
   `notify: false`, so a desktop popup stays quiet while the person is looking at the thread.
7. **Delivery is a contribution point, off the result path.** `notifications.send` records first, then invokes
   `notifications.deliver` with the route its category chose; plugins contribute `observe` taps there. Delivery is best
   effort and isolated (a failed delivery never fails the send), and `notify: false` asks channels to stay quiet. The
   default implementation only echoes the item. A route decides whether a tap runs at all (`desktop` absent skips the
   popup) and what sound it plays; the inbox writes the row itself, so no channel can lose one.
8. **Mentions resolve against real participants.** A thread's creator, its recent authors, its watchers and the configured
   directory are candidates; matching is by id or display name, and the author is never notified of their own mention.
9. **Presence and thread lookups never break the inbox.** A missing thread or an unavailable `presence.get` is logged at
   debug level and treated as "no thread"/"nobody watching".
10. **Outputs use `null`, not missing keys**, for absent values (`thread`, `runId`, `url`), so a row read back equals the
    one a mutation returned.

## Migrations

Each id is applied once and recorded in `_migrations`; never rename or edit one.

| Id                         | What it does                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `001-inbox-items`          | `inbox_items` with its four indexes, and `inbox_state` holding the monotonic change cursor                    |
| `002-inbox-source`         | `inbox_items.source`: JSON `{ kind, id }` of what produced a notification (null for earlier rows)             |
| `007-inbox-anchor`         | `inbox_items.anchor`: where a comment's row opens in its thread (multiplayer M27), as JSON                    |
| `008-inbox-from`           | `inbox_items.from_participant`: who wrote what a mention or reply is about (multiplayer M37)                  |
| `007-inbox-tabs-decisions` | Ready notices that declare decision actions become `needsApproval`, and `needs_you` is recomputed from `kind` |

`web-push` (the `web-push` plugin) migrates `push_subscriptions`: one row per endpoint, an index on `participant`, the
`created_at` and `last_delivered_at` times and the failure count. Endpoints and keys stay in that table and never leave
the server.

## Tests

`pnpm exec vitest run plugins/inbox`: 44 tests.

1. Mention parsing and resolution: ids and names, case, punctuation, emails, unicode, unknown tokens.
2. Approval park → a `needsApproval` row for the thread's human creator, readable through list/counts and delivered to
   the participant only; approving turns the same row into `finished` and drops `needsYou` to 0.
3. A failed run creates a `failed` row whose body is the run's reason; cancelling a parked run removes its row.
4. A message mentioning `@bob` and `@Claude` creates one `mentioned` row per recipient (a known author and a directory
   name), never for the author or the other participants.
5. `markRead`/`markAllRead` move rows to read (an unread-only watch sees a `Removed`), marking twice is a no-op, and
   marking another participant's row fails with `InboxItemNotFound`.
6. Ordering: needs-you first, then newest (driven with `TestClock`); counts reports every kind.
7. `inbox.watch` resume: the cursor contract is declared on the operation, a later cursor snapshots the current state,
   subsequent deltas are new, and a kernel reload restarts the stream from the cursor with a fresh snapshot.
8. Delivery: every recorded row reaches the contribution point; a finished row for a participant watching the thread is
   delivered with `notify: false` but still recorded.
9. Desktop (system test): the configured command receives one `-e` program with escaped, single-line text; a routed sound
   becomes one `sound name "Glass"` and a silent category passes none; the plugin is absent from the plan unless enabled.
10. Categories (`test/categories.test.ts`, pure functions): the default routes (kind, source-specific, catch-all), an entry
    with a default id replacing it (seven categories, override first), a configured narrower entry winning over `terminal`,
    and nothing matching → `other`.
11. A configured category with no `inApp` channel still records the row, read and out of the badge, and the delivery tap
    receives the route the category names (so external channels can honor it).
12. `notifications.categories` and `notifications.route` answer through the kernel: the configured entry is first and the
    defaults follow, and a route the configured entry does not cover still falls to its default.
13. `test/osc.test.ts`: OSC 9/777/99 parsed and stripped; other OSC sequences, ConEmu progress and colours untouched; a
    sequence written one byte at a time; an unterminated one held, then flushed as text; kitty chunks by id with base64;
    a runaway sequence passed through. `notifications.terminal` records rows with source and thread for the human behind
    an agent, nobody for an agent alone, and nothing when `terminalNotifications` is off.
14. Web Push crypto (`test/web-push-crypto.test.ts`): the RFC 8291 Appendix A vector reproduced byte for byte (salt,
    record size, sender point, ciphertext), and a VAPID authorization whose ES256 signature verifies.
15. Web Push against a real push service on port 0 (`test/web-push.test.ts`): the allowlist cases (SSRF), the payload
    clipping, `push.publicKey`, a missing secret as a configuration error with a hint, a subscription per participant that
    never carries its endpoint, a refused endpoint storing nothing, a decrypted `push.test` payload with its VAPID `aud`,
    and a 410 deleting the row. Two delivery-hook tests: a notification routed to `push` reaches the device with its
    category and `silent` flag, and a category that leaves `push` out sends nothing while the row is still recorded.
16. Settings › Notifications (system test, `apps/web/test/push.system.test.ts`): the section reports this browser's real
    push state (Playwright denies notifications, so it says blocked and disables the switch and screenshots it), and the
    app's service worker turns a push payload into a notification (tag, silent, deep link) and a notification click into
    an opened thread.
17. Settings › Notifications with `inbox.webPush` configured, at 1280 and 390 (this workspace, 2026-11-26): one scratch
    instance whose installation config carries `webPush: { vapidKey: "secret:VAPID", subject: "mailto:…" }` with a
    throwaway VAPID P-256 JWK exported as `NOTRECODE_SECRET_VAPID` for that run only (never committed; the section loads
    only when the config is present, and `push.publicKey` reads the same secret server-side). Playwright's Chromium
    refuses the notification permission whatever it is granted, so the honest state is the blocked line with the switch
    disabled: `plugins/inbox/artifacts/notifications-{desktop,phone}-03-push.png`. The row is 44 px at both widths and the
    section does not overflow at 390 (the switch itself is a 20 px checkbox inside the labelled 44 px row, as designed).
18. Replies (`test/replies.test.ts`, multiplayer M27): a writer's reply reaches each person already in its discussion as a
    `replied` row under the `reply` category, carrying its anchor, never its author and never someone `threads.get` now
    refuses; the bell and the Notifications panel open such a row's thread and reveal the message or tool call it hangs
    on (a new tab opens the thread alone).

## Proof

| ![](../../plugins/inbox/artifacts/notifications-desktop-03-push.png) | ![](../../plugins/inbox/artifacts/notifications-phone-03-push.png) |
| -------------------------------------------------------------------- | ------------------------------------------------------------------ |

Settings › Notifications at 1280 and 390, with `inbox.webPush` configured on a scratch installation (the section exists
only then): the blocked state Playwright's Chromium really reports, with the switch disabled rather than a silent no-op.

## Open

1. **Mobile push for a paired phone and email are not implemented.** Web Push is the `src/web-push` plugin (browser and
   installed-PWA subscriptions, VAPID, aes128gcm delivery); the delivery point is built for the rest (one tap per
   channel), and email stays a channel plugin plus credentials, which belong to a transport/secret plugin.
2. **Cross-process fan-out needs `events.backend: sqlite`.** Changes go through the `inbox.changes` topic of the
   [`EventBus`](../../packages/events-bus/README.md); with the default in-process bus a watcher only receives its own process's
   changes (a reconnect snapshots the database, so nothing is lost). A watcher that lags past the bus capacity gets a
   fresh `Snapshot` (`test/lag.test.ts`).
3. **Agent wake-up.** A mention creates the row; waking an agent on it is a trigger (`@notrecode/triggers`), e.g.
   `notre wake <thread> on thread <thread> --match '@reviewer'` or a `thread` source with `mention: 'reviewer'`.
4. **Snooze, dismiss, per-thread unread markers and an activity history view** are not operations yet. `status: "read"` is
   the whole read model, and rows are retained forever (`inbox_items` grows with activity).
5. **Mentions resolve against the last 100 messages** plus the directory, watchers and the creator. A participant who
   posted earlier and is not in the directory cannot be mentioned by name; raise the window or wire a participant
   directory operation when a real thread needs it.
6. **Mention tokens are letters, digits and `._-`.** Ids containing other punctuation (a `did:key`, for example) must be
   matched through a display name in the directory.
7. **Run state changes made in another process are not observed** (the derivation is an in-process `observe` tap). A run
   approved from a second process updates its rows only when that process's inbox observes it.
8. **Presence is per process** and only counts open message subscriptions, so the "watching" check is best effort.
9. **No delivery retries or queue.** A failed desktop popup (shown by `@notrecode/notification-os`) is a logged warning;
   there is no outbox, and delivery order is best effort because observe taps are detached.
10. **The desktop popup lives in `@notrecode/notification-os`**, not here: notice-send on Linux, terminal-notifier or
    osascript on macOS, or a `forward` command. The inbox records the row and invokes `notifications.deliver`; this
    package spawns no process.
11. **No per-thread authorization.** Any participant can list their own inbox only, but a plugin that records rows can name
    any recipient; visibility rules belong to the policy/federation layer.
12. **The 500-character mention body and 200-character titles are clipped**; a reader needing the whole message opens the
    thread by `thread` id.
13. **In-app sound playback is deferred.** The route carries `sound` for every channel, but playing it inside the web UI
    needs a stream-capable UI module API (the UI plugins have no stream API today); only the desktop popup uses it so far.
14. **Phone (device) push subscriptions are a follow-up.** A paired phone invokes as its own device participant
    (`plugins/relay/src/host.ts:276`), so `push.subscribe` from the phone stores a subscription for that device id, not for
    the desktop human's inbox. The next step is an optional `participant` on `push.subscribe`, allowed only for the
    installation owner (`@admin`); that is a security decision, not a storage one.

## Kernel changes wanted

1. **Optional observe targets.** A contribution that targets an operation another plugin may not load rejects the whole
   generation. An `observe`/`admit` variant declaring "apply only if this operation exists" would let a cross-cutting
   plugin (inbox, notifications, tracing filters) load without forcing its subjects.
2. **Observer completion.** `observe` taps are detached, which is right for hot-path isolation but makes delivery and
   tests non-deterministic. A way to drain observers (or a "synchronous observe" phase for after-commit effects that must
   finish before a test/transport acknowledges) would remove the need to synchronize through the change feed.
