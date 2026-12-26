# @notrecode/fleet

Remote work for this installation: workers dial out, enroll with a short-lived token, advertise what they can do, receive
a content-addressed snapshot of the workspace and run test files or shell commands under a lease. Placement is a kernel
operation (`tests.plan`, `fleet.run`'s placement decision) that estimates cost and explains itself, so a run is split
across machines **only when the estimate says it is faster**, and a lost worker's work is rescheduled.

Replaces the retired [`poc/distributed`](../../poc/README.md#proofs-of-concept) spike (it proved remote execution, the cost-model planner with a remote
floor, delta workspace sync, and rescheduling after `kill -9`).

## Operations

| Id                  | Kind         | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fleet.workers`     | query        | Connected workers with the capabilities they advertise (`cpus`, `slots`, `tools`, `platform`) and how many blobs each has cached. Empty until a worker joins.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `fleet.enroll`      | mutation     | Issues a short-lived enrollment token (default 10 min, reusable until it expires; its hash is kept with the rejoin tokens, so a restart between issuing and pasting it does not void it) plus the coordinator URL workers dial. The connection is outbound, so no port forwarding, VPN or SSH is needed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `fleet.hosts`       | query        | Every host this coordinator knows, connected first then by last seen: status (`online`, `busy`, `paused`, `draining`, `offline`), cpus, slots, free disk and memory, the threads whose admitted work it holds, its weight, pause and note, and for one that is not connected why, the next step and its command (`absence`). `usedOverSsh` is the last test run or landing gate it got over ssh, which needs no worker. A host away for `fleet.awayNoticeMs` (default 5 minutes, `0` for none) sends one `fleet.hostAway` notice, closed when it returns. Kept in `<dataDir>/fleet/hosts.json`. The Fleet panel and the status-bar count read it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `fleet.watch`       | subscription | Every host's id, name, connection, status, pause, allowed hours, note, since when it is offline and whether it is for threads: now, then again each time one of them moved. The status bar draws these and reads nothing; `fleet.hosts` has the rest and asks the landing queue for the gates. Served to pages only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `fleet.hostSet`     | mutation     | One host's policy: `name` (what people read; the id it joins as stays), `weight` 1, 2 or 4 (auto placement ranks by load per weight), `pauseMinutes` (0 holds until `resume`; at most 7 days; held work finishes, a named placement is refused with the resume command), `hours` (days, `from`, `to`, `timeZone`; null lifts them), `takesThreads` (false marks it “Not for threads”: nobody starts a thread there from “Runs on”, its other work goes on) and `note`. Outside its hours a host takes no work, inside them only work whose timeout ends before they do, and a shard still running at the end stops there and runs again elsewhere. A placed workspace or process has no end, so a host with hours takes none. Naming a host that never joined adds it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `fleet.hostConnect` | mutation     | Makes a connected machine ready for threads: starts NOTREcode there when it does not run, pairs it and answers the paired server's name. Only the person whose machines these are can call it; see [Starting NOTREcode on a machine](#starting-notrecode-on-a-machine).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `fleet.hostForget`  | mutation     | Forgets a host that is not connected: its roster record and every join token bound to its id, so it comes back only with a fresh enrollment. Without `confirm: true` it answers a preview of what goes; a connected host is refused with the drain command.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `tests.plan`        | query        | Estimates local versus worker-sharded execution of a test list and explains the winner. Checks a **remote floor** first so a tiny job stays local **without hashing the workspace**; otherwise hashes it and estimates transfer bytes per worker. Returns `{ chosen, reason, summary, local, remote?, remoteFloorMs?, snapshotId?, costModel }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `tests.run`         | mutation     | Runs each test file as its own process, here or sharded across workers — whichever `tests.plan` estimates is faster. A lost worker's lease expires, its shard returns to the pull queue, and leftover shards run here — or wait for a replacement worker in the opt-in read-only lane. Reuses the snapshot `tests.plan` hashed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `fleet.awaitWorker` | query        | Waits until a worker id has joined (or fails with `FleetFailure` after `timeoutMs`). Internal seam for [compute](../compute/README.md); not served to clients.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `fleet.drain`       | mutation     | Stops placing work on a worker, waits up to `timeoutMs` for what it holds (a live `fleet.exec` stream counts), then disconnects it; answers how many requests and streams were still in flight. Internal seam for `compute.release`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `fleet.acquire`     | mutation     | The on-demand seam: `fleet.run { labels }` asks it for a worker when none matches. Fleet's own impl answers `null`; the compute plugin replaces it when `compute.onDemand.enabled`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `fleet.run`         | mutation     | Runs one shell command (the remote counterpart of tools-core's `shell.run`, named in the fleet namespace so fleet owns its contract) on a chosen worker (`workerId`), on an auto-picked worker (fewest outstanding requests, then most slots, then lowest id), or here (`placement: "local"`). `auto` falls back here when no worker advertises the required tool. A **named** `workspace` is snapshotted and synced; with none the command runs in an empty run directory on the worker and ships nothing (the coordinator's cwd may be its own installation home). `labels` is a requirement: only a worker advertising every label is picked, it never falls back here, and with no match it asks `fleet.acquire` (placement reason `provisioned-worker` when one was provisioned). Reports `status`, `exitCode`, stdout/stderr tails and the worker it ran on.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `fleet.exec`        | subscription | Streams **one program** (no shell, `binary` + `args`) on a named worker inside the synced snapshot (empty when no `workspace` is named, like `fleet.run`), with `env` (a `null` removes an inherited name) and `stdin`: `Stdout`/`Stderr` chunks as they are produced, then one `Exited` carrying `exitCode`, `signal`, `timedOut` and `ranOn`. Interrupting the stream sends a `Cancel` and the worker kills the program's process group. An opt-in `setup` (`[binary, ...args]`) runs once in the same snapshot first, under the same timeout and environment (a snapshot carries no `node_modules`: `['pnpm', 'install', '--frozen-lockfile', '--prefer-offline']`); its stdout and stderr arrive as `Stderr`, and a non-zero exit fails the stream with `setup … exited <code>` before the program starts. An optional `collect` (up to 4 relative paths) is read from the run directory once the program ended on its own: it arrives as one `Collected { files }` before `Applied`, each path with its content or `null` when it is missing or over 1 MiB, and never as part of the patch. An optional `secrets` (`[{ secret, env? }]`, scope `fleet` unless `scope` names one) resolves each granted secret as the machine `fleet:<workerId>`, sealed to the key the worker's session joined with: the worker opens it into the program's env (never `setup`'s), its output shows `[redacted:ENV]`, and a revoked grant stops the run. A worker that joined with a token not bound to its id fails the run with `WorkerNotBound`. Internal seam for `agent-runtimes` (a turn on the worker that holds the account): **not** in `fleetOperationIds`, so clients cannot run arbitrary programs. |

