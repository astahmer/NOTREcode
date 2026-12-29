# land-queue

The fleet's landing queue, versioned: `landq.sh` turns `land-remote.txt` and its drain loop into a queue with one
consumer, an owned lock and one state per entry. Nobody waits to enqueue.

```sh
landq.sh enqueue <branch>... [--by <who>]   # prints QUEUED <seq> <branch>; starts the consumer if none runs
landq.sh stage <tip-commit> <bookmark>      # rebase, resolve, push and enqueue one line (tooling/land-line)
landq.sh status [--json] [--all]            # entries, the consumer, the lander it picked and the ones it skipped
landq.sh cancel <seq|branch> hold|replaced  # a queued entry; a running one is withdrawn
landq.sh cancel <seq|branch> drop <why>     # the same as hold, and its commits are given up with that reason
landq.sh drop <seq|branch> <why> [--commit <sha>] # give up the commits (or one) of an entry that already stopped
landq.sh wait <seq> [--timeout <s>]         # block until pushed, refused or cancelled
landq.sh run                                # the consumer (exits at once when a live one holds the lock)
landq.sh unlock                             # drop a lock whose owner is gone, unreachable or silent for 5 min
```

Why: on 2026-12-06 two shell loops waited on each other for two hours. `land-line.sh` appended to `land-remote.txt` and
ran `land-remote.sh`, which exits at once when another drainer holds its lock, so the caller either read a stale
verdict or sat in its own wait.

## How it works

