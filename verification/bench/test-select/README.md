# Test selection: five selectors on ten real commits

Which tests should run for a change, and should notrecode build that answer itself or reuse a tool? This bench plants
one regression in each of ten commits from `main` (2026-11-29), finds which unit test files catch it by running the
whole unit project, and scores five selectors against that ground truth: how many files each picks, how long it takes
to pick them, what running them costs, whether they include a file that catches the bug, and how much of what they
pick is needed.

Host: `builder-wsl`, WSL2 on x86_64, 16 cores, 25 GiB, Node 24.22.3, Vitest 5.1.1 (`--project unit`: `pool: 'threads'`,
`isolate: false`, `maxWorkers: 6`), a clean `git worktree` of `origin/main` at `6b54ff08`. The host is shared with
other agents: the load average ran between 6 and 78 over the night and WSL restarted twice, so wall times are noisy;
CPU seconds are steadier. The quiet reference is the first full unit run at `6b54ff08`: 896 files, 241 s wall,
1 520 s CPU, 19 files already red on Linux.

## Verdict

| Tool                                         | Verdict                          | Why, in numbers                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vitest `experimental.recordDependencies` (c) | **Reuse: it is the runtime map** | Caught 8/8 catchable bugs, 0 false-safe; median 116 files picked (296 for the static walk), 0.9 s to answer (5.1 s), 488 s CPU to run (843 s; the full run 1 932 s). One full run with `--experimental.recordDependencies` writes the records; `vitest list --changed` answers from them. It is what the `p4-test-select` prototype was building, inside the runner.                  |
| `vitest related` / `--changed` (a)           | **Reuse as the fallback**        | Same 8/8, 0 false-safe; it is what (c) answers through and what a file with no record gets. Lists without running (3–9 s).                                                                                                                                                                                                                                                            |
| oxc graph, `@astahmer/module-graph` (b)      | **Do not use as the selector**   | Same files as (a) on 9 of 10 commits; on the config commit it picked only the test importing the changed JSON (right here by luck: the change also decides which files run, which no import graph sees). A dependency plus 3–9 s of graph build for an answer Vitest already gives. Stays an analysis tool (modviz).                                                                  |
| land's recorder, as-is (d)                   | **Do not reuse**                 | Vitest reads the contents of every test file at start, so any commit that touches a test file (9 of these 10) reruns every unit. Recording costs 100–170 s per test file under `strace` (1.9 s plain); eBPF needs root; pnpm's prune stamp and Vitest's caches had to be removed before anything carried; no license. On the one commit with no test change it was as precise as (c). |
| Combo (e)                                    | **Not worth building now**       | Equal to (c) on every commit; the extra layers (static graph for added files, land's reads of data files) changed no catch. Reopen with the first measured miss of (c): a data file read through `fs` or a child process.                                                                                                                                                             |

## Method

1. **Commits.** Ten from 2026-11-29's `main`, one per kind the owner asked for: CLI, kernel, two plugins, web, a data
   file a unit test reads, a config file, a new file, and two packages. The planted regression is one edit to a line
   the commit itself changed (table below). For a data or config file the edit is in that file.
2. **Ground truth.** On the commit with the bug: the whole unit project; the files that failed, rerun three times with
   the bug (re-planted before each run, because some tests rewrite the artifact they compare) and twice without it;
   then each survivor alone, alternating bug / no bug, twice each. Only a file that failed every time with the bug and
   passed every time without it counts. The single-file step mattered: a subset rerun changes the load, and two files
   (`agent-modes.test.ts`, `w2.test.ts`) passed every batch filter as flakes before failing it.
3. **Selectors**, each asked on the tree with the bug, against the parent commit:
   1. **(a) `vitest related`**: `vitest list --project unit --changed HEAD~1 --filesOnly`, Vitest's static walk of
      its module graph (`--changed` and `related` share it).
   2. **(b) oxc graph**: `@astahmer/module-graph` 0.14.4 over every non-system test file, workspace packages followed,
      type-only edges skipped, reverse closure of the changed files (the walker is `MODULE_GRAPH_WALKER` in [harness/bench.py](harness/bench.py)).
   3. **(c) runtime map**: Vitest 5.1's own `experimental.recordDependencies`. The whole unit project ran once on the
      parent with `--experimental.recordDependencies`, which records the modules each test file loaded; the same
      `vitest list --changed HEAD~1` then answers from those records. The owner's prototype (`poc/test-select`,
      branch `p4-test-select`) is not on `origin`, so it could not be run; this is the same idea, shipped by Vitest.
   4. **(d) land, as-is**: ataraxy-labs' recorder (`land-action/bin/inspect`, run locally for evaluation, not
      vendored), `--sensor strace` (eBPF needs root), one unit per test file. Recording costs 100–170 s per test file
      here (1.9 s without the recorder), so it ran on three commits (CLI, fleet, data: 19–33 min each), recording a
      stratified sample on the parent (every ground-truth file, 20 from the other selectors' union, 20 from the rest)
      and answering `check --dry-run` on the commit with the bug; the selected count is scaled from the sample. On
      the other seven its answer is derived from finding 4 (every unit reads every test file, and each of those
      commits changes one), marked "derived".
   5. **(e) combo**: (c), plus (b) when the commit adds a file, plus the units whose land record read a changed
      non-module file. No toolchain file (`vitest.config.ts`, `package.json`, the lockfile) changed in these ten.
4. **Cost.** "Select s" is the wall time of asking. "Run" is a real run of exactly that file set on the tree with the
   bug ([harness/calibrate.py](harness/calibrate.py)); a set that was not run is modeled from the full run's per-file
   times and marked ≈ (the model overestimates on this host: the full runs it scales were taken at load 30–78).
5. **Scores.** _Caught_: the selection contains a ground-truth file. _Precision_: ground-truth files selected ÷ files
   selected. _False-safe_: the full run catches the bug and the selection holds no file that does.

## Results

Medians over the ten commits; recall, precision and false-safe over the eight whose bug a unit test catches.

| selector             | median selected | median select s | median run wall s | median run CPU s | caught (commits) | median recall | median precision | false-safe |
| -------------------- | --------------- | --------------- | ----------------- | ---------------- | ---------------- | ------------- | ---------------- | ---------- |
| full unit run        | 872             | —               | 395               | 1932             | 8/8              | 1.00          | 0.001            | 0          |
| (a) `vitest related` | 296             | 5.1             | 175               | 843              | 8/8              | 1.00          | 0.007            | 0          |
| (b) oxc graph        | 213             | 6.5             | 136               | 718              | 8/8              | 1.00          | 0.015            | 0          |
| (c) runtime map      | 116             | 0.9             | 83                | 488              | 8/8              | 1.00          | 0.016            | 0          |
| (d) land, as-is      | 867             | 10.2            | 395               | 1932             | 8/8              | 1.00          | 0.001            | 0          |
| (e) combo            | 116             | 0.9             | 83                | 488              | 8/8              | 1.00          | 0.016            | 0          |

Per commit:

| commit     | kind      | planted in                                                 | edit                                                                                                                                                                   |
| ---------- | --------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `c9cfbc4a` | CLI       | `apps/cli/src/errors.ts`                                   | `error.hint ?? deniedHint` → `deniedHint`                                                                                                                              |
| `e4254038` | kernel    | `packages/kernel/src/boundary.ts`                          | `hint: hintOf(encoded) ?? errorHints.failed(operation.id)` → `hint: errorHints.failed(operation.id)`                                                                   |
| `cadef73d` | plugin    | `plugins/spaces/src/search.ts`                             | `` order: `(${perTerm.join(' + ')}) DESC, updated_at DESC` `` → `order: 'updated_at DESC'`                                                                             |
| `5d1d83d8` | plugin    | `plugins/fleet/src/coordinator.ts`                         | `while (inFlight(session) > 0 && session.status === 'live')` → `while (inFlight(session) > 1 && session.status === 'live')`                                            |
| `1a407aca` | web       | `apps/web/src/web/views/islands/triggers-component.ts`     | `model.pending === trigger.id \|\| model.firesFor !== trigger.id` → `model.pending === trigger.id`                                                                     |
| `60ef781e` | data file | `apps/cli/artifacts/render-parity/plugins-revert-same.txt` | `version 2 is already serving` → `version 2 is already served`                                                                                                         |
| `c829a699` | config    | `tooling/quarantine/quarantine.json`                       | `"entries": []` → `"entries": [{"file": "apps/cli/test/headless.test.ts", "name": null, "owner": "", "since": "2026-10-01", "reason": "planted", "issue": "planted"}]` |
| `d8e7150a` | new file  | `apps/web/src/web/ui/work-status.ts`                       | `if (facts.state === 'paused') return 'paused'` → `if (facts.state === 'paused') return 'waiting'`                                                                     |
| `df670b44` | package   | `packages/runtime-contracts/src/cli-settings.ts`           | `Schema.Record(Schema.String, Schema.NullOr(Schema.String))` → `Schema.Record(Schema.String, Schema.String)`                                                           |
| `8c4ad3be` | package   | `packages/plugin-host/src/plugin-host.ts`                  | `if (Object.keys(files).length === 0)` → `if (Object.keys(files).length === -1)`                                                                                       |

Scores (`≈`: scaled from land's sample, or modeled from the full run's per-file times; `—`: land not run, the answer derived from finding 4):

| commit     | kind      | caught by | selector                  | selected | select s | run wall s | run CPU s | caught | precision |
| ---------- | --------- | --------- | ------------------------- | -------- | -------- | ---------- | --------- | ------ | --------- |
| `c9cfbc4a` | CLI       | 3 file(s) | full unit run             | 873      | —        | 935        | 2629      | yes    | 0.003     |
|            |           |           | (a) `vitest related`      | 131      | 6.0      | 85         | 531       | 3/3    | 0.023     |
|            |           |           | (b) oxc graph             | 131      | 7.8      | 85         | 531       | 3/3    | 0.023     |
|            |           |           | (c) runtime map           | 131      | 1.0      | 85         | 531       | 3/3    | 0.023     |
|            |           |           | (d) land, as-is (sampled) | ≈873     | 10.2     | ≈935       | ≈2629     | 3/3    | 0.003     |
|            |           |           | (e) combo                 | 131      | 1.0      | 85         | 531       | 3/3    | 0.023     |
| `e4254038` | kernel    | 2 file(s) | full unit run             | 772      | —        | 340        | 1780      | yes    | 0.003     |
|            |           |           | (a) `vitest related`      | 636      | 4.6      | 332        | 1436      | 2/2    | 0.003     |
|            |           |           | (b) oxc graph             | 635      | 4.1      | 306        | 1348      | 2/2    | 0.003     |
|            |           |           | (c) runtime map           | 630      | 0.5      | 297        | 1260      | 2/2    | 0.003     |
|            |           |           | (d) land, as-is (derived) | ≈772     | —        | ≈340       | ≈1780     | 2/2    | 0.003     |
|            |           |           | (e) combo                 | ≈637     | 4.1      | ≈418       | ≈1458     | 2/2    | 0.003     |
| `cadef73d` | plugin    | 2 file(s) | full unit run             | 863      | —        | 319        | 1746      | yes    | 0.002     |
|            |           |           | (a) `vitest related`      | 297      | 6.8      | 162        | 812       | 2/2    | 0.007     |
|            |           |           | (b) oxc graph             | 297      | 6.9      | 162        | 812       | 2/2    | 0.007     |
|            |           |           | (c) runtime map           | 29       | 0.8      | 8          | 39        | 2/2    | 0.069     |
|            |           |           | (d) land, as-is (derived) | ≈863     | —        | ≈319       | ≈1746     | 2/2    | 0.002     |
|            |           |           | (e) combo                 | 29       | 0.8      | 8          | 39        | 2/2    | 0.069     |
| `5d1d83d8` | plugin    | 0 file(s) | full unit run             | 877      | —        | 320        | 1746      | —      | 0.000     |
|            |           |           | (a) `vitest related`      | 307      | 8.0      | 187        | 874       | —      | 0.000     |
|            |           |           | (b) oxc graph             | 307      | 6.8      | 187        | 874       | —      | 0.000     |
|            |           |           | (c) runtime map           | 12       | 1.0      | 6          | 27        | —      | 0.000     |
|            |           |           | (d) land, as-is (sampled) | ≈93      | 13.8     | ≈34        | ≈185      | —      | 0.000     |
|            |           |           | (e) combo                 | 12       | 1.0      | 6          | 27        | —      | 0.000     |
| `1a407aca` | web       | 1 file(s) | full unit run             | 862      | —        | 454        | 2063      | yes    | 0.001     |
|            |           |           | (a) `vitest related`      | 18       | 9.0      | 8          | 32        | 1/1    | 0.056     |
|            |           |           | (b) oxc graph             | 18       | 8.7      | 8          | 32        | 1/1    | 0.056     |
|            |           |           | (c) runtime map           | 2        | 0.9      | 6          | 10        | 1/1    | 0.500     |
|            |           |           | (d) land, as-is (derived) | ≈862     | —        | ≈454       | ≈2063     | 1/1    | 0.001     |
|            |           |           | (e) combo                 | 2        | 0.9      | 6          | 10        | 1/1    | 0.500     |
| `60ef781e` | data file | 1 file(s) | full unit run             | 876      | —        | 328        | 1800      | yes    | 0.001     |
|            |           |           | (a) `vitest related`      | 125      | 5.7      | 111        | 625       | 1/1    | 0.008     |
|            |           |           | (b) oxc graph             | 125      | 6.1      | 111        | 625       | 1/1    | 0.008     |
|            |           |           | (c) runtime map           | 100      | 0.9      | 81         | 445       | 1/1    | 0.010     |
|            |           |           | (d) land, as-is (sampled) | ≈876     | 3.5      | ≈328       | ≈1800     | 1/1    | 0.001     |
|            |           |           | (e) combo                 | 100      | 0.9      | 81         | 445       | 1/1    | 0.010     |
| `c829a699` | config    | 1 file(s) | full unit run             | 864      | —        | 351        | 1796      | yes    | 0.001     |
|            |           |           | (a) `vitest related`      | 864      | 1.0      | 351        | 1796      | 1/1    | 0.001     |
|            |           |           | (b) oxc graph             | 1        | 7.3      | 5          | 5         | 1/1    | 1.000     |
|            |           |           | (c) runtime map           | 864      | 1.0      | 351        | 1796      | 1/1    | 0.001     |
|            |           |           | (d) land, as-is (derived) | ≈864     | —        | ≈351       | ≈1796     | 1/1    | 0.001     |
|            |           |           | (e) combo                 | 864      | 1.0      | 351        | 1796      | 1/1    | 0.001     |
| `d8e7150a` | new file  | 1 file(s) | full unit run             | 875      | —        | 440        | 2113      | yes    | 0.001     |
|            |           |           | (a) `vitest related`      | 1        | 3.2      | 5          | 5         | 1/1    | 1.000     |
|            |           |           | (b) oxc graph             | 1        | 3.3      | 5          | 5         | 1/1    | 1.000     |
|            |           |           | (c) runtime map           | 1        | 0.5      | 5          | 5         | 1/1    | 1.000     |
|            |           |           | (d) land, as-is (derived) | ≈875     | —        | ≈440       | ≈2113     | 1/1    | 0.001     |
|            |           |           | (e) combo                 | 1        | 3.3      | 5          | 5         | 1/1    | 1.000     |
| `df670b44` | package   | 0 file(s) | full unit run             | 870      | —        | 559        | 2297      | —      | 0.000     |
|            |           |           | (a) `vitest related`      | 295      | 3.6      | 223        | 921       | —      | 0.000     |
|            |           |           | (b) oxc graph             | 295      | 3.5      | 223        | 921       | —      | 0.000     |
|            |           |           | (c) runtime map           | 295      | 0.5      | 231        | 921       | —      | 0.000     |
|            |           |           | (d) land, as-is (derived) | ≈870     | —        | ≈559       | ≈2297     | —      | 0.000     |
|            |           |           | (e) combo                 | 295      | 0.5      | 231        | 921       | —      | 0.000     |
| `8c4ad3be` | package   | 1 file(s) | full unit run             | 876      | —        | 521        | 2165      | yes    | 0.001     |
|            |           |           | (a) `vitest related`      | 304      | 3.7      | 409        | 1139      | 1/1    | 0.003     |
|            |           |           | (b) oxc graph             | 304      | 4.4      | 409        | 1139      | 1/1    | 0.003     |
|            |           |           | (c) runtime map           | 301      | 0.5      | 183        | 905       | 1/1    | 0.003     |
|            |           |           | (d) land, as-is (derived) | ≈876     | —        | ≈521       | ≈2165     | 1/1    | 0.001     |
|            |           |           | (e) combo                 | 301      | 0.5      | 183        | 905       | 1/1    | 0.003     |

## What decided it

1. **The runtime map is already in Vitest.** Vitest 5.1's `experimental.recordDependencies` records, per test file, the
   modules it loaded (1.2 MB of `node_modules/.vite/vitest/<hash>/dependencies.json` for 873 files) and answers
   `--changed` from them. It is where the precision comes from: 29 files instead of 297 on the spaces fix, 2 instead
   of 18 on the web fix, 12 instead of 307 on the fleet fix, 100 instead of 125 on the data commit. Where an import
   reaches everything (the kernel, `plugin-host`, `runtime-contracts`) it picks what the static walk picks. Any run
   with the flag writes the records (one full run, here 4–9 min), so CI's full run on `main` keeps them current, and
   a test file with no record always runs.
2. **It is conservative where it should be.** `tooling/quarantine/quarantine.json` is loaded by `vitest.config.ts`, so
   the record lists it for every file and a change to it reruns all 864, which is right: that file decides which tests
   run. The static graph picked only `quarantine.test.ts`, which caught this bug and would miss the next one.
3. **The static walks are one answer.** `vitest list --changed` and module-graph picked the same files on nine of ten
   commits (one file apart on the kernel commit). Vitest's lists without running the tests, in 3–9 s.
4. **land as-is cannot carry Vitest units, and the reason is not the idea.** One unit's record holds 1 192 `file:`
   looks at test files: Vitest reads every test file's contents at start. So any changed test file (nine of these ten
   commits change one) is a changed read of every unit. Before that, three non-hermetic reads had to go: pnpm's
   `prunedAt` stamp in `node_modules/.modules.yaml` (differs between two installs of one lockfile), Vitest's results
   cache and its transformed-module cache (each run writes what the next reads). With those removed, on the one commit
   with no test change it carried 34 of 41 sampled files and reran the one that read the changed file, plus six that
   had failed on the parent (land never carries a red unit). The CLI commit's land run predates removing the three
   reads; its answer would not change, since every unit there reads the changed `errors.test.ts`.