`tests.plan`, `tests.run` and `fleet.run` resolve their workspace from tools-core's **`workspace.root`** operation when
`workspace` is not passed, so a per-thread JJ workspace (or any workspace plugin) is what gets snapshotted and run in.
`fleet.run` and `fleet.exec` are the exception: a command with no `workspace` sends **no snapshot** and runs in an empty
run directory on the worker, because the coordinator's cwd can be the installation home itself (the 2026-11-26 Linux
trial shipped `data/notrecode.sqlite` that way). Pass `workspace` to send a project explicitly.
Path-taking mutations say they run only when the user asked, as the kernel contract requires.

## Exports (`src/index.ts`)

| Export                                             | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fleetPlugin(options)`                             | The plugin (`fleet@1.0.0`): the operations above. Setup needs `FileSystem`, `Path`, `Digest`, `ChildProcessSpawner` and the coordinator. Options: `coordinator` (required), `costModel`, `requiredTool` (`node`), `tokenTtlMs` (10 min), `commandTimeoutMs` (2 min), `snapshotFiles`, and the transfer caps `maxSnapshotMb` / `maxFileMb` (unset: no cap).                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `hostedFleetPlugin(options)`                       | The same plugin owning its coordinator: the built-in a runtime server profile hosts when `fleet.enabled` is set. It builds `Digest`/`SecureRandom` in its generation scope. Options: `listen`, `leaseTtlMs` (10 s), `heartbeatMs` (1 s), `maxPayloadBytes`, plus the ones above except `coordinator`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `fleetOperations` / `fleetOperationIds`            | The operation list and its ids, for entries that expose them on the transport (the runtime adds them to `server.expose`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `makeCoordinator(options)`                         | The WebSocket server in a scope: enrollment tokens, sessions, heartbeats/leases, snapshot sync, shard and command dispatch, and an event `PubSub`. Options: `leaseTtlMs`, `heartbeatMs`, `port` (0), `host`, `maxPayloadBytes`, `listen` (server factory).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `runWorker(options)`                               | A worker daemon in a scope: dials out, enrolls, keeps a blob cache in `homeDirectory`, materializes snapshots with hard links, runs shards and commands, and deletes a run's directory when it ends: a command's or stream's immediately (a `Cancel` included), a `tests.run`'s when the coordinator's `Release` arrives, once its last shard ends. `keepRunDirectories` (default false; `notre worker join --keep-run-directories`) keeps them for debugging. `onJoined`/`onMessage` observe readiness and frames. `cache: { maxBytes, maxRuns }` (defaults 2 GiB, 20; `notre worker join --cache-max-bytes/--cache-max-runs`) bounds the cache at start: the oldest snapshot directories and least recently written blobs go before the worker advertises its cache (`test/worker-cache.test.ts`). |
| `joinWorker(input, options?)` / `workerMain(argv)` | The `notre worker join` seam and the standalone CLI entry: it records the daemon's pid in `<home>/worker.pid` for as long as it serves, which is what `notre worker cache clear` reads. `homeFor(workerId)` is the default home, `workerPidFile(path, home)` the file. `workerPlatformLayer` is the Node layer set the standalone entry provides once.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `PlacementPlanner`                                 | The pure cost model: `estimateLocalMs`, `estimateRemoteFloorMs`, `estimateRemote`, `packFiles` (LPT), `eligibleWorkers`, `earlyDecision`, `compare`. Unit tests use it with no cluster.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |     | `takeSnapshot(root, options?)` | A sha256 manifest of the working copy on disk (uncommitted and untracked files included). Skips `node_modules`, VCS internals, SQLite databases, `.env*` and key/credential files, and refuses a root that is, contains or sits inside the NOTREcode home. Reads blobs back only if they still hash. `options.maxBytes` and `options.maxFileBytes` refuse an oversized snapshot before it can be uploaded. |
| `runProcess` / `runTestFile`                       | The process runner both placements share (timeout kills the process group; stdout/stderr tails are kept).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Schemas and errors                                 | `Placement`, `CostModel`, `TestFile`, `TestResult`, `CommandResult`, `CommandPlacement`, `TestsInput`, `FleetRunInput`, `FleetExecInput`, `FleetExecEvent`, `PlacementFailed`, `NoSuchWorker`, `FleetFailure` (`FleetError` is their union).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

## Usage

```ts
import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { makeKernel } from '@notrecode/kernel/kernel'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { fleetEnroll, fleetPlugin, makeCoordinator, runWorker } from '@notrecode/fleet'
import { Effect, Layer } from 'effect'

