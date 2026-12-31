# The fleet landing gates

A landing on a shared base is only as trustworthy as what ran on the stacked tree before it moved. This page is the
profile one worker lands with: the eight gates the queue runs once per batch, the settings that make a batch of six, and
what a red one does to the six. It is the versioned form of the legacy `land-git.sh` gate set, so a landing that used to
be decided by a shell tail is now decided by a `checks.run` receipt.

The profile is **opt-in**: nothing here is a default. An installation that never applies it lands with the checks its
project declares, or none.

```json
tooling/fleet-lead/landing-profile.json
```

It is one JSON document with two plugin-config fragments, `integration-queue` and `project-checks`, each decoded by that
plugin's own contract:

| Fragment            | Where it goes                              |
| ------------------- | ------------------------------------------ |
| `integration-queue` | `plugins.builtin.integration-queue.config` |
| `project-checks`    | `plugins.builtin.project-checks.config`    |

Copy the two blocks into the lander's installation config, or into the project's `.notrecode/config.json` when everyone
who lands there should gate the same way. Unknown keys are refused where the file is read, so a typo fails at load
instead of silently limiting nothing.

## The eight gates

Cheapest first, all required. A required check that does not pass refuses the landing; the entry is left not landed with
the first failing line of its receipt and the command to read the rest.

| Id          | Runs                                              | What a red one means                                                    |
| ----------- | ------------------------------------------------- | ----------------------------------------------------------------------- |
| `install`   | `pnpm install --frozen-lockfile --prefer-offline` | the lockfile does not match the manifests: fix the lock, never the flag |
| `typecheck` | `node --run typecheck:all`                        | every package was checked: four checkers over the repository            |
| `lint`      | `node --run lint`                                 | a rule, a cycle, an unused dependency or a cap was exceeded             |
| `fmt`       | `node --run fmt:check`                            | a file is not formatted                                                 |
| `regen`     | `node --run regen -- --check`                     | a generated file is stale: regenerate, never hand-edit it               |
| `map`       | `node --run map -- --check`                       | the feature map drifted from the operation registry                     |
| `features`  | `node --run features:check`                       | the feature checks disagree with the registry                           |
| `tests`     | `pnpm exec vitest run --maxWorkers=4`             | a test failed: read the receipt's file results and failure blocks       |

**The suite runs whole, with no file filter.** Naming files would make the gate a reduced suite, and the tests a land
must always run — `tree-rules`, `render-parity`, `thin-import-graph`, `bundle-budget`, `builtins`, `w1`,
`exposed-flag-descriptions`, `agents-md` — are collected by the unfiltered run rather than listed beside it. The
always-run list belonged to the shell lander; the whole suite subsumes it.

`tests` also carries `timeoutRerunArgs`: the same selection at `--maxWorkers=1 --no-file-parallelism`. That is not a
second suite and not a retry — it is the one isolated rerun the gate is allowed when every failed required check is the
runner's own per-test watchdog, on the same candidate. `plugins/integration-queue/test/fleet-gates.system.test.ts`
proves the profile declares it and that no other gate can be rerun that way.

## The batch

| Setting         | Value    | Why                                                                             |
| --------------- | -------- | ------------------------------------------------------------------------------- |
| `requireChecks` | `true`   | a project that declares no checks stays not landed instead of landing unchecked |
| `batchSize`     | `6`      | six queued entries are stacked and gated in one run                             |
| `remote.name`   | `origin` | the base is fetched before the stack and read back from there                   |
| `remote.fetch`  | `true`   | a batch starts where the remote is, not where the last one left it              |
| `remote.push`   | `false`  | the template publishes nothing: a shared profile carries no write access        |

Six entries, one stack, one gate run, one receipt — and every entry the receipt covered names that receipt, so "what
proved this landing" is one query. A red batch is bisected by prefix: the culprit costs O(log N) gate runs, the rest
land on a stack built after the red one, never on the receipt that failed. A conflicting entry is taken out of the batch
and landed alone.

**Publication is the lander's decision, not the profile's.** A worker that is allowed to push turns `remote.push` on for
its own remote after decoding the profile; a laptop that only prepares a branch leaves it off. The gate runs in the last
unit's stacked thread workspace, never in the checkout that serves the coordinator, so a landing cannot dirty the tree
an operator is working in.

## The trusted checkout

Two conflicts a stack meets are repaired rather than left not landed: an append-only ledger both sides extended
(`plans/work/README.md`), and a `.gen.ts` whose sources merged cleanly. Both repairs run a generator, so they are gated
twice: the installation must name one checkout with `NOTRECODE_STACK_REPAIR_ROOT`, and that checkout must answer
`trust.status` as `trusted`. The root is a canonical absolute path — the repair compares it to the checkout's real path,
so `/var/...` on macOS must be given as `/private/var/...`. Anything else — no root, an untrusted project, an edit
before the appended rows, a generator writing outside the conflicted paths, a genuine source conflict — leaves the stack
as it was and the entry is not landed.

## Proof

`pnpm exec vitest run plugins/integration-queue/test/fleet-gates.system.test.ts` runs the profile against six real jj
workspaces and a bare origin:

| Case                 | What it proves                                                                                            |
| -------------------- | --------------------------------------------------------------------------------------------------------- |
| the profile decodes  | both fragments through the real contracts, publication off, the eight ids in order                        |
| verification refuses | a missing `map` gate, a narrowed suite, a publishing template, `requireChecks: false`, a typo key         |
| always-run coverage  | the eight files exist and are collected by the unfiltered suite                                           |
| six green            | one gate run, one receipt with all eight gates, `origin` at the tree the receipt checked                  |
| one red of six       | the culprit is left not landed naming its gate, the five land on a later receipt, `origin` never takes it |
| trusted repair       | both appended rows and the regenerated bytes reach `origin`                                               |
| genuine conflict     | not landed; the repair invents nothing                                                                    |

The gate commands in those cases are fixture argv that record their ids: the suite proves the **selection** — every gate
of the profile, in every gate run — not the compilers and the runner themselves.

### The one real run, before a public cutover

The profile has not yet been run with its real executables on a disposable checkout, and it must be, once, before any
public cutover — the fixture argv cannot show that the suite fits the worker's budget. Nothing here should be handed to
a second worker before that run is recorded:

```sh
# one new jj workspace at main, so nothing an operator edits is touched
node tooling/agent-workspace/main.ts landing-profile-check

# in it: the same eight commands the profile runs, in the same order
pnpm install --frozen-lockfile --prefer-offline
node --run typecheck:all
node --run lint
node --run fmt:check
node --run regen -- --check
node --run map -- --check
node --run features:check
pnpm exec vitest run --maxWorkers=4
```

| Field       | Recorded when the run happens |
| ----------- | ----------------------------- |
| checkout    |                               |
| host, CPU   |                               |
| `install`   |                               |
| `typecheck` |                               |
| `lint`      |                               |
| `fmt`       |                               |
| `regen`     |                               |
| `map`       |                               |
| `features`  |                               |
| `tests`     |                               |
| wall clock  |                               |

Then, and only then, one queued landing on that checkout: it must produce one receipt naming those eight checks and
move `origin` to the tree that receipt read.

If the full suite does not fit the worker's budget, hold the cutover: the ordered safe selector
([plans/31](../../plans/31-deferred.md), folded deterministic row) is what narrows it, not a hand-edited profile.
