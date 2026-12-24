# Cross-host fleet bench

The same fixed workload on one machine and with a worker enrolled across a network: this is the pair the ledger's
"real two-machine measurements" row asks for (`plans/17-verification-debt.md` F3), measured rather than modelled.

```sh
node verification/bench/fleet-cross-host/run.ts
node verification/bench/fleet-cross-host/run.ts --worker remote --listen 10.0.0.5 --port 7341 --wait-ms 600000
```

The first form starts `notre worker join` on this box: a loopback pair with exactly the shape a two-machine run has, and
numbers that are honest about being one machine. The second binds the coordinator to a LAN address, prints the
`notre worker join` line to run on the other machine, and waits for it: every command then crosses the network.

## The workload

A synthetic 50 MB workspace of 20 padding files, each ~2.5 MB with its own bytes so the content-addressed snapshot
cannot dedupe them, and 20 short commands of one line each:

```sh
mkdir -p out/<area> && wc -c data/pad-07.bin > out/<area>/cmd-07.txt
```

The command makes its own output directory because a snapshot carries files, not empty directories: on the worker
`out/` does not exist until the command creates it. `local` and `fleet` are separate areas so the worker's files are
genuinely new and really come back as edits.

Two passes, both through the kernel operations and neither through a helper:

| Pass     | Call                                                                                                     | What it pays                                                                     |
| -------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `local`  | `fleet.run` with `placement: 'local'`, 20 times                                                          | the process, nothing else: local placement never snapshots                       |
| `worker` | `notre worker join` on the enrolled worker, then `fleet.exec` with `returnEdits: true`, once per command | a 50 MB snapshot and the missing bytes per call, the run, the files applied back |

## What it records

- `local.wallMs` / `remote.wallMs`: first call to last, as the caller waits, including each call's snapshot.
- `p50Ms` / `p95Ms`: caller-side wall per command, nearest rank, so p95 of 20 samples is the largest of them.
- `remote.bytes` / `blobs` / `syncs`: what the coordinator actually put on the wire, summed from its own
  `SnapshotSynced` events — not the cost model's estimate. Edits coming back are not counted (20 × ~25 B here).
- `snapshot.hashMs`: one snapshot of the workspace as it starts, hashed by the calling host, which is what each remote
  call pays again before it can send anything.
- both hosts' load before and after (the worker's read by the worker itself, `cat /proc/loadavg` through
  `fleet.exec`), the CPU model and count, and this checkout's `git` commit.
- `edits`: how many files the worker changed, how many came back, and how many hold the size the padding file they
  measured actually has.

It prints the table and one JSON line (`--json` for the line alone). It asserts nothing about time: a failing command
prints its output, marks the run failed and exits 1, and nothing is retried. The worker the bench starts is stopped by
its finalizer; a worker started by hand on another machine is the operator's to stop.

## Measured 2026-11-29

**One machine only.** emi-fixe: AMD Ryzen 7 3800X, 8 cores / 16 threads, WSL2 (ext4 on a virtual disk), Node 24.22.3,
commit `63c7b7f1d465`. The worker ran on this box over loopback, so the pair below is _local_ against _a worker on the
same box_, not two machines. The box was shared with other agents, so this is three runs with the load each saw, not
one number.

| Run | Load before | Snapshot hash | Local wall | Local p50 / p95 | Worker wall | Worker p50 / p95 | Wire    | Edits   |
| --- | ----------- | ------------- | ---------- | --------------- | ----------- | ---------------- | ------- | ------- |
| A   | 9.83        | 85 ms         | 399 ms     | 18 / 25 ms      | 5 567 ms    | 180 / 311 ms     | 50.0 MB | 20 / 20 |
| B   | 10.13       | 116 ms        | 599 ms     | 29 / 46 ms      | 5 608 ms    | 182 / 274 ms     | 50.0 MB | 20 / 20 |
| C   | 11.93       | 56 ms         | 376 ms     | 19 / 22 ms      | 6 466 ms    | 258 / 317 ms     | 50.0 MB | 20 / 20 |

Reading A, B and C:

- The 50 MB crossed the wire once: 20 syncs carried 52 429 280 bytes, which is the workspace plus the 20 small files
  earlier commands wrote. Delta sync works; the second snapshot of the same 20 files moved 20 × ~25 B.