const program = Effect.gen(function* () {
  // One coordinator per runtime; its scope owns the server and the sessions.
  const coordinator = yield* makeCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 1_000 })
  const kernel = yield* makeKernel([toolsCorePlugin(), fleetPlugin({ coordinator })])
  const { url, token } = yield* kernel.invoke(fleetEnroll, {})
  console.log(`on the other machine: notre worker join ${url} --token ${token}`)

  // Same process, for a test or a single-machine setup:
  yield* Effect.forkScoped(Effect.scoped(runWorker({ url, token, workerId: 'worker-1', homeDirectory: '/tmp/notre-worker-1' })))
  yield* coordinator.awaitWorkers(1)
  return kernel
})

program.pipe(
  Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, NodeCrypto.layerSecureRandom, NodeSocket.layerWebSocketConstructor)),
  Effect.scoped,
)
```

Run it with the CLI: `notre op run fleet.enroll '{}'` prints the URL and token, then `notre worker join <url> --token <token>`
(or `node plugins/fleet/src/worker-main.ts --url ws://… --id worker-1`, with `NOTRECODE_ENROLLMENT_TOKEN` instead of
`--token`). `workerMain` is the parser behind that command: a CLI that embeds fleet calls `joinWorker(input)` and provides
its own platform layers.

### From a real installation

`notre serve` hosts the coordinator when the installation file enables the `fleet` built-in:

```json
{
  "plugins": {
    "builtin": {
      "fleet": { "enabled": true, "config": { "listen": { "host": "127.0.0.1", "port": 0 }, "leaseTtlMs": 10000, "heartbeatMs": 1000 } }
    }
  }
}
```

It is a runtime built-in (`hostedFleetPlugin`), appears in `runtime.info.plugins.builtin`, and its operations join
`server.expose` so `notre` can reach them through the transport. Then:

1. `notre fleet enroll` prints `notre worker join ws://… --token …` (short-lived, reusable until it expires);
   `notre fleet enroll --worker-id worker-b` binds that token to the id, which spends it on its first join, and prints the
   join line with `--id worker-b` on it.
2. On the other machine: `notre worker join <url> --token <token> --id worker-b --slots 2`; it opens no port and needs no
   kernel or database. Its cache, its materialized snapshots and its pid file live in one directory,
   `<notrecode home>/workers/<id>` (`NOTRECODE_HOME`, else `$HOME/.notrecode`; `$TMPDIR/notrecode-worker-<id>` only when neither is
   set), which `--home` overrides. Status lines (`joined`, `lease …`, `command …`) go to stderr.
3. `notre fleet workers` lists who is connected; `notre tests run <files…> [--remote] [--workspace <dir>]` plans and runs them
   (`--remote` forces workers instead of letting the planner choose), printing the placement and results as JSON.

For workers on another machine, `fleet.listen.host` must be an address they can reach (the coordinator URL in
`fleet.enroll` uses it); `fleet.leaseTtlMs`/`fleet.heartbeatMs` decide how fast a killed worker's shard is rescheduled.

A reload that keeps the same `hostedFleetPlugin` value keeps its listener, its port and its joined workers
(`test/hosted-reload.test.ts`), and so does a reload that swaps in a value asking for the listener that is already running: the
coordinator belongs to the kernel and its listener shape, not to the plugin value, and only the last generation holding it
closes it (`test/hosted-shared-coordinator.test.ts`).

## Design decisions (carried from the retired spike)

1. **Outbound workers, short-lived tokens.** A worker opens the WebSocket and sends `Hello` with an enrollment token; the
   coordinator denies unknown or expired tokens and duplicate live worker ids — a worker id is held by one session at a
   time, and a session silent for more than two heartbeats (or whose socket closed) yields it to the next connection of the
   same id, which is how a restarted worker rejoins as itself instead of being denied as already connected. No inbound port
   is opened on the worker.
2. **Explainable placement with a remote floor.** Local cost is LPT bin packing over historical durations plus spawn cost.
   The remote floor (sync round trip + worker startup + shard runtime, no transfer, no hash) is checked before the
   workspace is hashed: a tiny job never pays for hashing. Only after that does the planner estimate per-shard transfer
   bytes, snapshot hash time, and per-worker shard totals. Every decision carries `reason`, `summary`, the numbers and the
   cost model that produced it.
3. **Content-addressed snapshots from disk.** The manifest is taken from the working copy, so uncommitted and untracked
   files are included; a blob is re-hashed when read back and refused if the file changed after the snapshot. Workers keep
   a blob cache and receive only the blobs they lack (the delta-sync test measured 5 blobs on the first run, 2 on the second).
   A snapshot never carries the installation: SQLite databases (`.sqlite`, `.sqlite3`, `.db` and their `-wal`/`-shm`/`-journal`
   companions), `.env*`, private keys and credential files (`.pem`, `.key`, `.netrc`, `.ssh/`, …) and VCS internals are
   skipped, and a root that is, contains or sits inside `NOTRECODE_HOME` is **refused** with a hint instead of being filtered.
   A snapshot over a transfer cap is refused the same way, before the coordinator asks a worker for anything: the transfer
   caps `maxSnapshotMb` (the whole snapshot) and `maxFileMb` (one file) are unset by default, so a workspace that shipped
   before still ships, and a refusal names its largest files and the cap to raise (`test/limits.test.ts`).