5. **Several planted bugs were caught by nothing.** No unit test fails for the fleet drain bug (its test landed a
   commit later), the shortcut-table bug in `runtime-contracts`, a wrong line in `help-tiers.txt`, or a `LIKE` pattern
   that stops escaping `_` (the JS ranking filters the extra rows). The full run is green on all four; no selector can
   do better than the suite. The fleet and `runtime-contracts` commits stay in the tables with no ground truth; the `help-tiers.txt` and `_`
   bugs were replaced by bugs a test does catch, and all four are in [results.json](results.json).
6. **Ground truth needed single-file runs.** Under a shared load, a subset rerun is a different load: two files
   (`agent-modes.test.ts`, `w2.test.ts`) failed the full run and three batch reruns with the bug, passed two without,
   and then passed alone with the bug. Only the single-file alternation removed them.

## Reproduce

On a Linux host with Node, pnpm and `strace` (no root needed), from a worktree of `origin/main` with
`pnpm install --frozen-lockfile`, and `@astahmer/module-graph@0.14.4` installed next to the harness:

```sh
python3 verification/bench/test-select/harness/bench.py cli kernel spaces fleet web data config newfile contracts pluginhost
python3 verification/bench/test-select/harness/verify.py cli kernel spaces web data config newfile pluginhost
python3 verification/bench/test-select/harness/land.py fleet data          # needs ataraxy-labs/land-action's bin/inspect
python3 verification/bench/test-select/harness/calibrate.py web:vitest_record …   # real runs of a selection
python3 verification/bench/test-select/harness/score.py > scores.md
```

