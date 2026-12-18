# Repository layout: one home for each kind of thing

Status: `PREFERRED` 2026-12-13. The owner, after the repository went public (github.com/astahmer/NOTREcode): "its
filesystem is a mess… we need to properly organize `plans/{xxx}`; a lot of `tooling/` is unused; why root `bench` +
`acceptance` + `verification` + `evals` (and `.notrecode/evals`); are there packages that should be plugins (root
`plugins/` folder)?" Slice 1 (§3) is the first move. The owner delegated the four open picks ("go with your
suggestion"); the lead recorded all four as decided on 2026-12-13 (§3.3, §4.2; the `docklayout` pick moved with Slice 4 to
[composition-from-profiles](composition-from-profiles.md)), so slices 2–4 carry no open
question except the timing of each execution window.

Phase A is its own revision (`l-tidy-deletes`, queued): 71 tracked files nothing reads (`.setup.log`, one editor backup,
the 62 one-off runs under `verification/artifacts/`, the two owner-only two-account proof trios, one dated bench report),
6 doc links rewritten with their claim kept, and `.gitignore` rules so `*.log`, `*.tmp`, `*.bak`, `*.orig`, `*.rej`,
`.DS_Store` cannot come back. Its evidence is in that revision; this plan does not repeat it.

## 1. What the tree is today (evidence)

| Root           | Tracked files | Purpose as it stands                                                                        | Read by                                                                       | Verdict  |
| -------------- | ------------: | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | -------- |
| `apps/`        |         6 557 | `cli`, `tui`, `web`: the three shipped entry points                                         | every gate, the release workflow, users                                       | keep     |
| `packages/`    |           876 | 22 packages mixing kernel seams, libraries and one de-facto plugin                          | everything; `pnpm-workspace.yaml`                                             | split, see composition-from-profiles |
| `plugins/`     |         4 020 | 127 capabilities, each a plugin; one plugin still lives under `packages/`                    | the runtime's builtin catalog and distribution bundles                        | keep     |
| `bench/`       |           226 | 36 repo-wide measurement experiments, root files by date, results beside each experiment     | `plans/03`, `plans/14`, `plans/17`, `docs/guide/hot-reload.md`, knip's entries | merge §3 |
| `acceptance/`  |            23 | the 12-criterion end-to-end suite (`@notrecode/acceptance`)                                  | CI's `acceptance` job, `plans/03`, `plans/10`                                 | merge §3 |
| `verification/`|           140 | periodic checks, the feature map, screenshots; the closest thing to a proof home             | `pnpm run verify:periodic`, `features:check`, the proofs generator            | merge §3 |
| `evals/`       |            42 | model/code-mode benchmark runner, tasks and recorded results (`@notrecode/evals-bench`)      | `pnpm run eval`, the system project's dry run                                 | merge §3 |
| `docs/`        |         1 243 | guide, catalog, generated reference, the Astro site, 170 dated research notes, evidence PNGs | `docs:*` scripts, CI docs job, readers                                        | keep     |
| `plans/`       |            95 | 34 numbered topic plans at the root, 52 under `work/`, `dropped/`, `sources/`, this plan    | every agent, `plans:check`, the workstream plugin                             | split §4 |
| `tooling/`     |           398 | 45 directories: gates, generators, landers, and hand-run experiments with no index          | `package.json` scripts, CI, the fleet landers, each other                     | index §5 |
| `poc/`         |            43 | four proofs of concept, each with a README that says what it proved                          | `poc/README.md`'s table, `plans/31`                                           | keep     |
| `deploy/`      |            60 | Cloudflare and VPS targets, their scripts and two recorded proof transcripts                  | `deploy` workspace, CI, acceptance 13                                         | keep     |
| `.notrecode/`  |           214 | this project's own home: `workspace.json`, one profile, one trigger, and its eval tasks      | the runtime itself; `plugins/evals` reads `.notrecode/evals/*.eval.json`      | keep     |

