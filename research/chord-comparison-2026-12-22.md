# What should NOTREcode take from Chord, the runtime under Pi?

Seven changes to our own code, and no dependency. Chord (`earendil-works/pi`, `packages/chord` 1.11.0 at
[`9df9d5df`](https://github.com/earendil-works/pi/tree/9df9d5dfa92bc2dfec393969a0f74efcf26d4213/packages/chord),
2026-12-22) was read next to our main at `6765e0fa` and every claim below was checked in both sources. Paths starting
with `src/` are Chord's; the others are ours.

Chord's plugins serve live objects that other processes hold references to. Ours contribute to operations. That is why
its parts rarely fit: most are the object model's own machinery.

## What changed

By priority:

1. **Work cut off by a crash is not repeated** (`plugins/agent-loop`, `plugins/plans`, `plugins/runs`). The built-in
   agent loop ran any interrupted tool call again after a restart, writes included, although golden rule 14 forbids it;
   so did a call an approval envelope let through. A plan step ran its `run` actions again whenever the server stopped
   during the agent turn that follows them, and a rollback started over from its first action. The journal already knew
   an attempt had started; the activity now gets that as `cutOff`, and the agent reads that the work may already have
   happened. A plan step whose condition does not hold then waits for a person instead of trying again, and a rollback
   that stops says so instead of reporting success. Queries, `idempotent` operations and those marked `reattaches` (new,
   on `questions.ask`) still run again, if the plugin said so both when the call started and now. The idea is Pi
   Durable's replay policy (`packages/durable/docs/spec.md` §5.2 and §8.4). Each action of a plan step is also a journal
   entry of its own ahead of the agent turn, so a cancel stops between two and undoes the ones that finished.
2. **A failed plugin edit never publishes a generation without the plugin** (`packages/plugin-host`, `packages/kernel`).
   The host committed the broken generation, then swapped back. The kernel now refuses it before the swap.
3. **A reload keeps the process of every sandboxed plugin it did not change** (`packages/plugin-host`). Each generation
   used to start all of them again.
4. **A client calls through a contract change the server proves safe** (`packages/transport`). Every fingerprint
   difference used to refuse the call. The client now fetches that one operation's schemas, once, and compares them. It
   also refuses a server that no longer promises a repeated write is safe, which no check covered before.
   This revises the `DECIDED` VT12 row in [plans/09](../plans/09-decisions.md).
5. **A paused coordinator does not blame its workers** (`plugins/fleet`). After a laptop slept, or one long job held the
   event loop past the 10 s lease, every busy worker was declared lost and its work ran again, with its heartbeats still
   unread in the socket. The time a check comes late is now forgiven, and only that time, so a dead worker still expires
   on a machine that keeps stalling. From Chord's decision "A pause of the process is no
   silence" (`packages/chord/docs/decisions.md`).
6. **Reading an npm plugin runs none of its scripts** (`plugins/plugin-manager`). `npm pack` ran a package's `prepack`
   before anyone had agreed to the plugin. Chord's installer passes `--ignore-scripts` too
   (`src/node/plugins/install.ts`).
7. **The agent of a plan step reads why the work before it failed** (`plugins/plans`). The reason stayed in the journal.

Numbers 5 to 7, and the approval and plan halves of number 1, came from a second pass over Chord's decision log and from
a review by three models. The same review found, over three rounds, that our first versions of 1, 4 and 5 were
incomplete: rollbacks and the next round still repeated work, a cut-off rollback could not be continued, a cancelled plan
could keep going or lose its rollback, a union member could take a value and drop a field, and a machine that kept
stalling never lost a dead worker. Each has a test now. The fixes for the third round were checked by those tests, not by
a fourth review.

## Measurements

Ryzen 7 5800X (16 threads), Node 24.22.3, Linux 6.18. The machine was shared, so load is given where it matters.

### Reload and memory

`packages/plugin-host/bench/bridge.ts`, three interleaved pairs of 15 reloads that change only _another_ plugin, one
sandboxed plugin loaded, load 56–63:

| Median reload | Pair 1   | Pair 2   | Pair 3   | Range        |
| ------------- | -------- | -------- | -------- | ------------ |
| Before        | 1,228 ms | 1,155 ms | 1,040 ms | 737–2,041 ms |
| After         | 5.7 ms   | 2.7 ms   | 3.2 ms   | 1.3–50 ms    |

A trusted plugin's old code stays in memory, but this is not a leak of ours. Node never unloads an ES module, and a bare
`import()` in a loop costs almost as much:

| Kept per reload          | 50 reloads | 100 reloads | 1,000 reloads |
| ------------------------ | ---------- | ----------- | ------------- |
| 256 KiB plugin, `import` | 520 KiB    | 519 KiB     | 519 KiB       |
| 256 KiB plugin, our host | 543 KiB    | 534 KiB     | 523 KiB       |
| 16-byte plugin, `import` | 8 KiB      | 7 KiB       | 7 KiB         |
| 16-byte plugin, our host | 31 KiB     | 22 KiB      | 11 KiB        |

A sandboxed plugin gives its code back when its process ends (33–72 KiB kept per reload), at about 1 ms more per call
under load. Emptying the host's own module cache would save next to nothing and make a revert re-import.

### Contract changes between real versions

Our main against older checkouts of this repository. "Callable" operations differ in fingerprint but are proven safe;
all of them were refused before.

| Older version                    | Shared operations | Changed | Callable, old client | Callable, new client on old server |
| -------------------------------- | ----------------- | ------- | -------------------- | ---------------------------------- |
| Same day                         | 1,246             | 130     | 87                   | 78                                 |
| `pr78`                           | 1,244             | 168     | 116                  | 111                                |
| `fix-61`                         | 1,172             | 311     | 208                  | 182                                |
| `mobile-nav`                     | 1,117             | 392     | 239                  | 233                                |
| Ten days older (`memory-import`) | 1,058             | 427     | 229                  | 240                                |

Every operation accepts itself, and the slowest comparison took about 12 ms. The browser SDK grew from 82,745 to 83,237
bytes gzipped (budget 84,400). The remaining refusals are mostly new enum values, new union members and new required
fields. These numbers compare schemas only. The promise to take a repeated write was added to the contract afterwards, and
these older versions do not announce it.

### Reactive state: ours, Chord Delta, a small native delta

Two processes over `ws` with the product's compression, the `delegation.subagentsWatch` schema, medians of three
interleaved runs, load 8–29. "Native" sends whole changed rows by key. Latency is from server change to decoded client
value. Bytes are per update and subscriber, compressed.

| Workload                               | Variant  | p50 / p95 / p99 (ms) | Client CPU (µs/update) | Bytes  | Server CPU (ms) |
| -------------------------------------- | -------- | -------------------- | ---------------------- | ------ | --------------- |
| 5 rows, every 5 ms                     | Ours     | 2.29 / 8.95 / 29.96  | 253                    | 130    | 343             |
|                                        | Chord    | 1.46 / 4.54 / 7.59   | 228                    | 56     | 304             |
|                                        | Native   | 1.17 / 3.39 / 5.38   | 164                    | 71     | 315             |
| 20 rows, every 5 ms                    | Ours     | 4.25 / 16.68 / 26.78 | 419                    | 6,481  | 828             |
|                                        | Chord    | 1.68 / 6.46 / 14.91  | 365                    | 56     | 390             |
|                                        | Native   | 1.39 / 4.57 / 8.16   | 170                    | 72     | 359             |
| 80 rows, every 5 ms                    | Ours     | 294 / 466 / 475      | 1,039                  | 24,334 | 2,337           |
|                                        | Chord    | 4.19 / 23.59 / 75.81 | 968                    | 58     | 739             |
|                                        | Native   | 3.27 / 16.27 / 20.28 | 209                    | 79     | 672             |
| 20 rows, 20 subscribers, every 10 ms   | Ours     | 9.2 / 82.6 / 89.5    | 199                    | 6,481  | 10,070          |
|                                        | Chord    | 6.28 / 35.6 / 53.62  | 204                    | 56     | 1,276           |
|                                        | Native   | 3.18 / 13.65 / 26.53 | 48                     | 73     | 1,200           |
| **20 rows at the product's real pace** | Ours     | 3.76 / 5.92 / –      | –                      | 6,662  | 96              |
|                                        | Chord    | 1.83 / 10.78 / –     | –                      | 45     | 38              |
|                                        | Native   | 1.45 / 4.31 / –      | –                      | 71     | 29              |
| **Streaming text, 200 messages**       | **Ours** | 1.44 / 11.51 / 27.58 | 23.5                   | 23     | 440             |
|                                        | Chord    | 0.98 / 20.37 / 32.12 | 40.2                   | 22     | 595             |
| Streaming text, 20 subscribers         | Ours     | 1.86 / 8.69 / 14.27  | 6.1                    | –      | 1,870           |
|                                        | Chord    | 1.72 / 10.63 / 21.16 | 10.7                   | –      | 2,036           |
| 20,000 chunks in one burst             | Ours     | 719 / 1,291 / 1,345  | 4.8                    | 20     | 1,339           |
|                                        | Chord    | 876 / 1,290 / 1,310  | 8.9                    | 19     | 1,907           |

- **After a disconnect** ours resumes from a cursor. Chord sends the whole value again: 36 KB for 20 rows, 309 KB for the
  200-message timeline.
- **Memory** in the burst: 56 MB of heap for ours, 75 MB for Chord.
- **Size**: Chord Delta is usable on its own, at 2,046 bytes gzipped for the client half and 13,302 for all of it.
- **Render counts were not measured.** Our web app is Effect UI, so Chord's React hooks have nothing to attach to.

### Journal writes

One SQLite file on ext4, 1.2 KB events, medians of three runs of a scratch script:

| `synchronous`      | One event per commit | Ten per commit |
| ------------------ | -------------------- | -------------- |
| `NORMAL` (default) | 14,632/s             | 45,602/s       |
| `FULL`             | 310/s                | 4,355/s        |

## Area by area

| Area                | Chord                                                                                            | Ours                                                                                                               | Better today                                     |
| ------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| State replication   | Operations on any JSON value (`src/delta`, `src/remote/replica.ts`)                              | Increments per operation, shared streams, credits, resume by cursor (`packages/transport`)                         | Ours for text; Chord for large changing tables   |
| Plugin reload       | Per plugin; staged before the commit (`src/host/staging.ts`)                                     | Whole generation, built before the swap; pins, probation, history (`packages/kernel`, `packages/plugin-host`)      | Equal, now that failed edits never publish       |
| Reload across hosts | Steps in an order the app gives (`rollout`), reload-cycle detection (`src/host/reload-cycle.ts`) | Web and MCP follow the server's generation; each process that loads plugins swaps its own; fleet workers load none | Different needs                                  |
| Contract evolution  | Hand-written version histories with mappings (`src/contracts`)                                   | Fingerprint, then a structural proof                                                                               | Chord for changes of meaning; ours needs no work |
| Background work     | Rerun or abandon a job; stops after five crashes in a row (`src/jobs`)                           | Journaled steps, fenced leases, approvals, timers, sagas, replay, handover (`plugins/runs`)                        | Ours                                             |
| Agent recovery      | Pi Durable: unsafe tools are not repeated                                                        | Same rule since this change; stops after three redrives without progress                                           | Equal                                            |
| Workers             | Local child processes, started on demand (`src/node/workers`)                                    | Remote machines, placement, leases, snapshots, compression, credits (`plugins/fleet`, `plugins/compute*`)          | Ours                                             |

Two hypotheses did not hold:

- **Reload cycles cannot arise here.** Chord needs the detection because a new activation can wait for old work. Our
  `swap` publishes the next generation without waiting for the old one's calls (`packages/kernel/src/kernel.ts`).
- **Our shard retries are not unbounded**, as the fleet README said. A lost worker takes no more shards of that run. But
  the shard then runs on the coordinator's own machine, which is recorded below as a limit.

## Rejected

| Candidate                                      | Why                                                                                                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chord Delta                                    | Text streaming already sends increments, at equal size and less CPU. The one large whole-value watch updates at most every 2 s, so the gain is about 3 KB/s.              |
| A native row delta                             | Beats Chord on client CPU, but nothing needs it yet. [Deferred](../plans/31-deferred.md#chord-comparison-2026-12-22) with a trigger.                                      |
| Chord's `watch`, `documents`, `store`, `react` | A second reactive and storage system beside operations, storage and Effect UI.                                                                                            |
| Chord's `sync`                                 | Marked experimental, and tied to Chord's store.                                                                                                                           |
| Chord's `output`                               | Our streams are bounded by credits and tool output by its own caps; nothing measured asks for a third limiter.                                                            |
| Chord's file watcher (`files`)                 | The host already compares content hashes, so a touched file changes nothing.                                                                                              |
| Version histories for contracts                | They would have to be written by hand for about 1,300 operations.                                                                                                         |
| Staged rollout                                 | Each of our processes builds and swaps its own generation, and fleet workers load no plugins, so there is no order to choose.                                             |
| Chord's workers                                | Local only, and a child inherits the server's whole environment, secrets included, unless the app trims it.                                                               |
| Pi's grouped commits                           | They save disk syncs, which our default does not do per commit.                                                                                                           |
| `LIMIT +?` instead of `LIMIT ?`                | Chord avoids a recompile per run with it. On Node 24.22 (SQLite 3.54) 20,000 runs of each took the same time.                                                             |
| Git never asks for a password                  | Tried, then removed: the setting overrides a person's own `core.sshCommand`, stops them typing a passphrase in a terminal, and the wait is already capped at two minutes. |
| A size limit on unpacked npm plugins           | Chord has one. A git source has none either, and the person chose a plugin whose code will run.                                                                           |
| Pi Durable as a dependency                     | Its README says "Experimental. The API changes without notice between releases." The runs engine already does more.                                                       |

On reuse in general: Chord is MIT, has no side effects on import and needs Node 22.19 or later. It still changes its
API: 1.11.0 lists breaking changes, a new store schema among them.

## Limits and failure scenarios

- **A crash now costs a model step** when it cuts off a harmless command: `shell.run` cannot say it only read. A program,
  a delegated agent or a swarm step cut off mid-call is reported, not resumed.
- **A plan action whose result a crash hid needs a person** when the step's condition does not hold. Continuing the step
  runs the action again, and so does continuing a rollback that stopped: there is no way yet to skip one undo.
- **A step's first action cut off by a crash is not undone** if the plan is cancelled before the server resumed it: the
  rollback is registered when that action ends. The step then reads `failed`.
- **A plan parked halfway through a round by an older build** runs that round's actions again once after the update,
  because the old journal did not record them one by one.
- **Agents run through an official CLI** (Claude, Codex) keep that CLI's own behaviour; this change does not reach them.
- **The contract proof reads shapes, not meaning.** A field that keeps its type and changes its unit passes. A check with
  no JSON Schema form is invisible to it, and so is a change of the field that carries the idempotency key. Anything it cannot read is refused. Each changed operation costs one extra
  round trip. Fleet frames and federation have their own versioning.
- **An edit that fails to fix an already failing plugin now applies**, with the error in the diagnostics. It used to be
  refused, which also blocked every unrelated change.
- **A sandboxed plugin keeps its in-memory state across other plugins' reloads.** If one of its dependencies is
  reinstalled in place at the same version, it needs a disable and enable to see it.
- **A long sleep can still lose a worker**: if its connection does not come back within one lease of the wake, it is
  declared lost as before.
- **A test shard that kills its worker** is tried on each worker of the run and then on the coordinator's machine.
- **After a power cut** the last commits of the journal can be missing with `synchronous = NORMAL`. A process crash loses
  nothing.
- **The benchmarks ran on a busy machine.** Read the ratios, not the milliseconds. The replication and journal scripts
  were scratch code and are not kept.