4. **Hard-link materialization, deleted when the run ends.** A worker builds `runs/<snapshotId>` from its blob cache with
   hard links, so a run does not copy the workspace, and removes it once the run ends: a command or stream when it ends
   (`Cancel` included), a `tests.run` when the coordinator sends `Release` at the end of the run (success, failure or
   cancel) and the last in-flight shard has finished. A streamed run — an agent turn edits its snapshot for as long as it
   runs — gets a directory of its own, `runs/<snapshotId>.<requestId>`, and releases the shared one at once: a second run
   of the same content (`fleet.run`, another turn) would otherwise materialize the same manifest over the files the turn
   is editing and revert them. A copy of the coordinator's files must not outlive the run that
   needed it; a later run syncs the same snapshot again and re-materializes it from the still-cached blobs. A worker
   started with `--keep-run-directories` keeps every run for debugging.
   **A `fleet.run` keeps its folder** (`fleet.keepFolders`, on): the worker holds up to three workspaces under `kept/`,
   and the next command of the same workspace gets only the files that changed, in one round trip. The first one sends three
   batches of missing files at a time and fills an empty folder without looking for old files. Files there are copies,
   so an edit never reaches the blob cache. After each answer the folder is set back to its snapshot: edits are undone and
   created files, `.env` included, are removed; only `node_modules` stays, so an install is paid once per lockfile: when a
   lockfile changes, in the workspace or by a command, every `node_modules` below it goes. A folder whose command or update
   was cut short is reset before it is used again. A second command of that workspace at the same time, and
   `fresh: true`, run in a copy of their own as above. The least recently used folder goes when a fourth would stay, any
   folder after 12 idle hours, and all of them when the worker starts and stops. With less than 10 GB free on the
   worker's disk no new folder is made, and the command runs in a copy of its own (`test/kept-folder.test.ts`). For this
   repository one folder holds 430 MB of files, plus 2.3 GB of `node_modules` of which pnpm hard-links all but 15 MB
   (cachyos) or 135 MB (m1) from the store the machine already has; an installer that copies pays the 2.3 GB per folder.
5. **Leases decide, not sockets.** A lease is renewed by any message. Socket close is deliberately not trusted (a frozen
   or partitioned worker keeps its socket); a silent worker's lease expires and its pending requests fail. Fencing is
   implicit: an expired request id is gone, so a late reply is rejected as stale rather than completing new work. Only
   silence the coordinator was awake to hear counts: after a laptop's sleep or a held event loop, workers that still
   answer keep their work. One that stopped answering is found within a lease of the wake.
6. **Explicit placement is never quietly downgraded.** `placement: "local"` runs here; `placement: "remote"` with no
   eligible worker fails with a `PlacementFailed` hint instead of running here; `auto` (the default) picks a worker when
   one is eligible and runs here otherwise, and says so in the placement `reason`.
7. **Pull queue, advisory shards.** The plan names a worker per shard, but at run time synced workers pull from one queue
   and run one shard at a time (using their slots inside the shard). A lost worker's shard goes back in the queue; if
   every worker is lost the leftovers run here, unless the run opts into the recovery lane below.
8. **Placement goes through operations.** `tests.run` invokes `tests.plan` through the kernel, so the cost model is
   replaceable by a contribution and placement is observable/guardable without touching the runner.
9. **No timing assertions in tests.** The tests assert decisions and results; wall-clock claims live in `verification/bench/wall-clock.ts`.
10. **Streamed programs are opt-in per worker.** `RunStream`/`Output`/`StreamDone`/`Cancel` are new frames, so a worker running an older notrecode would silently drop them and hang. Workers advertise `streams: true` in their `Hello`; the coordinator refuses a worker without it with `WorkerUnavailable` and the recovery path (`notre upgrade` on that machine, then `notre worker join` again). A streamed request is its own request id (never in the pending map), so it is counted as work in flight (a streamed command keeps its worker from being reported idle, and `fleet.drain` waits for it, which is what keeps a maintenance restart out of a running program): `Output` frames queue until `StreamDone`/`Failed` ends the stream, an interrupted consumer sends `Cancel` (the worker interrupts the request fiber, whose scope kills the process group), and a lost worker fails the stream instead of hanging it. `Output` is flow-controlled as `packages/transport` streams are: `RunStream` carries `credit` (`streamWindow`, default 64 frames), the coordinator returns `Credit { requestId, n }` as its consumer takes frames, and a worker at zero credit stops reading the program's pipes, so a chatty program blocks on its own write instead of growing the coordinator's memory. The coordinator queue holds the credit plus the four one-off frames (`Collected`, `Changed`, a cleanup note, the terminal frame); a worker that sends past it has its stream failed and cancelled. The coordinator's `liveWorkers` reports what it holds unconsumed per worker as `buffered`. Heartbeats, `Cancel` and the lease are unaffected by a paused stream (`test/stream-flow-control*.test.ts`). Port tunnels (`fleet.tunnel`) use the same credit in both directions: `TunnelOpen` carries `credit` (`tunnelWindow`, default 64 frames), each side sends at most that many `TunnelData` frames the other has not read and returns `Credit { requestId: tunnelId, n }` as it reads them, so a fast dev server or a slow portal client waits on its own socket instead of either side buffering; a side that sends past the window has its tunnel closed with the reason, closing a tunnel drops what it held and releases a write paused on credit, and tunnel frames count in `buffered` (`test/tunnel-flow-control.test.ts`). A worker sends `Credit` only for a `TunnelOpen` that carried `credit`, so this stays wire version 2. `Release` is the one frame a worker may miss: an older worker cannot decode it and falls back to the cache bounding its run directories.

