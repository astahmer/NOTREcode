# 36 — One channel for live cursors and who is here

Status: building (owner, 2026-12-30: "Yes, in that order"; orchestrator, 2026-12-31: first slices in parallel). Building block 1 of 5. Audit rows D1, D2, D7 in
[plan 34](34-duplicate-systems.md).

Resume here: P1a (rooms, kinds, coalescing and rights in one process) and its exposure entries are with the landing
lead; P1b (change pwumtlwn: each process's room hub publishes its changes on the events bus `presence.rooms` topic and
applies the others') is handed over unverified (owner's order 416mw5f0), to land only with P1c. P1c (change ommwnzkv) is handed over
unverified: a bus topic marked `onDisk: false` never reaches a transport that writes to disk, and `presence.rooms` is one,
so caret values stay off `bus_events` (PC3). Its known limits: a local offset restarts from the head after a restart,
and a batched publish of such a topic is sent at once. Open before P1 is done: on a SQLite home room values now stay in
their process, and P4 keeps values out of the lease table, so the P1 row's two-process test has no path for values yet
(a cross-process channel that writes nothing down is to be decided with the bus's owner). Next P2 and P3; P4 then
carries membership across processes and ends a member with its connection.

## 1. The question

What does a plugin write to show who has its surface open and where each one points (a caret in a text, a point on a
board, a selected card), for people and agents, with one consent rule, on this installation and across installations?

## 2. What exists

Three short-lived channels with the same rules (thread leases are SQLite rows, the other two live in memory): thread leases with a TTL and typing (`plugins/presence`,
`presence.watch`/`list`/`typing`/`visibility`), panel rooms with lookers and cursors (`plugins/shared-panels/src/rooms.ts`,
`sharedPanels.look`/`show`, `showEveryMillis = 100`), and the draft caret (`drafts.cursor`,
`plugins/drafts/src/contracts.ts:267`). Federation forwards the thread lease by operation id
(`plugins/federation/src/remote-presence.ts`). Rooms already ask presence for consent (`sharedPanels.seen`).

## 3. The design

A **room** is `(scope, owner, room kind, id)`: `thread`, `panel/<kind>/<id>`, `draft/<id>`, or any kind a plugin
declares. Each connection in a room has one **presence value**, JSON checked by the room kind's Schema (a `PanelPlace`,
a Yjs relative position, a selection id), replaced whole, never stored, gone when the connection or its TTL ends.

