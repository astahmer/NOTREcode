# test-select

Which `unit` test files a change has to run, answered from Vitest's own record of the modules every test file loaded — and
refused, with the whole project, in the five cases no record can carry. `node --run test:select` prints the answer and
`--run` hands it to `vitest run`; `node --run test:record` writes the map. A change that touches no unit test file and no
module one loaded selects nothing, and then `--run` starts no Vitest at all: no work and a conservative full run are two
different answers, printed differently. A full selection never runs the whole unit project locally: beside a fleet it is
refused naming the fleet command, and without one only the touched and nearest files run here, the rest left to CI or the
landing gate. Only `--allow-local` (or a CI opt-in) runs the whole project here.

## Why the record, and not a graph

[verification/bench/test-select](../../verification/bench/test-select/README.md) planted one regression in each of ten real commits and scored five
selectors against single-file-verified ground truth. Vitest 5.1.1's `experimental.recordDependencies` caught **8 of 8**
catchable bugs with **0 false-safe**, picked a **median of 116 files** against the static walk's 296, and answered in
**0.9 s** (5.1 s for `vitest related`). `@astahmer/module-graph` and land's recorder, run as-is, added nothing over it,
so the decision is to reuse Vitest and write no selector of our own
(the retired test-select plan, status 2026-11-30).

What that buys on one real commit, from the bench: 29 files instead of 297 on a plugin fix, 2 instead of 18 on a web fix,
12 instead of 307 on the fleet fix — and where an import reaches everything (the kernel, `plugin-host`,
`runtime-contracts`) it picks what the static walk picks, which is the ceiling of either.

## When the map is refreshed

`vitest.config.ts` turns the record on for the whole run (`test.experimental.recordDependencies`) and pins Vite's
`cacheDir` to `node_modules/.vitest`, so the map lives inside the checkout that wrote it — a `jj workspace` has its own,
and `git clean` can never commit one. Any run of the `unit` project refreshes it; `node --run test:record` is the same
run spelled out, and it is what CI's unit job uses.

The record is a per-checkout artifact: a fresh clone, a new workspace or a cache that was removed has no map until one
full run writes it. Until then every test file runs, because a file with no record always runs (Vitest's own rule, which
is why an unrecorded file can never be silently skipped).

A partial record still answers. A run of a few files records those few, and every other unit test file in the checkout
is unrecorded — so it runs, and the selection says so in `unrecorded`. That is the state an executor workspace is in: its
record holds the handful of files it ran, and the selector answers with them plus everything it has never seen.

A row can be older than its file. A gate adds a row only for a file the map lacks, so a recorded test that imports one more
module since keeps a row without it. `stale-imports.ts` therefore reads the imports as they are written today, from the test
file and from every module its row names, and counts whatever leads to a changed module as loaded. It only ever adds tests: a
type-only import adds nothing, and an `import()` counts in the test file alone.

Recording never moves the revision the change is read against. `--run` hands the selection to `vitest run` with
`--experimental.recordDependencies`, which rewrites the map (the map is checked in nowhere: it lives in
`node_modules/.vitest`), while `--base` keeps naming the same commit, so selecting the same change again after a run
answers the same files.

## What forces the whole project

| Rule               | Why nothing may be carried                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `toolchain`        | The file decides which files run or what they load: `vitest.config.ts`, a root `package.json` edit that moves `packageManager` or a Vitest, Vite, TypeScript, tsrs or pnpm dependency (any other manifest edit selects its package's consumers, see below), an added or deleted root `package.json`, a `pnpm-lock.yaml` edit that reaches Vitest, Vite, TypeScript, pnpm or the lockfile's settings (any other edit selects the importers it reaches, see below), `pnpm-workspace.yaml` beyond `catalog:` entries of non-toolchain packages, `tsconfig*.json`, `.node-version`, `tooling/vitest/**`, or a module the record lists as the unit project's config or global-setup input (`vitest.config.ts`'s imports, the modules a global setup imports), except the ones below the table |
| `added`            | Without a read trace only: a new file other than a unit test file, and a rename: the target is new to the tree, so it is in no record and no record can name the test file that loads it. A new unit test file runs as unrecorded instead                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `deleted`          | Without a read trace only: every record that read it is stale, and a deleted file's imports no longer exist                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `no-record`        | This checkout has no map, so nothing can answer for it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `unrecorded-input` | Without a read trace only: a modified file the record does not name as a module or as a unit test file: the record lists imports, never reads, so a data file a test file opens at run time is an input no import edge can stand in for — not even when another test imports it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