## Starting NOTREcode on a machine

`fleet.hostConnect` is what a click on a machine under "Runs on" calls. Only the person whose machines these are can call it: an agent, a guest or anyone else who signed in is refused.

1. The coordinator checks the machine's settings (`takesThreads`, pause) and asks its worker to start. The allowed hours
   do not hold this person back: they keep agents off the machine, and an agent's new thread there is refused outside them.
2. The worker checks the same request again, then finds the server that runs there, or starts `notre serve` on a loopback
   port and makes a login code that works once and lives 60 seconds.
3. The coordinator pairs through a forward over the worker's own connection. The code is in no log, trace or error.
4. The worker keeps the server only once the pairing is kept. A cancel, a closed page or a failure stops the server this
   click started and removes the pairing. A server that already ran is never stopped.

When the machine's allowed hours end, the worker stops a server that a click started. One started outside the hours runs
until they end next, and the person can start it again at once. A worker that was killed cannot
do that on time: it does so when it starts again.

## Draining a worker

`fleet.drain` is how a machine leaves the fleet on purpose, and the two ways that ends tell a worker different things:

1. **A completed drain is terminal.** The coordinator waits until the worker holds nothing (or `timeoutMs` passes with
   nothing left), revokes the exact rejoin token that session's `Welcome` handed out, and closes the connection on
   `workerDrainedCloseCode` (`4001`, in the WebSocket private-use range) instead of the `1001` an ordinary loss uses.
   `notre worker join` ends its process there and prints the one next step: a fresh enrollment token
   (`notre fleet enroll --worker-id <id>`), then `notre worker join`. It no longer rejoins a coordinator that just removed
   it, which is what a machine drained for maintenance must not do. Revocation is what makes that hold for a worker too
   old to read the code: it sees a plain close, tries its token, and is refused with the same re-enroll hint.
2. **A drain that gave up is not a completed drain.** With work still in flight when `timeoutMs` passed, the drain killed
   that work: the session was lost mid-run, so it closes the ordinary way (`1001`), the token stays valid, and the daemon
   rejoins with backoff exactly as it does after any lost socket. Drain it again once it is idle.

Nothing else changes: a lost socket, a restarted coordinator and an expired lease are still ordinary losses, and
`markLost` still closes them with `1001`. `test/drain-reconnect.test.ts` covers both sides against a real coordinator and
a real daemon; `test/worker-reconnect.test.ts` covers the ordinary loss with a loopback server that closes on `1001`.

## Pictures a run left behind

When a worker removes a run directory nobody ended (after a crash, past `cacheMaxRuns`, or from the leftovers list), the
pictures and recordings that run made move to `<worker home>/kept-pictures/runs/<snapshot>/` first, and nothing but a person
deletes them there. A picture the coordinator sent is a copy and goes with the directory.

## Clearing a worker's cache

A worker that has served work keeps the blobs it downloaded and the snapshots it materialized, in
`<notrecode home>/workers/<id>`: under the installation home, where an operator sees what this machine costs, and never in
`$TMPDIR` unless the machine has neither `NOTRECODE_HOME` nor `HOME`. That cache is bounded while the worker runs
(`cacheMaxBytes`, `cacheMaxRuns`), but bounding is not emptying, and nothing used to remove a home whose worker was gone
(the 2026-11-30 dogfood found 126 MB in `/tmp/notrecode-worker-emi` after a drain). `notre worker cache clear` is that step:

```sh
notre worker cache clear --id emi --confirm    # the home `<NOTRECODE_HOME>/workers/emi`
notre worker cache clear --home /data/emi --confirm
```

It removes `blobs/` and `runs/`, leaves the home itself for the next join, and prints one line: `cleared 126.3 MB from
<home>`. Two refusals come first, and each says the next step:

1. **No `--confirm`**: deleting a cache cannot be undone, so the flag is required and the refusal names what it removes.
2. **A worker is running**: a joined daemon records its pid in `<home>/worker.pid` at start and removes it when it ends,
   so the command probes that pid with `kill -0` (through `effect/process`, no signal sent) and refuses with `worker <id>
   is running (pid N)` and the `notre fleet drain <id>` step. A shard reading a blob it is about to need is the reason.

The command boots no profile (`boot: 'none'`): it reads a directory on this machine, and the worker it belonged to may not
exist any more. It is `localOnly` for the same reason: no other installation can see this home.

## Tests

- `test/planner.test.ts` — the cost model as pure functions: LPT packing, remote floor, slow links, eligibility, and the
  early/compared decision vocabulary. No cluster.
- `test/hosted-reload.test.ts` — the hosted plugin across kernel generations: a reload of the same plugin value keeps the
  coordinator's url, its `fleet.workers` row and its running command with no second join, and a reload that drops the
  plugin closes the listener (a fresh WebSocket connect is refused).
- `test/fleet.test.ts` — in-process workers over real loopback WebSockets and real `node` test processes: enrollment and a
  forged token, capabilities, tiny job stays local without hashing, forced remote gives the same results, a big job
  shards across 3 workers, a slow link keeps it local after hashing, `workspace.root` resolution, delta sync,
  `fleet.run` (chosen worker, auto-pick, subdirectory, local fallback, unknown worker, cwd escape, timeout), a run with
  no workspace shipping nothing from a cwd that holds a database and `.env`, an explicit workspace dropping secrets
  before the sync, the run directory gone after a successful and a failed run (or kept with `keepRunDirectories`), a
  `tests.run`'s snapshot deleted on every synced worker (also when the run is interrupted, after its last shard ends, or
  kept with `keepRunDirectories`), the hosted plugin owning its coordinator with `onJoined`/`onMessage` callbacks, and
  labels: placement on a matching worker, no fallback here, a worker-bound token works once, a drained worker leaves.