The harness is evaluation code for this host, not product code: the paths at the top of `bench.py` name it.

## The old gates against the landed checks selector (2026-12-01)

The ten commits above asked which selector is best. This asks the narrower question the shipped tool has to answer: a
change is turned into a run three ways, and each one has to pick the same change's files without hiding a red.

1. **Land/check baseline**: `vitest related <changed files> --run --project unit` — one command that walks and runs, so
   its selection time is fused into its run time (`selection_fused` in the results).
2. **CI baseline**: `vitest run --project unit --changed <base>`; its selection is measured separately with
   `vitest list --project unit --changed <base> --filesOnly`.
3. **Landed**: `node --run test:select -- --json --base <base>`, then exactly the run it names (`vitest run --project
   unit <files>`, or the whole project when it answers `Full`).

A full-unit run on the same tree is the control: it says which files are red, so a gate that ran none of them is
reported as false-safe instead of fast.

Host: `eve-fixe`, WSL2 on x86_64, AMD Ryzen 7 3800X (8 cores, 16 threads), 25 GiB, Node 24.22.3, Vitest 5.1.1
(`--project unit`: `pool: 'threads'`, `isolate: false`, `maxWorkers: 6`), a disposable `git worktree` of `main` at
`21130627f0f4a44b83ed17e221a665a85dc95c81` with `pnpm install --frozen-lockfile`. The host is shared with other fleet
agents; the load average is recorded per sample in the results JSON and ran between 0.2 and 16 (23 during the cold
record). Wall seconds move 10–20 % with it; CPU seconds are the steadier number. Every command ran as a real process,
all three gates on one tree at a time, the order alternating so neither side always ran on the warmer machine.