1. **Ledger.** `$LANDQ_DIR/ledger.tsv` is append-only, one event per line: `<seq> <time> <branch> <state> <detail>`
   (tab-separated). An entry's state is its last event: `queued`, `running`, `pushed`, `refused` (with the lander's
   reason), `host-failed` (requeued, at most twice; a timeout halves a batch and refuses a lone line at once),
   `cancelled`. Re-enqueueing a queued or running branch returns its
   seq. `cancel` on a running entry leaves a `note` row, `withdrawn (<word>) by <who>`: a red
   batch is gated again without the line, nothing requeues it, and it ends `cancelled`, not `refused`. With `replaced` (a
   corrected version is queued) a green gate still lands it. With `hold` (it is wrong or unproven), a
   green gate pushes nothing that has the line in it, and the rest of the batch is gated again; only a push that already
   began when the hold came still lands it. A gate whose lines are all on `hold` is stopped at the lane's next look (30 s),
   after a copy of its logs, unless it already printed a commit to push. A second `cancel` with the other word corrects the first.
   Queue its corrected version under another branch name. A cancel without a word is refused: a stopped line stays open until
   its commits are on main, a later line carries them, or somebody drops it with a reason
   ([the plugin README](../../plugins/integration-queue/README.md#stopped-lines-stay-open)).
2. **One consumer, a heartbeat, budgets.** `consumer.lock/owner` holds `<pid> <host> <start epoch> landq run` and
   `consumer.lock/heartbeat` is rewritten every 60 s beside the landing. The lock is taken over at once when its pid is
   gone or its host does not answer, and after 5 min without a heartbeat. However a consumer takes the lock, takeover or
   a free lock dir, every entry still `running` was left by one that is gone and is requeued with the reason written down. Every gate has one budget, 10 min (`LANDQ_MAX_SELECTED`, 600 s), alone or
   in a batch, sharded or not: there is no full-gate fallback (owner, 2026-12-17, after 1518, 1525 and 1526 failed the
   host at 900 s on cachyos). Past it the consumer ends the land-git process group it started (the pid the lander's lock
   names, never a pattern; a local lander runs in its own group, so the consumer never ends itself) and every line of
   the batch is `host-failed` with the step it ran out of time at (`ran out of time at step tests 540s`, read from the lander's
   step files).
   The consumer drains the queue, then idles: it does not exit on an empty queue, so a line enqueued a second later
   still lands (`LANDQ_STOP_WHEN_EMPTY=1` restores ending once nothing is queued; tests use it). It ends when a lander
   cannot take the first batch at all, or when it loses its lease to another consumer.
3. **Batches and lander failover.** The consumer takes the queue's FIFO prefix, up to `batch=` lines (`LANDQ_BATCH` overrides it; default: every queued line)
   and up to `LANDQ_BATCH_SECONDS` of predicted gate time (default 900 s, 0 turns the cap off), without waiting to fill
   it, and hands it to `land-git.sh` on the first host of `LANDQ_LANDERS` that answers, has the
   clone and proves it can push (`git push --dry-run` through its own ssh alias). A candidate it skips is named in the
   ledger, so a host never runs a gate it cannot land; a host under `never` never lands main (a spare box that crashes and runs one suite at a time)
   and stays a test shard. The lander stacks the lines, gates the tip once and bisects a red batch so a line is refused
   only when it fails alone, as `culprit-of-batch=<N>` of the batch it sank. A heavy line is gated alone and ends the batch before it, so it never makes its neighbours
   pay its run: its own diff touches the lockfile or the test toolchain (the selector's full-suite rule) or changes more
   than `LANDQ_HEAVY_CHANGED` files (150, about the p99 of a main commit), an earlier gate of it selected more than
   `LANDQ_HEAVY_SELECTED` unit files (1000: 5 of the 6 recorded gates over 600 s, 27 of the 553 under it, gates.jsonl
   2026-12-13) or the whole project. A gate past its budget is slow, not red: every line of that batch requeues with
   half the batch as its cap (bors-ng's split, Zuul's halved window) and the same selection; a lone line requeues once,
   and its second timeout refuses it with the step it ran out of time at, to split or speed up. A heavy line's gate passes
   `LAND_SHARD_ABOVE=0`, so land-git shards every unit file it selects over the fleet
   (`tooling/land-shard/shard-unit.ts`).
   _How a batch is priced:_ a line the records name costs its own last gate (`gateSeconds` in `gates.jsonl`); a fresh
   line costs `120 + 2 x changed files` seconds (the selector reaches roughly two test files per changed file through
   importers), or the fit `gateSeconds = intercept + slope x changed files` once that fit shows a real size effect (a
   slope over 0.05 s per file) and the line is inside the range it saw. `landq.sh fit` rebuilds the book: for every
   record it reads the commit's changed count from the queue repo (`git diff --shortstat <sha>^ <sha>`, cached per sha
   in `<queue>/batch-cost.json`), joins the record to the lander that ran it through the ledger's `batch of N on <host>`
   rows, and writes `<queue>/gate-fit.json`, which the composer reads once per batch. Measured 2026-12-14 04:43 over 435
   records (406 with a changed count, 2-335 changed files): all lines `186.0 + 0.000 x files` (mean error 96.9 s),
   m1-perso `144.2 + 0.000 x files` (316 samples, mean error 55.1 s) - the slope is zero, so today lines are priced by
   their size and the fit takes over only once the records carry a size effect. The same numbers say gate time is flat
   in changed files (slope 0, ~144-186 s): what actually pushes a gate over its budget is how many lines ride together,
   so the batch size is what the budget limits. One line always goes, so a line over the whole budget still lands alone.
   Policy from a two-provider council on 2026-12-07 (GPT Sol, DeepSeek Flash; GitHub merge queue, bors-ng, Mergify,
   Zuul, Graphite and SubmitQueue as references).
4. **The queue host pushes, never the lander** (owner: "we should be able to swap the lander at any time"). The lander
   leaves the verified commit in its clone as branch `_lander` and prints `LANDED <token> <sha>` with one `READY`
   verdict per line. The consumer fetches that sha from `<lander>:dev/notrecode` into `$LANDQ_DIR/git`, checks it is a
   fast-forward of `origin/main`, then `git push origin <sha>:main` (no force). A sleeping or stale lander has nothing
   to push with. `$LANDQ_DIR/push.lock` names the lander, the batch, the token and a lease (budget + grace + verdict wait + 2 min, read by nothing; a gate that repairs generated files may run longer); output
   whose token no longer names the lock is not pushed (an aged lease is not a reason): the batch re-gates, and twice in a row refuses
   it. Main moving under the gate also re-gates instead of forcing.
5. **Compatibility.** Each `run` first imports `land-remote.txt` (one branch per line) as enqueues, and appends the
   lander's output to `land-queue.log`, which `auto-fix.sh` reads. After a push it starts `main-check.ts` and the
   `retake_main` command (see Captures), copies the
   lander's `known-reds.txt` and `flakes.txt`, and appends the batch's gate record to `~/fleet/gates.jsonl` on that
   lander.
6. **State any lander can reach.** The consumer mirrors the lander's `test-map/`, gate records, known reds and flakes in
   `$LANDQ_DIR/state/`: it pulls them after every batch and pushes the mirror to a failover host before its first batch,
   so a new lander starts from the last good test map. A host missing that state is healed from the mirror instead of
   blocking; one missing the clone or node+pnpm is skipped with the repair command named, and
   `setup-lander.ts` writes the config that names its layout (see Configuration). A lander.conf without `LANDER_CACHE_ENV`
   gates uncached (correct, slower); the cache file is never copied. A gate asks that cache, before it sizes anything, which
   files still need a run (`node tooling/cache/main.ts vitest --plan`): an unchanged test file is served by its own closure,
   and only what moved is sharded (2026-12-08: 270 of 286 gates had 0 cache hits before this). The verdict line counts
   it: `reused 291 of 640 checks (typecheck 282 of 283, …, test files 9 of 355); gate on Node v24.22.3`. `map` keeps its own cache and is not counted. The Node is the lander's own; a helper host's is not named.
7. **Probes are cached.** Each candidate's probe result (can land, or why not) is kept in `$LANDQ_DIR/probe/` for
   `LANDQ_PROBE_TTL` seconds (600), so a batch does not re-ssh every host. A batch that fails on its lander forgets that
   host at once, and an expired entry is reprobed; `landq.sh landers` prints the current answers. A batch whose ssh died
   marks its lander down for `LANDQ_DOWN_TTL` seconds (300); then the mark is cleared and the probe decides. A host whose
   Node is older than `.node-version` on main is skipped as `old-node:v24.21.0, main pins v24.22.3`; so update the hosts
   before a line that raises the pin lands, or every host is skipped after it.
8. **Landers run the probated notre.** `$LANDQ_DIR/fleet-versions.tsv` holds `<host> <sha> <time> <ok | failed <step>>`
   rows; the `probated` row is the sha the queue host's serve kept through its probation. A lander whose last `ok` row is
   another sha is skipped (`lander m1 skipped: notre <a> behind <b>`) and `landq.sh status` prints a `fleet:` line naming
   it; when every lander is behind, the batch lands on one anyway with a warning in `land-queue.log`. With no `probated`
   row the check is off.
9. **macOS-only frames.** Only a Mac refreshes or checks the `caffeinate` TUI frames (`apps/tui/test/__screens__`). A
   Linux lander leaves them alone and its verdict carries `frames=mac-only`, so a Mac session knows the refresh is owed.

## Publishing main: one conditional publisher

Main has one writer rule: a commit reaches it only through a conditional fast-forward against the exact parent it was
gated on, and never with a force. The queue's lane implements it (`plugins/integration-queue/src/landing-push.ts`: fetch
`origin/main`, prove it is an ancestor of the verified commit, push fast-forward only, re-gate when main moved —
`test/fleet-push.test.ts`). A split batch prints each green half's commit when that half is green, and the lane pushes it
then, not when the whole batch ended; the lander waits up to `LAND_PUSH_WAIT` (30 s, set by the lane for a batch) for main
to hold it, so the next half is gated on top of it, and past that wait gates it on main as it is and says so in the log. A
push lost to a main that moved gates the line again and never counts toward a refusal; `landq.sh status` prints `lost its
push <n>x` on such a line. With `LAND_STACK_BASE=<sha>` the lander gates on top of that commit, the
other lane's batch, and answers `STACKED <token> <sha>`, or `UNSTACKED <token> <why>` when it gates on main instead: the
commit is missing, main moved past its base, a line conflicts on top of it, or a gate went red on it. A red is only ever
said of a gate on main. Every writer that is not the queue uses the same rule through one command:

```sh
node tooling/land-queue/publish.ts --expect <main sha> --candidate <tip>
```

`--expect` is the sha `git rev-parse origin/main` reads after a fetch, the parent the candidate's gate ran against;
`--candidate` defaults to `HEAD`; `--repo` defaults to `.` (the clone holding both commits); `--dry-run` is the shadow
form and pushes nothing. It prints one `publish: <VERDICT> <what to do>` line and exits by verdict: `0` published (or
would-publish), `3` the tip moved, `4` origin unreadable, `5` the candidate does not contain the expected parent, `6` the
push was refused, `7` pushed but the remote does not read back the candidate. After a successful push it fetches again
and only then prints `PUBLISHED`: the proof is the remote, not the push's exit code.

Every writer goes through it: the lead's direct pushes (instead of `jj bookmark set main` + `jj git push`), a wave, a
fix, and `retake-main.ts` (see Captures). Two publishers are named, not hidden: a hand `jj git push`, and GitHub's merge
button (the owner declined a ruleset for its pull-request friction), both of which bypass the compare-and-swap. The
queue already serialises its own push behind `push.mutex`; this command is what lets a writer that is not the queue
publish with the same guarantee.

## Captures

A capture conflict never refuses a line. Both resolvers (`land-git.sh` and `landq.sh stage`) take main's
side of a conflicted picture or capture stamp, a deletion included, and put every stamp that commit changed back to
main's (`tooling/land-line/classify.ts` `capture`), so the group reads stale instead of trusted. After each push the
queue runs the `retake_main` command, `RETAKE_MAIN_WORKTREE=<a clone it owns> node tooling/land-queue/retake-main.ts`:
it retakes every group `node --run captures:check` calls stale on main and pushes the pictures and stamps as one
fast-forward commit with no gate (only `capture` paths; anything else a retake wrote is named and discarded). The push
goers through `tooling/land-queue/publish.ts` with the fetched main as its expected parent, so a main that moved under the
retake is a retake on the new main instead of a push on a stale base. A retake
that fails is named in `retake-main.log` and skipped for `RETAKE_MAIN_BACKOFF` seconds. Run it on the machine the
committed pictures came from: font rendering differs per OS. A batch gating while it pushes finds main moved and
re-gates once. `test/capture-conflict-stub.sh` and `test/retake-main.system.test.ts` prove both halves.

A landed commit keeps its jj change id. `stage()` fast-forwards a line cut from the staged tip and rebases any other. A line stacked on one staged before it
(it contains that line's tip) adds only its own commits, so a linear stack is one batch, one gate and one push
(`test/stacked-batch.test.ts`);
`git rebase` drops jj's `change-id` header, so `carry_change_ids` writes it back on each replayed commit (matched to its
original by author, date and message). jj then reads the landed commit as the same change as the workspace's original
instead of a stranger beside it. `test/change-id-carry-stub.sh` proves it.

## Configuration

Nothing is derived from a home directory: every location comes from two files `setup-lander.ts` writes from explicit
flags, or from an explicit variable. A missing file or key is an error that names `setup-lander.ts`.

1. **`lander.conf`, one per lander host** (`node tooling/land-queue/setup-lander.ts --config <path> --clone … --wt … --main-wt … --gates …
   --gate-logs … --test-map … --known-reds … --flakes … --gates-file … --shard-hosts …`, optional `--vitest-cache`,
   `--cache-env`, `--path`, `--shard-remote-root`, `--shard-remote-path`, `--shard-remote-tmp`). `land-git.sh`,
   `shard-unit.ts` and `rerun-alone.ts` read it through `LANDER_CONFIG`, which the queue passes on every run. Values
   are written shell-quoted, so a remote PATH like `$HOME/.nix-profile/bin` expands on the shard host. Without it,
   `land-git.sh` answers `HOST_FAILED missing-config: …` per line and the queue requeues the batch elsewhere.
2. **`landq.conf`, on the queue host** (`node tooling/land-queue/setup-lander.ts --queue --config <path> --fleet … --state … --repo …`, optional
   `--delete-landed`, `--main-check`, `--retake-main`, `--stats-cmd`, `--never`, `--origin`, and one `--host
   <name>[,ssh=<alias>][,config=<lander.conf there>][,cmd=<land-git command>]` per candidate, in failover order).
   `landq.sh` reads `LANDQ_CONFIG`, else `landq.conf` beside itself. The probe reports `missing-config` (no `config=`,
   no file there, or a key missing) and `missing-scripts` (the `cmd=` script, or a gate helper on main) and skips that
   host.
   `--main-check tooling/land-queue/main-check.ts` also needs `--main-check-wt` and `--main-check-out` (a worktree
   and a run folder on the first host, which main-check owns), optional `--main-check-reserve <shard-hosts regex>`,
   `--main-check-leads "<session> …"`, `--main-check-notify <log>` and `--main-check-total-minutes <n>` (90). After every push `landq.sh` starts it with
   `LANDQ_CONFIG`; it records the whole `unit` project on main and installs the first host's test map (`sha`,
   `dependencies.json`, `reads.json`, `results.json`) and known reds. A config it cannot use is named in
   `<fleet>/main-check.log` with the flag that fixes it, and every gate's verdict says `test map N commits behind main`
   once the map is more than `LAND_MAP_STALE` commits (20) old, or names a map with no sha or an unknown one.
   A worktree that exists but is not a usable git checkout (the clone pruned its registration and left the directory: `fatal: gitfile does not point to a valid repository`) is removed and added again, never trusted, and the shard's previous `tests.log` is deleted first so a run that died before the shard can never install another run's record; the failure names the step that ended it (`rc=128 reason=…`) and the record stays as it was.
   It competes with nothing. Its shards start no new test file while a landing gate holds their host, and go on when the
   gate ends: a gate starts at once, and at most the files already running end beside it. So the lander joins a run it is
   needed for even while it lands. One check has 90 minutes in all, the time under gates included. Past that it ends as
   `CUT`: a `NOT RUN` line and `<fleet>/main-check/not-run-<sha>.txt` name the files that did not run, the reds of the
   ones that did are rerun and told, and nothing is recorded, so no gate takes a file that did not run for a green one.
   One main-check runs at a time: `<fleet>/main-check/.lock` and `<main_check_out>.lock` on the lander hold the
   runner's pid, and a dead one is cleared. A TERM to main-check ends its run on the lander too; after a KILL its `ssh`
   client is left, and ending that one ends the run. A commit main has left by the time its tree is installed is skipped for the
   newest one. When a landing changed main-check itself, the running process ends after its commit and the consumer's next
   start runs the new code. The files of every red are
   rerun once, alone, on the quieter host before a red is written or told. Red twice, or no host for it: a known red, and
   `MAIN-RED` when it is new. Red first and green alone: no red, but a `FLAKY` line in `<fleet>/main-check.log` with the
   seconds of both runs and how often `<fleet>/main-check/flaky.txt` has named that test, so a race that only shows under
   load stays in sight. The rerun's output is `<fleet>/main-check/rerun-<sha>.log`.
   `main_check_hold_until=<ISO time>` in `landq.conf` (`--main-check-hold-until`; `2026-12-24T07:00` is the queue host's
   clock) holds this full run only: the system files and the static steps after a push go on. The log says `held until …`
   with the commits left unchecked, once per new commit; the consumer's first tick after that time checks the newest main.
   The key is read before each run, so it needs no restart, and one already going ends. A value that is no time holds
   nothing and warns. `MAIN_CHECK_IGNORE_PAUSE=1` runs now.
   `main_check_coverage_seconds=<n>` (`--main-check-coverage-seconds`, off unless set) runs up to that many recorded test
   seconds once more after each check, isolated, to note which functions each file executes. The selector then skips a file
   that loads a changed module and runs none of the change (`tooling/test-select/coverage-upkeep.ts`). It never changes the
   verdict, starts nothing while a gate runs, and delays the next check by its own length (15 minutes at most).
   `main_check_first_seconds=<n>` (`--main-check-first-seconds`, 1200 unless set, 0 turns it off) is the budget of a first
   round before the whole project: the tests the changes since the last checked commit reach, in the gates' own order
   (`cut-first.ts`). Those are the ones the landing gates cut at their 900 s, all landings at once. A red of it is rerun
   alone and told at once, with the landing that touched most of what the test was picked for (`most likely from …`, a
   guess, not a bisect). Its files do not run again: the whole run takes their results and ends with one record. Without an
   answer from the selector the whole project runs as before. The log line is `main-check <sha>: FIRST …`.
   A red of a complete run ends that file's stored passes on every `host` line (`pass-voids.ts`, `tooling/cache/README.md`
   Keys 4): the void goes over ssh into the store that host's `lander.conf` names and is read back. A host that does not
   return it is named in a `WARNING` and kept in `main-check/voids.pending`, which the next main-check writes first; after
   three days every pass it covers is too old to serve, so it is dropped. The notify log gets one `VOID-PENDING` line when a
   host starts to owe and one `VOID-DONE` when it stops. An incomplete run ends nothing. One red of a complete run is
   enough, a time limit whose rerun is green too: a flaky one costs its file one more run per host.
   `test/main-check.system.test.ts` and `test/map-age-stub.sh [<land-git.sh>]` prove both.
   `main-system.ts` is the nightly `system` project on main: it runs
   `node --run test:remote -- system --nightly-main --report <fleet>/main-system/report.json` on main's tip from its own
   worktree of `repo=` (optional `--main-system-workers <test-workers.json>`). The files go out as short runs in the hosts'
   queue ([how](../test-remote/README.md#every-system-file-on-main)). It writes the reds to `<fleet>/main-system/reds.txt`, merges them into every
   lander's known reds so a gate counts them as already red on main, and names new ones to the main-check leads and
   notify log; main-check carries the file into each rebuild. A file without an answer keeps the reds it had: the log line
   says `PARTIAL` and names it, `last-sha` stays, the exit code is 1, and the next start goes on with the runs still to do at
   the same sha while main moved at most `MAIN_SYSTEM_RESUME_LINES` (20) commits past it; after that it starts over at main's
   tip. A file that met the 10-minute limit alone is named as `needs splitting` and never counted as passed.
   With `main_system_workers=` in `landq.conf` (the opt-in), the consumer's tick also starts `landq.sh system-run` when
   that baseline is missing, older than `LANDQ_MAIN_SYSTEM_EVERY` (6 h), or main moved `LANDQ_MAIN_SYSTEM_LINES` (20)
   commits past `main-system/last-sha`; the run self-guards on its own `.lock` and `last-sha`, and a baseline that is still
   due after an INCOMPLETE or PARTIAL attempt is retried after `LANDQ_MAIN_SYSTEM_RETRY` (1 h), not after the whole window. Unset,
   nothing starts it.
   `main_check_leads=` names who hears of a red: `thread:<id>` is mailed through `notre`, any other name through `dshx`.
   `test/main-system.system.test.ts` proves it, and `test/main-check.system.test.ts` the loud warning a missing baseline prints.
   `post_merge=` (default `shadow`, `off`/`shadow`/`revert`) is X1's scoped post-merge backstop
   (`plugins/integration-queue/src/post-merge.ts` and the single moved-check plan `src/post-merge-plan.ts`). The consumer
   tick starts `landq.sh post-merge` every `LANDQ_POST_MERGE_EVERY` (300 s). The job reuses main-check's complete unit
   reds in `known-reds.txt`, subtracts `main-system/reds.txt`, and confirms a culprit on its parent and itself from
   main-check's recorded runs before acting. In `shadow` it only logs what it would revert (one `post-merge (shadow):
   would revert <culprit> on <tip> …` line in `land-queue.log` and `post-merge.log`) and appends the escape to
   `<state>/post-merge.jsonl`; no revert is called. A dependent later commit blocks it, names the incident owner from
   `main_check_leads` and says to hold dispatch for the check's inputs; `revert` reverts through a worktree, verifies
   the moved checks, publishes conditionally and halts past `LANDQ_POST_MERGE_RED_MINUTES` (30 min/day). `report.ts`
   reads the ledger into `postMerge.escaped`, `reverted`, `blocked` and `escapedPer100Landings`. The gate owns every
   moved check too until one family is rolled over; global guards stay pre-merge because M1 cannot scope their red.

| Variable                       | Meaning                                                                                        |
| ------------------------------ | ---------------------------------------------------------------------------------------------- |
| `LANDQ_CONFIG`                 | the queue config, default `landq.conf` beside `landq.sh`                                       |
| `NOTRECODE_FLEET_DIR`          | overrides `fleet` (`land-queue.log`, `land-remote.txt`)                                        |
| `LANDQ_DIR`                    | the queue's state; default `<fleet>/landq`                                                     |
| `LANDQ_BATCH`                  | lines per batch, over landq.conf's `batch=`; default every queued line; 1 lands one at a time  |
| `LANDQ_BATCH_SECONDS`          | predicted gate seconds one batch may add up to, default 900                                    |
| `LANDQ_LANDERS`                | overrides the host lines (tests); its hosts use the two variables below                        |
| `LANDQ_LANDER_CONFIG`          | the lander.conf path for hosts named by `LANDQ_LANDERS` / `LANDQ_LANDER`                       |
| `LANDQ_LAND_CMD`               | the land command for those hosts                                                               |
| `LANDQ_LANDERS_NEVER`          | overrides `never`; unset, the queue config's own `never=` line decides                         |
| `LANDQ_LANDER`                 | one fixed lander (overrides the list; tests use a fake)                                        |
| `LANDQ_NO_START`               | `1`: `enqueue` does not start a consumer (tests)                                               |
| `LANDQ_STACK_LINES`            | most lines of the other lane's batch a lane may gate on top of (2); `0` gates on main always   |
| `LANDQ_SELF_UPDATE_GATES`      | most gates that may still run when the queue updates itself (2); `0` waits for idle lanes      |
| `LANDQ_STATE`                  | overrides `state`, default `$LANDQ_DIR/state`                                                  |
| `LANDQ_REPO`                   | overrides `repo`, the bare repo the consumer fetches and pushes from                           |
| `LANDQ_ORIGIN_URL`             | overrides `origin`, used once to create that repo                                              |
| `LANDQ_BASE`                   | overrides `base`, the branch of origin the queue lands on (default `main`)                     |
| `LANDQ_MAX_SELECTED`           | seconds one gate may run, over landq.conf's `gate_seconds=`; default 600                       |
| `LANDQ_PROBE_TTL`              | seconds a cached probe result is trusted, default 600                                          |
| `LANDQ_DOWN_TTL`               | seconds a lander stays down after a batch lost its ssh, default 300                            |
| `LANDQ_MAIN_SYSTEM_EVERY`      | seconds since the last complete `main-system` run before the tick runs it again, default 21600 |
| `LANDQ_MAIN_SYSTEM_LINES`      | commits main may move past `main-system/last-sha` before the tick runs it again, default 20    |
| `LANDQ_POST_MERGE`             | X1 post-merge mode: `shadow` (default), `revert` or `off` (`post_merge=` in landq.conf)        |
| `LANDQ_POST_MERGE_EVERY`       | seconds between consumer post-merge starts, default 300                                        |
| `LANDQ_POST_MERGE_RED_MINUTES` | daily red-tree-minutes cap that halts a revert rollout, default 30                             |
| `LANDQ_REQUIRE_PUSH`           | `1`: also prove `git push --dry-run` on a candidate (not needed under C)                       |

`landq.sh` is a launcher for `plugins/integration-queue/src/landing-ledger-main.ts` (the plugin README, "The landing
queue CLI"); landq.conf's `checkout=` key (`node tooling/land-queue/setup-lander.ts --queue --checkout <dir>`, or `LANDQ_CHECKOUT`) names the
main checkout it runs from. The `plugins/integration-queue/test/fleet-*.test.ts` files cover what `test/landq-stub.sh`
used to: states, requeue caps, cancel, stale and unreachable owners, the heartbeat, budgets, lanes, lander failover and
the queue-host push of a verified commit (token, stale holder refused, main moved). `test/land-git-verify-stub.sh` checks that
`land-git.sh` prints `LANDED …` and never touches origin. `test/known-reds-record-stub.sh [<land-git.sh>]` checks that
triage answers a failing file from main-check's recorded run (its `results.json` `failed` flag and the sha beside the
map) instead of reinstalling and rerunning it on main, and still reruns a file no record saw or one a landing touched
since that sha. `test/budget-full-stub.sh [<land-git.sh>]` checks that a whole-project gate spends the same
`LAND_TEST_BUDGET` as a selection — the line's test files and the tree guards always run, the shortest of the rest fill
the budget, and the other files are `deferred` to main-check. `test/cache-plan-stub.sh [<land-git.sh>]` drives the real
`unit_tests` with no cache plan: a FULL-refused gate must hand the shard a readable file list (or none at all) instead
of the missing `selected.files` that refused every such gate as "shard plan failed" on 2026-12-08.
`test/refusal-repro-stub.sh` drives the real refusal path: the verdict names the staged sha and the exact red step, the
last 40 lines of the failing log land beside the gate logs, the gate record carries both, and `landq.sh status --json`
returns the same two fields for the refused entry.

## Land another repository

The queue lands any git repository with checks of its own: `land-project.sh` takes the place of `land-git.sh`. It replays
each branch's own commits onto origin's base branch, runs the project's one check command over the whole stack, splits a
red stack in halves until the culprit stands alone, and prints the same `LANDED` and `VERDICT` lines, so the consumer,
the push, the leases and the refusal notes are the ones NOTREcode uses. It needs git and bash on the lander, nothing of
NOTREcode in the repository.

1. On each lander, clone the repository and write its config; the queue puts `land-project.sh` at the `cmd=` path itself
   before its first landing there, or now with `notre landing install-scripts`:
   `node tooling/land-queue/setup-lander.ts --config <lander.conf> --clone <clone> --wt <worktree> --gates <folder> --gate-logs <folder> --checks "npm ci && npm test"`.
   The worktree is made at the first landing; ignored files such as `node_modules` stay in it between two gates.
2. On the queue host, give the repository a queue of its own, never NOTREcode's folder:
   `node tooling/land-queue/setup-lander.ts --queue --config <folder>/landq.conf --fleet <folder> --state <folder>/state --repo <folder>/git --checkout <NOTREcode checkout> --origin <url> --post-merge off --host <name>,config=<lander.conf>,cmd='bash <path>/land-project.sh'`.
   Add `--base <branch>` when it does not land on `main`, and `--gate-seconds <n>` when its checks take over 10 minutes.
3. `LANDQ_CONFIG=<folder>/landq.conf bash tooling/land-queue/landq.sh enqueue <branch>`, then `… landq.sh status`.
4. To see and land it from NOTREcode, name it:
   `notre config set integration-queue.queues '{"my-app":{"ledger":"<folder>/landq/ledger.tsv","repo":"<a jj checkout>"}}'`.
   A thread of that repository then lands through it, and the Landing queue panel and `notre landing … --queue my-app` show it.

The checks' exit code decides: 0 lands, 75 says the host is at fault (the lines are queued again), anything else refuses
with the first failing line, the staged commit and the command that reruns it. Two repositories on one lander take turns:
both scripts hold `/tmp/land-git.lock`. Not there: known reds, flake reruns, shards and the result cache, which read
NOTREcode's own checks. `test/land-project.test.ts` proves each of these on a scratch repository.

## Swap the lander

The lander is any host with a clone (its own ssh alias to GitHub), Node 24 and pnpm. Write its configs; the queue installs
the scripts:

```sh
scp tooling/land-queue/setup-lander.ts <host>:/tmp/setup-lander.ts && ssh <host> 'node /tmp/setup-lander.ts --config <conf> --clone <dir> …'   # its lander.conf
node tooling/land-queue/setup-lander.ts --queue --config <dir of landq.sh>/landq.conf … --host <host>,config=<conf>,cmd='bash <bin>/land-git.sh'
notre landing install-scripts --hosts <host>                                                   # or leave it to the next landing
landq.sh landers                                                                               # can-land <host>
```

No script is copied by hand (owner, 2026-12-24: no unversioned script drives anything). Before each landing the consumer
compares the hash of the land script on every lander, and of `landq.sh` beside landq.conf, with the versioned ones and
installs what differs on hosts no landing holds; `notre landing scripts` says which host is out of date
([the plugin README](../../plugins/integration-queue/README.md)).

`land-git.sh` runs `shard-unit.ts`, `rerun-alone.ts` and `set-budgets.ts` from beside itself when they are there, else
from the gated tree.
Do not copy `~/.config/notrecode/cache.env`:
a host without it gates uncached. A Linux lander cannot refresh the macOS-only TUI frames; its verdict says so.

A lander without GNU `timeout` (macOS) writes its own to `land-timeout/` beside its known reds and puts it on the
gate's PATH: a step that passes its limit ends with 124, with every process group under it (KILL after 5 s for what
ignores TERM). Before that no step on such a host had a limit. The next gate keeps the file while its text is
the same: macOS scans every executable it has not seen before, one at a time. `tooling/land-queue/test/own-timeout-stub.sh` proves it.

## Precheck before queueing

A refused gate costs a full landing slot (374 of 620 gate-minutes on 2026-12-07) and a helper roundtrip. So a line is
gated on an idle lander first, never on the live one:

```sh
node tooling/preflight/precheck.ts <branch>...   # the same stage, derived preflight, selected checks and tree guards
```

It picks the first candidate of `landq.conf` whose `/tmp/land-git.lock` is free, in the queue's own order
(`LANDQ_PRECHECK_FIRST` names one to try first, `LANDQ_PRECHECK_HOST` forces one, `never` is skipped), runs `land-git.sh` there with
`LAND_PRECHECK=1`, and prints the same verdict lines a landing prints: `PRECHECK OK <sha>` plus one `VERDICT` per line
(`precheck=1`), or the refusal. It prints no `LANDED` line, so the queue has nothing to push, and it never touches main's
known reds. Exit 0 every line ready, 1 a refusal, 2 no idle lander or config. Queue only after a green precheck
(`briefs/00-rules.md`); a red precheck costs one shard host's time instead of a landing slot.

## Delete branch on merge

When a batch is pushed, the queue host runs `node delete-landed.ts origin <line>…` from `$LANDQ_DIR/git` (the repo it pushed
from): each landed line's branch and its `autofix-<line>`, `agent-imp-<line>` and `relay-autofix-<line>` companions are
deleted on origin, like GitHub's "delete branch on merge" (owner, 2026-12-07). A refused line keeps its branches.

It runs beside the queue, which goes on to its next batch at once: it takes about a minute, and 57 of 172 pushes had a line
waiting for it (2026-12-26). One run at a time: the next waits up to 300 s for the one before it, on the kernel's lock of
`delete-landed.log.lock` (`flock`, or `lockf` on macOS), which a run that dies gives back. If it waited in vain, `land-queue.log`
says so, and the next run sweeps what landed. What the queue does meanwhile is safe: a branch pushed again under its name stays,
because origin's tips are read before the wait, and a line queued again stays, because the ledger is read again right before each
deletion (`KEPT …`, `SWEEP_KEPT …`). When either cannot be read, no landed branch goes in that run.

Branches origin no longer has are skipped, `main` never goes, and a failure is logged in
`$NOTRECODE_FLEET_DIR/delete-landed.log` without touching the verdict. `test/delete-landed.system.test.ts` drives it
against a scratch bare origin; deploy the script beside `landq.sh`, with `replaced.ts` and `local-names.ts`. With `delete_landed_jj=<jj checkout>` in landq.conf
(`node tooling/land-queue/setup-lander.ts --queue --delete-landed-jj <dir>`, or `LANDQ_DELETE_LANDED_JJ`), the same names' local bookmarks in that
checkout are forgotten once origin no longer has them (`FORGOT …` in the log); unset, local bookmarks are left alone.

Then the hook sweeps the pieces: a landed line is often a merge of many pushed branches, and only the merged line's name is in
the queue. Every other branch whose work main holds (merging it changes nothing, or each commit is there by patch-id or title,
the rule the queue page uses) is deleted too, leased on the commit that was judged. `main`, `keep/…`, every pull request's head
and the lines still open in the queue stay. Each swept tip is kept in the queue host's clone as `refs/landed/<branch>`; to put
one back: `git push origin refs/landed/<branch>:refs/heads/<branch>`. The log says `SWEPT <branch>@<sha> …`.

Last, it looks for replaced versions (`replaced.ts`): `l-x` once `l-x-2` was pushed. A branch goes only when each of its commits
is on one other branch that stays, as the same commit, or as one jj's evolution log shows it to be an earlier version of (the
log of the checkout `delete_landed_jj` names). Commit time never decides: a copy rebased later can hold an older text. Of a chain
only the last one stays, and it holds all the others. These never go: `main`, `keep/…`, a pull request's head, a line that is
queued, held, running or refused and waiting for its fix, another author's work, a branch a workspace stands on, and one whose tip
the hook has not seen in place for an hour. The tips are read again right before the push, which is leased. If the workspaces or
the refused lines cannot be read, none goes. What only looks replaced is logged as `LISTED <branch>@<sha>: … stays: <why>`.

A refused line stops waiting once the version that replaced it (same proof) is open in the queue: then it goes too.

With them go the lines withdrawn from the queue whose work nothing waits for: `landq.sh status` no longer lists them under
`stopped, not on main`, or lists each commit as `now in <seq>`. A line on `hold` keeps its branch until its work is on main, in a
queued line, or dropped with a reason, and so does any line while no comparison with main began after its withdrawal.
A line is often queued again under its name minutes later (12 at most on 2026-12-24), so it goes 15 minutes after the withdrawal,
and only when it was not committed to since. It also stays while it is the last branch with the work of one deleted earlier
(`keep/<branch>` in the clone, unless that line was withdrawn too). The exceptions above hold for it as well, the hour in place included. A gate that
pushed nothing runs this part too, so neither waits for the next push; while the queue is empty nothing runs it.

By default the proven ones are only named (`WOULD_SWEEP <branch>@<sha>: replaced by <newer>`). With
`delete_landed_replaced=delete` in landq.conf (`setup-lander.ts --queue --delete-landed-replaced delete`, or
`LANDQ_DELETE_LANDED_REPLACED`) at most 25 go in one run, each with a line `SWEPT <branch>@<sha>: replaced by <newer>; back: git …`,
the command that brings it back from the local branch `keep/<branch>` in the queue host's clone. A branch someone still needs under
its own name goes in `delete_landed_untouched=<branch> <branch>` (`--delete-landed-untouched`, `LANDQ_DELETE_LANDED_UNTOUCHED`): no
sweep deletes it. The queue reads landq.conf when it starts, so a change counts from its next start. `node delete-landed.ts --preview origin`
prints what both sweeps would delete and deletes nothing.

The last look is at the local names in the `delete_landed_jj` checkout that no remote has any more (`local-names.ts`): a branch
deleted on origin left its name there for good (1,771 on 2026-12-25). A name goes only when each commit main lacks has one on main
with the same title and the same patch. These never go: `keep/…`, a name with several versions, another author's work, one a
workspace stands on, one an open plan row names, one that holds what may be a thread's id, and one written or moved within a day.
Whatever cannot be read keeps all of them. A trigger or a question that waits on a name is not looked at.

Nobody has to start it: the hook runs after every push of the queue, on the queue host, and looks at the checkout `delete_landed_jj`
names there. For NOTREcode that is the Mac whose shared repository the threads use (landq.conf, read on 2026-12-25). A queue host
elsewhere never sees that Mac's names: then run `DELETE_LANDED_JJ_REPO=<dir> node tooling/land-queue/delete-landed.ts --preview origin`
on the Mac once a week, and to remove, the same with `DELETE_LANDED_LOCAL=delete DELETE_LANDED_SWEEP_SECONDS=0` in front (without the second it also deletes landed
branches on origin) and `origin none` instead of `--preview origin`.

By default the log only counts them (`WOULD_FORGET <n> local names`); `--preview origin` names each one. With
`delete_landed_local=delete` in landq.conf (`setup-lander.ts --queue --delete-landed-local delete`, or `LANDQ_DELETE_LANDED_LOCAL`)
they are forgotten, after name and commit are written to `delete-landed-forgotten.tsv` in the git folder of the queue host's clone.
To put one back: `jj -R <dir> bookmark create <name> -r <commit>`. The commits stay: jj holds each by a ref of its own, a name
whose commit has none is left, and without `git.abandon-unreachable-commits = false` in that checkout nothing is touched.

| Variable                              | Default   | What it does                                                                                                          |
| ------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------- |
| `DELETE_LANDED_SWEEP_SECONDS`         | `30`      | How long one sweep may judge branches; the next push goes on elsewhere. `0` turns it off                              |
| `DELETE_LANDED_BRANCH_BUDGET`         | `20`      | Past this many branches the log names them (`OVER_BUDGET …`) and `land-queue.log` points there                        |
| `DELETE_LANDED_REPLACED`              | `preview` | Replaced versions: `preview` names them, `delete` deletes them, `off` does not look; the lane sets it from landq.conf |
| `DELETE_LANDED_REPLACED_LIMIT`        | `25`      | How many replaced versions go in one run                                                                              |
| `DELETE_LANDED_SETTLED_SECONDS`       | `3600`    | How long a tip must have been in place before a replaced version goes                                                 |
| `DELETE_LANDED_REFUSED`               | `?`       | The refused lines, handed over by the lane, `-` for none; `?` is not known, and then no replaced version goes         |
| `DELETE_LANDED_LOCAL`                 | `preview` | Local names of landed work: `preview` counts them, `delete` forgets them, `off` does not look; from landq.conf        |
| `DELETE_LANDED_LOCAL_SETTLED_SECONDS` | `86400`   | How long a local name's commit must have been in place before the name goes                                           |
| `DELETE_LANDED_LOCAL_LIMIT`           | `100`     | A run that would remove more local names than this removes none and says so                                           |
| `DELETE_LANDED_WITHDRAWN`             | none      | The withdrawn lines nothing waits for, as `<branch>:<seconds>`, handed over by the lane                               |
| `DELETE_LANDED_WITHDRAWN_SECONDS`     | `900`     | How long after its withdrawal a line's branch stays, for it to be queued again                                        |
| `DELETE_LANDED_TIPS`                  | none      | Origin's branches as `git ls-remote` printed them when the lines had just landed, from the lane; `?` is not known     |
| `DELETE_LANDED_LEDGER`                | none      | The queue's ledger file, read again before each deletion; the lane sets it                                            |
| `DELETE_LANDED_UNTOUCHED`             | none      | Branch names, separated by spaces, that no sweep touches; the lane sets it from `delete_landed_untouched`             |

A fleet test run never adds a branch: `test:remote` sends its commit to the host's own store as `refs/runs/<id>`.

## Gate records

Every gate leaves one JSON line in the lander's `~/fleet/gates.jsonl` (`gates.ts`, schema `GateRecord`): the lines it
covered, the verdict and commit, the gate's and each task's seconds, the unit mode (`selected`, `full`, `nothing`) with
the refusal reason and every path that decided it, what the selection added beyond the record, the paths answered by
their package's tests because nothing traced them (`fallbacks`), each shard's host, workers, files and seconds, cache
hits, flakes, new reds and where they reran. `land-git.sh` computes it with `gates-main.ts record` from the staged tree and
prints `GATE_RECORD <json>`; the consumer appends that line to the lander's `~/fleet/gates.jsonl` after it pushes, so a
gate that never lands records nothing as pushed. The verdict carries `SLOW <n>x the 7-day median gate (<median>)` when
the gate took over 1.5 times the median of the previous seven days' gates in the same mode (at least five of them). The
consumer mirrors the file to `$LANDQ_DIR/gates.jsonl` after each batch.

A refusal names every red step at once (`gate=<first red step> reds=<step>,<step> first=<line> | also red <step>: <line>`): `gate=` stays the first one, which the ledger and the stats read, the repro reruns each red step and the kept tail shows each under a `== <step>` header (2026-12-13: one line was refused eight times in an hour, once per cheap step the same gate had already seen red; `test/all-reds-stub.sh`). A single line keeps its test run when a cheap step is red (`LAND_FAIL_FAST=batch`, the default; `always` ends the slow steps for every gate as before), so its test reds join the same refusal; a features red beside a generator red is repaired with it (`derived_fix` checks features again). A repair that commits a `.ts` file is typechecked again on the committed tree before the push, and a red there refuses the line; the note says `typecheck ran again in <n>s` (2026-12-23, 3195: a regenerated `plugin-islands.gen.ts` did not typecheck, and the typecheck had passed on the tree before it; `test/derived-preflight-stub.sh`). When typecheck or lint is red, those test reds are not rerun, neither alone nor on main: no repair clears either step, so the line is refused anyway. main-check's record and `flakes.txt` still sort them, and the note says `<n> red(s) not rerun alone, <step> refuses the line anyway` (2026-12-17: 9 of the last 15 gates that reran reds were refused at typecheck or lint, 1 166 s of reruns; `LAND_TRIAGE_SKIP=off` reruns every time; `test/triage-skip-stub.sh`).

The scoped re-gate (land-10x R5, `LAND_REGATE=1`, off by default; owner 2026-12-13: a refused line must never pay for a full re-gate): a refused batch of one leaves a record beside the gate folder (`<gates>-regate/<branch>.json`: the refused tip, the steps that were red, ended early or untested, the failing test files). The next gate of that branch on the same host asks `plugins/integration-queue/src/landing-regate-main.ts plan` for the fix (the refused tip merged onto today's main, against the tree staged now) and runs the red steps plus the steps whose declared inputs the fix touches; the rest are reused and count green. A green lint the fix touched runs oxlint on the changed files, knip, and `plans:check` when a plan moved; a green fmt checks the changed files; the unit selection reads the fix instead of the whole stack, plus the files that failed. A requeue that only rebased reruns the red steps alone; a fix through the toolchain (`package.json`, the lockfile, a tsconfig) and anything the planner cannot read get a full gate. The verdict says `regate <mode>: ran … reused …`. `test/regate-stub.sh` proves the gate side, `plugins/integration-queue/test/fleet-regate.test.ts` the planner. A refusal after a repair of generated files reuses nothing: the refused tip still holds the stale file, so the next gate is whole.

A gate records the failed tests it _accepted_ apart from the ones that passed (F1): `plugins/integration-queue/src/flake-decision-main.ts`
decides each failed test (the same configuration rerun passed it, a quarantine entry covers its exact signature, the base
reproduces it, or it is this line's own red), the shell appends one `waived=<signature>|<test id>` token per acceptance,
separated by `;;`, and `parseWaived` keeps them in the record's `waived` array. An older line has none, which decodes as
no waiver. A waiver is a known doubt, not a pass: the escaped-regression metric counts the line if that signature later
causes a revert. Wired shadow first (2026-12-14): `land-git.sh`'s triage has the gate's own run and the rerun write
vitest's JSON (`--reporter=json --outputFile.json`), puts that pair to the CLI and logs its verdict beside the gate's
own `flaky=N` (the note, the refusal line and `select.note`); the CLI reads a vitest report directly, so the shell never
re-implements the failed ids or the frames. Nothing reads the verdict yet: no `waived=` token and no rc. `test/flake-shadow-stub.sh`
proves the wiring; a run that left no report (sharded, cache-served, rerun alone) says so instead of guessing.

A refusal also carries what a helper needs to fix it without an ssh roundtrip (after land's `repro`): the verdict ends with
`repro=<sha> <command>`, the staged commit and one command that installs then reruns exactly the red step (the failing test
files, or `node --run lint` and its siblings for a static gate), and the record keeps it as `repro{sha,run}` beside
`tail`, the failing log's last 40 lines (ANSI stripped, 200 columns each). `landq.sh status --json` splices both fields
into the refused entry from the gate record it mirrors, so an agent reads the refusal and the repro in one call.

A ledger row keeps the verdict's first 300 characters; what a longer verdict says after them follows as notes behind `…; `:
`regate <mode>: ran …, reused …` and, last, `repro=<sha> <command>` (`plugins/integration-queue/src/landing-row-notes.ts`).
What tells two reds apart (the held-line guard, `report.ts`) reads the row up to that mark, since the notes name a commit.

```sh
landq.sh stats [--days 7] [--json]   # p50/p90 per task, the full-run rate and its reasons, regressions, slow gates
node tooling/land-queue/gates-main.ts backfill --log land-queue.log --file gates.jsonl   # older gates, from VERDICT lines
```

The backfill reads the verdicts that carry a gate time (2026-12-06 evening onwards), stamps each with its batch's
`=== <time> git-batch` header and folds a pushed batch into one record. On 2026-12-07 at 10:17 it found 99 gates: p50
4m44s, p90 9m25s, 70 % of them the whole unit project (added 29, toolchain 24, unrecorded input 14, deleted 2).

## The honest refusal report

The refusal numbers used to come from an unversioned script over the same three files, and two holes made them unusable
as a baseline: a row the queue writes as `refused` may hold no verdict at all (a timeout, a host that answered nothing, a
commit the push never received), and a line enqueued again after a refusal writes a second `refused` row for the one
submission. `report.ts` reconciles both before counting anything: every gate entry gets one terminal verdict, a requeue is
an attempt of one submission, a hold is a hold, and an abandoned line is an abandoned submission counted apart.

```sh
node tooling/land-queue/report.ts --state <queue state dir> [--reds <dir>] [--since <time>] [--until <time>] \
  [--files <tsv>] [--ops <queue-ops.log>] [--gates <gates.jsonl>] [--offset <+HH:MM>] [--json | --rows]
```

**The `--state` contract.** The report reads a directory, never a path of its own, and never writes:

1. `ledger.tsv` (required) — `<seq> <time> <branch> <state> <detail>`. `state` is the queue's own: `queued`, `running`,
   `pushed`, `refused`, `host-failed`, `cancelled`, and `held` for a queue that parks a line. `seq` names an entry, so a
   requeue writes a second `refused` row under the same `seq`; the report keys rows by their line, not by `seq`.
2. `gates.jsonl` (required, or `--gates`) — one `GateRecord` per gate, through the Schema `gates-main.ts` writes: it names
   the batch a refusal belonged to. A record written before `repro`/`tail` existed does not decode and is counted as such.
3. `queue-ops.log` (required, or `--ops`) — `<iso> QUEUED|REPLACED <id12> <branch>`, the commit each enqueue carried. A
   changed-files table (`--files <tsv>`, `<id12>\t<paths>`) turns it into what a line touched; without it no culprit, no
   selection recall, and `red already on main` reads proximity alone.
4. `known-reds.txt` and its `known-reds.txt.bak*` snapshots (optional, `--reds` when the queue mirrors them below its
   ledger) — `main <sha> <time>` then `red <test file> > …`, the only record of which reds main carried on which sha.
   `flakes.txt` beside them names a test that passed on the retry.
5. `post-merge.jsonl` (optional) — the X1 backstop's incident ledger, one JSON row per escaped post-merge red with
   `escaped`, `reverted` and `blocked` fields; the report counts them into `postMerge.escaped`, `reverted`, `blocked`
   and `escapedPer100Landings` (reverts also add to `interventions.postMergeReverts`).

A missing required file is an error naming the path and the flag that points elsewhere, never an empty result. `--since`
and `--until` take `YYYY-MM-DD` or `YYYY-MM-DD HH:MM:SS`; the ledger, gates and snapshots write the queue host's wall clock
and `queue-ops.log` UTC, so `--offset` (default `+01:00`) is how the two are read on one clock.

**The four metrics.**

1. **Refusal rate** — refusals / (refusals + pushes), with the old classifier's class table (its labels and its rules,
   ported into the repo) and the class's share. `raw` keeps the old denominator (every `refused` row, requalification
   off) so the two can be compared; `reconciled` drops the no-verdict rows and says how many.
2. **First-attempt pass rate** — the share of original submissions whose first attempt pushed, overall and per cause: for
   each class, the submissions whose first attempt it refused, how many landed, how many went green on the next attempt,
   and how many were abandoned.
3. **Refusals per landed line** — every refused attempt over the landed lines of the window.
4. **Interventions per landed line** (the headline) — refusals + intake rebases + post-merge reverts, each counted once and
   attributed to the line it landed on, over the landed lines, with the median repair time (a landed submission's push
   minus its first refusal). Beside it, **original submissions needing intervention**: a submission with at least one
   refused attempt, once, however many attempts. Work moved to intake or post-merge is charged here, never counted as a
   saving, and a refusal of an abandoned submission is listed apart instead of charged to a line that never landed.

Holds, requeues (an attempt after a refusal or a no-verdict) and abandoned submissions are listed separately. A held line
is a hold, never a refusal, and it is neither landed nor abandoned.

**Incidents and selection recall.** A red snapshot opens one incident per red and the next snapshot closes it, so a main
red is one incident and not N refusals. Each incident carries its first and last red sha, the refusals it caused, the fix
that touched the same inputs, and an origin from named evidence: `selection-miss` (a queue push in the 6 h before it
touched the red's test or package), `direct-push` (the red's main sha is no queue push's commit), `flake` (`flakes.txt`
names the same test within 12 h), `environment` (a host-failure marker beside the red — none in this state), else
`unknown`. A gate-green line with a known culprit is a **selection miss** and names the input or check its selection would
need; an incident with no such line is listed as escaped, never blamed on the selection. Without a snapshot a red
discovered on two refused lines is still one incident, marked `two-lines`, with its first red sha and culprit unknown.

**What it refuses to fake.** Any metric this state cannot answer is named in `unverified` (holds, intake rebases,
post-merge reverts, escaped regressions, gate percentiles) rather than printed as a zero it never observed, and every
place the report and the old classifier disagree is named in `discrepancies`: the requalified no-verdict rows, the
fingerprint cut, the proximity windows, the enqueue-time file attribution.

Golden check on the 2026-12-13 21:50 state directory: `--since '2026-12-11 00:00:00' --until '2026-12-13 21:50:00'`
printed the known split exactly — 290 refusals, 340 pushes, 46.0 % — and the class table of `refusal-drop/plan.md`
(72 / 55 / 52 / 44 / 41 / 14 / 5 / 7) row for row against the old `classify.mjs --rows`. On the same window, reconciled:
238 refusals out of 578 entries (41.2 %, the 52 no-verdict rows removed), 0.70 refusals per landed line, **0.48
interventions per landed line** with a 1h29m median repair, and 150 of 418 original submissions needing an intervention.
The 25 reds a snapshot carries with no refusal in the window are named; the incidents without a snapshot are `two-lines`
and their first red sha stays unknown.

## A static step runs only when the batch reaches it

Before the steps start, `land-git.sh` hands the batch's changed and deleted paths (`git diff --no-renames $BASE HEAD`)
to `gate-steps-main.ts` (planner: `gate-steps.ts`):

1. A static step (typecheck, fmt, regen, map, features) whose declared paths in `tooling/land/gate-inputs.ts` no changed path
   touches is skipped: rc 0, 0 s, named in the gate note (`steps: skipped …`).
2. A lint that runs runs only the `lint-all` steps a changed path reads (`--steps`), and oxlint reads only the changed
   files (`--oxlint-files`); a change to `.oxlintrc.json` or `tooling/antislop/` lints the whole tree, and a deleted file
   runs every whole-tree step. `lint-all` prints each step's seconds (`lint steps: …`).
3. The system step drops its always files (the CLI bundle smoke) when the batch changes only unit tests, plans, skills,
   CI or root notes; with no reached system file either, the step is skipped.
4. A toolchain path (a manifest, the lockfile, the workspace file, the Node pin, a root tsconfig) runs everything, and so
   do a regate, `LAND_STEP_SELECT=0` and a planner that cannot answer. Main's CI runs every step after the push.

The typecheck narrows itself to the changed packages and their dependents (`tooling/typecheck/affected.ts`) and regen to
the generators whose inputs moved, so neither needs a second rule here. Measured on the last 10 gates (2026-12-17): every
one touched `plugins/` or `apps/`, so all six steps still ran; lint dropped 2-4 of its 7 steps on 8 of them and oxlint
read 2-39 files instead of the tree. The static steps run beside the tests (134-283 s) at nice 10, so the gain is lander
CPU for the unit shard, not gate wall time.

## The first tests start before the selection answers

The floor (the tree guards and the test files the line changed) needs no selection, so `unit_tests` starts it at once and
selects and plans beside it; the other hosts' shards start as soon as the plan is known, and this host's own shard waits
for the floor (`SHARD_LOCAL_AFTER`). A file the early floor could not know (a tree guard or a test file of the
line over `--max-file`) runs right after it, uncut and beside those shards; one it already ran does not run twice. The deadline may end the rest only after the floor passed and the selection answered. A cut reads what the
rest had printed by then, the round or run still going included (`rest_logs`), so a red it had shown refuses the landing; `test/gate-cut.test.ts` proves it. In two gates
read by their file times (2026-12-23) the floor had waited 69 s (m1) and 74 s (cachyos). `LAND_FLOOR_EARLY=0` restores the
old order. `phases.tsv` in the gate's kept logs has one `<epoch>\t<phase>` row per phase: start, floor, floor-end,
selected, planned, floor-late, shards, shards-end, rest, then steps-end, triaged and gates-end for the time after the
slowest step. The selection and the cache plan read a copy of the record (`node_modules/.land-record`, named by
`LAND_TEST_RECORD`), because the floor writes Vitest's own beside them. `test/floor-early-stub.sh [<land-git.sh>]` proves the order and
that a red in any part refuses.

The lint of a gate on the changed files leaves its rule tests (`boundaries`) to that floor, so each runs once. Before the
verdict, `boundaries_owed` runs every one that no green floor holds on the tree that lands: the floor did not run it, was
red or cut, or a repair commit came after it. A red there refuses the line at lint.

A changed test file that calls `skipIf` or `runIf` may skip the very case the line changed on the gating host, so it also
runs on another host that answers: with the other shards' files, or alone beside the floor of a gate that does not shard.
A red there refuses. When no other host runs it, the verdict's note names the file and leaves it to main-check, which
runs such a file where its cases run. Only the line's own files travel, never the rest of the floor.

The guards of a gate are the gated tree's own list (`plugins/project-checks/src/tree-guards.ts`), read once into
`<gate>/guards.txt`. A list that does not load refuses the line. No host keeps a copy.

## A red is rerun on main and alone at the same time

After the steps, `triage` asks two questions about a red main-check's record and `flakes.txt` do not answer: does main have
it (a rerun in the main worktree), and does it pass alone (`rerun-alone.ts`)? Both reruns start together. The first answer
that excuses every red ends the triage and stops the other rerun; a refusal needs both answers, and `landq.deadline` ends
either wait with the red kept. A rerun on main nobody needs any more stops its tests at once, but finishes its checkout or
install, so the worktree stays usable. In the 196 gates of 2026-12-19 to 2026-12-23 every wait over 30 s after the slowest
step, among those with kept logs, held a rerun or a derived repair. `test/triage-beside-stub.sh [<land-git.sh>]` proves the
order and the verdicts.

The triages after the steps share `LAND_TRIAGE_MAX` seconds (180, `0` = no cap). At the cap a red that neither main's record
nor a finished rerun excuses refuses the line, named as not triaged; the rerun on main goes on, so the next gate finds its
answer. A gate, and the after-push system run, set `NOTRECODE_HEAVY_QUEUE=off`: without it both reruns of a system file met
the machine's queue for heavy runs, which has one slot when memory is short, and the second could wait for the first
(2026-12-23, m1: the second began 209 s late, one second after the first ended). What bounds them instead: one gate per
host, one rerun on main at a time, and fixed workers (one for the rerun alone, two for the one on main).

### A red that is true on one host only

The rerun alone tries this host, then another one with what stayed red. A test that fails alone here and passes there is not
a flake: the verdict names it (`HOST RED 1 fails alone on m1, passes on cachyos`), it does not refuse an unrelated line, and it
never enters `flakes.txt`, so every gate that meets it reruns and names it until it is fixed. When the line changed that test
file, or the `X-stub.sh` beside an `X.test.ts`, the other host's pass does not clear it; a change to any other file the test
runs is not seen. The last run that held the file is the pass, so a host that skipped the red case is never named as the one
it passes on. The gate prints one `HOST_RED <red on> <passes on> <id>` line per test; the queue puts it in the pushed
ledger row and, once per test and day, in the `main_check_notify` log as `MAIN-RED (host m1) <id> passes on cachyos, <day>`.
A rerun the deadline stops decides nothing here, and neither does the system gate's, which runs on one host only. A flake `flakes.txt` excuses without a rerun is written there as
`line=known:<line>`: only a rerun that passed starts a new window of `LAND_FLAKE_DAYS`. Landing 3249 (2026-12-23) had three such rows for
10 s time limits on the cachyos shard, which would have renewed their own excuse.

## A line's files are formatted before the steps start

A red format check used to start the repair of generated files after the last step: 27 to 66 s, for a formatter that takes 0.2 s
on the line's files. `format_line` runs the gated tree's own `oxfmt` right after the install, on the files the line (or the
batch) changed that the `fmt` script covers, and commits what it wrote as `chore(derived): format what the line left
unformatted`. Everything after it, a re-gate's plan included, reads the formatted tree, and the verdict says `formatted N
file(s) before the steps in <sha>`. It never refuses a line: with no `oxfmt`, or a file it cannot read, the tree stays as
staged and the steps judge it. Generated files keep their own repair (`derived_fix`). `test/format-first-stub.sh` proves it.

## A lander command that dies is asked again

The gate asks `lander-main.ts` which reds are new, which steps to retry, which files are left to run. A host out of memory
kills those commands too, and their empty answer read as "none": the line was refused for the host's kill, or pushed with a
red or a skipped file. `ask` runs such a command a second time, and when it dies again the gate ends `HOST_FAILED` with the
command and the host named; the queue requeues the line twice, then refuses it as any host failure. Use `ask` for a new
command whose empty answer could push or refuse a line. `test/lander-crash-stub.sh` kills each of them.

A gate the kernel ended for lack of memory (exit 137) ends with everything it started, and the next gate takes over its lock.
Its lines are requeued once. At the second time they are refused with words that say it was no red: enqueue them again when
fewer runs use that host. It counts toward no other limit.

## A line is landed only when its commits are in the tip

`stage` notes each line's commits (author, time, subject: what a replay, a change id and a work stamp all keep) and those git
dropped at the replay because the tree already held them. Before `LANDED`, `lines_in_tip` looks for every other one in the
tip. A tip that lacks one is not pushed, whatever lost it: each line of the batch ends `HOST_FAILED lost line: …` with the
line and the first lost commit named, and the queue requeues them. Before 2026-12-23 a change-id step that died staged nothing for its line, the next
one was replayed without it, and both were called landed. `test/stacked-batch-stub.sh` (`lost`, `kept`) proves it.

## The system step fits its wall and stops at its deadline

`tooling/land-queue/system-plan.ts` picks the system files a gate runs. The always files (the CLI bundle smoke) and the
files an earlier gate of the line saw red run whatever the wall. The system files the line itself changed come next, packed
longest first over `LAND_SYSTEM_LANES` (4) workers inside `LAND_SYSTEM_WALL` (300 s). The files the line only reaches
start when those have ended and get `LAND_SYSTEM_REACHED` (180 s) of the same wall: those a kept gate refused a line for
(`system.new`) first, the latest gate in front, then the cheapest, and they run in that order. What does not fit waits
for the run after the push (next section): a reached file is named in the gate note, a changed one as
`untested N system file(s) this line changed`. A file costs its slowest of the last three runs the lander's book
(`$HOME/fleet/system-durations.tsv`) keeps, times `LAND_SYSTEM_CONTENTION` (1.4: the unit and static steps share the
host); a file the book never timed costs the book's 75th percentile, and a moved file keeps its old path's price. The run after
the push writes its times to the same book, so a file left out for a guessed price has a real one the next time.

The reached files (`system-reach.ts`) are all system files that import or name a changed file themselves, by path or by
package name. A file that gets to a change only through others is picked when at most three do; the verdict counts the
rest and `system.reach.log` names them, after the count per change. Landing 3947 (2026-12-25) left out all 29 system files that import what
it changed, because more than three led to each change.

A file counts as changed only when the test itself did. `system-own.ts` parses the file before and after the line: when
only its path or its module specifiers differ (`import`, `export … from`, `import(…)`), it is planned like a reached one.
Everything else is the line's own: a changed assertion or comment, a path in a plain string, a file that does not parse.
2026-12-23, line 3151: a package move edited 70 system files, all of them ran first with no wall for 662 s, and the queue
cut the gate.

The step runs its floor (always files, earlier reds, the changed files the plan kept) to completion, then the rest. The
rest is stopped `LAND_SYSTEM_REACHED` seconds after it started, `LAND_SYSTEM_DEADLINE` (default `LAND_GATE_DEADLINE`,
300 s) after the step started, or when the queue writes `landq.deadline`. The gate then lands with `untested N system
file(s)` and their names (all in `system.unrun`), which the run after the push takes. A red floor still refuses, and
the rest runs beside it all the same: in landing 3962 (2026-12-26) a floor test failed, passed when it ran alone, and the
gate landed with 35 planned files never started and named nowhere. 2026-12-18, PR #36:
before this, a plan priced at 300 s ran 432 s and every chunk lost three gates to the queue's 600 s kill.
`test/system-deadline-stub.sh [<land-git.sh>]` proves the cut and the floor's wall against the real `gates()`.
This stub and `test/gate-floor-stub.sh` end with the test run that started them (`test/stub-watch.sh`, proven by
`test/stub-watch.test.ts`).

A red system step reruns its red files alone, shortest first by the same book, so the queue's deadline leaves the fewest
without an answer. A file whose recorded time is over what is left of the cap is not started: its red stays, and the note says
"not rerun, too long" with its time (line 3280, 2026-12-24: 517 s against 180). A file the rerun finished is answered, the others stay red and the note names them (line 3154,
2026-12-23: a 97 s file ran first and left no time for two short ones; `test/triage-beside-stub.sh`).

A test may edit a source file on purpose and put it back at its end; a stopped one does not. So the gate restores the
checkout to the gated commit once the steps have ended and after each rerun, before anything else reads it, and its note
names the files (line 3280: the hot reload test's edit reached the owed tree rules, which refused a clean line).

## The test files a gate left out run right after its push

A gate writes every file it did not run to `cut.files`, in the order `chooseDeferred` gives (`deferred-choice.ts`): every
system file (`own`, `cut` and `reached`, and any `*.system.test.ts` whatever its kind) first, then the other left-out
files closest to the change first, at most `unitLimit` (300) of them, then `skipped<TAB><file>` rows for the rest. The
cap always holds, and it applies to the linked files too. Files with no known link (`unit` rows, from `unrun.files`)
compete for those places only with `LAND_RUN_CUT_FIRST=1`; without it they are written as `unit` rows and are never queued.
The closeness order is `direct.unrun`, `moved.untested` and `failed an earlier gate`, then `joins` and `changed`, then
`traced` naming a path outside a `package.json`, then `probed`, then a test in a package the landing changed, then
`traced` only through `package.json`, then the other `links` kinds in their order, then the rest; ties keep the old kind
order. A path is written once, with the first kind it could have. If the chooser fails the gate keeps the uncapped list
and prints one `land-git: WARNING` line. It also writes the system part to `system-deferred/<gated sha>` beside the
lander's known reds.

After a push the consumer starts `main-check.ts --deferred-system` (`landq.sh deferred-system`), and starts it again
every 60 s while a list waits. It reads the lists of every lander, keeps those whose sha is on main, and runs each file
once on main's tip. It uses one lander at a time, only one that gates nothing, never one named by `never=` or `spare=`,
never one named by `main_check_deferred_never=` (one optional line of the queue configuration, which leaves a lander out
of this run alone and moves no gate), and at low priority in its own worktree. `main_check_hold_until` stops the full
unit run only: the deferred run goes on. When those settings leave every lander with a `config=` out, the run says so
once a day, naming each lander and the setting that excludes it (`no machine may run the after-push files: ...`), and
never says it when a lander is only busy or unreachable.

The list holds every system file the gate left out plus at most the 300 closest other left-out files, and `skipped` rows
naming the files cut from it. A skipped file is never queued, run, done or green, and stays readable per landing: on collecting
a list with skipped rows main-check writes their names to `<fleet>/main-check/system-deferred/not-run/<sha>.txt` and its
log line for that sha says how many were not run and where the names are; a list with only skipped rows left counts as
finished and its list file is removed, but that names file stays. Unit files run through the signed pass store in
`tooling/cache`: one that already passed on the same content is not run again (`cached`) and leaves the list; an answer of
the store that names no misses, or that looked at fewer files than it was asked about, caches nothing and every unit file
runs. A `system` file is never cached there, so it always runs.

The run is capped at `main_check_deferred_seconds` recorded test seconds per day (default 25200, seven worker-hours). It
is a safety stop, not the normal case. Calculated, not measured, from the ready gate logs of 2026-12-27 (104 logs, 107
pushes): the always-run part is 6.06 worker-hours after removing repeats, 2.00 of near unit files and 4.06 of system
files (0.20 own, 3.86 reached), against 9.20 recorded worker-hours for one full system run. That busiest day fits with
0.94 h to spare, so a file a push leaves out still runs. A day around a tenth busier starts to leave reached system files
over, and those are named, never silently dropped.

A file over the limit is named `over-limit` and not run. It stays on its list and is never counted as passed, and a file
never leaves a list without running. When a day reaches the limit it starts nothing more and asks no lander, so a start
every minute costs nothing: the files that wait are named once that day, in plain words (`N file(s) left, nobody runs
them today`), and marked in their list files with the day as a fourth cell. They run first on the next day, before newer
files of any kind; a list file without the mark still reads. A start that fits nothing books the rest of that day as
used up, rather than preparing a worktree every minute for nothing.

A gate that starts stops the running file within seconds: the finished and cached files count, the interrupted file and
the rest stay on their lists for a free lander or later. A list nobody can take is named in `deferred-system.log`,
never dropped. A red file runs a second time: red twice is reported to `main_check_leads=` against the landings that
left it out, red once is logged as flaky. The run after the push does not revert anything.

A file the `system` project does not collect is never reported as red (2026-12-23, 5d27939c: a quarantined file and an
acceptance one were). A quarantined file goes on no list and the gate note names it. An acceptance file runs here with
its own project, within the run's 600 s. A file that is quarantined by now, takes longer than that, or gets vitest's `No
test files found` is named `not run`, leaves its list and loses the red it had.

`test/deferred-system.system.test.ts` proves it with two fake landers.

## The rest starts with the files most likely red

`red_first` picks at most `LAND_RED_FIRST_FILES` (24, `0` is off) files and gives Vitest their order in `LAND_RED_FIRST`.
Those the early floor does not hold lead the rest (`late_to_rest`): the first files of an unsharded run, in the first
batches of the shards (`SHARD_LIKELY_RED` of `shard-unit.ts`). The files an earlier gate on this host refused a line for
(`red-before.files`) come next and lead the shards' first batches too, then the line's direct tests, then the others. Until 2026-12-24 they had a Vitest run of
their own between the floor and the rest. The deadline can cut them now, and never a tree guard or a test file of the
line. The verdict names one that was cut (`likely-red files not run: …`), and the lander leaves its name for main-check
(`unit-first/<sha>` beside the known reds). Its first round starts with those files, on the round's own budget
(`main_check_first_seconds`; with 0 they run in the whole project's own order), and the list goes once a record is whole. Without an early floor they lead the
floor. The others still run longest first inside each environment. A file scores for being changed, for sharing a folder or a name with a changed path, and for being red in earlier gates (`changed.files` and `tests.failing` under the gate logs),
more so when those gates touched the same paths; a slow file ranks after a short one. With nothing to score, today's
order stays. The gate still runs to its end: this shows a red sooner and makes the deadline less likely to cut it.

An unsharded unit run goes through the signed per-file cache, then runs its red files again plainly for their `FAIL` lines.
Both share one budget (`RUNTO`). A run cut off there names the cut-off in its log, runs nothing again and refuses the
step, even when triage excuses the reds it had named: the other files have no answer. A file red in the first run and
green in the second passes and is named in the select note as flaky. `test/unit-run.test.ts` proves both, and that
the triage of a cut-off step still books its seconds against `LAND_TRIAGE_MAX`.

A gate that lost a shard helper says so first in its brackets, landed or refused: `helper lost: emi after 0 files (<why>)`.

## A static step refuses only on a new diagnostic (M3)

A red static step does not by itself mean the line broke it: main may already be red in the same file (26 of the gate
refusals in the 3-day sample were lint, 8 fmt, 5 typecheck, 5 features). `static-diff` compares the step's findings on the
staged tree with the base's set and refuses only on a finding the base does not show.

The key is `(path, rule, normalized message, symbol)`, never a line or column: a diagnostic that moved because the line
added code above it is the same diagnostic. Each path is rewritten against the checkout root (`<ws>/tooling/x.ts`, so a
lander's absolute path and the repo-relative one are one finding), line and column numbers leave the message, whitespace
runs collapse, rows under `node_modules/`, `dist/` and `.tmp/` are not findings, and both sides sort by code point. A
multiset, so a finding the line repeats twice where the base has it once is one new finding.

| base's set for the step                                               | the step's scan                 | decision     | what the gate does                                  |
| --------------------------------------------------------------------- | ------------------------------- | ------------ | --------------------------------------------------- |
| known                                                                 | whole                           | new findings | `refuse`, naming each `path rule message`           |
| known                                                                 | whole                           | none         | `pass`; base-only findings are listed as `resolved` |
| known                                                                 | incomplete                      | —            | `unknown`                                           |
| not known (no record, or a record holding no diagnostic for the step) | any                             | —            | `unknown`                                           |
| any                                                                   | red but names no parsed finding | —            | `unknown`                                           |

`unknown` is never a pass: the caller keeps today's verdict (refuse on the step's red) and the printed `shadow:` line says
so next to the gate's verdict, which is what a shadow rollout measures before it enforces. Exit codes: `0` pass, `1`
refuse, `3` unknown (keep today's behaviour), `2` usage.

The base's set comes from the per-sha base-status record (C1, `plugins/integration-queue/src/base-status.ts`) or from a
captured base output when a preview or a lander kept the base's run. A record that holds no diagnostic for the step never
proves the step ran on that sha, so the decision is `unknown`, never green — the safe direction. A writer stores what
`--emit text` prints (one `step<TAB>path<TAB>rule<TAB>message` line each, so a record merged from several steps stays
attributable); the flat `file rule message` form a writer already holds is read too, its rule token selecting the step.

```sh
node tooling/land-queue/static-diff-main.ts --step lint --output "$G/lint.log" --base "$main" --state "$LANDQ_STATE" --root "$W"
node tooling/land-queue/static-diff-main.ts --step typecheck --output "$G/typecheck.log" --base-output "$G/typecheck-base.log" --root "$W" --emit json
node tooling/land-queue/static-diff-main.ts --step lint --output "$O/static/lint.log" --root "$W" --findings  # the writer's side
```

The parsers read what the steps print: oxlint's human and `--format=json` findings (antislop rules are oxlint rules), the
knip `over cap:` blocks of `lint`, `tsrs`/`tsc` `path(line,col): error TSxxxx: message`, `oxfmt --check`'s file list,
`regen --check`'s `stale:` list, the feature map's `✗ <kind>:` findings and `features:check`'s `✗ broken|cap` rows. The
gate's result-cache wrapper (`{task, key, ok, detail}`) is unwrapped; `detail: "stored"` keeps its findings in the result
store, so it is `unknown`. The tested fixture set is `tooling/land-queue/test/fixtures/static-diff/` (one real capture per
step, then a base/line pair per falsifiable case), driven by `test/static-diff.test.ts`.

**Who writes the record.** `landq.sh base-status` (`main-check.ts --static-only`), which the consumer starts when main's
tip has no record, is its only writer; main-check itself runs the units, the test map and the known reds, so a fresh tip
never waits for a unit run to get its record. A landing gate goes first: while one holds that lander nothing starts and
the consumer looks again every 60 s, and one that starts ends the steps within seconds (`give-way.sh`, the rule the
deferred system files follow); the next start takes main's newest tip. It runs the gate's own six commands on main's tip in its own worktree
(`tooling/land-queue/static-steps.ts`, in parallel and below a gate's test steps), lists their findings with
`static-diff-main.ts --findings` (one `step<TAB>path<TAB>rule<TAB>message` line each) and writes them three places: the
queue state's record for the hold (`base-status-main.ts write --source main-check --diagnostics`, on the queue host) and
the record beside every candidate lander's known reds (`<folder of LANDER_KNOWN_REDS>/base-status/<sha>.json`). The gate
runs on a lander, which has no copy of the queue host's state, so that copy is the one its comparison reads. A step
that could not run, or whose parser could not read its log, stores nothing for itself: the next gate answers `unknown`
for it, never green. The queue state's record keeps a diagnostic another writer stored for the same sha
(`BaseStatusRules.merge`), because main-check's known-reds seed and its static writer describe one tree a tick apart.

**The gate's shadow.** `land-git.sh` asks the comparison for every static step it saw red, after the derived repair so it
reads the logs the verdict reads, and logs the first line beside the step's refusal
(`…; static-diff lint: pass — 0 new, 3 resolved, 0 same`), the whole report in `<gate>/static-shadow.log`, and one
`m3 …` line in `<gate>/select.note` (`test/static-shadow-stub.sh`). A `pass` excuses the step: every finding was already
on main's record, so it is not in `REDS` and the gate note says `static red already on main: <steps>`. `refuse` and
`unknown` keep the refusal. `LAND_STATIC_DIFF=shadow` on the lander only logs (`test/static-excuse-stub.sh`). The base is
the nearest sha on main's first-parent chain (30 commits, `LAND_STATIC_CHAIN`) that main-check wrote a record for, and
the answer names it when it is not the base itself.

## Why a landing stays near three minutes

The owner asked for a batch of four to land in 3–6 minutes, not 6–20. What closed the gap, by seconds saved per hour of
work: the selector fills a recorded-seconds budget (`LAND_TEST_BUDGET`, default 900 s, about 75–130 s wall; `LANDER_TEST_BUDGET` in `lander.conf` sets it for one host) in tier
order — changed test files, tree guards, same-package tests, files whose source imports a changed module; what nothing
closer than a boot connects to the change stays out even with room to spare, unless `test_refill=on` in `landq.conf`
(`--test-refill on`) — and defers the rest to main-check, which names a
deferred red within about 15 minutes; a whole-project refusal spends the same budget; the gate leaves out what no moved
name reaches ([`--related`](../test-select/README.md), `LAND_RELATED=off` runs it) and names it in its log, and spends
the budget first on the files earlier gates refused a line for (`LAND_RED_BEFORE=off` keeps the usual order); long poles
move to the system project; known reds come from main-check's results for the tip instead of a reinstall and rerun;
typecheck, lint and regen run below the test steps (`LAND_STATIC_NICE`), since their p90 was contention for the same
cores. Taken from Ataraxy Labs' land: `repro` and the failing tail in every refusal, `untested` and the test lock,
`advise` (`test-select --advise`). Not taken: signed per-landing attestations and `land verify` (no third party to
convince inside one owner's fleet), kept build outputs, SDKs and GitHub integrations.

## What a unit test file costs

A gate prices a unit test file by that file's own runs on the gate's host, never by another host's seconds and a factor:

1. After its verdict a gate keeps the time of every green file it ran here, one file per gate in `host-times/` beside
   the known reds. A result served from the cache, a red file and a file another host ran leave no time, nor does a gate
   its host broke, that was cut off or that was stopped. A refused gate's green files count. A failure to keep them is
   never the gate's.
2. A file costs the median of its last five runs. With one or two runs it costs the lower one, with none the shared
   record's time (`results.json`), and 3 s when that has none either.
3. Only three runs or more here can put a file over `LAND_FILE_MAX` (90 s) and so out of the gate; every other price
   stops at 90 s. `host-slow.files` in the gate's logs names those files: `<file> <seconds> <runs>`.
4. A run stops counting when the test file itself changes, and after seven days, so a file somebody made faster comes
   back without anyone's help.

The budget therefore counts the host's own seconds. `LANDER_TEST_BUDGET` in a host's `lander.conf`
(`setup-lander.ts --test-budget <seconds>`) sizes it for that host; without the line it is 900 again, with no landing.

## A slow lander hands a line back

`landers` in `landq.conf` lists the fastest lander first. A gate on a later one adds up, right after its selection, the
cost of the direct tests the cache does not serve: this host's own seconds (above), 2 to start each file, over its workers. Over `hand_back` seconds
(`--hand-back`, default 300, `off` never) it ends every step and answers `HANDED_BACK`: the line is queued again, no
retry is used and no failure is counted. It then waits for the lander the row names while that one gates, and other
lines go first. A line is handed back once, and only to a lander that is up: with the faster one down the gate runs to
its limits and names the direct tests it left out. The gate's logs are kept a day in a `-handback` folder.

## What a verdict says about test coverage

Every verdict carries these clauses, all advice and never a refusal (after land's `untested` and
`removed_tests` / `tests_changed`):

- `cut N test file(s): <names>; Q queued to run after the push within a daily time limit, nobody runs the other U` counts
  the distinct paths of the kept gate log directory (`cut.files`): all names up to ten, else the first ten in list order
  and ` and M more in cut.files`. Each row of `cut.files` has a kind (`own`, `cut`, `near`, `unit` or `reached`), a tab
  and the path, or is a `skipped<TAB><path>` row; the runner keeps the order across landings and drops duplicates. `Q`
  counts only the kept rows really on the after-push list; `U` says in plain words how many nobody runs (the skipped
  ones included), and the last words are left out when it is 0, so a cut test never reads as a later pass. The gate
  deadline and the outcome of a gate do not change.
- `untested N unit file(s), all in unrun.files: L not finished after 300s, O over the budget`: every
  selected test file the gate did not run, each named in `unrun.files` of the gate's logs with its first reason. The
  ledger cuts a long detail, so the sum comes before its parts.
- `, of them N with a known link to this change (…), T that only share a text with it`, right after that sum: the files
  left out for time that the selector tied to the change by more than an import (`joins`, `traced`, `marks`…), strongest
  link first with its reason; `linked.unrun` in the gate's logs has them all. Run those by hand before you call it safe.
- `NOT every related test ran: N of M test files that import a changed file, or a file that imports one, or call an operation the change joins or leaves, or failed an earlier gate, did not (…)`,
  before that sum: the files of these kinds no result came from, each with its known link (`direct.unrun` in the gate's logs has them all). A gate runs
  them first, those that failed an earlier gate before the direct tests, on this host and in the shards, and goes on past `LAND_GATE_DEADLINE` (300 s) while one of them has
  not ended, until `LAND_DIRECT_DEADLINE` (600 s) or the queue's own limit.
  A file that skips itself counts as ended.
- `untested N (<paths>)`: the changed files no selected unit file read, from main-check's traced-reader record
  (`reads.json`). It names the escape that landed `notre fleet drain` with no recorded edge to
  `apps/cli/test/contract.test.ts` while main went red. A file a deferred test would have read counts as untested; a gate
  with no recorded file list or no read trace says `untested unknown`, never zero.
- `test lock: edited E, removed R, added A, newly skipped S (<paths>)`: what the line did to test files — the ones it
  edited, deleted or added, and the `it.skip`/`todo`/`skipIf`/`xit` markers it added net of the ones it removed, so a
  reviewer sees a weakened test without reading the diff.

`verdict-notes.ts` computes both (the gate's `selected.files` against `LANDER_TEST_MAP/reads.json` and the stack's diff
against `LAND_BASE`), writes `$G/verdict-notes.json`, and `land-git.sh` appends its clause to the READY and refusal
verdicts. `test/verdict-notes-stub.sh` drives it against a scratch repository and the real `land()` lines.

The queue requeues the refusals a line did not cause (`plugins/integration-queue/src/landing-guard.ts`; 28 of 81 refusals on
2026-12-13). A line the lander left without a verdict (a batch killed after one line's verdict) or READY but never pushed
is requeued at most twice (`LANDQ_INFRA_RETRIES`), and that lander gets no batch until a forced probe passes. A static or
test refusal whose first red line, timings and cache keys stripped, already refused another branch in another batch within
two hours (`LANDQ_EXCUSE_TTL`) is held until main@origin moves, then gates again, and the first refusal of the pair is held
with it. For a test, the red line carries `said=<hash>` of each new red and its message, diff included: the same test with
another message, or with none in the log, is that line's own red and is never excused. It is never excused when the line changes the file that red line names, or when its files cannot be read, and
at most twice per entry (`LANDQ_EXCUSE_MAX`). A hold that outlives the TTL is refused with the red line. Every requeue
carries `key=<branch>@<main sha>`, and one key never requeues an entry twice. Conflicts are never excused, and
`LANDQ_GUARD=0` turns all of it off. `plugins/integration-queue/test/fleet-guard.test.ts` proves each guard.
