# First usable REPL: the queued read, not the prompt

What a person waits for when they type `notre`, on a shipped bundle, with the three moments kept apart:
**first prompt** (the `notre › ` line the startup numbers report), **echo** (the line editor echoed the whole command
back) and **result** (the REPL printed the marker row of a thread seeded for this run). The harness types `/threads`
into the pty _before_ the prompt exists, so the sample is prompt → answered queued read and not a person typing twice.

Two cells, measured on the same home and project, so the rows read the same seeded thread:

- **local** — `NOTRECODE_SHARED_SERVER=off`: the terminal boots its own runtime behind the prompt.
- **ready** — a daemon is started and answering `server.info`, then the terminal runs under `NOTRECODE_SHARED_SERVER=attach`.
  A `ready` sample whose terminal never appears as a session on that daemon is refused, not reported: it would be a
  `local` boot wearing the other mode's name.

## Reproducing it

```sh
node apps/cli/build.ts --no-web --out-dir /tmp/rfo-dist
mkdir -p /tmp/rfo/home /tmp/rfo/project
(cd /tmp/rfo/project && NOTRECODE_HOME=/tmp/rfo/home node /tmp/rfo-dist/notre.mjs health list --json)   # current manifest
NOTRECODE_HOME=/tmp/rfo/home node apps/cli/bench/repl-first-operation.ts \
  --notre /tmp/rfo-dist/notre.mjs --project /tmp/rfo/project --runs 5
```

`--modes local|ready`, `--marker <title>` and `--runs <n>` are the other knobs; a refusal names the flag it wanted.
Nothing here touches the owner's `~/.notrecode` or its daemon: the home is always a scratch one.

## The numbers

macOS 26.5.1, Apple M1 Pro (10 cores), Node v24.21.0, bundle `notre.mjs` from commit `caa2ca3c211b` (`--no-web`), warm
manifest, `--runs 5` per mode, samples one after another. Load average read before and after each pass.

Pass 1 — 4.35 → 5.72:

| mode  |   n | prompt p50 ms | prompt p90 ms | prompt→result p50 ms | prompt→result p90 ms |
| ----- | --: | ------------: | ------------: | -------------------: | -------------------: |
| local |   5 |         281.1 |         288.3 |                223.1 |                245.3 |
| ready |   5 |         670.6 |         675.4 |                  6.9 |                  8.5 |

Pass 2, a fresh home — 5.42 → 5.27:

| mode  |   n | prompt p50 ms | prompt p90 ms | prompt→result p50 ms | prompt→result p90 ms |
| ----- | --: | ------------: | ------------: | -------------------: | -------------------: |
| local |   5 |         280.7 |         290.1 |                219.1 |                233.5 |
| ready |   5 |         681.0 |         688.5 |                  7.1 |                 17.8 |

The echo milestone landed 1–5 ms after the prompt in every sample of both passes (the ordering the tests keep apart,
not reported here): the keys a person typed are queued behind the boot, never dropped.

## Reading it

- **The painted prompt under-reports `local` by about 2×.** `notre` on a warm home answers at 281 ms, and the read queued
  at that prompt is answered 219–223 ms later — 500 ms of a terminal that looks ready at 281. Any startup number that
  stops at the prompt is describing the smaller half, which is why the two columns are separate rows and not one.
- **Attaching to a ready daemon does not shorten the wait to the first answer on the same machine.** The `ready` cell
  draws its prompt at 671–681 ms — the thin client's own resolve, connect and session work — and then answers in 7 ms.
  End to end that is 678 ms against `local`'s 500 ms. What a ready daemon removes is the wait _per read after the first_,
  not the first read; a warm daemon pays off for the second command onwards, and for a project runtime that is already
  booted with its plugins.
- **`ready` is a different shape, not a faster `local`.** Its prompt is late and its reads are immediate; `local`'s
  prompt is early and its first read is late. Averaging the two, or reporting only the prompt, loses exactly the
  distinction VISION 16's startup row needs.

## What this does not claim

No budget moves: plans/03's startup budgets, the broad ledger and the chunk graph are owned elsewhere, and this bench
measures an installed bundle from a warm manifest on a loaded laptop — instructions and CPU per run on an idle machine
are what a budget decision should use. The samples time the Node bundle only; the Bun binary and the TUI are other rows.
No timing bound is asserted in Vitest: `apps/cli/test/repl-first-operation-bench.test.ts` pins the reader's milestones
against recorded frames, and `apps/cli/test/repl-first-operation-bench.system.test.ts` runs the harness once per mode
and checks that the three milestones arrive in order and that the marker is read in both modes, so a slower machine
changes these tables and not the suite.

## Refusals worth knowing

A sample fails, with its transcript tail, when the prompt or the answer never arrives — an unfinished session is not a
fast one. The `ready` cell also refuses: a daemon that exits before publishing a slot (quoting what it printed), a
`server.json` whose pid is not the daemon this sample started (a killed daemon leaves its file behind), a daemon that
never answers `server.info`, and a terminal that answered without appearing as a session on that daemon.

To refresh: rebuild the bundle from the commit under test, warm a fresh home's manifest once, and run both passes
(`--runs 5`), writing the load averages before and after each.