**This checkout collects 1 445 unit files, not the 896 of the 2026-11-29 section**, and 37 of them fail at `main` on
this host with nothing planted (the older run had 19). Those baseline reds are why the scorecard asks a control to
reproduce its reds before a gate is judged: 37 of the 40 a full run printed failed again in a 40-file rerun at base, so
they are the host's, not a change's, and not one of them counts against a gate.

### Results

Medians over the warm samples (the module and added-test-file cases have three; the rest one, because each of their
gate runs is a full run). `select s` is only measured where the gate answers without running; `run s` is the real run of
exactly what it picked; `red` counts failures in that run, most of them the host's baseline.

| case         | gate            | picked | select s | run s | CPU s | red | exit | fallback    |
| ------------ | --------------- | ------ | -------- | ----- | ----- | --- | ---- | ----------- |
| module       | `related --run` | 33     | fused    | 15.1  | 57.4  | 0   | 0    | —           |
| module       | `run --changed` | 33     | 0.48     | 12.2  | 53.2  | 0   | 0    | —           |
| module       | `test:select`   | 33     | 1.17     | 13.9  | 56.2  | 0   | 0    | —           |
| config       | `related --run` | 1445   | fused    | 528.9 | 2736  | 39  | 1    | —           |
| config       | `run --changed` | 1445   | 0.39     | 465.0 | 2418  | 37  | 1    | —           |
| config       | `test:select`   | all    | 0.61     | 511.5 | 2665  | 40  | 1    | `toolchain` |
| global setup | `related --run` | 1445   | fused    | 432.0 | 2322  | 37  | 1    | —           |
| global setup | `run --changed` | 1445   | 0.41     | 439.8 | 2382  | 38  | 1    | —           |
| global setup | `test:select`   | all    | 0.54     | 509.6 | 2634  | 37  | 1    | `toolchain` |
| added test   | `related --run` | 1      | fused    | 2.16  | 3.5   | 0   | 0    | —           |
| added test   | `run --changed` | 1      | 0.43     | 2.19  | 4.2   | 0   | 0    | —           |
| added test   | `test:select`   | **0**  | 0.90     | 445.7 | 2372  | 36  | 1    | —           |
| known red    | `related --run` | 1      | fused    | 2.15  | 3.5   | 1   | 1    | —           |
| known red    | `run --changed` | 1      | 0.43     | 2.19  | 4.2   | 1   | 1    | —           |
| known red    | `test:select`   | **0**  | 0.90     | 435.7 | 2346  | 38  | 1    | —           |
| cold/no map  | `test:select`   | all    | 0.43     | 429.8 | 2502  | 36  | 1    | `no-record` |
| cold/no map  | `related --run` | 1445   | fused    | 461.7 | 2591  | 36  | 1    | —           |
| cold/no map  | `run --changed` | 1445   | 0.39     | 449.0 | 2565  | 38  | 1    | —           |