1. `presence.room.join { room, value? }` / `set { room, value }` / `leave { room }`; `presence.room.watch { room }`
   streams the people list and their values. Sending is coalesced: one pending value per connection, at most 10 a
   second (today's rate).
2. `presence.room.broadcast { room, event }`: an ephemeral event to the others ("I pressed follow", "reaction"), never
   stored, checked by the room kind's event Schema.
3. An agent run joins a room from the server with a TTL (Liveblocks' server-side presence), so "the agent is editing this
   card" shows the same way a person does.
4. The thread room is the existing lease: `presence.watch` becomes `join` on the `thread` room; `presence.list` reads it.
5. One consent rule: `presence.visibility` hides a person in every room; a hidden person sends nothing.
6. One federation forwarder for rooms (replaces the lease special case in `remote-presence.ts`).
7. In the view, `openRoom(...)` in `@notrecode/web-plugin` and a cursor overlay and face stack in the UI kit.

## 4. Decisions

| Id  | Decision                                                                                                     | Status      |
| --- | ------------------------------------------------------------------------------------------------------------ | ----------- |
| PC1 | Presence lives in the `presence` plugin; rooms are its generalisation, not a new plugin                      | `CANDIDATE` |
| PC2 | A room kind declares its value and event Schemas as data; undeclared kinds get a generic point-or-null value | `CANDIDATE` |
| PC3 | Presence values are never stored and never enter an agent's context; an agent reads them only by asking      | `CANDIDATE` |
| PC4 | Rate: latest value only, at most 10 per second per connection, configurable per room kind                    | `CANDIDATE` |
| PC5 | Agents appear through server-side presence with a TTL; a run that ends leaves at once                        | `CANDIDATE` |
| PC6 | Following stays a presence feature (`followedIn` moves from the shared-panel client into `openRoom`)         | `CANDIDATE` |

## 5. Slices

| Slice | What                                                                                                                                                                                                                                                        | Proof                                                                                                                                                                                                                                                                                                                           |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1    | Rooms, join/set/leave/watch, value Schema per room kind, coalescing, rights from the owner; values cross processes on one home through `@notrecode/events-bus`, membership through the lease table P4 keeps                                                 | unit with `TestClock`: 50 sets in one second reach the other session as at most 10, the last one included; a value that fails the Schema is refused; a watch without read rights is refused and a right revoked mid-watch ends it. Two-process test on a fleet host: two server processes on one home see each other's sessions |
| P2    | Broadcast events                                                                                                                                                                                                                                            | unit: an event reaches every other connection once and is not in any read afterwards                                                                                                                                                                                                                                            |
| P3    | Agent presence with TTL                                                                                                                                                                                                                                     | unit: a run joins, shows with its agent name, leaves when the run ends and after its TTL with `TestClock`                                                                                                                                                                                                                       |
| P4    | Thread leases become the `thread` room. Leases are SQLite rows today (`presence_leases`, `plugins/presence/src/store.ts:24`) so several processes on one home share them: the room keeps that table as its cross-process store, values stay out of it (PC3) | the existing presence tests stay green; one new test reads the same list through `presence.room.watch`; the two-process test of P1 passes on leases                                                                                                                                                                             |
| P5    | One federation forwarder for rooms; `remote-presence.ts`' lease case goes. `drafts.cursor` keeps its forwarding in `remote-drafts.ts:31` until plan 41 R1 moves its callers in one change                                                                   | system test on a fleet host: a guest installation's cursor reaches the host room; a hidden guest sends nothing; a co-editor across installations still shows typing and a remote caret                                                                                                                                          |
| P6    | `openRoom` and the kit's cursor overlay and face stack                                                                                                                                                                                                      | web-testing: two panels of the same kind keep separate rooms (Writing plugins 7); keyboard-only follow and unfollow; 390 px screenshots                                                                                                                                                                                         |

- [ ] P5b: room events (P2 `presence.room.broadcast`) cross installations through P5's forwarder, with the same rate limit on the host. Starts when P2 (ff211491) and P5 (faa9aa26) are stacked or on main
      ^p5bvnts3

Moving `drafts.cursor` and `sharedPanels.look`/`show` onto rooms is plan 41 R1–R2.

## 6. Out of scope

Voice and video; storing presence; iframe panels (shared panels slice 6, another thread); a presence history.

## 7. References studied

| Reference                           | What we take                                                                                             | Source                                                                                          |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Liveblocks Presence (leader)        | Typed JSON per connection, replaced on update, gone on disconnect; server-side agent presence with a TTL | read: liveblocks.io/docs/products/sync/presence (2026-12-30)                                    |
| Liveblocks Broadcast (leader)       | Ephemeral events to the room, server events have no user                                                 | read: liveblocks.io/docs/api-reference/liveblocks-react (useBroadcastEvent, 2026-12-30)         |
| Figma multiplayer (leader)          | Cursors with names, click a face to follow until you move                                                | _(recall)_                                                                                      |
| y-protocols awareness (open source) | Per-client state with a timeout, removed on disconnect                                                   | _(recall)_: not installed here; Yjs `RelativePosition` read in `node_modules/.pnpm/yjs@13.6.33` |

## Council

Seats Claude Opus 5.6 and GPT 6.3 Astra, read-only, invented data only; rounds kept in `.tmp/council/2026-12-30/r1` and
`r2` of the planning workspace (`council:check` passed both). Two seats: the DeepSeek Flash seat was skipped by the
orchestrator's decision (2026-12-30), and the owner read the plans on these two.

| Round                 | Opus | Astra | Median |
| --------------------- | ---- | ----- | ------ |
| 1 (first draft)       | 6    | 8     | 7      |
| 2 (round 1 folded in) | 7    | 8     | 7.5    |

Every round-2 finding was checked against the code and folded in this revision. Open: how rooms behave when several server processes share one home rests on P1's two-process test on a fleet host; no seat had a cheaper falsifier.