Some inputs decide neither which files run nor what one loads: `tooling/heavy-queue/admit.ts`, and the leak check's setup
(`tooling/test-leaks/global.ts`) with the leak and `packages/host` modules it imports, all run in Vitest's main process
only. With a read trace, an edit to one of them selects its own tests, its importers, whoever read it or listed its folder,
and the tree guards. The list is `runnerInputs` in `test-select.ts`; every other input keeps the whole project, also
`tooling/vitest/trace-reads.ts`, which wraps `fs` in every worker of a gate.

The first matching rule wins, in that order. A path that is both added and a toolchain file therefore reports
`toolchain`: the rule that names the file's role is the one a reader needs.

`unrecorded-input` is the conservative end of the same rule Vitest applies: it knows what a file imported, and nothing
about what it read. It costs precision on a change to a file no unit test touches at all, and it is the reason a data
file's edit can no longer answer with an empty selection.

## A lockfile edit, a picture, a note

The owner's rules of 2026-12-07, in `plugins/project-checks/src/lockfile-impact.ts` and `test-select.ts`:

1. **`pnpm-lock.yaml` modified** is read, not refused. The packages whose `packages` or `snapshots` entry moved, and
   every package that depends on one (the snapshot graph walked backwards), reach the importers that resolve to one of
   them or whose own entry moved; the selection is those importers' unit files plus every unit file that loaded one of
   their modules (`added: lockfile-consumers`). A bump of one dependency selects that dependency's consumers. The whole
   project runs only when the edit reaches the toolchain: Vitest, Vite, TypeScript, pnpm itself, or the lockfile's
   settings, overrides and patches. An added or deleted lockfile is still the toolchain. An importer whose only change is
   new dependencies had nothing move under it: it selects the unit files that loaded one of its unedited modules spelling
   a new name. An `exports` entry that left or points elsewhere selects the unit files that loaded the file it pointed at.
2. **A picture or a capture stamp** selects only the capture-freshness check (`added: capture-readers`).
3. **Markdown** other than plans, research notes and `VISION.md` (which keep their narrower marks) selects the unit files
   that spell `.md` and find the tree (63 files on 2026-12-07).
4. **A feature list, a caps file, the scene index or a `*.gen.ts`** no unit file loads selects the files that spell its
   name and find the tree.

## Read traces, package consumers and the fallback

The record lists imports; main-check's recording run also traces what each unit file reads, lists and probes
(`NOTRECODE_TRACE_READS=1` loads `tooling/vitest/trace-reads.ts`; `tooling/land-shard/shard-unit.ts --record` merges the
per-file traces into `node_modules/.vitest/reads.json`, which the lander restores beside the record). With a trace beside
the record, `added`, `deleted` and `unrecorded-input` no longer refuse:

1. **Modified** data the record does not name selects the files that read it (`added: traced-readers`).
2. **Added** selects the files that probed its exact path and the files that listed a folder above it, up to the nearest
   folder that surely existed at the base (one holding a recorded module, a unit file or a modified path): every one of
   those listings changes. A traced call does not prove its folder existed, since a failed probe is traced too.
3. **Deleted** selects its readers, probers and the listers of its folder, plus every file whose record loaded it.
4. **A path behind a tracked symlink** (`.agents/skills`) selects the files that read, listed or probed it through the
   link: the trace names the link, the change names the file (`plugins/project-checks/src/tracked-links.ts`). An edit of
   the link selects everyone who went through it, and a file that left the checkout through one runs for every change.
5. **A data path nobody traced** selects the unit files whose source (or a repository module they loaded) spells its
   name and finds the tree, and the files that read a sibling or listed its folder on the traced run; the answer names it
   in `fallbacks` (`added: package-fallback`), which the land gate prints. Never its whole workspace package (2026-12-13:
   one allowlist JSON put the 24 unit files of `plugins/project-checks` behind a docs fold).
6. **A workspace package's `package.json`** moving more than inert fields selects that package's unit files and every
   unit file that loaded one of its modules (`added: package-consumers`); the root manifest selects the root package's
   consumers unless it moves the toolchain. `notrecode.extends` is inert: only the import checks read it, and they always
   run. Any other plugin declaration moves contributions.
7. **A `pnpm-workspace.yaml` edit of `catalog:` entries only** selects nothing by itself: a version moves nothing until
   the lockfile carries it, and the lockfile rule answers that edit.

