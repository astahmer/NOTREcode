# Contributing

Read [AGENTS.md](AGENTS.md) (the repository rules, for people and agents alike) and [PRINCIPLES.md](PRINCIPLES.md)
before an architectural change; [plans/README.md](plans/README.md) indexes the decisions.

## Work from a checkout

pnpm 12, Node 24 (`.node-version`), TypeScript 7, Effect 4, oxlint + oxfmt, tsrs for type checking. Versions are pinned
exactly.

```sh
pnpm install
node apps/cli/src/main.ts                 # `notre` from source
node apps/cli/src/main.ts serve           # server and web UI
pnpm --filter @notrecode/web run dev        # web UI with hot reload against a local server
node apps/cli/build.ts                    # bundle (apps/cli/dist/notre.mjs) and Bun binaries
```

## Layout

| Directory                  | What lives there                                                                  |
| -------------------------- | --------------------------------------------------------------------------------- |
| `packages/kernel`          | Operations, contributions, plans, generations, pins                               |
| `packages/runtime`         | Composition root: config, secrets, local / server / worker profiles               |
| `packages/transport`       | Authenticated WebSocket/HTTP transport and browser-safe client                    |
| `packages/sdk`             | TypeScript SDK: `connectLocal()` in-process or `connect(url, { token })` remote   |
| `packages/plugin-host`     | Hot plugin directories with versioned history and revert                          |
| `plugins/*`                | Every capability, from storage and threads to the agent loop and the web shell    |
| `apps/cli`, `apps/web`     | The `notre` CLI, the web UI (Effect UI) and `apps/tui`                            |
| `deploy/`                  | Cloudflare Durable Object and VPS entries, the installer, the CI runner installer |
| `verification/acceptance/` | One end-to-end test per first-milestone criterion                                 |
| `verification/`            | Periodic checks, scratch instances and the evidence they record                   |
| `verification/bench/`      | Benchmarks behind every speed or memory claim                                     |
| `verification/evals/`      | Model and agent evaluations                                                       |
| `poc/`                     | Proofs of concept that are still evidence                                         |
| `tooling/`                 | Repository checks: lint ratchet, unused code, landing, test selection             |

## Checks

Before every push to a branch (and before opening or updating a pull request), run both checks and make sure each is
green, or name each red that is already red on main (run the check on main to compare):

1. `node --run check`: the focused checks for what your stack touches (typecheck, changed-file lint, the scoped related
   tests), stopping at the first red. On a machine with fleet workers configured its typecheck step runs on the fleet
   (`node --run test:remote -- typecheck`), where every local typecheck entry refuses: a scoped run starts the same
   multi-GiB checker as the whole repository.
2. `node --run preflight`: every static step a landing gate runs, each to its end, one verdict naming every red step.
   It runs static checks only, no tests, and typechecks the affected packages like the gate (falling back to the whole
   repository only when a change sits outside every package). It runs locally with no secrets or extra setup, so it is
   the default for contributors. `node --run test:remote -- preflight` runs it on a fleet worker.
