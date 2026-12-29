---
work: plan
id: r3b7d92a
workstream: rcjhw814
short: LandReuse
audience: internal
---
# When may a landing skip a test?

Owner ask `t3y0mz06` (2026-12-25): work out how Land (useland.dev) decides which tests may be skipped, compare it with ours, and design
our own version. **Every proposal here is `CANDIDATE`**, except that steps 1 and 2 may start (orchestrator, 2026-12-25; the owner may veto),
built by the thread that owns test selection.

**Answer.** Land's rule is: reuse a green result when everything the test read last time is unchanged, and run the test in every other
case. We already have most of that rule in the signed pass cache (`tooling/cache`). Copying Land's recorder is not the first thing to do,
for two reasons:

1. At least six of our ten known misses were tests we **had picked and then cut** to stay within the time limit. No recorder repairs
   those. The gate has to say that a required test did not run.
2. Our recordings are not ready to carry the rule. Among the 230 unit files whose recording says whether it is complete, 106 (46 %) say
   "something was not seen", and they hold 70 % of the test time. The other 3,277 recordings are older and do not say.

So: first make a cut test visible, then run the stricter rule beside today's selection without letting it decide, then record child
processes, and only then let it remove tests.

How to read the claims: **proven** = the named source or our code says it; **measured** = a number from data we read or a command we ran;
**guessed** = reasoning, nobody has shown it yet.

## Land's rules next to ours