8. **A tsconfig edit that moves only `include`, `exclude` or `files`** selects the files that read it and the files that are,
   or load, a path under a moved entry (`added: tsconfig-scope`): Vite compiles a file its tsconfig does not cover without
   that config's options, so the entry can change what a test runs. The whole pattern counts: `plugins/*/sandbox` reaches no
   `plugins/x/src`. Any other field, a pattern with no fixed start, or no
   trace runs the whole project.

`tooling/vitest/test/config-inputs.test.ts` lists the modules the unit project's config and global setup load: an edit to
any of them runs everything, so the config imports `@notrecode/host/heavy-runs`, never the whole package.

A traced child process is invisible to the trace, which is why a data path's own name stays a reader mark beside it.
A changed `.sh`, `.bash`, `.zsh` or `.py` also selects the files that run it at a distance
(`plugins/project-checks/src/program-readers.ts`): a module they loaded names it, or names a program that names it, and
anything they loaded can start a process.
With a trace, a reader mark counts only in a source that reads out of the trace's sight (it spawns a process, starts a
worker, or bundles with Vite, Rolldown or esbuild), and only in its code: comments and the texts of `hint` fields are
stripped before any mark is matched. A `main.ts` has some fifty namesakes, so its reader must spell the program's folder
too, or lie in it; for a `main.ts` in `src` that folder is the package's (`cli` for `apps/cli/src/main.ts`). Without the
stripping, on the 2026-12-13 research fold, a plugin scaffold spelling `README.md` (299 loaders) and a module
citing `plans/03-harness.md` in a doc comment (158 loaders) put 365 unit files behind a docs move. An added module's
folder loaders are, with a trace, the files that loaded an `import.meta.glob(…)` whose pattern matches it, also when its
folder is new: Vite expands the glob in the main process, where no trace sees it. A glob that is not plain literals from
`/`, `./` or `../` (an alias, a brace, a `base`) counts for every file that loaded a module of the added one's own folder.
A folder listed through `fs` is answered by its listers.

Every selected file carries `why`: the rule and the changed path that put it there (`changed`, `imports`, `unrecorded`,
`tree-guard`, `traced`, `marks`, `fallback`, `folder-loader`, `table-reader`, …). `--why` prints how many files each
rule reached, and for a budgeted answer each deferred file with why it was selected and why it was left out.

## What the shape of the change adds: the table readers

One class of change reaches a test file through no import at all, so no record can name it and refusing the record would
be wrong too — the answer is a short, named addition instead of the whole project.

A plugin contributes a command, and `apps/cli` reads it through `cliTree` and `commandTable`: the contributed commands
come from generated indexes and dynamic imports, so `apps/cli/test/contract.test.ts` has no recorded edge to a plugin's
`src/cli/*.ts`, and an import graph can never select it. On 2026-12-01 `notre fleet drain` and `notre worker cache clear`
landed that way: the record did not name the contract test, the land gate passed, and main went red — CircleCI's full
unit run caught it. The same shape covers the tests that read the manifests and the rules table rather than a module.

So a change to any of these adds the fixed **table readers** set to the selection:

| A changed path that…      | Example                                       |
| ------------------------- | --------------------------------------------- |
| is a plugin's CLI command | `plugins/fleet/src/cli/fleet.ts`              |
| is a generated index      | `apps/cli/src/exposed/manifest.gen.ts`        |
| is the command table      | `apps/cli/src/command-table.ts`               |
| is a plugin manifest      | `plugins/fleet/package.json`, `features.json` |
| is the boundaries config  | `tooling/plugin-boundaries/imports.json`      |

The set is one named constant, `tableReaders`, in `plugins/project-checks/src/test-select.ts`, with the reason above it:

```
apps/cli/test/command-table.test.ts   apps/cli/test/contract.test.ts   apps/cli/test/w1.test.ts
apps/cli/test/render-parity-runs.test.ts
apps/cli/test/render-parity-triggers.test.ts
apps/cli/test/render-parity.test.ts
tooling/plugin-boundaries/test/cli-commands.test.ts               tooling/agents-md/test/*.test.ts
```

Each name is expanded against `vitest list`'s universe, so a file the `unit` project no longer collects is not selected
and a name that does not exist is not an error. A plugin's `package.json` is also a `toolchain` path, and that rule comes
first: the whole project runs, which covers the table readers many times over. The table rule is the answer for the
paths that are not toolchain — a plugin command, a generated index, a features list, the boundaries config.

The selection also says so: `Selected.added` carries `['table-readers']`, `node --run test:select` prints
`added: table-readers` at the end of its summary line, and the land gate's receipt says `plus table-readers`.

## Function-level carry: dropping an import that ran none of the change