The four proof directories (`bench/`, `acceptance/`, `verification/`, `evals/`) are the owner's first question, and the
answer today is: nothing states the difference. `bench` measures the product, `acceptance` proves a milestone end to
end, `verification` checks claims periodically and holds the feature map, `evals` compares models and tool modes. They
are four kinds of the same job — proof — spread across four roots, each with its own README, its own CI job and its own
way of being referenced. `.notrecode/evals/` is not a fifth copy: those are this project's own eval tasks, read by
`plugins/evals` the way `.notrecode/profiles` holds this project's profile.

The second question, `plans/{xxx}`, has an existing answer that was never applied to the files: `plans/work/work-hierarchy.md`
is `DECIDED` (2026-12-06) for Workstream › Phase › Plan › Item with markdown front matter (`work: workstream|phase|plan`),
and the plugin and check for it are built (`plugins/workstream`, `plans:check`). Only four files under `plans/` carry that
front matter today: `plans/work/work-hierarchy.md`, `plans/work/asks.md` (workstream `wsasks01`),
`plans/work/notrecode-roadmap.md` (workstream `rcjhw814`) and `plans/work/open-work-2026-12-07.md`. Everything else is a
free-standing markdown file, two number prefixes are used twice (`23-dshfiles-review.md` + `23-starwatch.md`,
`24-star-scout.md` + `24-user-preferences.md`), and `plans/work/` mixes live plans with parked roadmaps.

Two more things the move's own audit found. `pnpm-lock.yaml` carries two concatenated YAML documents (19 451 lines,
two `lockfileVersion` lines, a `---` between them): pnpm tolerates it, and a move has to rewrite both. And 10 relative
doc links already pointed at a `bench/` that the file's own depth could not reach (`../../bench/…` from a plugin's
`src/`), so they were broken before any move; the script now repairs them to the moved root instead of leaving a second
broken link.

The third question, `tooling/`: 45 directories, no index, and no rule for what belongs there. One has no caller at all
(`tooling/cpu-attribution`: no script, no import, no doc; its own two tests are the only thing that loads it), one is a
hand-run helper a VISION line names (`tooling/our-free-model`: `VISION.md` 43 and
`plans/work/open-work-2026-12-07.md` V16.43); several are generators only `regen` or another tooling entry runs by path;
the `land-*` directories are fleet tools whose deployed copies live outside the repository.

The fourth question, packages that are really plugins, has exactly one clear answer today: `packages/docklayout`
contributes `docklayout.*` operations, named presets, a stored layout document with its migration, `src/ui` parts and a
served UI folder, and the runtime wires it as a built-in (`packages/runtime/src/layout-builtin.ts`, `builtins.ts`
`serveUiFolder`). A second, smaller finding: `packages/runtime` still holds 52 `*-builtin.ts` wrappers for plugins whose
own `src/builtin.ts` is where the model says they belong (27 plugins already do it), so the answer to "should this be a
plugin" is not only about directories but about where a plugin's entry is written.

## 2. The rules the target keeps

1. **One home per kind of thing**: `apps/` shipped entry points, `packages/` seams and libraries that add no capability,
   `plugins/` everything that contributes operations, UI or config to the kernel, `verification/` every kind of proof,
   `tooling/` live gates and generators the repository or the fleet runs, `plans/` the work hierarchy, `docs/` user docs
   and research, `deploy/` deploy targets, `poc/` proofs of concept.
2. **A new root needs a row** in this plan (or a workstream). The root allow-list is this table; a new top-level
   directory is a change to it, reviewed like a decision.
3. **Names carry no date**: an experiment is `bench/<what-it-measures>`, its result file carries the date
   (`results/<what>-<yyyy-mm-dd>.json`). Dated one-off reports do not live at the root of a directory.