- `test/exec-secrets.test.ts` — `fleet.exec` with a granted secret on a real worker and the real secret-sharing plugin: the
  value never reaches a frame, an output event or the worker's disk; a revoke cancels the program; an unbound join gets
  `WorkerNotBound` and no envelope.
- `test/exec.test.ts` — `fleet.exec` against a real worker: one `node -e` program's stdout/stderr chunks in order, stdin
  echoed, an env name set and another removed with `null`, one `Exited` last; a run with no workspace streaming in an
  empty run directory that is gone before `Exited`; then a hanging program whose stream is interrupted: the worker
  handles `Cancel`, the child pid is gone (a process-group kill, probed with signal 0) and its run directory is deleted; a
  program past its `timeoutMs` ends `Exited { timedOut: true }` with its group gone; a `setup` program creating
  `node_modules/.ready` that the program then reads, with nothing of it sent back here, and a `setup` exiting 3 failing
  the stream (`setup … exited 3`) before any output of the program; a `collect` list read from the run directory after the
  program ends: one `Collected` before `Applied`, a missing path as `null`, and the collected directory absent from the
  patch; and a hand-written WebSocket client sending a pre-streaming `Hello` is refused before any sync, with the upgrade
  hint.
- `test/drain-streams.test.ts` — a worker streaming a long-running `fleet.exec` program: `fleet.drain` answers 1 (the
  live stream is outstanding) instead of 0, and with a program that exits by itself the drain holds until the stream ends,
  answers 0 and lets the `Exited` frame through, so nothing is disconnected under a running program.
- `test/drain-reconnect.test.ts` — a drain against a real daemon: a completed one makes `notre worker join` settle instead of
  rejoining, leaves the coordinator with no live worker, prints the re-enroll step and makes the token its session held
  refused (even to a second daemon presenting it); a drain that gave up on a live stream is a lost session instead, so the
  daemon rejoins with its token still valid.
- `test/worker-reconnect.test.ts` — a loopback coordinator fixture that closes the first connection on the ordinary `1001`
  code: the daemon rejoins and presents the token its lost session was handed, and a rejoin the coordinator never issued
  stops with the `notre fleet enroll --worker-id <id>` step.
- `test/rejoin-persisted.test.ts` — a coordinator closed and replaced on its port with the same rejoin file (what `notre serve`
  restarting looks like to a worker): the daemon rejoins it and prints `lost the coordinator` then `rejoined`, the file
  never holds a token in clear, the spent one leaves it, and only its owner can read it (mode 0600).
- `test/worker-cache-clear.test.ts` — the worker home default (`NOTRECODE_HOME`, then `$HOME/.notrecode`, then `$TMPDIR`), the
  pid a joined daemon records in the home it serves and removes when it ends, `notre worker cache clear` refusing that live
  home, its `--confirm` refusal touching nothing, and a confirmed run removing `blobs/` and `runs/` and reporting the bytes.
- `test/snapshot.test.ts` — snapshots skip `node_modules`, VCS internals, SQLite databases, `.env*` and key/credential
  files, refuse a root that is, contains or sits inside the NOTREcode home, and refuse a blob read when the file changed
  after the snapshot.
- `test/limits.test.ts` — the transfer caps: a 3 MB workspace over `maxSnapshotMb: 1` is refused naming its files largest
  first and the setting to raise, one 2 MB file over `maxFileMb: 1` is refused naming that file, `fleet.run` refuses both
  before the worker caches a single blob, and with no cap set a big workspace and a big file travel exactly as before.
- `test/worker-loss.system.test.ts` — the one cross-process claim: a `worker-main.ts` OS process is `SIGKILL`ed mid-shard;
  its lease (400 ms) expires, the shard is rescheduled to the live worker, and every result is still correct.
- `test/durable-worker-replacement.system.test.ts` — the opt-in recovery lane: a durable run over two shards whose only
  worker process is `SIGKILL`ed after its first shard committed; a worker that joins only afterwards resumes the lost
  shard at attempt 2 (one run, the first receipt unchanged, its run directory released). A second case has no eligible
  worker inside the 300 ms budget it was given: the run fails with the placement failure and the pending shard commits
  nowhere, because a local run would commit it through the same step. A third cancels the wait, which leaves the shard
  uncommitted and lets the next resume run it exactly once.
- `test/stale-reply.system.test.ts` — the partitioned counterpart of that claim: a worker process is `SIGSTOP`ed mid-shard,
  another worker finishes the shard after the lease expires, and on `SIGCONT` the frozen worker's late reply is rejected
  (`StaleReplyRejected`) and the shard has exactly one result, committed by the live worker.

Leases are long (10 s) in the fast tests so a loaded machine cannot expire a live worker; only the worker-loss and
stale-reply tests run a short lease and a worker OS process of their own (15 s for the stale-reply test: the worker boots,
the 400 ms lease expires, the 800 ms fixture runs twice and the resumed worker ends). Run `pnpm exec vitest run plugins/fleet`, or `node plugins/fleet/bench/wall-clock.ts`
for the timings.

## Platform

No `node:*` imports and no direct `ws` dependency: the library asks for Effect platform services, entry points provide
them once.

