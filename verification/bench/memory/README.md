# Memory bench

How much memory notrecode costs per scenario, recorded per commit and machine, compared by a periodic check.

```sh
node apps/cli/build.ts --out-dir /tmp/notre-memory/dist   # the build to measure
node verification/bench/memory/run.ts --runs 5 --out /tmp/x.jsonl    # measure (5 runs per scenario)
node verification/bench/memory/run.ts --runs 5 --harnesses --record  # the same, plus pi/Codex/Claude Code/opencode/DSH
node verification/bench/memory/compare.ts --candidate /tmp/x.jsonl   # compare with the committed ledger
node verification/bench/memory/run.ts --runs 5 --record              # record the ledger after a deliberate change
```

Nothing spends: every run points the CLI (and, with `--harnesses`, pi, Codex, Claude Code, opencode and DSH) at a local
mock LLM (`verification/bench/memory/mock-llm.ts`) that streams 60 chunks over 30 s, so no provider is called.

## The metric: footprint, not RSS

`phys_footprint` (Activity Monitor's "Memory", `footprint -p`) is what the ledger keeps, summed over the process tree the
bench spawned: a `serve` runs plugin daemons beside it, so one pid is not the cost. RSS is recorded too, but it is
secondary: on macOS it counts mapped binary pages and swings up to 2× with memory compression for the same build
(`plans/rss.md`), while the footprint of one build stayed within ±3 MB at idle. A booted Node process also drops 30–70 MB
after its first major GC, which is why a scenario measures a window of 1 Hz samples and the ledger stores the median.

## Scenarios

| Scenario                                      | What runs                                                                                                                                                                                                             |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `oneshot.version`                             | `notre --version`, peak footprint from `/usr/bin/time -l`                                                                                                                                                             |
| `oneshot.threads-list`                        | `notre threads list --json`, same                                                                                                                                                                                     |
| `repl.idle`                                   | `notre --profile minimal repl`, stdin piped; samples at prompt + 20 s (boot work settles before then)                                                                                                                 |
| `repl.turn`                                   | the same REPL, `say hi` typed; samples while the mock streams the answer                                                                                                                                              |
| `serve.idle`                                  | `notre serve`, samples 10 s                                                                                                                                                                                           |
| `serve.turns-3` / `serve.turns-10`            | one server, 3 / 10 `threads.create` → `messages.send` → `agent.run` turns over `POST /invoke`, sampled while the turns stream                                                                                         |
| `serve.after`                                 | 3 turns, waited out, one sample 15 s after the last stream ended                                                                                                                                                      |
| `<harness>.idle` / `.midturn` (`--harnesses`) | pi, Codex, Claude Code, opencode, DSH in a PTY (a tmux pane), each in a fresh isolated config dir; a missing binary is skipped. `dsh` measures `dsh web` idle and `dsh headless` mid-turn: a web turn needs a browser |

Each scenario uses a fresh `NOTRECODE_HOME` (a shared home logs SQLite lock warnings and carries state between runs) whose
`config.json` adds a `mock` model account over the mock LLM, plus `server.expose`/`server.tokens` for the serve scenarios.
`variant` names the runtime the entry measured: `node` (the flags line 1 of `notre.mjs` runs, so the shipped shebang),
`bun-binary` when the build has `notre-bun-bytecode`, or `<harness>@<version>`.

## The ledger

`verification/bench/memory/results/ledger.jsonl` is committed, unlike the other verification results: every entry is keyed by commit
and machine (`machineKey` in `verification/src/memory/ledger.ts`, e.g. `Mac16,1-24gb-darwin-arm64`), so a later run
compares against the last recorded commit on the same machine and the file says when a regression entered. `--record`
appends; nothing rewrites history. Keep one entry per key and commit: a rerun at the same commit would only shadow the
recorded baseline, which `compareLedger` already skips (it wants the newest entry with a _different_ commit).

## The regression rule

`verification/src/memory/ledger.ts` (`compareLedger`) flags a row when the footprint median grew by **more than 10 % AND
more than 5 MB** over the newest ledger entry for the same machine, scenario and variant whose commit differs. Both bounds
are needed: the noise measured for this bench is ±3 MB at idle and ±15 MB mid-turn, so a small scenario must not fail on
absolute noise and a large one must not fail on a percentage the noise already explains.

`compare.ts` prints one row per key and exits 1 when any row regressed, which is what `memory/ledger` (`node
verification/src/main.ts --only memory/ledger`, darwin only, costs nothing, slow) runs: it builds the working copy into a
temp dir, measures one pass of every scenario, compares against the last recorded commit on this machine, and fails with
the table and the hint to record a deliberate change with its reason. A row that regressed is measured once more before
the check fails: the footprint swings with GC between boots, and the runner bounds a check to 300 s, which is why one pass
(not the five runs a recorded entry keeps) is what the periodic run does.

**Last run:** 2026-11-29 on `MacBookPro18,1-16gb-darwin-arm64` (Apple M1 Pro, 16 GB, Node 24.21.0, load 7.8–27.1 with
other work on the machine), and **`memory/ledger` skipped in both of its two passes**: the ledger still holds only the
`Mac16,1-24gb-darwin-arm64` entries recorded 2026-11-26, and a machine with no entry is a skip, not a pass. So a passing
run of this check is recorded on no machine yet; a Mac joins it with one `node verification/bench/memory/run.ts --runs 5 --record` from
a jj workspace (the bench reads its `commit` from `jj log`, which a plain git worktree leaves empty), after which the
periodic run can pass or fail there. The two passes' footprints and the run-to-run deltas are what the check reports on
its next run; one pass moved `repl.turn` +13.4 MB / +10.4 % on unchanged code, over both bounds of the rule.

## Growth over repeated use

`run.ts` measures one scenario per boot, and `memory/ledger` compares each against the previous commit; neither can see a
runtime that retains something per turn, because a single-turn scenario stays inside its own baseline while the heap
grows with use. `growth.ts` covers that class: one runtime, N scripted turns and N `threads.watch`
subscribe/unsubscribe cycles, then the heap after a forced GC at round 10 and round N.

    node --expose-gc verification/bench/memory/growth.ts --turns 40 --baseline-round 10 --max-growth-mb 8 --json

`--expose-gc` is required: a reading without a forced collection is not evidence. The script prints one JSON line
(`row: "MEM2"`, the two samples, `growthMb`, `verdict`), exits 1 above the bound, and never asserts on wall time. Measured on this machine:
+1.2–1.3 MB over the 30 rounds, in about 9 s.

## Numbers

`plans/03-harness.md` "Performance budgets" holds the budgets.

## Thin terminals vs in-process (plans/03 §9, 2026-11-26)

One terminal costs more with a shared server, several cost less: the daemon's own footprint is paid once per `NOTRECODE_HOME`
and build, and each extra terminal adds a thin client instead of a second kernel, plugin host and SQLite connection.
Measured on the Apple M4 24 GB (Node 24.11.1, `phys_footprint` from `footprint -p`, 20 s after the last terminal started,
one project, bundled build: `node apps/cli/build.ts --out-dir /tmp/thin-build`, `node /tmp/thin-build/notre.mjs repl`):

| Terminals | In-process (`NOTRECODE_SHARED_SERVER=off`) | Thin (`auto`: terminal + daemon) | Difference |
| --------- | ------------------------------------------ | -------------------------------- | ---------- |
| 1         | 107 MB                                     | 38 + 97 = 135 MB                 | +28 MB     |
| 2         | 208 MB                                     | 76 + 96 = 172 MB                 | −36 MB     |
| 3         | 304 MB                                     | 116 + 100 = 216 MB               | −88 MB     |

A thin terminal idles at 38–39 MB (the plan estimated 30–35 MB); the daemon at 96–100 MB while it hosts that project
(`notre serve` idle alone measured 77–79 MB, so ~20 MB of it is the project runtime and its plugins). From sources
(`node apps/cli/src/main.ts repl`) the same shape, larger: 300 / 594 / 804 MB in-process against 109 / 237 / 285 MB of
terminals plus a 268–273 MB daemon, so a bundle saves about two thirds of a terminal's footprint.

Reproduce with a scratch home and project per row, one `repl` ideal per terminal (stdin kept open), `footprint -p` on each
pid and on the daemon's `server.json` pid, then subtract. The `thin-repl.system.test.ts` reports the two numbers its own
processes leave behind (`Effect.logInfo`), never asserts on them.