3. Test batches, whole-repository typechecks and land gates go to the fleet, never local on the M4 orchestrator:
   `node --run test:remote -- unit --changed --typecheck` (or `unit <files>`, `typecheck`, `preflight`). The workers
   come from the untracked `.notrecode/test-workers.json` (`{ "workers": [{ "name": "w", "ssh": "you@w" }] }`);
   with no host answering the run refuses and names the workers it tried; only `--allow-local` (or
   `NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1`) runs a unit batch or typecheck here instead. Run only the narrowest
   scoped checks, at most 1–2 at a time, and never a full or system suite locally.
   ([verification/README.md](verification/README.md#unit-batches-off-a-loaded-machine))

Landing never needs the whole unit project: the gate selects what your change can reach and main runs the rest.

## Code rules that fail a gate

1. Zero lint warnings: every rule is `error` or `off`, never `warn`, and there are no warning caps
   (`tooling/antislop/test/rule-severity.test.ts`, AGENTS.md toolchain 4).
2. No barrels in `packages/*/src` or `plugins/*/src` (`notrecode/no-barrel`); the kernel has no root entry, so code
   imports each module from its subpath (`@notrecode/kernel/hash`) ([plans/09](plans/09-decisions.md), "Test fan-in and
   barrels").
3. No `node:*` imports outside the listed adapters, operations for business logic, Effect Schema at every boundary:
   the rest is in [AGENTS.md](AGENTS.md#architecture-rules).

## Plugin anatomy

Every plugin moves to one shape ([plans/work/composition-from-profiles.md §2.1](plans/work/composition-from-profiles.md),
which also has the import rules the composition guards enforce):

```
plugins/<id>/  package.json (exports + notrecode manifest) · README.md · features.json · ui/scenes.ts · test/
  src/builtin.ts      data: id, description, enabledByDefault, config Schema, requires, load() => import('./plugin.ts')
  src/plugin.ts       one definePlugin; everything is a contribution
  src/contracts.ts    Schemas and operation contracts
  src/ui-metadata.ts  UiContribution rows; src/ui/*.ts Effect UI islands; src/tui/*.ts screens
```

Another plugin is reached through `Kernel.invoke`, or through its `contracts` and the subpaths it lists in
`notrecode.extends`. `node tooling/composition/guards.ts` must report nothing grown.

## Landing

1. One logical change per revision, described as in [AGENTS.md](AGENTS.md#baseline-rules), built on `main@origin`.
2. **Land all ready work together.** Queue every ready line and let the greens land in the queue's batches; the land
   lock serializes lands, so never poll for "no land running". Agents may land themselves.
3. Queue it with the lead's `qadd.sh <commit-id-12> <bookmark>`; it refuses a wip, conflicted, unknown or already
   queued line, and a red precheck. Nobody edits the queue file.
4. The gate takes 5–10 minutes (15 at most) and never runs the whole unit suite: the selected tests plus the tree
   guards; what does not fit runs on main after the push (AGENTS.md toolchain 11).
5. A refusal names every red step at once, with a `repro=` command: fix them all in one round, then requeue. A refused
   line is re-gated on its red steps and on what the fix touches, not from scratch
   ([tooling/land-queue/README.md](tooling/land-queue/README.md)).
6. A repository-wide change (a rename, a codemod over many plugins) is pushed directly by the lead instead of queued,
   after oxlint and `oxfmt --check` on the changed files, the typecheck and the composition guards.
7. Main is fixed forward: a red on main gets a new fixing revision (or a quarantine) the same day, never a rewrite of
   landed history.

## Issues and pull requests

Bodies follow the [pull request template](.github/pull_request_template.md) and the
[issue templates](.github/ISSUE_TEMPLATE/), including bodies written with `gh --body-file` or an agent, which GitHub
does not fill:

1. A TL;DR on top: **Why** and **How** for a pull request or a feature, **What breaks** and **Expected** for a bug.
2. Screenshots or a video for a UI change, before and after, inline rather than a path to an artifact.
3. Verification as one `command → result` line per check, then what stayed unverified.
4. Everything else (root cause, file-by-file notes, traces, logs, known baselines) under `<details>`.

`thread.pullRequest.open` without a `body` starts from the workspace's own pull request template.

## What stays out of the repository

Council answers, seat outputs, agent transcripts and session logs stay outside the repository. A plan row or a change
description cites the finding, not the transcript.

## CI

[CI](.github/workflows/ci.yml) runs checks and affected unit tests on pushes to `main` and on pull requests; docs-only
diffs run formatting and documentation checks only. All suites run nightly at 02:37 UTC; **Actions → ci → Run
workflow** or `[full-ci]` in the tip commit message runs them sooner. A full run used about 30 Linux runner minutes on
GitHub-hosted runners. [.github/ci-provider](.github/ci-provider) picks the lane (`auto`, `sengi`, `github`,
`circleci`); [plans/work/ci-providers.md](plans/work/ci-providers.md) has the lanes, tokens and the self-hosted runner
([deploy/ci-runner/install.sh](deploy/ci-runner/install.sh) `--help`).

## Release mirror

A `cli-v*` tag's binaries, `SHA256SUMS` and the installer also go to an R2 bucket when the `R2_ACCOUNT_ID`,
`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and `R2_BUCKET` secrets and the `NOTRE_RELEASE_BASE_URL` variable are set
([release-cli.yml](.github/workflows/release-cli.yml)); without them the release skips the mirror.