Controls: the cold record (record and transform cache removed) is one full run, **1 445 files, 685 s wall, 3 423 s CPU,
40 failed**, and it writes the record for 1 445 files. Warm full runs — the added-test-file gate that fell through to
the whole project, and the known-red control — cost 437–459 s wall and 2 346–2 420 s CPU.

### What the numbers say

1. **On a recorded module the three gates converge.** 33 files, 12–15 s of run, on `plugins/fleet/src/coordinator.ts`:
   thirty-three unit files import it, so no selector can do better than all of them. The difference is in the asking:
   the selector answers in 0.9–1.2 s and hands over an explicit file list, `related` fuses its walk into a 15 s command,
   and `--changed` answers in 0.5 s. Sample 0 of `related` picked 39 and hit one red that later samples did not: the
   load was 15–16 then, which is the noise floor of this host, not a finding.
2. **A toolchain change is the whole suite for everyone.** `vitest.config.ts` and `tooling/test-leaks/leaks.ts` (a module
   the unit project's global setup imports) make all three gates collect all 1 445 files: `related` degenerates to a full
   run, `--changed` selects everything, and the selector answers `Full` with `toolchain` and the path in 0.5–0.6 s. The
   selector cannot save the run; it does say why, in the user's words, before paying for it.
3. **Cold, the old `related` gate loses its answer too.** With `node_modules/.vitest` removed nothing narrows:
   `related` ran all 1 445 in 462 s while the selector answered `Full`/`no-record` in 0.43 s and paid the same 430 s run.
   The module graph `related` walks is cached in the same directory the record lives in, so the "5 s to answer" of the
   2026-11-29 table is a warm-cache number.
4. **An added unit test file is the one place the shipped selector is worse than both old gates.** All three saw the same
   commit (`plugins/fleet/test/gate-fixture.test.ts` added, then a failing `gate-red.test.ts` for the known red).
   `related` and `--changed` each picked that one file and ran it in 2.2 s. `test:select` picked **no file at all** — three
   times out of three for the passing file, once for the red one — and `--run` then handed `vitest run` an empty list,
   which collects the whole project: 440 s instead of 2 s, and a green that only exists because the runner runs
   everything when told nothing.
   Cause, read in `plugins/project-checks/src/test-select.ts:293` (`selectedBy`): an added test file is selected only by
   the "no record" rule, while `toolchain`/`added`/`deleted` all skip it (`:373` filters added **non-test** files), and
   `decides()` only carries `M`/`R` changes. A run — any run — records the file, so the second selection for the same
   unlanded change drops it. Reproduced directly: `test:select --json` answers
   `{"files":["plugins/fleet/test/gate-fixture.test.ts"],"unrecorded":[…]}` on a fresh tree and `{"files":[]}` after one
   `vitest run` of that file, with the commit still holding the file as added. **This is a bug in the shipped selector,
   not in this bench**; anything that passes the list on instead of letting `vitest run` default to everything runs
   nothing, and `checks.select` shares the implementation.
5. **Zero false-safes in this corpus, and that is not a guarantee.** The one planted red — an unconditional failing test
   added by the change — was caught by all three gates, so no gate here reported a green over a red. The corpus is six
   cases and a single plant, all on one module graph; the 2026-11-29 section needed three reruns per red to keep its
   ground truth honest, and this one needed a reproduction pass. A gate is only as safe as the red you planted in it.
6. **What the harness refuses to report.** A red that does not reproduce is not a gate's miss (37 of 40 did reproduce,
   the rest were load); a row without its selection or run seconds is not a measurement; a gate that ran nothing is
   "claims empty" and fails the scorecard; a gate that named nothing while the whole project ran is an _anomaly_ — the
   cost is real, the answer is not a lie. `test_gates.py` pins each of those rules on fixture rows, so the scorecard
   cannot be tuned by editing the results file.