The record says which modules a test file loaded, not which code in them it ran. A file selected only because it
imports a changed module (every `why` is `imports X`) is dropped when its recorded run proves it executed none of the
change (land's carry, after Ataraxy-Labs/shipbench). `plugins/project-checks/src/function-carry.ts` holds the rule; its
top comment is the definition.

- **Recording.** `NOTRECODE_TRACE_COVERAGE=1 pnpm exec vitest run --project unit --isolate <paths>` loads
  `tooling/vitest/trace-coverage.ts`, which takes V8's precise coverage per test file, maps every function that ran back
  through Vite's source map, and writes `node_modules/.vitest/coverage/<file>.json`: whether the file passed, and per
  module it loaded the blob hash plus what it observed (skeleton, called functions, the bindings its code read). The run
  must isolate: with a shared module graph a file can call a closure another file created. Isolating the whole project
  takes several times as long as main-check has, so main-check records a slice after each verdict
  (`main_check_coverage_seconds` in landq.conf, off by default) with `coverage-upkeep.ts`: `prune` drops the rows the
  commits since the last check may have made untrue, `pick` takes the files without one that load the most modules, and
  `fold` adds what `shard-unit.ts` recorded for them to `coverage.json` beside `reads.json`, each module record stored once.
  It stays off because it shortens a small gate, not a batch: with 203 files recorded right before each of main's last 400
  commits, the carry drops 26 % of the recorded seconds a single commit reaches, 21 % for 5 commits together, 13 % for
  10 and 1 % for 20 (calculated 2026-12-24 from main's history, no test ran). Most losses are a changed import list or
  load-time statement.
  On three real batches of 21 to 91 modules whose reds are known, even a perfect recording brings none of the five reds
  the budget cuts back, so the recording stays off for good (2026-12-24; calculated on a replay, not a gate run):

  | Landing | Reds in the 900 s cut, today | With a perfect recording | Selected seconds, today | With a perfect recording |
  | ------- | ---------------------------- | ------------------------ | ----------------------- | ------------------------ |
  | 3283    | 0 of 2                       | 0 of 2                   | 6,944                   | 6,944                    |
  | 3285    | 1 of 1                       | 1 of 1                   | 6,579                   | 6,565                    |
  | 3287    | 3 of 6                       | 3 of 6                   | 8,453                   | 8,218                    |

  Three of the five broke on module-level code, which every loader runs. When an added import or constant counts for nobody,
  3285 falls to 2,970 s, but that rule is unsafe. The price: 4 s more on a 4.5 s file, and 1 GB compressed for all 3,219
  unit files.

- **Cut.** A module is a skeleton (top-level statements that run at load, and its import list), bindings (inert
  top-level declarations: imports, functions, classes of methods and plain fields that extend nothing or a class `effect`
  builds, consts of literals, functions, `new Map([…])` and `new Set([…])`, and consts built by `Schema.*` or a lazy
  `Effect.*` from pure arguments) and functions, each hashed on its own text with nested functions and
  comments cut out. `Schema` and `Effect` count only as the named imports from `effect`, and `Effect.run*` is never
  pure: the rule trusts that building a schema or an Effect value runs no code of the module's own. A binding also
  records the local imports it reads at load, and a carry fails when head's bindings read one the recording did not (a
  new import cycle could leave it undefined).
- **Carry.** At head, every module the file observed must be the same blob, or keep its skeleton, every function it
  called, and what every name it read resolves to. A failed recording, an unmapped module, a missing recording or a
  missing read trace carries nothing: coverage cannot see a file read through `fs` (a generated source a test compares
  against), so only a file whose trace proves it read nothing changed may be dropped. The answer lists dropped files in `Selected.carried`, and `--why` prints them.

`coverageOf` reads a merged `coverage.json` beside the record, or the `coverage/` folder. Until main-check has written
one, the selector answers exactly as before. What it still selects: a new import (it loads a
module the recording never ran), a new or changed top-level call to the checkout's own code, and an edit inside a
function the run called.

## A page source: the web bundle checks

The two unit files that build the web UI and read what Vite rendered (`apps/web/test/bundle-budget.test.ts` measures the
page's gzip budgets, `apps/web/test/scenes-production.test.ts` proves no chunk holds the scene tooling or the viewer) call
the bundler; the test process imports neither a view, a shell component nor a plugin's `ui/scenes.ts`. So a change to a
page source reaches them through no import, exactly like the table readers above.

They were tree guards until 2026-12-08, which cost the landed gate their 43 recorded seconds on every landing
(`results.json`, 84acee08). Now a change to one of these adds both:

| A changed path that…                  | Example                                              |
| ------------------------------------- | ---------------------------------------------------- |
| is a page source                      | `apps/web/src/web/views/x.ts`                        |
| is the scene viewer or the sandbox    | `apps/web/sandbox/serve.ts`                          |
| is the page entry or its Vite config  | `apps/web/index.html`, `apps/web/src/vite-config.ts` |
| is the scene tooling or a declaration | `packages/ui-scenes/**`, `plugins/*/ui/scenes.ts`    |

`webBuildInputs` and `webBuildTests` in `plugins/project-checks/src/test-select.ts` hold them; the receipt says
`web-build-readers`, and every other landing leaves them to main-check's whole unit project after the push. A page source
no record names is still `unrecorded-input` and runs the whole project, which covers them too.

## After an edit: `node --run t`

```sh
node --run t                                       # the unit tests your edit affects
node --run t -- plugins/usage/test/usage-sort.test.ts   # these files or folders
node --run t -- --base 'fork_point(@ | main@origin)'    # your whole stack instead of the last revision
```

`t.ts` asks the same selector as everything below, and differs from a landing's run in four ways:

- **It runs on the fleet** when this machine has fleet workers configured: the working copy travels as in
  [`test:remote`](../test-remote/README.md#a-run-that-outlives-its-caller), the output comes back while the tests run, and the last line is the same as
  here. The same files on the same tree take the answer they already have. `--allow-local` or `NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1`
  runs them here. With no worker configured (CI, a fleet host) they run here. Only a run here adds to this checkout's own record.
- **It brings the map.** `fleet-map.ts` copies the map main-check keeps on the landers (`~/fleet/test-map`) from the first
  configured fleet worker that answers, asks again after an hour, and prints which commit it is from and how old it is.
  `NOTRECODE_TEST_MAP` names another place: a folder, or `<ssh target>:<folder>`. With no map it says why and follows the
  import graph, which cannot see a file a test reads without importing it.
- **It leaves the tree guards to the gate**, unless one loads an edited module of its own package, and with them every
  test the map names only because it read 100 or more source files as text; it prints how many. One whose own file you
  edited still runs. `node --run tree:check` runs the tree rules.
- **It runs the closest files up to a cap** (`--budget`, 20 recorded seconds, each file counting 1 s more) and counts the
  ones it left out. A `Full` selection is narrowed through `ChangedFiles` to the touched test files and the tests nearest
  the change, never the whole unit project: it prints one line that the rest is left to CI or the landing gate, then runs
  those files. `--allow-local` only decides where it runs, on this machine or on the fleet; it never turns a full selection
  into the whole project here.

The last line and the exit code are the verdict, and after an edit the last line always counts the affected files the run
left to the landing gate, also when it is green. `t: PASS` with exit 0 means every other affected unit file ran. Exit 3 is
`PARTIAL, NOT A FULL PASS` or `NOTHING RAN`: files over the cap, a system file (named, never run), a selection without the
map, or no edit. Exit 1 is a red test, 2 bad usage, 75 a place in the heavy queue. `node --run` turns every code but 0 into
1, so read the last line; `node tooling/test-select/t.ts` keeps them.

## Usage

```sh
node --run test:select                      # the files this change must run, one per line
node --run test:select -- --json            # the `Selection` as JSON
node --run test:select -- --run             # run them and record the map again; a Full selection narrows locally unless --allow-local or CI
node --run test:select -- --base origin/main
node --run test:select -- --json --budget 900 --durations results.json   # a landing's run: nearest files first
node --run test:select -- --json --budget 900 --related --durations results.json   # without what no moved name reaches
node --run test:select -- --json --budget 120 --sample-unrecorded   # pnpm test's cut of a partial record
node --run test:select -- --why --hosts shard-hosts.tsv --wall 600 --durations results.json   # bounded by wall time
node --run test:select -- --help
notre checks select --base origin/main     # the same answer on every channel, from any folder of the checkout
```

`--budget <s>` cuts a selection to what a landing runs (`plugins/project-checks/src/test-budget.ts`): the touched test
files, unrecorded files and tree guards always, then files that read a changed file, its folder or a table it feeds, or spell a string it moved (the rarest
first, 15 % of the budget at most), then the files of a package the change touched, then the other readers, then files whose own source imports a changed module or that are at most two imports from
one, then files that import its package, then the rest, then the files `--related` calls far, each tier shortest first, until `<s>` recorded seconds (`--durations`, a
Vitest `results.json`) are spent; `--file-overhead <s>` adds what each file costs beyond its recorded time (import,
transform, setup; the lander passes 1 s). `--sample-unrecorded` (with `--budget`; `node --run test` passes it) treats the answer as no record when there is no record, or one that leaves out too many unit files: if its unrecorded files alone would cost more than `<s>`, touched tests and the tree guards run first, while unrecorded tests of a touched package and what the record connects to the change run within the budget, before the sampled rest. No file over `--max-file` (90 s) runs. What is left is `Selected.deferred`, which the
whole unit project main-check runs after the push covers.

Three test files go first whenever the change selects them (`cutThenRed`): `compaction.test.ts`, `agent-presets.test.ts` and
`runs-storage.test.ts`, which hold prompt text word for word. They were chosen knowing the answer: landing 3287 turned
them red on main after its gate had selected them and cut them from the budget (2026-12-24). So they show that the order works
for those reds, not that it finds the next one. Add a file only when all three hold: it was red on main, a gate had
selected it and cut it, and it is cheap.

`--red-before <file>` names the test files an earlier gate refused a line for, one a line: they spend the budget right after
the tree guards, before the package's own tests. It is an order: a file the change did not select is not added. The lander
passes it unless `LAND_RED_BEFORE=off`, from the `tests.new` of the gate folders it keeps, which leaves out
main's own reds and files that passed on a second try. The history is per host: a fresh host has none and uses
the order without it until its first refusals.

`--no-refill` leaves what is left of the budget unspent after the files that import a package the change touched: the rest
and the far files reach the change only through a boot. `Selected.deferred.refill` names those the budget still had room for,
so a red main-check finds in one of them can be counted. A change the record cannot carry (`Selected.bounded`) fills the
budget as before: there, nobody knows what is connected. The lander passes it unless `test_refill=on` in `landq.conf`
(`LAND_REFILL=on` for one gate). main-check's first round never does.

`--related` takes out the files no name of the change reaches (`plugins/project-checks/src/related.ts`). Most of a
landing's files loaded the changed module only because they boot the runtime: this follows the statements that moved
through the statements, imports and re-exports that read them. It leaves out only a file whose every reason is `imports …`,
and keeps the file whenever the names cannot answer: a statement that runs at load, a computed `import()`, a module that
does not parse, a changed `.css` or `.json`, a refused selection. They are listed in `Selected.unrelated`, apart from
`deferred`, and main-check runs them after the push. The filter runs before the budget cut: after it, the budget spent itself
on files the filter then dropped, and deferred files the change does reach. A file that stays only because it loaded the
change through a computed `import()` (every test that boots the built-in plugins does) is named in `Selected.far`, and the
budget runs it last; one that is one or two written imports from the change (a direct test) is in `Selected.close` with that number, and runs first,
nearest first. So is a test that calls an operation the change starts or stops contributing to (`joins <operation>` in `why`, from the
recorded rows in `test/boot.gen.json`): no import shows that link, and on 2026-12-25 a new doctor check left both tests that list the
doctor's checks to main. So is a test that runs a changed shell or Python program, itself or through one program that names it (`runs <program>`):
landing 3895 changed `land-git.sh` and left 22 tests behind it to main, most of them its own. A file that something else selected too (a path it reads, its package's manifest) is a direct test all the same, also in a
bounded selection: until 2026-12-24 it was not counted, so a gate could leave it out without saying so. With a wall the direct tests may fill all of it and spend nothing of the budget, which limits every weaker link;
`Selected.direct` counts them, with their recorded seconds, the ones left out and the ones without a recorded time. The filter also judges the `--red-before` files, so a file
that was red in an earlier gate can be left out as not related. The lander passes it
unless `LAND_RELATED=off`, under `node --expose-gc`: without a collection the parser's memory stays until the end
(1.3 to 1.5 GB on a kernel edit, 0.5 to 0.8 GB with it).

`--hosts <shard-hosts.tsv> --wall <s>` (600 by default, owner 2026-12-13: a gate takes 5–10 minutes) bounds the whole run
by wall time: the hosts' `max-workers × speed`, at the two thirds of it a gate measured (the sharded whole project ran at
25.6 recorded s per second on 38.8 nominal), times the wall left after 40 s of startup, is what every tier may spend
together. `Selected.estimate` is the split over the hosts by duration (longest file first onto the host that finishes it
soonest) and the wall time it predicts. With `--budget` or `--hosts`, a refusal is never the whole project: every unit
file is cut the same way, the touched files and the tree guards first, then the files the record connects to the rest of
the change (`Full.why`), and `Selected.bounded` keeps the reason `Full` would have named. The lander passes both (`LAND_TEST_WALL`, `LANDER_SHARD_HOSTS`).

After each gate the lander folds the rows its run recorded for unit files the map lacks into the map
(`node tooling/test-select/merge-record.ts --into <map> --from <record dir> --reads <trace folder>`), with what each file
read: a test file added since main-check's last full run stops running as unrecorded after its first gate. A file whose
modules are known and whose reads are not still counts as unrecorded. Rows the map has stay main-check's.

Before main-check installs a fresh map it logs the unit files that grew slow (`sizes:` lines in `main-check.log`,
`tooling/test-select/size-report.ts`): a known file whose recorded time passes 7.5 s, and a file added since the last
run that takes over 1 s, with the commit that added it. It refuses nothing.

`--base` names the revision the change is read against; it defaults to `@-` in a jj workspace and `HEAD` in a git
checkout, and `NOTRECODE_TEST_SELECT_BASE` overrides that default. Exit codes: `0` answered, `1` the answer could not be
read, `2` bad usage.

`node --run test:select` only works from the repository root (it resolves its root from its own path). To ask from
anywhere inside the checkout, use `notre checks select` — the `checks.select` query of `@notrecode/project-checks`, which is
also an agent tool and an MCP tool — or pass `--directory <a folder of the checkout>`; it resolves the root with `jj
root`, then `git rev-parse --show-toplevel`, and every later step reads from there.

The answer is a Schema (`plugins/project-checks/src/test-select.ts`):

```ts
Selection =
  | { _tag: 'Selected'; files: string[]; recorded: number; unrecorded: string[]; added?: Addition[]; fallbacks?: string[]
      why?: Record<string, string[]>; inert?: Inert[]; deferred?: Deferred; estimate?: Estimate; bounded?: { reason; paths }
      unrelated?: { files; seconds }; far?: string[]; close?: string[] }
  | { _tag: 'Full'; reason: 'toolchain' | 'added' | 'deleted' | 'no-record' | 'unrecorded-input'; paths: string[]; why?: Record<string, string[]> }
```

`recorded` counts the selected files the map knows, and `unrecorded` names the selected files that run only because they
have no record. `added` (`Addition`, the literals in `plugins/project-checks/src/contracts.ts`) names what the answer
carries beyond the record, from the shape of the change or a trace, and `fallbacks` the data paths no trace named
([the table readers](#what-the-shape-of-the-change-adds-the-table-readers)). `Full.paths` are the changed paths that
decided the reason; `no-record` names none, because no path did. A `toolchain` answer keeps in `why` the unit files the
record connects to the change, so a run cut to a budget starts with them.

`--run` starts nothing for `Selected` with no file: no Vitest process, exit `0`, and the summary says `nothing to run`.
That answer and a full run read differently on purpose — one says the change decides nothing, the other says the record
cannot carry it. For every other answer `--run` spawns `vitest run` with `--experimental.recordDependencies` and exits
with the code the run itself exits with. A `Full` selection never runs the whole unit project locally: on a machine with
fleet workers configured it is refused, exit `2`, naming `node --run test:remote -- unit --changed --typecheck`; without
fleet workers (or on a fleet host) it runs only the touched test files and the tests nearest the change, cut by the same
`ChangedFiles` helper as `test:remote -- unit --changed`, prints one line saying the rest is left to CI or the landing
gate, and exits with the code of that run (spawning nothing when no file is near). Pass `--allow-local`, set
`NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1` or run in CI to run the whole unit project there anyway.

## Two deviations from a bare `vitest list --changed <base>`, both measured

1. **The change is read from jj.** `vitest list --changed <base>` uses Vitest's `git` provider, which runs `git diff` in
   the working copy. A jj workspace has no git working copy, so the call fails with `VITEST_GIT_COMMAND_FAILED` — before
   it reads a single record. `select` therefore lists the change itself (`jj diff --summary --from <base>`, `git
   diff --name-status -z --no-renames` plus `git ls-files -z --others` when the checkout has no `.jj`) and keeps jj's
   status letter, which the added/deleted/rename rules need. Git's fields are NUL-separated because a path is only a
   whole path with `-z`: a name with a space in it read as a line is two fields, and a change read as no fields is an
   empty selection. A jj rename is answered as an addition of its target, for the same reason a new file is.
2. **The change is compared to the record here, not by Vitest's last-run timestamps.** `vitest list --sinceLastRun`
   compares the record's `at` stamps against the checkout's files, so any run — including the one `test:select --run`
   hands over — refreshes the record and a second selection of the same unlanded change answers nothing. The record is a
   list of modules per test file (`dependencies.json`), so `select` reads it and matches the changed `M`/`R` paths against
   those lists: Vitest's `--changed <base>` rule, with the change named by `base` instead of by whatever ran last. A test
   unit test file the record does not know still runs, whether or not the change touched it, and is reported in
   `unrecorded`: the files come from `vitest list --project unit --filesOnly`, so a file the project collects and the
   record never saw is exactly a file a run would have caught.

Both are what the bench measured on a git worktree, restated for a jj workspace; the base still decides every refusal.

## What it cannot see

- **A `system` file is never selected.** The `system` project spawns processes, and no in-process record sees what a
  child loaded. `select` only ever reads `projects.unit`, so a `system` file runs when CI's own system job runs it.
- **A read in a child process.** The trace sees the reads of the test worker only; a test that spawns a process that
  reads a file is answered by the file's name as a reader mark in a source that spawns it. Without a trace
  (a checkout that never ran a recording run) a data file is answered with `unrecorded-input` and the whole project runs.
  CI keeps running the whole suite on main after each push.

## Tests

`plugins/project-checks/test/test-select.test.ts` (the selection cases), `-traces`, `-record`, `-checks` and
`-web-build` share one fixture (`test-select-fixture.ts`): a scratch jj repository with its own `unit` project and its own
`node_modules/.vitest`, recorded with a real Vitest run. Split per concern on 2026-12-08 (case shares 50.9 / 24.5 / 17.1 /
7.5 %, plus the web build rule) so a change selects the part it touches. The selection file asks for the answer twelve
times: no record, a recorded edit (one file), the same edit selected twice with a run in between, a test file the record
does not know, an edit to a module the config imports, an edit to a module the global setup imports, a new unit test file,
a toolchain edit, an added file, a deleted file, a rename, and an edit to a tracked data file one test file reads at run
time through the Effect filesystem — the one edit no import edge can name. The `-checks` file runs `checks.select`,
through a kernel whose thread workspace is a subfolder of the fixture: it resolves the checkout from there, names the root
and the base it read, answers a folder outside any checkout with the recovery hint, and exposes exactly one tool entry.
The `-traces` file answers what main-check's traced run leaves beside the record, the `-record` file what a damaged row
must not be trusted for, and `-web-build` the page-source rule above. Real processes, no mocks, because the contract is
three of them: `jj`, the record file in the middle, and `vitest list` for the universe of test files.

`plugins/project-checks/test/selection-scenarios.test.ts` scores the whole answer on small edits: selection, `--related`
and budget in one go, on a checkout of 19 files. Each row names the tests its edit can turn red and the others that still
run, so a selector change that misses a test or runs more of them has to edit a row.

`tooling/test-select/test/run.system.test.ts` runs the entry itself in a scratch Git checkout: the entry is copied in (a
symlink would resolve back to this checkout, and the answer would be about the wrong change) and resolves the packages
it imports through this installation. It proves what only the entry can: an untracked file whose name contains a space is
one added path, an identical tree selects no file and `--run` then starts no Vitest at all (the test file's body writes a
marker, and the marker is the evidence, never a timing), `--run` records the import only that run traversed while the same
diff still names the test, and a bad flag exits `2` instead of answering nothing.

It also carries the table-readers case, the one the record can never answer: the fixture commits a plugin command, a
test that imports it and a test file that reads the command table without importing any command, records the project,
then modifies the plugin command. The record names it through the importing test only, so the assertion is that the
selection names `apps/cli/test/contract.test.ts` as well and reports `added: ['table-readers']` — red on a selector that
answers from the record alone, which is exactly how main went red on 2026-12-01.

## Which inputs cost the most when they change (`--advise`)

`node --run test:select --advise` answers the other half of the selection question: every input a unit file recorded as
read, probed or listed, ranked by the recorded seconds of the unit files that would rerun if it changed, costliest first
(the same data `land advise` reads; 2026-12-08, [land-queue README](../land-queue/README.md)).

```sh
node --run test:select -- --advise [--json] [--durations <results.json>]
```

The read trace is main-check's `node_modules/.vitest/reads.json`; a file no full run recorded counts 3 s, the budget's
default, and a listed folder counts as one input because a file added there is a change no trace names. A checkout with no
trace says so and names `node --run test:record`, never an empty table. On the lander's record of 2026-12-08 10:56 the top
is `apps/cli/build.ts` (463 files, 2 073.7 s), then `apps/cli/src/exposed/manifest.ts` and the runtime-contracts tables:
that is the fan-out `landing-speed` #4 asked us to name with a number instead of a hunch.
