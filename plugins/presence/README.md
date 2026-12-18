# @notrecode/presence

Who is watching a thread now: people in the web app or a terminal, paired devices, peers on another installation and the agent runs holding the thread. The thread header shows "3 watching" with each watcher's initials; `notre presence list <thread>` prints the same list. Closes VISION §6.6 ("there is no presence UI yet").

## Operations

| Operation           | Kind         | CLI (generated)                                                                           | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------- | ------------ | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `presence.watch`    | mutation     | `notre presence watch <thread> [--via web\|cli\|…] [--session s] [--name n] [--run-id r]` | Heartbeat: renews the caller's lease on the thread for `ttlMillis` and returns the current view, `joined` and `self`. The caller is the authenticated participant, never a field.                                                                                                                                                                                                                                                                             |
| `presence.list`     | query        | `notre presence list <thread>`                                                            | The one public presence answer: `attended` / `unattended` (a person, not stale, watches) and the watchers by `source`: `lease` (heartbeats, every process and peer), `subscription` (this process's open `messages.watch`, threads plugin) and `run` (active agent runs), with kind, `via`, since, heartbeat age and `stale`. Expired leases are left out and deleted.                                                                                        |
| `presence.leave`    | mutation     | `notre presence leave <thread> [--session s]`                                             | Drops the caller's lease now instead of waiting for it to expire.                                                                                                                                                                                                                                                                                                                                                                                             |
| `presence.changed`  | subscription | — (Internal: tools are unary)                                                             | The view first, then a new view when someone joins, leaves or expires, or a run of the thread starts or ends (its `runs.watch` lifecycle steps). A renewal sends nothing. Ends with `PresenceDenied` when the caller loses read access.                                                                                                                                                                                                                       |
| `presence.overview` | subscription | — (Internal: tools are unary)                                                             | Who else is on each thread, for the thread list's rows (M11): one snapshot per change or heartbeat tick, a row per thread with at most three faces (`watchers`, seen last first) and `watching` counting everyone. Leaves out the caller, stale and expired leases, every thread the caller cannot read or this installation does not hold (only a thread `threads.get` answers for the caller stands on a row) and every person who chose "Hide where I am". |
| `presence.typing`   | mutation     | — (Internal: the composer sends it on keystrokes)                                         | Who is typing (M17): `typing: true` flags the caller as typing in the thread for `typingMillis` from this call, `false` (a send, an emptied field) ends it at once. Needs the caller to read the thread (`threads.get`); an agent is never recorded. `presence.overview` carries it: a typist is first among the row's faces with `typing: true` and the row counts its typists in `typing`.                                                                  |

One `exposeTools` declaration gives `watch`, `list` and `leave` as agent tools, MCP tools, generated `notre presence …` commands and palette actions. The thread defaults to the caller's scope, so an agent calls `presence_watch { runId }` without naming its thread. Recorded session against a real `notre` on a temp home: [artifacts/presence-session.txt](artifacts/presence-session.txt).

`presence.get` (threads plugin) is no longer exposed (one public answer): it is the process-local subset (open `messages.watch` subscriptions) the inbox reads, and `presence.list` merges it. The merge asks `presence.get` only when the access check found the threads plugin loaded (`threads.get` answered), so without threads there is no extra call. A subscriber that also heartbeats is listed once, by its lease.

## Participants

| Kind      | Who                                                                                                                                                                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `human`   | A person: the local participant or a server-token participant (`via` says web, cli, tui, mcp).                                                                                                                                                                            |
| `device`  | A paired relay device (participant id `did:…`, no installation).                                                                                                                                                                                                          |
| `peer`    | A caller from another installation (the kernel's `participant.installation` is set): federation over the bus.                                                                                                                                                             |
| `agent`   | An agent participant that heartbeats (with its `runId`), **and** every run of the thread in `running`, `waitingApproval` or `waiting`, read from `runs.list` at read time (`source: 'run'`, participant `run:<id>`, no write). A run that also heartbeats is listed once. |
| `service` | Any other participant kind (bot, webhook, automation, …).                                                                                                                                                                                                                 |

## Privacy

Presence follows the thread's read right without depending on the members plugin: every presence call first asks `threads.get` **as the caller**. The members guards, when loaded, refuse it on a private thread the caller cannot read, and presence answers `PresenceDenied` with a recovery hint (`notre threads share <thread> --with <you>`). Only a refusal denies: with no members plugin, no threads plugin, or a thread this installation does not hold (a peer's), presence is open like the thread itself. A refused heartbeat writes nothing.

## Cost: nothing while nobody looks

1. Setup does no I/O and starts no fiber or timer: it decodes the config and resolves the events bus. The `presence_leases` table is created by the first presence call.
2. A heartbeat is one upsert of one row (`thread, participant, session` primary key) plus a delete of that thread's expired rows; a renewal publishes nothing, only a join, a leave or an expiry publishes a `presence.changes` bus notice (thread id only).
3. Expiry is lazy: reads filter on `expires_at` and delete what they skip; a heartbeat also sweeps every thread's expired rows at most once per `sweepEveryMillis`. No timer per thread, no timer at all.
4. No span per heartbeat; one `presence sweep` span per sweep with the thread count.
5. A `presence.changed` follower also follows `runs.watch` (from now) while it is open, asking `runs.get` once per run to keep only this thread's: nobody following, nothing followed.
6. The web chip heartbeats only while the thread header is on screen and the tab is visible. Hiding the tab (`visibilitychange`) or unloading the page (`pagehide`) calls `presence.leave` and stops heartbeating; showing it again watches at once. A heartbeat that lands after the hide leaves again. Closing the thread stops the heartbeats; the lease expires on its own.

## Decision: on by default

On by default (`notre plugins disable presence` turns it off). The entry cost is one lazily imported module and three exposed tools, which the progressive tool surface defers past its threshold; no table, row, fiber or timer exists until someone opens a thread or calls a presence tool (proven by the "costs nothing while nobody watches" test). Off by default would leave the header chip dark for everyone, which defeats the feature.

## Configuration (`plugins.builtin.presence.config`)

| Key                | Default | Meaning                                                                                  |
| ------------------ | ------- | ---------------------------------------------------------------------------------------- |
| `ttlMillis`        | `30000` | How long one heartbeat keeps a watcher listed.                                           |
| `staleAfterMillis` | `15000` | Not seen for this long: still listed, marked `stale` (dimmed in the chip).               |
| `heartbeatMillis`  | `10000` | The interval clients are told to heartbeat at (in every answer).                         |
| `sweepEveryMillis` | `60000` | How often a heartbeat may also clear other threads' expired leases.                      |
| `includeRuns`      | `true`  | List active agent runs of the thread from `runs.list`.                                   |
| `maxWatchers`      | `50`    | Watchers one answer lists at most; `watching` still counts everyone.                     |
| `typingMillis`     | `5000`  | How long after the last keystroke a person still reads as typing (renewed at half).      |
| `panel`            | `true`  | Contribute who is watching (avatars) to `thread.header.actions` and `thread.row.badges`. |

## UI: the watching chip

Owner round 40 (Figma, Zed, Google Docs): an avatar per other person in their profile colour (`participants.resolve`),
no "N watching" words. Owner round 52 (Linear, Figma, Google Docs avatar stacks): the stack and its "+N" past three are
one button, one hit area with the header buttons' 28 px face and hover (44 px tall on a phone, the face unchanged), and
no separate caret. It opens the list of where each person is and "Hide where I am"; a row follows that person
(`page.presence.follow`, with the colour the shell's follow frame wears), the followed one wears a ring in the stack,
and pressing its row again stops (`page.presence.unfollow`; it reads who the page follows from the `data-following`
attribute the shell writes on `<html>`, `src/ui/page-reads.ts`).

A `SlotItem` in `thread.header.actions` (`src/ui-metadata.ts`), source the island `@notrecode/presence/ui/watching` (`src/ui/watching.ts`, typed Effect UI and YumCSS). The slot passes `{ threadId }`; `init` sends `presence.watch { via: 'web', session }` (a random session per chip, so two tabs are two leases of one person), and each answer schedules the next heartbeat after `heartbeatMillis`, which keeps the lease. Between beats it follows `presence.changed` (`KernelClient.stream`), so a person joining or leaving and a turn starting or ending redraw it at once; a page that cannot follow it keeps the heartbeat's view. Alone on a thread it renders nothing; otherwise up to three initials avatars and `+N` in one button (the count rides its label) whose list names each watcher with kind, channel and "away 20s" when stale. Max 92 vw wide on a phone.

## UI: who is on a thread row (M11)

The thread list's rows wear the header's avatars, smaller and quieter (D20, D42): a person is a circle with their initials in their profile colour (`participants.resolve`), an agent a 6 px-corner square with its glyph in its tone (D39, D45), at most three and a "+N". The look is one module, `src/ui/avatar.ts` (`Avatar`), shared by the header stack (`watching.ts`, 24 px) and the row (`row-avatars.ts`, 20 px: the least that holds two initials at the 11 px minimum text).

A `SlotItem` in `thread.row.badges` (`rowAvatars` in `src/ui-metadata.ts`), source the island `@notrecode/presence/ui/row-avatars`. Every row follows one `presence.overview` stream (`KernelClient.stream` with `replay`: the transport shares it, so a page of rows holds one server stream, and a row drawn late takes the last answer), keeps only its own thread's part and redraws when that part changes. A row nobody else is on draws nothing; the avatars are one `role="img"` named "Here: Ada and Bea". A failed stream is quiet: row presence is the lowest priority.

The rows list leases only: a person or agent that heartbeats (an open thread header), not the runs `presence.list` reads from `runs.list`. A person who chose "Hide where I am" is on no row at all, since where they are is the thread itself (§8.2.3); turning it back on announces every thread they hold a lease in, so the rows redraw at once.

## UI: who is typing (M17)

Two `SlotItem`s (`src/ui-metadata.ts`). `typingBeat` sits inside the composer form (`thread.composer.binder`, the island `@notrecode/presence/ui/typing-beat`): a hidden element that listens to the editor's own `input` events (a person's edit; a shared draft's remote edit sets the value without one) and to its `data-empty` mark turning true (the composer empties the field once a message leaves, by Enter or by the Send, Queue or Steer button, none of which is a form submit). The first edit calls `presence.typing { typing: true }`, edits within half of `typingMillis` call nothing, a later edit renews, and a send or an emptied field calls `typing: false` once. It never reads the text, only whether the field is empty, so the line shows whether or not the draft is shared. A refused call mutes it; leaving the thread mid-word sends the stop. `typingLine` sits above the composer (`thread.composer.dock`, the island `@notrecode/presence/ui/typing-line`): it reads its thread's row of the page's one `presence.overview` stream (`src/ui/overview.ts`, shared with the row avatars) and says "Lee is typing…", "Lee and Bea are typing…" or "3 people are typing…" with their faces, as a polite `role="status"`. The row avatars draw a pulsing dot on a typist's face (still under reduced motion) and add "Lee is typing…" to their label.

Server side, a keystroke writes one row of `presence_typing` (migration 006) and announces the thread only when the flag starts or stops; the overview follower, only while one is open, reads again at the earliest lapse so the line goes a few seconds after the last keystroke with no timer while nobody looks.

## Where an agent comes from (owner round 41)

An agent is not just a name: its avatars' hover card, the "Following <agent>" tag (the shell's follow frame and the replay scrubber) and every row of the people list read `notrecode · on mac-1 · mine` — the agent, the machine that runs it, and the person whose installation it works for. That is `Watcher.origin`, answered by every presence view.

| Fact      | Where it comes from                                                                                                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `machine` | The host facts of the process that recorded the lease (`Host.hostname`), or the fleet worker a bound turn names (`execution.workerId`); a run with no binding runs where this installation holds its runs.                |
| `owner`   | The person whose chain the agent acts in: `onBehalfOf` of its heartbeat, `input.user` of its run. Named by `participants.resolve`, so it is a name, never an id — and `you` when that person is the one reading presence. |

Both are left out when nothing could read them (no runs plugin, no `runs.get`, no participants plugin, a record the caller may not read), and the chip then says the name alone: presence never guesses an origin and never prints a raw id. A person's own lease carries no origin: an origin is what an agent says about where it runs. Cost: one `runs.get` per agent run a view lists from its run (only for the runs the thread has active, three at a time), and the names come in the one `participants.resolve` a view already asked for.

## Tests

`pnpm exec vitest run --project unit plugins/presence` (13): the fold (real threads plugin: an agent-only view is `unattended`, merged sources `lease`/`subscription`, a heartbeating subscriber listed once, closed views leave; no `presence.get` call without `threads.get`); the chip leaving on a real `visibilitychange` event, refusing to heartbeat after hide and watching again on show, against the real plugin; lease appears, second watcher sees two, two tabs count once, renewal keeps `since`, leave; stale then expired-on-read with `TestClock`, the read deletes the row, a rejoin starts a new lease; the coarse sweep runs once per interval; an active run listed as `agent` with its run id, deduplicated against the agent's own heartbeat, `includeRuns: false`; no table or row after boot, thread work and runs, a read writes no row; missing thread hint; private thread with the real members + threads plugins (bob neither lists, heartbeats nor follows; his refused heartbeat leaves no lease); `presence.changed` sends join and leave but not a renewal or another thread; the chip is contributed as an island. `test/watching.effect.test.ts` draws the chip in a scene: heartbeat chain, live changes, hide and show, colours asked once, follow and unfollow, Hide where I am, `+N`, the phone width, and two chips that keep their own state. `test/overview.test.ts` proves `presence.overview` lists only threads the caller can read, names no thread `threads.get` does not know even to a guest, never the caller or a hidden person, puts a person back live when they share where they are again, and caps a row at three faces with the count; `test/row-avatars.effect.test.ts` draws a row (circle and initials in the profile colour, an agent's square, colours asked once, the "+N" and its label). `ui/scenes.ts` holds its empty, loading, error, populated and phone fixtures.