### Reproduce

From a checkout of `main` at the pinned base, with a disposable worktree beside it:

```sh
git worktree add --detach ~/scratch/gs4-gates/wt 21130627f
cd ~/scratch/gs4-gates/wt && pnpm install --frozen-lockfile
cd - && python3 verification/bench/test-select/harness/gates.py \
  --worktree ~/scratch/gs4-gates/wt --base 21130627f \
  --out verification/bench/test-select/gates-results.json            # cold record, then the warm samples
python3 verification/bench/test-select/harness/gates.py --worktree ~/scratch/gs4-gates/wt --base 21130627f \
  --out verification/bench/test-select/gates-results.json --verify-controls   # rerun each control's reds, then rescore
python3 -m unittest discover -s verification/bench/test-select/harness -p test_gates.py
```

`--worktree` must be a disposable `git worktree` checked out at `--base`: the harness plants a commit, adds files and
moves the record aside, so it refuses the checkout it lives in and any main worktree. `--cases` runs a subset,
`--dry-run` prints the plan, and every number above is in [gates-results.json](gates-results.json) per sample, with the
failing file set, the exit code, the load and the fallback reason.

## Narrower refusals, replayed on 2026-12-06's landings

The owner's rule of 2026-12-06 is that a landing's checks take at most three minutes, and a refusal costs the whole unit
project on builder-linux (263–443 s in that day's verdicts). Four refusals had no reason to stay whole-project, so the selector
now answers them (`plugins/project-checks/src/test-select.ts`):

1. **Images, plan and research notes, `VISION.md`** (added, modified or deleted) select the unit files whose own source,
   or a repository module they loaded, names the extension, folder or file name **and** finds files relative to itself
   or the working directory (`import.meta.url`, `process.cwd()`). Without that second condition the marks matched
   prose: 816 of 1 988 files named an image extension and 1 195 a `plans` folder; with it, 13 and 37.
2. **An added module** selects the files that loaded a module in its nearest recorded folder (folder loaders); its
   importers are modified files the record already selects.
3. **A manifest edit without a lockfile change** selects the files naming `package.json` and the changed field, when every
   changed field is inert (scripts, metadata, dependency fields a frozen install checks) or `exports` only gained entries.
4. **A system test file** never refuses: no unit file loads it, and the system gate runs the ones a change touched.

A jj rename is now its source deleted plus its target added (git's `--no-renames` view), so a renamed module still
refuses: the files importing the source break.

`node verification/bench/test-select/replay.ts --map <main-check map> --log <its unit log> --day 2026-12-06` replays every landing of
the day (main's first-parent commits, grouped when committed within two minutes of each other) and the ten planted bugs
of the first section through `answer`, against one full record (main-check's run at `0fb71463`, 1 988 files). Results in
[replay-2026-12-06.json](replay-2026-12-06.json).

| Rules  | Landings | Selected | Under 3 min (model) | Refused: toolchain / unrecorded input / added |
| ------ | -------- | -------- | ------------------- | --------------------------------------------- |
| Before | 101      | 13       | 8                   | (all other 88)                                |
| After  | 101      | 28       | 15                  | 25 (21 with a lockfile change) / 35 / 13      |

Planted bugs: 8 with a ground truth, **8 caught, 0 false-safe** (cli 231 files, spaces 98, newfile 126 through the folder
loaders; kernel, web, data, pluginhost refused as unrecorded input; config as toolchain); fleet and contracts have no
ground truth.

Limits: "under 3 min" is a model, not a measurement: the selected files' times from main-check's loaded full run (10
workers at load ~27) summed over the lander's 4 workers, plus 10 s of Vitest start, beside 35 s of static gates; the
lander's signed per-file cache hits are not counted, so it overestimates. Every change is answered against one record
and this checkout's sources, not each commit's parent. What still refuses most: other markdown (READMEs, skill files,
`feature-map.md`), `capture-stamps.json`, `features.json`, lint caps, and web modules only browser tests load.

## Lockfile edits, pictures and notes, replayed again (2026-12-07)

The owner's rules of 2026-12-07 (a landing takes at most 6 minutes; a lockfile edit must not mean the whole suite): the
selector now reads a `pnpm-lock.yaml` edit (the importers it reaches run, the toolchain alone runs all), sends pictures and
capture stamps to the capture-freshness check, other markdown to the files that read markdown, and feature lists, caps,
the scene index and unloaded `*.gen.ts` tables to the files that name them
([tooling/test-select](../../../tooling/test-select/README.md#a-lockfile-edit-a-picture-a-note)). Same replay, same record:

| Rules            | Landings | Selected | Whole project: toolchain / unrecorded input / added / deleted |
| ---------------- | -------- | -------- | ------------------------------------------------------------- |
| 2026-12-06 rules | 101      | 28       | 73: 25 / 35 / 13 / 0                                          |
| 2026-12-07 rules | 101      | 53       | 48: 18 / 18 / 8 / 4                                           |

Planted bugs: still **8 caught of 8, 0 false-safe** (pluginhost now a 646-file selection instead of a refusal). The two
landings of 2026-12-07 on main at replay time both stay whole-project (a non-inert manifest field, an unloaded web
module): [replay-2026-12-07.json](replay-2026-12-07.json).

Gate time per line, modelled for the selected ones and measured for the whole project:

1. A selection runs on the lander (M1 Pro, 4 workers), which the first sharded run measured 4.8 times as fast per worker
   as main-check's loaded builder-linux log the model reads; scaled by that, selected lines take p50 198 s, p90 258 s.
2. The whole project now runs sharded across the fleet ([tooling/land-shard](../../../tooling/land-shard/README.md)):
   l-r50-plan2 at 01:41, 1 994 files, **4 m 30 s** (m1 1 301 files in 4 m 05 s, eve 693 in 3 m 55 s plus 35 s install,
   builder-linux skipped at load 12); its whole gate took 4 m 50 s. The landing before it, unsharded on builder-linux, took 11 m 02 s
   of tests and an 11 m 47 s gate.

So the p90 line is about 5 minutes either way, inside the 6-minute rule, before the signed cache's per-file hits.

## Read traces, replayed over every pushed landing (2026-12-07)

The selector now answers an added, deleted or unrecorded path from the reads, listings and probes main-check traces
([tooling/test-select](../../../tooling/test-select/README.md#read-traces-package-consumers-and-the-fallback)), a
workspace manifest from its package's consumers, and a path no trace names from its owning package's files. Replayed
over all 1 195 distinct commits `land-queue.log` names as PUSHED, against the lander's map of 9d5c2a99 and the traces of
a full traced run on eve (1 796 files; the run predates the fix that also traces DOM-environment files, so its web
readers are fewer than main-check's):

| Selector          | Whole project       | Refusals                                                   | Selected files p50 / p90 | Modelled tests p50 / p90 |
| ----------------- | ------------------- | ---------------------------------------------------------- | ------------------------ | ------------------------ |
| main's (no trace) | 649 of 1 195 (54 %) | toolchain 178, unrecorded input 279, added 141, deleted 51 | 589 / 856                | 215 s / 255 s            |
| traced            | 32 of 1 195 (3 %)   | toolchain 32                                               | 648 / 1 209              | 178 s / 204 s            |

Planted bugs: **0 false-safe**, 7 caught of 7 scoreable (cli, kernel, spaces, data, config, newfile, pluginhost); web's
ground-truth file left main in a refactor, so no answer against today's record can select it. The first traced replay
missed newfile (an added module and its test): with a trace the selector had dropped the added module's folder loaders,
and it did not count an added test file the record already named. Both are fixed and covered in
`plugins/project-checks/test/test-select.test.ts`. 208 distinct data paths were answered by their owning package
(`fallbacks`), each named in the lander's VERDICT.

The measured baseline the change is judged against is the lander's own: 99 gates from 2026-12-06 19:24 to 2026-12-07
10:17, 70 % of them the whole project, gate p50 4 m 44 s, p90 9 m 25 s (`landq.sh stats`). Modelled tests seconds assume a
selection over 60 s of lander work runs sharded (`SHARD_FILES`, tooling/land-shard), as the lander now does; the static
gates run beside them in 35-70 s.

Tracing costs main-check about 1.5 % of CPU: on a 339-file subset on eve (6 workers) user + sys was 509 s and 565 s plain,
487 s and 603 s traced; wall time moved with eve's load (10-20) more than with tracing.

## Exact selection (2026-12-13)

Owner: a gate takes 5-10 min and never the whole suite. The research fold (be1640d3db84 against b6dfd3824341) selected
637 unit files on the lander's map from Dec 8. Broken down by `--why`: reader marks 385 (341 by marks alone), unrecorded
201, tree guards 55, traced 33, package fallback 24, record imports 23. Three sources carried almost all the marks:
`plugins/plugin-manager/src/templates/provider/index.ts` (299 loaders; it spells `README.md` in code), `apps/cli/src/commands/serve.ts`
(129, `DESIGN.md`) and `apps/cli/src/shared-server/attach.ts` (158; `plans/03-harness.md` in a comment only).

Fixes: marks read code with comments stripped, and with a trace only a source the trace cannot see (child process, worker
thread, native bundler) keeps its loaders; a data path no trace names selects the files that name it and the traced readers
of its folder, never its package; with a trace an added module selects its own folder's loaders only; quarantine readers run
on a quarantine edit only; the lander folds each gate's record rows into its map (`merge-record.ts`) and bounds the
selection by wall time over its shard hosts (`--hosts --wall`), a refusal included.

Replay, one map per column, modelled wall = LPT over the shard hosts (m1 4 × 4.8, eve 8 × 1.2, cascade 10 × 1.0, 2/3
efficiency, 40 s start) / the lander alone:

| Case         | Dec 8 map, old rules | Fresh map, old rules | Exact              |
| ------------ | -------------------- | -------------------- | ------------------ |
| research     | 637, 195 s / 353 s   | 469, 169 s / 300 s   | 117, 69 s / 98 s   |
| 661748e1fd6e | 647, 169 s / 301 s   | 300                  | 254, 91 s / 142 s  |
| 0b5e9f3f2650 | 330                  | 133                  | 94, 58 s / 77 s    |
| d6d454dbe9c2 | 853, 240 s / 444 s   | 732                  | 707, 211 s / 385 s |
| 578f9fca230d | 307                  | 112                  | 98                 |
| 3568ec9d386c | 283                  | 86                   | 85                 |

d6d454dbe9c2 stays large: 591 files import `packages/agent-runtime-contracts/src/contracts.ts`, a real record dependency.
Planted on the research fold (SKILL.md name, plan and README links, old name in a comment, allowlist entry, research index
path, evidence text): every plant-caused failure fell inside the 117 (agents-md, regen, no-old-product-name); the other
failures among the 520 dropped files were baseline or worker-environment failures (no git, missing package on m1). The
landing stub `tooling/land-queue/test/budget-full-stub.sh` is run by hand, so no unit file covers it.

## Function-level carry (2026-12-21)

Never used in a gate and removed on 2026-12-31, with its recorder, its bench `carry.ts` and the full run of main that would
have kept its recording fresh. It shortens a small gate, not a batch: with 203 files recorded right before each of main's
last 400 commits it drops 26 % of the recorded seconds one commit reaches, 13 % for 10 commits together and 1 % for 20
(calculated 2026-12-24 from main's history). The measurements stay for whoever thinks of it again.

`carry.ts` replayed the last 40 commits against one recording of this checkout (`packages/` unit files, 255 recorded,
`--isolate` + coverage). Each commit is undone on the recording (`git apply -R`) so the selector faces the same edits; 9
commits forced the whole suite (toolchain paths) and 19 had no source file left to undo. Seconds are the recording run's
durations, which isolate and coverage inflate, so only the ratio counts.

| Cut                                        | Files      | Seconds (that run's durations) |
| ------------------------------------------ | ---------- | ------------------------------ |
| Skeleton + called functions                | 487 -> 475 | 4761 -> 4610                   |
| + bindings and the names the run read      | 487 -> 462 | 5719 -> 5349                   |
| + per-target namespace and dynamic imports | 487 -> 430 | 5492 -> 4660                   |

Per change, where the cut decides: `fix(secret-stores)` 44 → 12, `fix(memory): purify` 23 → 10, `fix(accounts)` 22 → 10. The rest stay whole for a real reason: they add an import (a module the recording never loaded) or change a
top-level `Schema` or plugin definition that runs at load, or edit a function the tests called.

Soundness: for every commit that carried files, the undone diff was applied and only the carried files run, 57 of 57
passing. Then a `throw` was planted at the top of each of `keychain.ts`'s 8 function bodies; each kept 33 carried files,
and every carried set passed (three runs hit timeouts in `web-serve`, `web-sign-in` and `live-config` under a host load
of 25; each passed on rerun, and no failure named the planted error). Recording costs 155-265 s against 32 s plain on
`packages/`, mostly from `--isolate`; the folder is 36 MB.

### With read traces, and `Schema`/`Effect` values as bindings (2026-12-22)

A file whose recording read a path through `fs` can depend on text no coverage sees: replayed without traces, change 21
(`chore(memory): regenerate the operation catalogues`) carried `packages/sdk/test/codegen.test.ts`, which compares the
generated `operations.ts` and failed. The selector now carries only with a read trace, and the recording run loads both
recorders. That exposed a second fault: the coverage recorder's own reads of every loaded module were charged to the test
file (1488 traced reads for `codegen.test.ts`, 281 real), so nothing carried until `trace-reads.ts` stopped counting
them. A top-level `Schema.*` or lazy `Effect.*` value built from pure arguments is now a binding, not skeleton.

Same 40 commits ending at main, one recording of `packages/` (254 files, `NOTRECODE_TRACE_READS=1
NOTRECODE_TRACE_COVERAGE=1 --isolate`, 102 s), 29 changes with a source edit to undo:

| Cut                                 | Files       | Seconds (that run's durations) |
| ----------------------------------- | ----------- | ------------------------------ |
| Traces + `Schema`/`Effect` bindings | 1071 -> 894 | 7067 -> 5737                   |

Where it decides: `fix(workspace): start a thread workspace` 44 → 11, `feat(inbox): mark read the open tab` 46 → 12,
`fix(observability): rebuild the hourly trace table` 27 → 13, `fix(land-queue)` ×2 25 → 11, `feat(backlog,…)` 28 → 14,
`fix(web-auth): lowering deviceDays` 52 → 34. Change 21 now keeps `codegen.test.ts`.

Soundness: for each of the 10 changes that carried files, the undone diff was applied and only the carried files run:
177 of 177 passing (33, 6, 34, 14, 14, 14, 14, 25, 5, 18). The recording's 4 red files (`requires-install`,
`browser-safe-server`, `no-node-imports`, `screenshot-write`) are red on main too, and a failed file carries nothing.
