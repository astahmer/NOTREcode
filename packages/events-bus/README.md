# @notrecode/events-bus

Bounded live-update fan-out with pluggable backends (plan 14 gaps P-2 and P-4). `threads.watch`, `messages.watch`,
`inbox.watch` and `agent.events` publish and subscribe through it, so the same watches work in one process, across
several processes on one home, and (with a transport) across installations.

## What it provides

| Export                                                 | What                                                                                                                                                                                                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `EventBus` (`Context.Service`)                         | `publish(topic, value)` (never fails), `subscribe(topic)` (scoped; starts at the current head), `backend`                                                                                                                                  |
| `EventTopic.make({ name, schema, onDisk? })`           | A named, typed feed; the schema encodes values for transports that cross a process boundary. `onDisk: false` keeps its values out of any transport that writes to disk: they reach this process's subscribers only (presence, plan 36 PC3) |
| `Delivery<A>`, `BusLagged`                             | `Event { offset, value }` or `Lagged { missedFrom, resumeCursor, restarted? }`                                                                                                                                                             |
| `EventBuses.inProcess / layerInProcess`                | Per-topic bounded logs in this process: the backend of `:memory:` homes. The runtime defaults to `sqlite` on a file home; a profile picks another default with `eventsBackend` (`packages/runtime/test/events-backend.test.ts`)            |
| `EventBuses.overTransport / layerTransport`            | Any `BusTransport`; one follower fiber per process reads records back into the topic logs                                                                                                                                                  |
| `EventBuses.resolve(key?)`                             | The provided `EventBus`, else one in-process bus per key (plugins pass their `SqlClient`, so feeds outlive a plugin reload)                                                                                                                |
| `sqliteTransport`, `layerSqlite`                       | The append-only `bus_events` table: every process on one SQLite file appends and polls it with its own cursor                                                                                                                              |
| `memoryTransport`                                      | The reference `BusTransport`, shared in memory (several kernels in one process, tests)                                                                                                                                                     |
| `EventBusSettings` (`./settings`), `layerFromSettings` | The installation config section and the layer the runtime builds from it                                                                                                                                                                   |

It is a package and not a plugin: it has no operation and nothing to disable, and the runtime composes its layer before
any plugin loads.

## Configuration

Installation config (`<home>/config.json`, installation-only), section `events`:

| Field                                     | Default     | Meaning                                                                                                                                                                                         |
| ----------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backend`                                 | `sqlite`    | Every process on this home sees every change (a CLI sees what `notre serve` publishes); `in-process` keeps them local. A `:memory:` home is always `in-process`                                 |
| `capacity`                                | 1024        | Events each topic keeps in memory for slow subscribers before they get `Lagged`                                                                                                                 |
| `notification`                            | `probe`     | `sqlite`: how another process's rows are noticed. `probe`: ask for the newest offset (one index lookup, no row read) and read only when it moved; `poll`: read the table every `pollIntervalMs` |
| `probeIntervalMs`                         | 25          | `sqlite`: `probe`: how long to wait between two looks at the newest offset while nothing arrives                                                                                                |
| `probeMaxIntervalMs`                      | 500         | `sqlite`: `probe`: the ceiling the wait backs off to over a quiet spell, so an idle home wakes twice a second instead of forty                                                                  |
| `pollIntervalMs`                          | 100         | `sqlite`: `poll`: how often another process's rows are looked for (local publishes reach local subscribers at once either way)                                                                  |
| `batchMs`                                 | 50          | `sqlite`: how long a streamed chunk may wait for others to share its commit; 0 commits each on its own. A plain publish never waits and takes the waiting chunks along                          |
| `pruneEveryMs`                            | 60 000      | `sqlite`: how often retention runs                                                                                                                                                              |
| `batchSize`                               | 256         | `sqlite`: records one read returns; a longer backlog arrives in further batches, in offset order                                                                                                |
| `retention.maxRows`, `retention.maxAgeMs` | 10 000, 1 h | `sqlite`: `bus_events` keeps at most that many rows, none older                                                                                                                                 |

The runtime builds the bus once per process (`packages/runtime/src/profiles.ts`), so watchers keep their feeds across
kernel generations.

## Design

1. **A log per topic, a cursor per subscriber.** Publishing appends to the topic's bounded log and pokes a sliding
   (capacity 1) signal. Each subscriber reads the log after its own cursor. No subscriber owns a queue, so memory is
   `capacity` entries per topic however many subscribers there are and however slow they are.
2. **Backpressure policy: lag, never block, never grow.** A subscriber whose cursor fell behind the evicted range gets
   one `Lagged { missedFrom, resumeCursor }` (offsets `missedFrom..resumeCursor` are gone for it) and continues with the
   retained events. The publisher is never slowed by a subscriber. A subscriber that asks to start past the end of the
   log (`after` above the last offset assigned) gets `Lagged` with `restarted: true` at once, then every retained event:
   its offset counts a log that is gone. That happens when a server with an `in-process` bus restarts, and over `sqlite`
   when the home's database is restored from a backup or recreated. Retention never causes it: offsets are
   `AUTOINCREMENT`, and `head` reads SQLite's own count, not the newest row. Not detected: a new log that already grew
   past the old offset.
3. **The owning operation resumes from its store.** Bus offsets are not domain cursors: on `Lagged`, `messages.watch`
   reads the thread after its last delivered seq, `threads.watch` and `inbox.watch` send a fresh `Snapshot` (as after
   a restart), and `agent.events` forwards `Lagged` to the client (partial deltas are not stored; the completed steps
   are thread messages), and the thread page reads the thread again on `restarted`. No watcher loses a durable change.
4. **Cross-process through a transport, in one order.** Every subscriber of a topic in every process sees transport
   offset order. A new process starts at the transport head (no replay). Records of topics nobody subscribed to in
   this process are skipped.
5. **Local fast path.** A publish appends (`INSERT … RETURNING offset` for `sqlite`), ingests the records other
   processes appended between this process's cursor and that offset, then its own value, and moves the cursor to it,
   so local subscribers hold the event before `publish` returns, exactly as in process (a terminal prints text deltas
   and approvals before the run-status line that follows them). The follower reads after the same cursor, so it never
   re-reads a local publish; one permit serializes a publish's append-and-ingest with the follower's read-and-ingest,
   so no record is ingested twice. The common case (nobody else appended) costs one statement and no read. If the
   catch-up read fails, the publish leaves the cursor alone and the follower delivers the record.
6. **Streamed chunks share a commit.** `publish(topic, value, { batched: true })` puts the value in line and returns; the
   line is written as one append after `batchMs`, when it holds `batchSize` values, or at once by the next plain
   publish on any topic, which writes the line first and itself last, so the order never changes. `agent.events`
   batches text and reasoning deltas only: SQLite's log keeps whole pages, so a commit per chunk of text writes about
   17 kB for 100 bytes. A process that dies loses at most `batchMs` of deltas, which are not stored anyway (the
   finished step is a thread message); closing the bus writes what waits. The in-process bus ignores the option.
7. **`BusTransport` is seven members** (`name`, `onDisk`, `head`, `append` of a list returning the assigned offsets, `readAfter`, `wait`, `prune`). `onDisk` is true for `sqlite` and false for `memory`: a topic marked `onDisk: false` is never written by a transport whose `onDisk` is true. `sqlite` implements them
   with a table and a wait on the newest offset; `memory` with an array.
8. **Waiting costs one index lookup, not a read.** `wait(after)` returns once `MAX(offset)` is past the
   follower's own cursor (not past what the transport returned: a resuming subscriber reads ahead of the follower, and
   a record it passed would then reach nobody else until the next append): on an `INTEGER PRIMARY KEY` that is one
   index lookup and no row, no payload and no decode, and the interval doubles from `probeIntervalMs` to `probeMaxIntervalMs` while nothing arrives. Reading the table on a
   timer (`notification: 'poll'`, the earlier behaviour) costs about seven times the CPU and delivers up to
   `pollIntervalMs` late; both numbers are in the benchmark below. Nothing about delivery changes: `readAfter` still
   returns records in offset order in batches of `batchSize`, and a publish's own record still reaches local
   subscribers before it returns. A socket transport to a remote installation (over
   `@notrecode/transport`) implements the same contract; it is not built yet (see below).
9. **Subscribe before the snapshot.** `subscribe` captures the head when it runs, so a watch that subscribes, then reads
   its snapshot, misses nothing committed after the read. Duplicates across the boundary are dropped by the operation
   (seq, cursor or idempotent upsert).

Adopt / port / build: **built**. Effect's `PubSub` has bounded strategies but no per-subscriber lag signal with a resume
offset; the log-plus-cursor shape follows Kafka consumer groups and tokio's `broadcast` (`RecvError::Lagged`).

## Tests

`pnpm exec vitest run packages/events-bus` (in-process, temp SQLite files):

1. publish/subscribe order per topic; a subscriber only sees what came after it subscribed;
2. a slow subscriber past the capacity gets `Lagged 1..6`, then events 7–10; one that keeps up with capacity 2 never lags over 20 events;
3. two buses over one `memoryTransport` see each other's events and their own in one order;
4. two connections to one SQLite file see each other's events through `bus_events`;
5. a scripted turn (step, text deltas, approval, finish, with the status lines a terminal writes between them) reaches a
   local subscriber in the same order over `sqlite` as in process, with the follower idle (fails without the fast
   path: the pull waits for a follower that never reads);
6. a local publish first ingests what another connection appended before it (offsets 1, 2 from the other, 3 local;
   fails without the fast path);
7. two connections with live followers both see 1–6 in offset order, each exactly once (no follower re-read);
8. retention: `maxRows` 5 keeps offsets 16–20 of 20, `maxAgeMs` drops rows older than the cap (`TestClock`);
9. `resolve` shares one fallback bus per key and prefers a provided `EventBus`;
10. an idle follower reads the table at most twice in ten quiet seconds (`TestClock`; reading on every 100 ms tick made
    101 reads);
11. `notification: 'poll'` still reads ten times a second, so the earlier behaviour stays switchable;
12. a probe woken after a quiet spell delivers the next append, in order;
13. a backlog arrives in order at `batchSize` records a read, and no read asks for more;
14. 40 batched publishes are one append (`TestClock`; one each before), a plain publish on any topic writes the waiting
    ones first, closing the bus writes the rest, and `batchMs: 0` appends each on its own;
15. a subscriber that resumes and reads a record before the follower does not hide it from a live subscriber, and each
    gets it once;
16. a local write whose catch-up read failed, batched values included, is delivered by the follower.

`plugins/cli-chat/test/chat.test.ts`, `w2.test.ts` and `headless.test.ts` run under the runtime's `sqlite` default; three of
them fail with the bus before the fast path (deltas and approvals arrive after the run-status lines).
`apps/cli/test/events-cross-process.system.test.ts` runs `notre serve`, `notre threads send` and `notre threads tail` as
separate OS processes on one home: each side's post reaches the other's watch live (times out with `in-process`).

## Benchmark

`node packages/events-bus/bench/publish.ts`: one text delta from `publish` to a subscriber holding it, 5 000 events in
batches of 100 (Apple M4, Node 24.11.1, two runs): in-process 2 µs; `sqlite` same process (fast path) 61–64 µs;
`sqlite` to another connection on the file (follower, 5 ms poll) 73–75 µs. A turn streaming a few hundred deltas pays
a few tens of milliseconds over `sqlite`, against seconds of model time.

`node packages/events-bus/bench/cost.ts` measures the cost of _keeping_ a follower, one per database file, on an idle
home (AMD Ryzen 7 3800X, Linux, Node 24.22.3, three runs, `bus_events` with 10 000 rows):

| One idle follower                  | reads/s |    CPU µs/s | append → subscriber, p50 / p95 |
| ---------------------------------- | ------: | ----------: | -----------------------------: |
| `probe` (default)                  |       0 |     805–858 |                  13 ms / 25 ms |
| `poll 100 ms` (before this change) |      10 | 5 457–5 809 |                  54 ms / 96 ms |

Empty table, `probe`: 1 369–1 611 µs/s (mostly the run's own overhead; a follower that never polls measured 288 µs/s).
The `poll` row also decodes up to `batchSize` rows a second for nothing; `probe` reads no row until one arrives.

One event on the wire: 116 B a row on average. A message send publishes two rows, its `Message` (216 B for a 24 B text,
9×) and its `Thread` (136 B, no text); one agent text delta is 74 B for 24 B of text (3.1×). The payload is the whole
encoded value, which is what a transport that crosses a process boundary has to carry.

### Where the text is stored

One `messages.send` stores the same message text three times in the home database (measured with a marker string, a
`notre`-shaped kernel over one SQLite file):

| Column                       | Bytes for a 187 B marker | What it is                                        |
| ---------------------------- | -----------------------: | ------------------------------------------------- |
| `messages.parts`             |                      214 | the stored message, parts as JSON                 |
| `thread_search_entries.text` |                      187 | the search index entry, the text on its own       |
| `bus_events.payload`         |                      441 | the transport record, the whole `Message` as JSON |

They are not the same bytes, so they cannot collapse into one copy with a content id: the search entry is the text
alone, the store row is the parts array, and the bus record is the value a subscriber in another process decodes
without reading the store. Dropping the bus copy would turn every record into a reference and make a subscriber read
`messages` to decode an event, which changes what `subscribe` hands out. The reducible part is instead the second row a
message send appends for a thread whose text it does not carry (136 B a send); it is `plugins/threads`' decision, and
`retention.maxRows` bounds how much of the rest is kept (10 000 rows is about 2 MB).

Consumers prove the end-to-end claims: `plugins/agent-loop/test/cross-process.test.ts` (two runtimes on one home with
`events.backend: sqlite` see each other's messages, agent events and inbox rows; fails with `in-process`),
`plugins/threads/test/lag.test.ts` and `plugins/inbox/test/lag.test.ts` (a watcher lagging past capacity 3 resumes
without loss; each fails when the lag branch is removed).

## Not built

1. **Socket transport for remote installations.** The contract is ready (`BusTransport`); the implementation over
   `@notrecode/transport` (server push for `wait`, `readAfter` as a stream call) and its authorization are open.
2. **Durable resume across reconnects by bus offset.** A reconnecting client resumes through the operation's own
   resume contract (seq, inbox cursor). Only `agent.events` resumes by bus offset (`after`), within what the bus retains.