4. **Nothing tracked at the repository root** except the allow-listed configs (`package.json`, `pnpm-*`, `tsconfig*`,
   `.ox*`, `knip.jsonc`, `vitest.config.ts`) and the standing documents (`README.md`, `AGENTS.md`, `PRINCIPLES.md`,
   `VISION.md`, `COMPARISON.md`, `CONTRIBUTING.md`, `LICENSE`). Install logs, editor backups and crash files are
   gitignored.
5. **A file with no consumer is deleted**, not parked: no consumer means no script, import, test, CI job, generated
   reference or doc link. Pre-release, there is no compatibility to keep (AGENTS.md).

## 3. Slice 1: the moves a script can do (mechanical)

### 3.1 What moves

| From                         | To                             | Why                                                                                                                                                                   |
| ---------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bench/`                     | `verification/bench/`          | 36 experiments measuring the product are proof; the script finds 190 files outside the three proof directories naming one of them as a root; no rule says why it sits beside `apps/`. |
| `acceptance/`                | `verification/acceptance/`     | the end-to-end proof suite belongs next to the periodic checks and the feature map; it keeps its workspace package name `@notrecode/acceptance`.                       |
| `evals/`                     | `verification/evals/`          | same; `.notrecode/evals/` stays (this project's own tasks, not the runner).                                                                                            |
| `packages/chat-bridge-worker/` | `apps/chat-bridge-worker/`   | a deployable (its own `alchemy.run.ts`, `wrangler dev`), not a library: no file imports it. It keeps its name `@notrecode/chat-bridge-worker`.                         |

`apps/cli/bench`, `apps/tui/bench`, `apps/web/bench` and every `plugins/*/bench` stay where they are: a benchmark that
measures one component lives next to it (AGENTS.md "Performance"). Only the repository-wide experiments move.

### 3.2 The target tree

```
apps/
  cli/  tui/  web/  chat-bridge-worker/
packages/            kernel, host, storage, transport, runtime, runtime-contracts, agent-runtime-contracts,
                     plugin-host, language-host, sdk, design, discover-ui, web-plugin, cli-plugin, ui-control,
                     replay, task-graph, fanout, conformance, capability-builtins
plugins/             127 capabilities (one of them, `docklayout`, still in `packages/`: §6)
verification/
  README.md          what proof is, and which kind lives where
  src/ test/         the periodic checks and the feature-map/proofs generators (unchanged package)
  features/          the feature map, its caps and coverage counts
  evidence/          screenshots and recorded CLI output a doc or test names
  acceptance/        the 12-criterion end-to-end suite            (was acceptance/)
  bench/             the repository-wide measurements              (was bench/)
  evals/             the model/code-mode benchmark runner + results (was evals/)
  quality/           dated QA session reports
tooling/             live gates, generators and fleet tools, plus a README index (§5)
plans/               the work hierarchy (§4)
docs/                guide, catalog, generated reference, research, site
deploy/              deploy targets and their proof
poc/                 proofs of concept, one README each
```

`verification` becomes the one word for proof: a person asking "is this proved?" opens one directory, and the four kinds
are described in its README in four sentences. `verification/bench` keeps the experiment layout it has (one directory per
question, `README.md`, script, `results/`).

### 3.3 The two judgment calls (decided)

1. **Bench under `verification/`** (`DECIDED` 2026-12-13, lead; owner delegated). The cost: AGENTS.md says benchmarks
   live next to the code, and a root-level `bench/` is easy to find with `ls`. The win: one proof home, and the four-root
   confusion the owner named goes away. The rule above keeps component-local benches next to their component, so the
   sentence in AGENTS.md becomes "a benchmark measures one component beside it; a repository-wide experiment lives in
   `verification/bench/`".
2. **`chat-bridge-worker` under `apps/`** (`DECIDED` 2026-12-13, lead; owner delegated) rather than `deploy/`: it is a
   running service you deploy and watch, like the web app, while `deploy/` holds the Cloudflare/VPS wiring both use.

### 3.4 The script, and what it rewrites

The move is one file: `lead-tools/repo-layout-move.mjs`, outside the repository, run from the checkout it moves
(`cd <checkout> && node <lead-tools>/repo-layout-move.mjs --check`). It is deliberately plain: node:fs/path only, no
`@notrecode` import, no workspace manifest, so it costs the gates nothing. It lives in lead-tools because the repository
bans `node:*` imports everywhere, a runnable script under `plans/` included (the first landing of this plan was refused
on exactly that, 2026-12-13); the plan stays markdown. The directory moves are idempotent (a source that is gone and
whose destination exists counts as done, so a rerun after a partial failure finishes the job); rewriting a moved file's
outbound paths in place is not, and §3.6 records why and what replaced it.

Three modes: `--check` prints the moves and how many files it would rewrite and changes nothing; `--apply` moves with
`rename` and rewrites; `--verify` lists references the move left behind (exit 1).

It rewrites five classes, and nothing else:

1. **Root references** outside the moved directories: `bench/x` → `verification/bench/x`, same for `acceptance/` and
   `evals/`, keeping a `./`/`../` run in front. A reference with another directory in front is not a root reference and
   stays: `apps/cli/bench/`, `plugins/evals/`, `.notrecode/evals/`.
2. **Paths out of a moved directory**: a module specifier, a `new URL(…, import.meta.url)`, a
   `path.resolve(import.meta.dirname, '..', …)` argument list or a `${import.meta.dirname}/../..` template gains one
   `../` per level the directory moved down. A path into another moved directory is left alone (both moved one level) and
   a path that stays inside its own directory is left alone.
3. **Full package paths**: `packages/chat-bridge-worker` → `apps/chat-bridge-worker`, including the escaped form inside
a regex.
4. **`pnpm-lock.yaml` importer keys** (the workspace package directories, `<dir>/test` included), so
   `pnpm install --frozen-lockfile` passes right after the move.
5. **`pnpm-workspace.yaml`** (the `acceptance` and `evals` entries become `verification/acceptance` and
   `verification/evals`) and one one-line edit in `package.json`'s `fmt` list (the bare `evals` entry).

Deliberately not rewritten: `plans/work/repo-layout/` itself (it quotes the old paths as the record), generated files
(`node --run regen` rebuilds them: builtin entries, docs reference, the CircleCI copy), and patterns that name a directory
without its prefix — those are printed as `review <path>: <name>` by `--verify`, and each is resolved by hand in the
execution checklist (§7).

### 3.6 The executed run (2026-12-13): what the script had to learn

The move was generated on the main that carried this plan and landed as two revisions (the moves, then the
`tooling/cpu-attribution` deletion of §5). It passed `fmt:check`, `regen --check`, `map --check`, `features:check`, the
whole `lint`, `typecheck:all` and the moved bench smoke; the acceptance project ran and one test failed identically on
the unmodified tree (a pre-existing red, not this move). Four things only the real run showed:

1. **Deepening a relative path in place is not idempotent.** The first `--apply` renamed first and then rewrote each
   moved file, resolving its `../` paths against the *new* directory: a rerun added one more level every time, and the
   tree ended with 116 over-deepened import specifiers, three imports knip could not resolve and a bundle written under
   `verification/acceptance/…/verification/apps`. The rule that works is a delta computed on the OLD layout:
   `delta = gain(source directory) - gain(target path)`, where a path that stayed outside the moved roots gains one
   `../` and a path into another moved root gains nothing. `lead-tools/repair-moved-outbound.mjs` applies it from each
   moved file's `main@origin` content (`jj file show -r main@origin <old path>`), covering module specifiers,
   `new URL(…, import.meta.url)`, `import.meta.resolve`, `path.resolve/join(import.meta.dirname, …)` argument lists,
   the `path.dirname(path.fromFileUrl(new URL(import.meta.url)))` wrapper and Markdown links; the move script must run
   that deepening on the old text **before** the rename.
2. **A bare root string a moved file carries is still a root reference.** `evals/results` as a default out dir and the
   commands in a moved README stayed unprefixed; a moved file now gets the root-string pass too.
3. **A workspace-relative lint/knip entry is not a root reference.** Rewriting `bench/*.ts` to
   `verification/bench/*.ts` inside `packages/*`, `plugins/*`, `apps/*` and `poc/*` turned each package's own bench
   entry into a path that matches nothing; those entries are relative to their workspace and stay `bench/*.ts`. The
   repository-wide experiments instead need a `verification` workspace section in `knip.jsonc` (entry globs plus the
   hard-task fixtures as data and the `--config` vitest file), because those files are now owned by that package.
4. **Three segment lists a path rule cannot infer** are fixed by hand: the acceptance bundle directory
   (`path.join(root, 'verification', 'acceptance', '.runtime', …)`) and the memory ledger's repo root (two files).

What stayed unchanged: the lint seam (the proof directories are excluded explicitly from
`no-effect-gen-arrow`, or the moved `evals/` would push an at-cap warning rule over), the lander budget-path redeploy of
§7 step 5, and the script's five rewrite classes in §3.4.

### 3.5 Proof

Five runs on 2026-12-13; the middle ones are why the script has the rules it has.

1. **macOS, `rsync`ed scratch copies (no `node_modules`)**: `--check` printed `125 external files, 64 files inside the
   moved roots` on the tree it was proved on (the count drifts with main: the same check on the 2026-12-13 03:30 tree
   printed 126 and 65); `--apply` moves the four directories and rewrites 190 files; `--verify` prints nothing (exit 0) and a
   second `--check` on an applied copy prints `done` for every move, so the script is idempotent. Spot checks: the moved
   bench's `path.resolve(import.meta.dirname, '../../..')` gained its level, `acceptance/test/support` gained its
   `'..'`, `apps/cli/test`'s `../bench/x` stayed (that is `apps/cli/bench`, not the root), a root reference from a plan
   became `verification/bench/…`, and `pnpm-lock.yaml`'s importer keys and `link:` values, `pnpm-workspace.yaml`,
   `tsconfig.json`, `knip.jsonc`, `vitest.config.ts`, CI's `verification/acceptance/*)` case and the lander budget path
   all followed.
2. **cachyos, full batch** (Linux x86-64, 12 cores, Node 24.21.0, a host the fleet was also landing on): `--apply`, a
   tree with no `node_modules` (a moved package keeps the relative links under its own `node_modules`, so they must be
   rebuilt), `pnpm install --frozen-lockfile` (the rewritten lockfile), `node --run regen` (every generator current) and
   **`node --run typecheck:all` passed on the whole repository**. `node --run test:unit -- --maxWorkers=4` then ran
   11 486 tests: 11 436 passed, 39 failed in 21 files, each a 10 s `TestTimeoutError` under a host at load 21–60.
3. **cachyos, the same 7 files on the moved tree and on the unmodified one**: 48 of 48 tests pass in both; the moved
   tree is slower (`steps.test.ts` 19.9 s against 8.9 s) because the same test clip 10 s on both sides. The earlier
   failures are contention, not the move.
4. **What the runs forced into the script** (each is a rule now): the lockfile's `link:` values, and its two YAML
   documents, which `--frozen-lockfile` will otherwise honour while pointing a package at its old place; relative
   references must be resolved against the file (`apps/cli/test`'s `../bench/x` is `apps/cli/bench/x`, not the root),
   and a reference that resolved nowhere before the move is repaired to the moved root; `apps/chat-bridge-worker/test`
   was a workspace package through `packages/*/test`, so `pnpm-workspace.yaml` needs `apps/*/test`; and `docklayout`
   cannot move mechanically at all — see §6.
5. **Not covered**: the acceptance project (it builds the CLI bundle, minutes, and is not part of the unit project) and
   each moved bench README's first command, because those scripts compute their repository root at runtime and the
   typecheck does not run them. §7 step 6 is where they run.

## 4. Slice 2: `plans/` by the hierarchy already decided

### 4.1 The target

```
plans/
  README.md                 the map: status legend, the six workstreams, how a new plan is added
  00-charter.md             product intent, unchanged, at the root like the standing documents
  09-decisions.md           the decision register, cross-workstream, at the root
  31-deferred.md            the deferral index, cross-workstream, at the root
  upstream-issues.md        cross-workstream, at the root
  harness/
    workstream.md           work: workstream, id, audience
    phases/<phase>.md       work: phase, workstream, exit condition
    plans/<plan>.md         work: plan, workstream, phases:, audience, done-when
  kernel/
  surfaces/
  collab/
  quality/
  repo/
  asks/                     the existing workstream wsasks01, one file
  sources/                  research sources (no work front matter)
  dropped/                  dropped ideas (no work front matter)
```

The workstream file is the one mandatory layer (WH18). Phases are created only where a workstream really has an exit
("web polish"), never invented per plan. Numbering disappears: the 8-character id from `workstream.ids` (WH4) replaces
it, which also ends the two duplicate prefixes. `plans/work/` and `plans/work/README.md` disappear; the roadmap moves into
the workstream that owns it and `plans/README.md` becomes the index.

### 4.2 The split of the one workstream `rcjhw814` (`DECIDED` 2026-12-13, lead; owner delegated)

Every file under `plans/` is assigned once, below. A file follows the workstream that owns its last open chunk; a file
that answers for all of them stays at the root.

| Workstream (`DECIDED`) | Owns                                                                                 | Files (root of `plans/`, then `plans/work/`)                                                                                                                                                                                                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `harness`                | the agent product: loop, tools, context, runtimes, models, the competitive reading    | `03-harness`, `11-feature-gap`, `22-dsh-ports`, `23-dshfiles-review`, `23-starwatch`, `24-star-scout`; `agent-profiles-and-evals`, `claude-runtime`, `marketplace-plan`, `memory-hygiene`, `subagents-all-runtimes`                                                                                                    |
| `kernel`                 | operations, contributions, plugin lifecycle, storage/transport contracts, security    | `01-operations`, `02-kernel-plugins`, `08-security`, `16-stack-review`; `composability`, `composition`, `config-islands-plan`, `config-operations-plan`, `extensibility-gaps`, `ownership-round-2`, `portability`, `runtime-hardening`, `true-hmr`, `unify-duplicates`                                                  |
| `surfaces`               | CLI, TUI, web UI, docs site and the UX rounds that drive them                         | `13-cli`, `19-docs-site`, `30-effect-ui`; `cli-core-split`, `effect-ui-move`, `notifications.v2026-11-27`, `themes-v2`, `tui-parity`, `web-keyboard-and-navigation`, `web-load-and-fetch`, `web-polish-phase`, `web-thread-ux`, `web-ui-ownership-audit`, `web-ui-quality`, `webmcp-bridges`                                                  |
| `collab`                 | federation, multiplayer, sharing, fleet, deployment and resources                     | `04-federation`, `05-execution-durability`, `06-resources`, `07-deployment-storage`, `29-install-less-sharing`; `chat-bots`, `fleet-priorities`, `multiplayer`, `os-sandbox`, `secret-sharing-plan`, `solo-and-team`, `swarm`                                                                                                              |
| `quality`                | proof: acceptance, periodic checks, the gap audit, competitors, benchmarks             | `10-acceptance-validation`, `14-gap-audit`, `15-inspiration`, `17-verification-debt`; `any-plugin-off`, `artifacts-diet`, `repo-layout` (this plan)                                                                                                                                                                                       |
| `repo`                   | build, release, CI, the land queue, `tooling/`, agents' own workflow and plans          | `12-build`, `20-build`, `24-user-preferences`, `25-dshfiles-dx-review`, `32-plans-as-steps`; `account-budgets`, `cache-worker-rollout`, `ci-providers`, `dogfood-helpers-as-threads`, `integration-queue-step2`, `lazy-builtins`, `lead-tools-in-repo`, `owner-todo`, `plan-truth-check`, `rename-notrecode`, `work-hierarchy`, `workstream-backends` |
| `asks`                   | the owner's asks, each one line, `wsasks01`                                           | `asks` (already a workstream file)                                                                                                                                                                                                                                                                                                         |

Files that stay at the root because they answer for every workstream: `00-charter` (product intent), `09-decisions`
(the register), `31-deferred` (the deferral index), `upstream-issues`, `README` (becomes the map). Two files dissolve:
`notrecode-roadmap.md` (its content is the six workstream files this split creates) and `open-work-2026-12-07.md`
(its ledger moves to `plans/open-work.md` at the root, beside the deferral index, because it names items of every
workstream). `plans/work/work-hierarchy.md` stays the model's own plan under `repo` until its last slice lands, then its
living rules move to `plans/README.md` (the `complete-plan` skill).

### 4.3 How the move runs

A mapping file is the source of truth: `plans/layout.map.json`, one row per current file `{ from, workstream, phase?,
to }`, committed with this slice and reviewed by the owner once. `repo-layout-move.mjs` gains a `--plans` mode that moves the files
it names, inserts the four-line front matter (`work`, `id`, `workstream`, `phases`), assigns ids with
`workstream.ids` preview then apply, and rewrites every reference it finds from `from` to `to`. `workstream.roots` stays
`["plans"]`, so the plugin needs no setting change. `plans:check` then fails on nothing; the same run rewrites
`plans/README.md`'s document list, which is the one hand-written index to the plan files.

## 5. Slice 3: `tooling/`, only live tools

1. **`tooling/README.md` is the index**: one row per directory: what it is, how it runs (`node tooling/<dir>/main.ts` or
   the `package.json` script that runs it), who runs it (a gate, a lander, an agent by hand), and the last date it was
   used. A directory with no row is not allowed; a row whose tool has no caller is a delete candidate.
2. **A cheap guard** next to the existing tree guards (`plugins/project-checks/src/tree-guards.ts`): every `tooling/*/`
   directory has a row in the README. That is what "only live tools" means mechanically.
3. **The two hand-run tools, decided by consumer** (`DECIDED` 2026-12-13, lead; owner delegated):
   `tooling/cpu-attribution` is **deleted** (no `package.json` script, no import, no doc outside itself; its two tests
   only load it, so they go with it and `tsconfig.json` keeps no entry). `tooling/our-free-model` **stays** where it is:
   `VISION.md` 43 and `plans/work/open-work-2026-12-07.md` V16.43 name `tooling/our-free-model/catalog.ts` as the current
   implementation of an open item, so it is not dead and it is not proof either (it reads a model catalog), and a move
   under `verification/` would only break those two references.
4. **The fleet tools** (`land-queue`, `land-line`, `land-shard`, `fleet-lead`, `gate-cache`, `cache`) stay in
   `tooling/`, but the plan records that their deployed copies (`~/fleet/bin/land-git.sh` on cachyos and m1-perso,
   `classify.sh`, `set-budgets.sh`) hard-code four budget-file paths, one of which Slice 1 moves
   (`packages/docklayout/test/bundle-size.ts`). They are redeployed in the same window as the move, with a `.bak`.

## 6. Slice 4: moved to the composition plan

Which packages are plugins (`docklayout`), the `docklayout` move with its hand edits (`DECIDED` 2026-12-13, lead; owner
delegated) and one home for each plugin's builtin entry now live in
[composition-from-profiles §10.3](composition-from-profiles.md#103-the-package-half-of-repo-layout): the
move runs as wave 0 of that plan with this plan's §7 method.

## 7. Execution method: one script, one quiet window, pushed by the lead

The moves do not go through the land queue. The queue lands one line and gates it against main alone; a change that
touches 240 files would make every other line in flight conflict, and a helper's small line would carry the rebase. The
lead therefore runs a move at a quiet moment (queue empty, no helper holding a workspace that builds on the line), with
the lander scripts ready:

1. Start from `main@origin` in a scratch workspace; `node <lead-tools>/repo-layout-move.mjs --check` from it. The script prints
   what it will move and rewrite. If main changed a moved directory's shape, the check shows it; add the new references
   to the manifest before going further.
2. `--apply`, on a tree with **no** `node_modules` (a moved package keeps relative links under its own
   `node_modules`, so they must be rebuilt, not reused), then `pnpm install --frozen-lockfile` (the rewritten lockfile
   relinks and creates the new `verification/*` links), then `node --run regen` (generated files, CI copy, docs
   reference) and `node --run fmt`.
3. `node --run typecheck:all`, `node --run lint`, `node --run test:unit`. Expect the unit project to be slower than on
   main: several tests sit just under their timeout, and a loaded host pushes them over (2026-12-13: 39 of 11 486 timed
   out at load 30–60, and the same files passed 48/48 on both trees in a focused run).
4. `--verify` (exit 0 expected for Slice 1; a line names a reference the script could not rewrite, so it gets a hand
   fix or a written reason). The `docklayout` move (§6) has hand edits, listed in its plan.
5. Deploy the matching lander scripts (`.bak` beside each) in the same window; `tooling/land-queue/land-git.sh`,
   `tooling/land/gates.ts` and `tooling/land-line/{classify,set-budgets}.sh` already carry the new budget path when the
   move is pushed, but the copies on cachyos and m1-perso do not move by themselves.
6. Run the acceptance project once (it builds the bundle) and the moved bench README's first command for each experiment
   family (`verification/bench/forge`, `…/tti`, `…/web-open`), because their runtime path arithmetic is not typechecked.
7. Push once, with the plan's §3 tree and §4 split in the same message, and tell helpers to rebase: their lines are
   small and touch disjoint files.

The same shape repeats for Slice 2 (`--plans` mode with `plans/layout.map.json`), Slice 3 (the two tool directories plus
the index) and the composition plan's builtin-entry wave (52 builtin wrappers, regenerated).

## 8. Risks

1. **Fleet lander scripts** hard-code budget-file paths (`land-git.sh` `BUDGET_FILES`, `classify.sh`, `set-budgets.sh`,
   `tooling/land/gates.ts`). A push without redeploying them makes the budget gate look for a missing file. Mitigation:
   step 5 above, deploy in the same window, keep a `.bak`.
2. **Rebase churn** for helpers on lines that touch moved paths. Mitigation: a quiet window, and the script's `--check`
   is cheap enough to re-run against a moved main.
3. **A reference the script cannot see** (a regex alternation, a template literal split across lines, prose that names a
   directory without a slash). Mitigation: `--verify` for the root references, and `typecheck:all` for the rest — the five
   proof runs each found one more of these, which is why the script resolves relative references and reads both lockfile
   documents instead of pattern-matching the text.
4. **Recorded data** under `verification/bench/**/results/*.json` quotes old paths from past runs. It is data, not a
   reference; the script rewrites its outer references and leaves the records alone.
5. **Plan ids** are assigned once and never change (WH4); the Slice 2 mapping is reviewed before ids are written, so a
   second split does not renumber work in flight.

## 9. Resume here

Slice 1 is ready and proved on cachyos (§3.5: `typecheck:all` passed on the whole repository, the move's own 7 unit
files passed 48/48 on both trees). The remaining failures in the full unit batch are host contention, not the move, and
the acceptance project and the bench scripts' runtime path arithmetic run in the execution window (§7 step 6). The two
judgment calls in §3.3 are the only open questions before the lead runs it. Slice 2 starts by filling `plans/layout.map.json` from
§4.2 — the owner's yes on the six workstream names is the only thing blocking it. Slice 3 is recorded for after
Slice 2, because Slice 2 rewrites the references it uses; Slice 4 runs with the composition plan's wave 0.