| Need                                     | Effect service                                               | Provided by                                                                                                     |
| ---------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Coordinator WebSocket server             | per-connection `Socket` from a server factory                | `makeCoordinator`'s default `listen` uses `NodeSocketServer.makeWebSocket`; a non-Node platform passes `listen` |
| Worker WebSocket client                  | `Socket.makeWebSocket` over `Socket.WebSocketConstructor`    | `NodeSocket.layerWebSocketConstructor` (Node's global `WebSocket`)                                              |
| Worker processes and test-file processes | `ChildProcess` / `ChildProcessSpawner` from `effect/process` | `NodeServices.layer`                                                                                            |
| Snapshot walk, blob cache, hard links    | `FileSystem`, `Path`                                         | `NodeServices.layer`                                                                                            |
| sha256 (snapshot, blob check)            | `Digest` from `effect/crypto`                                | `NodeCrypto.layerDigest`                                                                                        |
| Enrollment tokens, request ids           | `SecureRandom`                                               | `NodeCrypto.layerSecureRandom`                                                                                  |

Gaps, as in the spike: Effect exposes no CPU count (the worker reports `navigator.hardwareConcurrency`) and no OS temporary
directory (`homeFor`: `<notrecode home>/workers/<id>` from `NOTRECODE_HOME`, else `$HOME/.notrecode`; `$TMPDIR` falling back to
`/tmp` only when neither is set). The worker reports `process.platform` for its advertised platform.

## Measured

From `node plugins/fleet/bench/wall-clock.ts` on an Apple M4 (10 cores, Node v24.11.1), under load from parallel jobs;
two runs:

1. Tiny job (1 × 10 ms): planner `local-below-remote-floor`; warm medians local **60–98 ms** (est 80, remote floor 130) vs
   forced remote **62–113 ms** (blobs cached).
2. Big job (12 × 200 ms, 3 worker OS processes): `remote-cheaper`; remote **1114–1171 ms** (est 1132–1134) vs local
   **2954–3113 ms** (est 3240): **2.7× faster**.
3. Worker loss (9 × 250 ms, lease 500 ms, heartbeat 100 ms, kill -9 150 ms into a shard): finished **1660–1784 ms** after
   the kill (1836–1970 ms total), **1 shard rescheduled**.

## Open

1. **Everything runs on one machine over loopback.** Bandwidth is a constant in the cost model, not measured. Workers on
   the same Mac compete for the coordinator's cores, so the 2.7× is a lower bound for separate machines with free CPU and
   an upper bound across a slow link. The coordinator URL advertised by `fleet.enroll` is `fleet.listen.host`, so a
   non-loopback listener needs that host to be what the other machine can dial.
2. **Static cost model.** Defaults are calibrated by hand on one Mac. Learning per-worker startup/spawn cost and observed
   bandwidth from past runs is the next step.
3. **Blobs travel inline, in bounded acknowledged batches.** A cold sync no longer sends one frame: `syncSnapshot` groups the
   blobs the worker still needs into `Blobs` frames of at most `blobBatchBytes` (default 8 MiB; a single larger file is its
   own batch), reads a batch only when it sends it, and waits for that batch's `Ready` before the next, so the reply is the
   backpressure. Every frame but the last carries `final: false`, and the worker stores those blobs and answers at once;
   only the last batch materializes the snapshot. Measured 2026-12-01 on this Mac, 7,588 files / 128,996,000 B: the batched
   cold sync plus its `ls | wc -l` finished in **6.3 s** as **16 frames**, the largest 8,381,000 B, where encoding the same
   bytes as **one frame** costs **0.74 s** of blocked event loop and a real single-frame sync **did not finish inside
   180 s** — that is the silence the dogfood saw as `lease expired after 11985 ms of silence`. A frame that carries file
   content (`Blobs`, `StageChunk`, `Changed`) or a port tunnel's bytes (`TunnelData`) is a binary WebSocket frame (`src/wire.ts`): a JSON header that points into
   raw bytes, never base64. Compressible content is deflated in sections of about 1 MiB, all of them at once on the thread
   pool; content that starts like gzip, zip, zstd, an image or a font is sent as it is. Every other frame stays JSON text.
   Measured 2026-12-20 on this repo's `plugins/` (5,805 files, 75.4 MiB, loopback, median of 3,
   `node plugins/fleet/bench/wire.ts`): **101.7 → 39.8 MiB** on the wire, **1,863 → 1,580 ms** wall, longest event-loop
   block **54 → 13 ms**. Still open: the worker blob cache is never garbage-collected. Streamed output is bounded per stream by its
   credit (item 10). The transfer caps above refuse an oversized snapshot before the
   first blob.