Proven, unless a cell says unknown. Land's service is closed: "Land" here is what its public pages, its MIT repositories and its proof say,
not something we watched it do. Page names are pages of useland.dev; "model" is
[CarrySound.antt](https://github.com/Ataraxy-Labs/shipbench/blob/main/proof/src/CarrySound.antt) in ShipBench. Ours is read at `a4f83a08`:
the READMEs of `tooling/test-select`, `tooling/cache` and `tooling/land-queue`, and `tooling/vitest/trace-reads.ts`.

| Rule | Land | Ours | Ours is |
| --- | --- | --- | --- |
| Unit | One command, or one per test file with `{file}` (docs-fast). It never picks single tests inside a command (docs-limits). | One Vitest file. `system` files are never picked by selection. | Same for unit files, weaker for `system` |
| File content | Every file and installed package the command read must be byte for byte the same (land-action). Recorded in the kernel. Unknown: how environment variables are captured. | Loaded modules, files read and git's executable bit. Installed packages count through the lockfile only. Since `86d0c07b898` a test that read outside the checkout keeps no pass. | Stricter outside the checkout: it runs again |
| Folder listing | The listing must be the same (land-action). Unknown: whether order or subfolders count. | Names in each listed folder, all paths below for a recursive one. Folder globs that Vite expands in its main process are handled by a separate rule. | Same, with one guess |
| Missing path | A file that appears counts as a change (land-action); the model gives an absent path its own value. | Each path asked for is recorded as existing or not. | Same |
| Metadata | Nothing in the model for size, time or permission. Unknown in the product. | Executable bit only; no times, no "permission denied". | Unknown on both sides |
| Always runs | No green run yet; any read changed; it failed last time; it failed differently on the same files; the recorder could not see everything (land-action). The model adds: root, network, git state and processes still running. Yet tests can reach the internet (security). Unknown: how each is detected. | No record; toolchain change; pass older than 3 days; red on the same inputs. Child process, worker or bundler: the cache uses the whole tree as input, the selection falls back to searching for names. Network and clock are not noticed. | Stronger on age, weaker on network and children |
| Who writes | Only main's own run. A pull request reads main's record, never writes it (land-action). The model accepts a record with no writer. | Ed25519 signature from a listed key, from a frozen install. A run of unchecked code cannot sign. | Same or stronger |
| Flaky tests | Runs a failure again on the same code to name it flaky, still refuses, never reuses it, no quarantine (docs-limits). | A retried pass is never stored; a red ends earlier passes; quarantine with an owner and 14 days. | Different choice |
| Build steps | A `keep` command is reused like a test and its output restored (docs-fast). Unknown: whether the restored files are checked. | Typecheck per package, web and CLI bundles as signed files checked by hash. | Same |
| Merge queue | Merges all waiting branches, tests the result once, reruns the failing test alone to find the branch, lands the rest with one atomic push (docs-parallel). | Batches, one push per batch; on red it splits the batch or names a suspect. **A test that does not fit the time is left to a check after the push, and that check is on hold until 31 January (its owner, 2026-12-25): nobody runs it now.** | Weaker: we can land before a picked test ran |
| Single functions | On supported JS/TS runners a test depends on the functions it called; otherwise on the whole file (how-it-works). | Built, measured and rejected on 2026-12-24: over three landings it changed no caught red, saved 0 to 3 % of test time and cost 1 GB and 4 s on a 4.5 s file. | Left out on purpose |
| Signed record | Names the exact tree, removed commands and changed test files; checked offline with `land verify` (how-it-works). The security page says an edit inside a test file is not marked: the two pages disagree. | Signed passes and gate logs, no single record per landing. | Missing |

## Every way we can skip a test wrongly today

**Known: they happened.** Repairs marked "queued" were not on main when the selection's owner wrote the list on 2026-12-25. That list and
the last row, reported the same day, are the test for any design: 10 misses and 8 cases of too many tests.

| What happened | Small example | Picked, then cut? | State |
| --- | --- | --- | --- |
| Link without an import | `028eaecdad6f` adds an operation to a phase; two doctor tests list that phase and import nothing new | No | Queued |
| Reader cut for time | `dbf7db9f90b0` adds a setting; `remote-b1.test.ts` compares the printed list of all settings; red on main | Yes | Open `v6hq3twn` |
| Check longer than the cap | `8becacf1afa5` adds a screen without its picture; the check needs more than the gate's 120 s | Yes | Open `s7cnpq4k` |
| The edited test itself is too long | `e0655357ff2d` edits `reading-kept.system.test.ts`: 508 s against a limit of 300 s | Yes | Open `y4mdk7wq` |
| New file in a globbed folder | A new plugin's `ui-metadata.ts` changes three panel tests; no test had loaded that folder | No | Queued `3beb854e58ef` |
| Direct test sorted as a distant one | Landing 3890 cut two tests that import the change | Yes | Queued `0cf91a65ea04` |
| The budget did not know the reason | Landing 3913 cut `w1.test.ts`, found by a rule the budget had no place for | Yes | Queued `6b6ba28448b1` |
| Script started as a process | A test runs a changed `.sh` or `.py`; it was not counted as a direct test | Not clear | Queued `12165f2359f8` |
| Program named here, started there | One module holds `'worker.ts'`, another starts it; names are followed for `.sh` and `.py` only | No | Open `m4xk8bzn` |
| New check inside an existing contribution | Landing `b43f0e77635d`; the CLI doctor test was linked, then cut; red on main | Yes | Reported by the selection's owner |

**Proven on a small test repository, repaired since.** Both gave a stored green to a test that fails when it runs again (2026-12-25). Both
are repaired by `86d0c07b898`, on main since 2026-12-26 04:01, which also ended every older pass. No real test file is known to have been
skipped wrongly this way.

- **Outside the checkout.** The recorder dropped every path there, so a pass outlived an edit. Now such a test keeps no pass; one that only
  asked whether a path exists is keyed by the answer.
- **Language.** `LANG` was in no key. Now `LANG`, `LANGUAGE` and `LC_*` are.

**Seen in the code, no miss known.** Each comes from reading the rules above; none was reproduced.

- **Unlisted variable.** The key holds `NOTRECODE_*`, `CI`, `NODE_OPTIONS`, `NODE_ENV`, `TZ` and the language. A test that depends on another
  variable keeps its old pass.
- **Git state.** A test asks git for the current commit through a child process. That state differs in every checkout and is no tracked file,
  so even the whole-tree key does not hold it.
- **Network, clock, chance.** A test calls a service or compares with today's date. Nothing notes it; the pass lives up to 3 days.
- **Shared worker.** Test A reads `list.json` through a package that keeps it; test B uses the kept value. The read can be charged to A only,
  and an edit of `list.json` then leaves B out.
- **Patched package.** Someone edits a file under `node_modules` in the gate's own checkout. The lockfile is the same, so is the key.
- **Another platform.** A pass wrong on macOS alone can stand up to 3 days when Linux answered the check on main.
- **Short-lived file.** An ignored file is made and removed by another process during the run. The cache README names this limit.

**Guessed, to be tried first in the shadow run.** An old recording after a rename; a path that was "permission denied" and becomes
readable; a test that compares file times; a gate share that dies and is still counted as run; a test file deleted by the change, which
nothing then misses. Land shows removed commands for the last one.

A linked file was on this list and is off it: the raw recording holds only the link, but the selection and the cache both look up a
tracked link's target.

## What the 50 published replays show

Measured from ShipBench's JSON: 2,500 commits, 20 without any test left out, each commit counted once.

| Commits | How many | Median share of tests run | Ran everything |
| --- | --- | --- | --- |
| All | 2,480 | 33.3 % | 603 |
| Changed a package manifest | 573 | 100 % | 431 |
| Changed no manifest | 1,907 | 15 % | 172 |
| Ten files or more | 337 | 95 % | not counted |
| One file | 628 | 1.7 % | 138 |

- **What still runs much:** dependency changes, wide changes, and projects where most tests load the same core. Without manifest changes the
  median is still 95 % for redux-toolkit, 79 % for h3, 76 % for excalidraw and 49 % over the Rust projects. That a shared core is the cause is guessed.
  This matters for us: many of our tests start the same kernel and plugins.
- **Where Land is slower:** 3 of the 30 projects marked as running the same tests as their own CI: ruff 452.5 s against 176 s, t3code 136.3
  against 88, cheerio 26.3 against 18. The median of the 30 is 2.9 times faster. The machines differ and waiting time is left out, so this
  does not say how much comes from skipping.
- **Skipping is not the same as speed:** one axios commit ran 3 of 78 tests and still took 73.6 s.
- **"0 of 506 planted bugs missed"** is Land's own statement, in a post and the proof's README. We found no list of the bugs, how they were made, in
  which projects, or how a miss was decided. If the 506 were a fair random sample, zero misses would allow a true miss rate up to about 0.6 %
  (95 % confidence). It says nothing on kinds of change that were not planted (new files, configuration, child programs, two branches that only
  fail together), and nothing on our repository.

## What Land's proof shows

Read line by line; we did not run the checker. Its README reports 43 declarations, no axioms, accepted by both kernels.

- **It proves a small step.** If every read is unchanged, the old result still holds. But `carry_sound` takes as a given (`det`) that every tree
  that agrees on the recorded paths gives the same result. That given carries all the weight: it already says the recording is complete, the
  test is deterministic, and nothing outside the files matters. The README admits the first part ("Honest Trust Boundary") and not the other two.
- **Clock, network and machine cannot appear.** A test is modelled as a function of the file tree alone.
- **The product is not checked against it.** The model is a hand-written copy of rules from closed Rust code.
- **One sentence in the README is too broad.** A flaky mark goes away only when *every* clean pass had read the changed path, not when "any" read changes.

**Rattle for our rule: not now** (`CANDIDATE`). Our misses come from reads nobody saw and from tests cut for time, and a proof would take both as
given. Property tests give most of the value: generate small trees, recordings and time limits, and compare the real rule with a
20-line version that is obviously right. A proof becomes worth it if the rule stops changing and starts deciding landings alone.

## What a recorder can see

Measured by the recorder's thread on tiny examples, 22 planted changes that each should turn a test red:

| Way of recording | Missed of 22 | Cost |
| --- | --- | --- |
| Our present recording alone | 7 | Already paid |
| Ours, with "a child ran = unknown" | 1 (the linked file above) | Already paid |
| Library preload on Linux | 6 | Not compared |
| `strace` on files and folders, Linux, no root | 0 | 31 to 46 ms more per small Node command (with its filter); 47 to 71 ms without |

The same thread then ran real Vitest under `strace` on Linux, one test file per process, without network: 31 faults, none skipped wrongly so
far. Child programs, a new `config.ts` and new files in globbed folders were all seen, and a lost, cut or old log ended as "run". With two
test files in one worker nobody can say which of them made a read, so such a run counts as unknown. The cost on real test files is still
being measured, and none of this proves completeness.

Running the whole suite under Land's own recorder stays rejected ([TS30](../15-inspiration.md)): in November each Vitest start read all test
files, so any test edit would rerun everything. Today `vitest run <file>` opens one test file; `vitest related` still opens thousands. Start-up reads must not be subtracted for everyone either: `config-inputs.test.ts` reads them on purpose.

**How many files are unknown today** (measured on the landers' recording as copied on 2026-12-25):

| Unit files | Files | Test time |
| --- | --- | --- |
| Recording says complete | 124 | 105 s |
| Recording says incomplete | 106 | 250 s |
| Older recording, does not say | 3,277 | 8,036 s |

The 230 that say are the ones gates picked since 2026-12-24, not a random sample. If the rest look the same, reuse without seeing child
processes can save at most about 30 % of unit test time.

## Steps

Each is `CANDIDATE`, useful alone, and stops there if its number is bad.

- [x] **1. No silent cut.** The verdict counts and names the cut tests: up to ten, the rest in `cut.files`. It says how many run after the push and how many nobody runs. That run takes the system files and the near unit files, up to 25,200 recorded seconds a day; what does not fit is named and goes first the next day. The gate deadline stays, and a cut test never blocks a landing. Details below ^qf4n8wzt
- [x] Verify “No silent cut” (qf4n8wzt): the six historical cuts replayed by their kind of cut, not with the original commits; a lost shard share, a passed deadline and the after-push runner through scratch stubs. The runs are named below ^ct27vrfy
- [x] **1b. Say when no machine may run the after-push files.** When `never=`, `main_check_deferred_never=` and `spare=` together leave no lander, the run names each excluded lander and its setting (`no machine may run the after-push files: …`) instead of reading like a wait for a free one. Test red first. Asked by the orchestrator on 2026-12-28 (mail c8b1dd30); red before the fix `97d7a9a30184fdb5`, green after `d751999f2ae61aa9` and `bc0ed560f11ddac8`. ^m7kd3xpa
- [x] **1c. `unit --changed` stays under a fixed size.** One run queued 2,178 unit files; the answer now runs at most 300, ranked, with or without a record. Red first `c3fc665bc5093f17` (4 of 15 red) → green `4834dd8526893c8b` (15 of 15). Details below. Asked by the orchestrator on 2026-12-28 (mail d0500da4). ^chgn7rec
- [x] **2. Shadow rule.** Write down, beside each gate, what the strict rule would skip: a trusted green pass, a complete recording, every content, listing, missing path, link, tool version and variable the same. Missing, old or incomplete means run. **Correction: the gates already skip on this rule; removing picks is not built.** The check of 30 landings found no wrong skip, see the results below. *Gain:* the real number of tests and seconds saved, without risk. *Proof:* all 18 known cases and at least 200 gates; **one red it would have skipped stops the plan** ^h7c2xv9m state:built owner:agent #internal
- [x] **3. Record child processes.** Decided 2026-12-28, not built: of 30 traced files out of the 106 with an incomplete recording, none became usable under the strict rule or its next three relaxations; the last one gave 11 files worth 0.123 s of 120.0 s. Details below; when to reopen: [31-deferred](../31-deferred.md) ^k3p9sd6j
- [x] **4. Let it remove guesses only.** Decided 2026-12-28, not built: in 218 gates, 0 of 8,296 picks that rest on a name alone came from a file with a complete recording. Details below; when to reopen: [31-deferred](../31-deferred.md) ^w8t5rb2g
- [x] **5. One signed record per landing.** Decided 2026-12-28, not built: nobody was found who needs it, and nobody was asked around. When to reopen: [31-deferred](../31-deferred.md) ^n6y4jq7c

**Step 1, as built.** The verdict counts and names every distinct path in `cut.files`, in kind order (`own` and `cut` system, then `near` unit files from `direct.unrun`, `linked.unrun` and `moved.untested`, other `unit`, then `reached` system): all names up to ten, else the first ten and ` and M more in cut.files`, then how many are queued to run after the push within a daily time limit and how many nobody runs (`cut 2 test file(s): a.test.ts, b.test.ts; 1 queued to run after the push within a daily time limit, nobody runs the other 1`; the last words go when nobody is left out). The deferred run always takes the system list plus at most the 300 closest near or other unit files; with `LAND_RUN_CUT_FIRST=1` unlinked unit files compete for the same 300 places; the rest are named as skipped. It reuses the signed unit pass store (a system file is never cached there and always runs; an answer of the store that names no misses, or that looked at fewer files than it was asked about, caches nothing), yields to a landing gate with unfinished files kept and none marked passed, and is capped at `main_check_deferred_seconds` (25200 recorded seconds a day; `main-check.ts`). That cap is a safety stop, not the normal case: calculated, not measured, from the ready gate logs of 2026-12-27 (104 logs, 107 pushes) the always-run part is 6.06 worker-hours after removing repeats (2.00 of near unit files, 0.20 own and 3.86 reached system files), against 9.20 recorded worker-hours of one full system run, so that busiest day fits with 0.94 h to spare. What does not fit is named once that day in plain words, counted as not run and never as passed, and marked in its list file to go first on the next day; `main_check_deferred_never=` leaves a lander out of that run alone. The gate deadline stays unchanged and a cut test never blocks a landing. Proof on that code: `c64b825067b784b0` (gate-cut stubs), `6634ef5b69ab1a6f` (system deadline and plan stubs), `79ff43c2dcd408af` (deferred-system system stub, two fake landers); the same stub ran red on `b349726f` as `ac4b480f308e582a` (pass=36 fail=9).

*Checked:* the six historical cuts replayed by their kind of cut (not the original commits), a lost shard share and a passed deadline through the scratch stubs, and the after-push runner collected, promoted, ordered, held, cached, yielded, limited, booked and draining its list, with `main_check_deferred_never=` and the mark a day's leftovers carry; `c64b825067b784b0`, `6634ef5b69ab1a6f`, `79ff43c2dcd408af`, `410711abe3b0fff6` (frozen install callers), `da93e8e479854509` (system-deferred, cut-first, system-plan), `84419550075b3bfe` (test budget and lander selection).

The last 30 gate records on 27 December from 12:57:58 to 17:25:31 include 12 pushes. Their ready logs list 7,043 unit omissions (1,702 distinct) and 464 existing system omissions (429 distinct). The selectors priced 6,971 unit omissions at 23,357 seconds. Allowing three seconds each for the other 72 and one second per file to start gives 30,616 worker-seconds in 16,053 seconds, about 46 additional worker-hours per day at this rate before deduplication. The existing system run is unchanged. At its 60-second fallback plus one second per start it would separately cost about 42 worker-hours per day. These are projections, not measured runtimes. Shared pending paths run once and busy landers interrupt the work. Leave the switch off pending review.

**Step 1 limit calculation, not a measured run** (read-only gate logs and recorded times, 2026-12-27 00:00–24:00 local: 104 ready gate logs, 107 pushes; assumed 4 s for an untimed unit file and 38.0 s, the book's 75th percentile, for an untimed system file). Near unit files: 17,523 runs, 38.10 worker-hours before repeats; 1,961 distinct, 2.00 worker-hours after repeats; none untimed. System files: 850 runs, 7.65 worker-hours before repeats; 526 distinct, 4.06 worker-hours after repeats; one untimed (`apps/web/test/setup-r37.system.test.ts`). One full system run's recorded time is 33,127.5 s = 9.20 worker-hours (1,046 files); after removing repeats 6.05 worker-hours was 66 % of it, so the limit was first set at 7,200 recorded seconds (2.00 worker-hours, 22 % of one full system run); it is 25,200 now, see above. With 7,200, on that day 0.20 h of own system and about 1.80 h of the near unit distinct files fitted; the 3.99 h of distinct reached system files (515 files) and the rest stayed named as not run.

**Step 1b, as built.** `deferredPass` (`main-check.ts`) asks `SystemDeferred.exclusion` in `system-deferred.ts` (the former `resting` has no caller and is gone): `never=`, `main_check_deferred_never=` and `spare=` share one name rule (a name or `name-*`). When every lander with a `config=` is excluded by one of them and files wait, the run says `no machine may run the after-push files: <lander> (<setting>), ...; N file(s) wait: <files>` and names the settings to change in the queue config; the same day it then says it briefly. A lander only busy or unreachable keeps `N file(s) wait for a lander with no gate`; a host without `config=` is not excluded by a setting. No file leaves its list and none counts as passed. `deferred-system-stub.sh` red before the fix (`97d7a9a30184fdb5`), green after (`d751999f2ae61aa9`); `system-deferred.test.ts` green (`bc0ed560f11ddac8`).

**Step 1c, as built.** `narrowed` and `cut` in `tooling/test-remote/changed.ts` now run at most `mostRun` = 300 files for `guards: 'touched'`, on every path: recorded, more than 600 unrecorded, and Full. Past the cap the files are ranked: tree rules, touched test files, touched tree guards, closest tests (distance 1, 2, 3), tests of a changed package, the rest; recorded before unrecorded, shorter before longer, then by name. The last line reads `Narrowed: <run> unit files in this run, <left> left to main` (or `to gate`), with run + left equal to the files selected. `guards: 'all'` and files named by hand do not go through the cap. Why the selection was that large: next paragraph.

**Why one change selects over 2,000 files (2026-12-28).** It is recorded reach, not name guesses: a test counts as reached when its recording loaded a changed module, and a few contract files are loaded by most tests. Counted from the lander's test map of that day, without running the selector; the map also names some deleted tests, so the numbers show the size, not the exact pick. (a) The change behind the 2,178 files, in its version of 08:12: 189 changed files, 2,444 tests by import, only 96 more by a recorded read alone. `plugins/threads/src/contracts.ts` alone reaches 2,076, `packages/transport/src/protocol.ts` 204 more; the three generated files are not among the large ones. (b) Landing 4548 is not a documents line: it carries the 17 code revisions of the refused landing 4532, 251 changed files. `packages/kernel/src/operation.ts` alone reaches 3,267 of the 4,345 tests in the map. Its earlier gate selected 2,213 and its own gate selected 2,262, so the heavy mark was right. That mark belongs to the branch name, not to the content: a branch cut down to documents would keep it.

**Step 3, measured, not built.** The idea: in main's recording run, trace the files marked incomplete with `strace` and always run those that use the network or read outside the checkout. Measured on 30 of 106 files (seeded choice, `step3-ladder-2026-12-28-seed-1`). Tracing took 1.63 times the plain time (396.9 s against 243.7 s). 4 files were red with and without tracing, 4 use the network, 5 had events the tracer could not explain. *Upper limits, added up afterwards and not tested:* 19 files, 13 s (11 %), if timezone, locale and system reads were tracked too; 21 files, 68 s (57 %), if git settings were also tracked by content, 51 s of that being `plugins/integration-queue/test/lane-stack.test.ts` alone. What must change first: the test setup no longer lists all processes or sweeps old temporary folders while recording; folders above the checkout and missing module paths get an identity; `resolv.conf`, `nsswitch.conf`, timezone, locale and git settings get content hashes; Vitest's token folder moves; main's recording run is on again. The pilot recorder is not landed. Listing the processes costs 20 ms, twice per Vitest start, about 0.16 s in a gate with the median 4 starts: too little for its own item.

**Step 4, measured, not built.** The idea: for a file with a complete recording, drop the picks that rest on a name match alone. Read from 218 gates of 19 to 25 December. Upper bound: 33 picks in 16 files, under 0.01 worker-hours a day. 8,099 picks are in files whose recording does not say whether it is complete. The proof with planted faults was not run: there is nothing to remove.

**The 18 known cases against these steps.** On paper only; step 2 has to show it on the real commits.

| Known case | Answered by | Left open |
| --- | --- | --- |
| Six picked tests cut for time | Step 1 | The time itself: a 508 s file still needs its own run |
| New file in a globbed folder | Step 2, with the glob's folders as declared inputs | Nothing on paper |
| Changed script; program named here, started there | Step 2 (a child ran = unknown = run), exact in step 3 | Nothing on paper |
| Operation added to a phase | Step 2, if the test loaded the changed module | Not checked whether it did |
| Too many: five kinds of false name match (`main.ts`, `features.json`, documents, text between strings, small words) | Step 4, for files with a complete recording | Files with children, until step 3 |
| Too many: modules only an earlier test loaded | One test file per process while recording | What that costs |
| Too many: a manifest's `extends`; the runner's setup files | **Not answered.** Every test did read them, so the strict rule runs them all | The selection's own queued repairs |

**Step 2, results so far (orchestrator, 2026-12-27; the owner may veto).**

*Correction.* The gates already skip on this rule: a picked test with a valid stored pass and unchanged inputs is not run again
(`tooling/cache`, AGENTS.md Toolchain 11). So step 2 describes a rule that is on, not a shadow. The further step, letting the rule remove
picks (step 4), is **not built**.

*Known cases.* Each was run once on m1, unchanged version first, with the tool of main `5f567642cd7b`. "Skip" is what the rule would do on the changed version.

| Known case | Skip? | Why |
| --- | --- | --- |
| 1 operation added to a phase; 2 recorded output of all settings; 8 changed script; 18 doctor | no | never stored: a child process or native module ran |
| 3 scene without picture; 4 reading-kept | not covered | system tests |
| 5 new plugin with panel metadata | no | the tests walk the whole tree, which has new files |
| 6 landing 3890; 7 landing 3913 | no | files they read changed; one test of 6 was never stored |
| 9 program named here, started there | unknown | the exact form cannot be rebuilt; the nearest one is never stored |
| 10, 13 picked needlessly | no | never stored |
| 11, 14, 15 picked needlessly | no | a manifest or barrel they read changed |
| 12, 16 picked needlessly | **yes**, wanted | no input changed, and the test was green |
| 17 picked needlessly | unknown | not run |

*Gates.* In 215 gates on m1 since 2026-12-26 04:01, unit files only: 18,503 of 94,978 picks (19 %) were skipped. Of 89 red files in 66
versions none would have been skipped. The recorded test time saved per gate with a skip is 30 s in the middle and 64 s on average; on the
clock about a quarter of that (calculated for 4 workers).

*Decision.* The gates keep skipping as they do today, because no wrong skip was found in
these 215 gates, which all ran after the repair of the two proven ones above. Removing picks waits for one more check: for the next
30 landings with a skip, the skipped files (at most 100 per landing, a random sample above that) run once by name on another host, on the
revision the gate tested. Red on m1 too, with a valid stored pass, is a wrong skip: the store then stops serving that kind of file until the
cause is fixed. Red only on the other host is looked into first, because an input the key lacks (a variable, a file outside the checkout)
shows up the same way; only without such a cause is it listed apart as a difference between hosts.

*The 30 landings (2026-12-27, 04:58 to 09:20).* **1,174 file runs on another Linux host, all green: no wrong skip and no difference between
hosts.** These gates skipped 1,313 files; 139 of one landing were left out by the limit of 100, and every landing could be checked. Four more
landings in that time skipped nothing. What this does not show:

- 1,053 of the runs are guards, which nearly every gate skips again. Only 121 runs are ordinary unit files (91 different ones), 172 different
  files in all. So the check says much about guards and little about the rest.
- A skipped file was run on Linux, while its stored pass came from macOS.
- Time and system tests are not covered.

The skips saved at least 504 s of recorded test time over the 30 gates, 9 s in the middle one and 164 s in the largest; 106 of the 1,313
skips have no recorded time and count as zero.

**How step 4 plants bugs.** Take real landings. In a scratch checkout, run the named tests without cache and see green, plant one fault in the
changed code, and see which tests turn red. Then ask the rule. A red test it would skip is a miss. Count apart: never picked, wrongly reused,
cut, no result. A fault that turns nothing red says nothing and is not counted as a success. Kinds to cover: changed code, a new file in a globbed folder,
a new `config.ts` that hides `config.js`, a deleted file, a setting, a link, a child program, a removed test, and two branches that fail
only together. Zero misses in 300 independent faults allows a true rate of up to 1 %; the number goes in the result. The kill map of
[TS31](../15-inspiration.md) can supply the faults.

**Not part of this:** reuse for `system` files, functions instead of files, and a model that predicts failures. A prediction may order optional tests, never drop one.

## What the reviewers said

One round, read only, on a neutral description of the rule. Two of three seats answered: Opus and Astra. DeepSeek Flash failed twice on a spent
allowance, so the council is incomplete. Both approved with changes, and both named Bazel's isolated test actions as the best existing example.

- **Opus:** a new broken `config.ts` hides the `config.js` that was read before. So failed lookups count as inputs (step 2), tests are listed from both the old and the new tree, and an optional test that was cut is shown as "not run" (step 1).
- **Astra:** a test that finds its dependencies while running can have a valid signature and still miss a new one. So an incomplete recording means run, whatever the signature says; and correctness and time limit are two separate answers.

The selection's owner agreed on "unknown = run" with two conditions, both taken over: the time limit must stay visible (step 1), and the
rule starts in the shadow (step 2).

## Open work from the December 7 list

- [ ] **IN PROGRESS** `landing.history` right after a server start is still slow: one call took 6.3 s at 08:44:36 on 2026-12-25, in the second the server started; every later call took 0.2 to 90 ms, with no landing in between. First step: time the first call after a start and after a landing on a scratch server, one short run on m1 when the landing checks leave room — orchestrator's mail `e9d8fcbc`, 2026-12-24 ^hst0ryrd
- [ ] **PARTIAL** Lander pieces: versioned land-line, generated research index, one stamp per capture group, plans:check duplicate ids and not-started rows, installed-bundle smoke, tree guards, fmt-check cache, ≤ 3 min checks — `b5296dc614`, `7cb529eb32`, `9d5c2a9960`, `01edcc9ab2`; the false-safe bench proof is open (`p4wyedkc`) ^ytf0q3hj
- [ ] The queue sends a line to a lander whose gate has time for its related tests (above about 1,100 recorded seconds: the fast one) and shows why; another host may take it when it can finish it, when the fast one is down or after 45 minutes. `enqueue --lander` overrides. On 2026-12-24 (each gate's own `direct.unrun`) the slow one left 146 to 514 related files out, the fast one none up to 2,986 s. After the ten counted gates of the test-cache work. ^h7rvq3mk
- [ ] **CUT TESTS RUN FIRST ON MAIN** (step 1 in land-rebuild.md). Part A, the verdict names what was cut and says nobody runs it: on main as 7346191f7595, landing 3945. Part B, main-check change 94a4e4fe1035: run only the tests picked for that landing and then cut, 10 minutes, one host, never beside a gate; what does not fit is named, not carried over (it still carries over). Waits for narrow boots on main, then the orchestrator lifts the hold ^p8kd4xwm
- [ ] **NOT STARTED** The lander reads the remote cache env (R13-P) — cache-worker-rollout ^7wnfqn5f
- [ ] **NOT STARTED** A landing whose owner dies no longer holds its target; a `push` phase that pushed nothing says so — quality-web-real findings 1, 5 ^fn76wjbs
- [ ] **NOT STARTED** The deterministic landing queue reads the workstream (a consumer of `Work-Item` trailers) — queue D (r50-plan follow-up) ^39493exs
- [ ] **NOT STARTED** A waiting line's `waits for lane 1: shares …` is taken back when that batch ends; today it stays until lane 2 asks again — mail 56ce39a0 ^wnt3hd5k
- [ ] **NOT STARTED** The second gate after a lost push takes well under a minute. For 3409 + 3412 it took 316 s: 206 of 283 typecheck units and 243 of 302 test files needed a run again, 182 of them cut by the time limit, and regen, system and map ran in full. A pass the other lane's gate earned on the same inputs must count here, and those three steps need keys of what they read — mail 56ce39a0 ^sg8wrk2m
- [ ] **NOT STARTED** A push to main no longer builds NOTREcode again while a restart already waits (ask e3gv1k11): the server follows each push (`followLand`, called in `plugins/plugin-manager/src/plugin.ts`) and every update builds, but it restarts at most once in `minimumUptimeMinutes`. ^bnd1ret7
  - On the owner's Mac on 2026-12-24 the server started at 16:49 and updated itself at 17:08, 17:16 and 17:21 (23, 30 and 18 s) without a restart in between: the server never ran the first two builds, only a `notre` command started in between could. `buildCommandLater` does not help, it needs `--hot`. Smallest fix: while a restart waits, `followLand` leaves the checkout and the build as they are until about two minutes before `restartPlan.by`, then updates once. An idle restart before that starts on the build that is there and follows the rest after; an update a person asks for still runs at once. Test with `TestClock`: three lands under one waiting restart give two updates, not three, and the last one holds the newest land. ^d1stcwpn already takes away most of the disk writing; what is left is the build time
- [ ] See the queue hand over a gate that is running, live once. Two switches worked on 2026-12-26 (06:13 to 54ddde304bc9, 06:56 to 474a2cf1d9f1), but no gate ran at either moment. Starts again at the next landing that changes the queue's code while another line is in its gate: the ledger must say the gate was re-attached, and the line gets one verdict. ^hv7rn4gt
- [ ] **NOT STARTED** Decide whether the branch `l-bands-stay-folded-2` (b26ccaecaf18) can go. Main keeps a pressed fold since 2026-12-24 (4bc074faa73, `StripFold`) and reads a Mac worker's memory and load since 2026-12-26 (cafa894928f). Left: compare the steady height of the "Since you left" row, now a row in Status, then ask thread f2aa8663 (from asks 6c637pj0, c4ks9s6t, swr9twz4) ^bndfsty2
- [ ] **IN FLIGHT** Let the sweep delete replaced versions and withdrawn lines, by the tested rules the orchestrator agreed to (2026-12-24). On main since 2026-12-27 (0c279a52be79), naming only. The first list, 44 names, went to the orchestrator on 2026-12-27. Left: after their yes, set `delete_landed_untouched` to the names authors still need, then `delete_landed_replaced=delete` in landq.conf, and read the first run (from ask yhfdvk9z) ^rp1vsw24
  - The same switch also covers withdrawn lines and refused ones that were replaced (on main since 2026-12-27): look for `withdrawn from the queue` in that first list too
- [ ] **NOT STARTED** Decide what happens to GitHub branches that were never queued under their own name: most of the 199 counted on 2026-12-26, and no automatic rule covers them, so the count cannot reach about 10 without this. Waits for `rp1vsw24`; starts with a new count and a list by author for the orchestrator. Unlanded work stays until its author answers (from ask yhfdvk9z) ^nvrq26br
- [ ] **NOT STARTED** Remove the turns that workspaces created at once take (`addLocks` in `plugins/workspace/src/checkout.ts`). It waits for a jj release with the fix of GitoxideLabs/gitoxide#3406; then `verification/bench/workspace-lock/packed-refs-lock.sh` must print `exit code 0` ([plans/31](../31-deferred.md)) ^jj34pkrf
- [ ] **NOT STARTED** The landing sweep also forgets the local name of a branch it deletes: `sweep` and `sweepReplaced` (`tooling/land-queue/delete-landed.ts`) delete it on origin and in the queue's clone, but only `deleteNamed` runs `jj bookmark forget` in the shared repository, so old names pile up there. A name with its own unlanded change, a conflicted name and every `keep/*` stay ^swpn4mqs
- [ ] **NOT STARTED** `landq.sh log` prints "reds: none named" for a gate stopped at its time limit, right under the line that names its red tests (seen on 4282, 2026-12-26, three red tests). `redsOf` in `landing-red-log.ts` only knows `reds=`, not "red, not cleared:". Small; goes with the next change of the queue's report, not alone. ^rdn4mw8k
- [ ] **NOT STARTED** The queue does not take two lines of one piece of work for a red of main. `landing-guard.ts` excuses a refused line when another one failed with the same first red, also when one line holds the other's commits: 4084 and 4088 came back that way on 26 December and turned a second batch red. Idea: count only lines that share no commit past main. It waits because it is rare; the next change to the guard starts it. Owner: the landing queue (thread a01e41c2). ^sm2rd9qx
- [ ] **NOT STARTED** Find out which time a gate pays for `plugins/integration-queue/test/lane-stack.test.ts`: its recorded time is 51 s, and it took 11.16 s plain on the Linux test host ^qz4rtb7h
- [ ] **NOT STARTED** Decide whether an edit to a contract file that most tests load may select fewer tests, for example only those that use what changed. Today loading the file is enough, so one change selects over 2,000 ("Why one change selects over 2,000 files" above). The 300-file maximum hides this in `unit --changed`; a gate still pays for it. Asked by the orchestrator on 2026-12-28 (mail 851c908a) ^wq7rch4t
- [ ] **NOT STARTED** Decide whether a line can be queued without a GitHub branch: the fleet's test runs already travel as `refs/runs/<id>`, but the queue's enqueue check, its lane planning, the landers' staging and the sweep's landed rule all read `origin/<branch>`. (from ask yhfdvk9z) ^nqb24ref
  - Smallest way read so far, not tried: push queued lines to a ref outside `refs/heads` and add that ref to the fetch of the queue host and every lander. The orchestrator agrees with that way (2026-12-24): on a scratch queue first, after the smaller self-update line and the handover, with pull request heads and hosts on an older checkout checked there
- [ ] **NOT STARTED** A failing test on the flake log is run before the gate decides when it fails in another way than logged, or main's record does not know it. The same failure still costs no rerun (owner, 13 December). The log keeps names only today, so it must first keep the failure's text. Seen on landing 4809: rows of 23 December excused two system tests with a new failure, red on main too (705f90342d936844). Red gate test first; built with the landing guards (mail 8aaa86ca) ^fk9rn8xm

### Earlier decisions

- OQ2. Lander: OOM rerun, wipe ignored generated dirs, known-reds file kept, main-check notices — VISION 16.44, `DECIDED` (owner, queue C)