Mutation checks run 2026-11-25 (each fails exactly its test): no expiry filter/delete, no `OperationDenied` mapping, table created at setup, no join notice; round 2: subscribers always queried, no subscription merge, hide without leave.

Browser proof: [`apps/web/test/presence.system.test.ts`](../../apps/web/test/presence.system.test.ts) (two tabs of one person stay `alone`; an agent run waiting on an approval shows `2 watching` on both and clears after the run), screenshots [`presence-desktop-01-alone.png`](../../apps/web/artifacts/presence-desktop-01-alone.png), [`presence-desktop-02-watching.png`](../../apps/web/artifacts/presence-desktop-02-watching.png), [`presence-phone-01-alone.png`](../../apps/web/artifacts/presence-phone-01-alone.png), [`presence-phone-02-watching.png`](../../apps/web/artifacts/presence-phone-02-watching.png).

Row presence (M11): [`test/rows.system.test.ts`](test/rows.system.test.ts) (the teammate reads a thread the owner shared; the owner's list, at 1280 and 390 px, shows her circle on that row and on no other, and lets her go once she closes her page; screenshots [`rows-desktop-01-mate-here.webp`](artifacts/rows-desktop-01-mate-here.webp), [`rows-phone-01-mate-here.webp`](artifacts/rows-phone-01-mate-here.webp)).

Who is typing (M17): `test/typing.test.ts` (a keystroke puts the typist on the row, a renewal changes nothing, four seconds of quiet or a send takes them off; never the caller, a hidden person or an agent; a typist with no lease is first among the faces; no thread the caller cannot read is named, and typing there is refused), `test/typing-line.effect.test.ts` (the line names typists by first name with their faces and goes when they stop; the beat starts on the first edit, renews only after half the window and stops once on send or an emptied field), `test/typing-beat.test.ts` (an edit is heard, and a field the Send button empties with no `input` event ends typing), `test/row-avatars.effect.test.ts` (the typist's beating dot), `test/settings.test.ts` (five seconds by default). Browser: [`test/typing.system.test.ts`](test/typing.system.test.ts), written, not run on the build machine (no Playwright): mate types in a shared thread, the owner sees the line and the row dot, both go after a pause and at once on Enter; mate never sees herself.

## Open items

1. A members revocation does not publish on `presence.changes`, so a `presence.changed` follower that lost access ends at the next presence change, not at once.
2. The inbox still reads `presence.get` (per process); it could read `presence.list` to know about watchers in other processes and peers.
3. Leaving on unload is best effort: the island has no `sendBeacon`, so a call cut by the unload leaves the lease to expire after `ttlMillis`.
4. `presence.overview` re-reads every live lease on each heartbeat tick per follower (deduplicated before it is sent), and caps at 200 threads before the read check, so a reader of many busy unreadable threads could miss a readable one past the cap.
5. The row avatars have no sandbox scene: the scene viewer draws one island per plugin (`apps/web/sandbox/islands.ts`), and presence's is the header chip, so `row-presence` has its screenshot pair from the browser proof but no `evidence.web` scene.
6. Who is typing has no screenshot pair yet: `typing.system.test.ts` is written but not run, so `typing` stands on debt `TYP1` (`plans/17-verification-debt.md`) and the surfaces cap reads 131 until its captures land.

## Progress

1. 2026-11-25: contracts, lease store, plugin, exposures, chip module, runtime built-in (on by default), 10 tests green.
2. 2026-11-25 (round 2): `presence.list` folds the threads plugin's `messages.watch` subscribers and answers `attended`/`unattended`; `presence.get` unexposed (runtime `@default` lists `presence.list` in its place, harness exposure Internal); the chip leaves on hide/unload and watches again on show; 13 tests.
3. Owner round 41: `Watcher.origin` (machine + owner, `you` for the reader's own), recorded per lease (`host`, `owner` columns, migration 005) and read from a run's own record; the chip names an agent `notrecode · on mac-1 · mine` in its hover card, its people list and the follow tag. `presence.test.ts` (2) and `watching.effect.test.ts` prove it.
4. 2026-12-13 (composition wave 2e): the chip is a typed Effect UI island (`src/ui/watching.ts`) declared in `src/ui-metadata.ts`; the raw `ui/watching.js` module, its `serveUiFolder` serving and the docklayout dependency are gone.
5. 2026-12-18 (multiplayer M11): `presence.overview` and the row avatars on `thread.row.badges`; the avatar look moves to `src/ui/avatar.ts`, shared with the header; turning "Hide where I am" on or off announces the person's threads.
6. 2026-12-18 (multiplayer M17): `presence.typing` (Internal, `@default` and `@guest`), the typing flag on `presence.overview`, the composer's typing beat and line, the row dot; `typingMillis` (5 s).