- The worker pass is 9–17× the local pass on **loopback**, where transfer is nearly free. The cost is per call, not per
  byte: one 50 MB snapshot hash (56–116 ms here), one `Prepare` → `Need` → `Blobs` → `Ready` exchange and one
  materialization of the workspace in the worker's run directory, for a command that does 20 ms of work. A remote call
  is worth it only when the command itself is large, which is the planner's business, not this bench's.
- Per-command spread is wide (p50 180–258 ms, p95 274–317 ms) and it tracks the queue on the box more than the
  workload: the first call pays the full 50 MB transfer and the worker's first materialization, the rest pay the hash
  and the round trip, and a call behind eight other agents' processes pays for that too. Compare runs, never one.

**Not measured here, so not claimed:** a second physical machine and its LAN. No other box was reachable from this
worktree (WSL2 behind `192.168.240.0/20` NAT, no ssh host configured, no container runtime), so this file does not
prove or disprove the fleet cost model's "2.7× is a lower bound for separate machines"
([plugins/fleet/README.md](../../../plugins/fleet/README.md) Open 1). To finish that row:

```sh
node verification/bench/fleet-cross-host/run.ts --worker remote --listen <this box, LAN address> --port 7341 --wait-ms 600000
# then, on the other machine, the `notre worker join …` line it prints
```

and record both hosts' CPU model, load and the JSON line in this section. Two things to expect, both unfixed by this
bench: a WSL2 or NAT'd box needs a port proxy before another machine can dial its coordinator URL, and the coordinator
URL is `ws://<host>:<port>`, so `--listen` must name the address the other machine can reach rather than `0.0.0.0`.

## A short command, again and again

`warm.ts` asks what `fleet.run` costs over the same command here when the workspace is a real checkout and the worker
has seen it before. `--tree` names a scratch checkout, because one row edits a file in it.

```sh
node verification/bench/fleet-cross-host/warm.ts --tree ~/scratch/checkout
```

Before kept folders, on the live server, `ls | wc -l` in this repository (about 16,600 files, nothing changed since the last
call; 2026-12-24, one call each, both hosts shared with other work):

| Worker  | Whole call | Snapshot here | Sending the file list, a new copy there | Command frame | The program |
| ------- | ---------- | ------------- | --------------------------------------- | ------------- | ----------- |
| cachyos | 15.5 s     | 4.5 s         | 9.7 s                                   | 1.4 s         | 31 ms       |
| m1      | 12.0 s     | 2.5 s         | 8.0 s                                   | 1.5 s         | 11 ms       |

Kept folders alone, without a network: `warm.ts` on cachyos with its worker on the same host (2026-12-24, medians, both
runs on a shared host with a load of 13 to 41):

| Commit                | The command here | Without a workspace | First call | Again                 | After one edit        |
| --------------------- | ---------------- | ------------------- | ---------- | --------------------- | --------------------- |
| before (93e44996c493) | 41 ms            | 247 ms              | 68.0 s     | 39.9 s (33.6 to 42.7) | cut off               |
| with kept folders     | 52 ms            | 73 ms               | 23.2 s     | 0.90 s (0.89 to 2.94) | 0.90 s (0.71 to 1.05) |

Of the 0.90 s, 0.73 s is the listing of the workspace on the sending side and 0.26 s the worker's part.

The first call of a workspace, alone: `warm.ts --tree <checkout> --cold` on emi with its worker on the same host and nothing
of the workspace on it (2026-12-24, 16,785 files, three alternating pairs, load 13 to 21; medians, all runs in brackets):

| Commit                              | Whole call                | Listing here | The worker's part         |
| ----------------------------------- | ------------------------- | ------------ | ------------------------- |
| before (f6ac4befb76c)               | 34.8 s (29.6, 34.8, 40.5) | 8.7 s        | 27.1 s (20.9, 27.1, 30.5) |
| three batches at once, a plain fill | 23.7 s (14.4, 23.7, 29.4) | 9.8 s        | 13.9 s (8.7, 13.9, 19.0)  |

The network is not in these numbers. A host that holds none of the files also has to receive them, about 380 MB for this
repository.