4. **Enrollment tokens are reusable until they expire** unless `fleet.enroll { workerId }` binds one to a worker id, which the first join spends (what [compute](../compute/README.md) issues per machine). Each `Welcome` also hands the worker a rejoin token bound to its id and valid for 24 h, spent by its next join: that is how `notre worker join` comes back by itself, with backoff and one stderr line per disconnect, after a lease expiry, a generation swap or a coordinator restart, and a refused rejoin stops with the `notre fleet enroll --worker-id <id>` step instead of retrying a token that coordinator never issued. The coordinator keeps the SHA-256 hash of every rejoin token it handed out in `<dataDir>/fleet/rejoin-tokens.json` (`rejoinFile`; mode 0600, rewritten through a temp file and a rename whenever a token is issued, spent or revoked, and read back once at start with expired entries dropped), never the token itself, so a coordinator that restarted in a new process still admits the workers that were talking to the old one — the file is what makes a restart a restart instead of a fleet-wide re-enrollment. A completed `fleet.drain` revokes that token and closes on `workerDrainedCloseCode`, so a drained machine ends instead of coming back (see [Draining a worker](#draining-a-worker)), and the revocation reaches the file too, so a drain stays final across those restarts. Only rejoin tokens are kept there: a `fleet.enroll` token lives in memory and dies with the process. Nothing authenticates the coordinator to the worker. Workers
   run arbitrary commands with no sandbox (security hardening is a later plan).
5. **A shard that kills its worker is retried on every worker of the run, then here.** A worker lost during a run takes no more of its shards, so retries stop at the number of synced workers, and what is left runs on the coordinator's own machine (unless `arch` or the recovery opt-in forbids it). No cap per shard yet: a loss does not say whether the shard caused it or the worker was drained ([deferred](../../plans/31-deferred.md#chord-comparison-2026-12-22)).
6. **Durable only with the runs plugin.** When `runs.start` is loaded, `tests.run` starts run kind `tests.run`: the
   placement (`plan`) and each shard (`shard:<index>`) are journaled activities, so after a coordinator restart
   `runs.recover` resumes the run and a committed shard returns its journaled results instead of running again
   (`test/durable.test.ts`: crash after one shard, restart with no worker, the other shard runs here). Without runs it
   runs in memory as before: a coordinator crash loses it. Shards whose planned worker is gone (after a restart, or a worker that left before the sync) are re-planned onto
   connected eligible workers, one replacement per lost worker; only what is still left runs locally (the test resumes
   on a new worker `replacement-1`).

   **The opt-in recovery lane.** A durable run whose synced workers all disappear mid-run can wait for a machine instead
   of running the leftover shards here: `NOTRECODE_FLEET_RECOVER_READONLY_TESTS=1` says the commands are read-only or
   scratch-only, which is what makes retrying an uncommitted shard safe. The run keeps its queue, subscribes to
   `WorkerJoined`, re-samples the same tools/slots/disk eligibility, syncs the pinned snapshot to the worker that joined,
   and resumes the pending shards through the same `shard:<n>` activity at their stable index with the next attempt. At
   most two replacement workers are tried, and each wait gives up after 60 s without an eligible one
   (`NOTRECODE_FLEET_RECOVER_WAIT_MS` overrides that budget; the tests shorten it). A join event only wakes the wait — it is
   never a claim, so liveness and eligibility are read again before anything syncs. When the lane gives up it fails with a
   `PlacementFailed` naming the pending shards and the next step (`notre worker join`, then `notre runs retry`) instead of
   falling back to this machine; a committed shard is still replayed from the journal, never rerun. Every successful sync,
   including a late one, is released exactly once. With the variable unset, a run behaves exactly as before (leftovers run
   here), and `fleet.run`/arbitrary shell commands are never retried this way: their side effects need their own
   reconciliation (`test/durable-worker-replacement.system.test.ts`).

7. **No artifact return** beyond stdout, stderr and an exit code, and `node_modules` is not synced (a worker needs its own
   dependencies for the tests it runs). A caller that needs them installs them in the run with `fleet.exec`'s opt-in
   `setup`, which runs in the snapshot before the program; nothing there is sent back, because `node_modules` is a denied
   directory. A setup that writes anywhere else is a change like the program's, so those files do come back as edits — a
   second baseline is deliberately not modeled.
8. **No `tests.list`.** Callers pass the files and their historical durations; discovering test files and reading history
   are separate capabilities.
9. **Worker capabilities are cpus/slots/tools/platform plus free-form labels** (`--labels gpu,region=eu`). Architecture, repositories, accelerators and trust are
   planned (`plans/05-execution-durability.md`, Fleet).
10. **Shard assignment in the plan is advisory** (the pull queue decides at run time), and a worker runs one shard at a
    time even with several slots.
11. **`fleet.exec` reports `signal: null`.** Effect's process handle surfaces a signal-killed child as a failed exit code,
    not a signal name, so a cancel or timeout is visible as `exitCode: null` (`timedOut` says which). Reading the signal
    would need a platform-specific handle this package deliberately does not take.
12. **A setting that decides the listener still restarts the hosted coordinator.** `fleet.leaseTtlMs`,
    `fleet.heartbeatMs`, `fleet.maxPayloadBytes`, `fleet.blobBatchBytes`, `fleet.minFreeDiskMb` and a `fleet.listen` naming
    another host or port build a new coordinator, and the connected workers are left behind; each one retries the URL it was
    given, so a worker only comes back if that port is the one the new coordinator listens on (the rejoin token it holds is
    what makes that retry work, and the data directory is what keeps it valid across a restart). Reusing instead is per listener: the same settings, or `fleet.listen.port` pinned to the
    port the coordinator already bound, keep the listener, the url and the joined workers. On a pinned port, a changed
    setting that cannot reuse therefore fails with `EADDRINUSE` and the kernel's `plugin fleet failed to set up … The
    previous plugins keep serving`; restart `notre serve` to apply it, and the workers rejoin by themselves.

## Kernel changes this package would want (not made here)

1. **A per-invocation context handoff.** `tests.plan` hashes the workspace and `tests.run` reuses the snapshot through a
   side map keyed by `snapshotId`; a scoped invocation context or a documented "operation returns a handle, the plugin owns
   a store" pattern would make that explicit instead of a cache.
2. ~~A durable run kind as the default wrapper for long remote runs~~: done without a kernel change (`runKind`, Open 6).
