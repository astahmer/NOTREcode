# Typecheck

`node --run typecheck` checks the packages a change can reach; `node --run typecheck:all` checks the whole repository;
`node --run typecheck -- <pkg>` checks one workspace package. Timings and memory are in
[verification/bench/typecheck](../../verification/bench/typecheck/README.md).

## No local typecheck on the orchestrator

A machine with fleet workers configured (`NOTRECODE_TEST_REMOTE_WORKERS`, `.notrecode/test-workers.json` or
`$NOTRECODE_HOME/test-workers.json`, the signal `node --run land` and `test:remote` read) hosts the agent threads. On it
**every** typecheck entry refuses before tsrs or tsc starts and prints `node --run test:remote -- typecheck`: the whole
repository (`--all`), a scoped run (`-- <pkg>`, `--include`, an affected run), `--no-cache` and `typecheck:tsc` all start
the same multi-GiB checker, so a scoped run there is not cheaper for the threads the machine hosts. CI, a fleet host, a
machine with no worker configured, `--allow-local` and `NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1` run everything as before
(`tooling/test-remote/orchestrator.ts`).

`node --run lint` refuses only its whole-tree steps (oxlint without a file list, knip) and prints
`node --run test:remote -- preflight`; `node --run lint:changed` stays local. `node --run check` sends its typecheck step
to the fleet on such a machine (`node --run test:remote -- typecheck`) and reports that command's result, so it is never
green for a typecheck it did not run.

`typecheck:tsc` runs through `tooling/typecheck/tsc.ts` for the same reason: the guard has to answer before tsc starts.
It sets `GOMEMLIMIT` (default `4GiB`) for the Go binary.

## One package

`<pkg>` is a full name (`@notrecode/acp`), a short name (`acp`) or a repo-relative directory (`plugins/acp`). A package
that owns no include directory refuses with the names that do; an unknown token names the accepted forms and the closest
matches.

No per-package `tsconfig.json` is committed. The root `tsconfig.json` holds the one include list and
`tsconfig.base.json` the compiler options. A run writes a generated config to
`node_modules/.cache/notrecode-typecheck/tsconfig-<scope>.json` that extends the base and includes, as absolute paths
(tsrs selects nothing from a `../` entry), the root include directories the package owns plus every ambient `.d.ts`.
Files imported from sibling packages enter the program through their imports and report diagnostics only inside the
scope.

## Affected scope

Changed files against `origin/main` (or `NOTRECODE_TYPECHECK_BASE`) map to their deepest owning package, closed over
dependents through the pnpm workspace graph. One generated config holds the union of their include directories. A scope
is named by `sha256(include list).slice(0, 16)`, so an affected run and a package run over the same directories share
one `.tsbuildinfo`.

## Incremental state

tsrs runs in `--noEmit --incremental --tsBuildInfoFile <scope>.tsbuildinfo`. The state lives in two places, never
committed:

1. The workspace store, `node_modules/.cache/notrecode-typecheck/<scope>.tsbuildinfo`, which tsrs reads and writes.
2. The host state cache, `$NOTRECODE_TYPECHECK_STATE_DIR`, else `$XDG_CACHE_HOME/notrecode/typecheck-state`, else
   `~/.cache/notrecode/typecheck-state`. A run seeds a missing workspace store from it and copies a green run's state
   back atomically, so a fleet worker's fresh `test:remote` snapshot starts warm.

The signed result cache (`tooling/cache`) stores pass verdicts per unit, not tsbuildinfo: buildinfo is mutable per-scope
state that tsrs validates itself, so a mismatch costs a cold check, never a false pass.

## Not done, and why

1. **Project references and `tsrs -b`.** tsrs supports `composite`, `references` and `--build`, but `composite` forces
   declaration emit, which adds declaration diagnostics the noEmit check never reports, makes the whole-repository gate
   pay emit for every package, and needs per-package include lists the root include does not have (`plugins/*/ui` and
   `packages/ui-scenes` enter through imports). The mapping, if adopted: one composite project per package plus an
   `outside` unit for `tooling/` and root files, `references` along workspace dependencies, a solution config over the
   changed packages and their dependents.
2. **`isolatedDeclarations`** is deferred (owner, 2026-12-17). Measured on cachyos with tsc 7.0.2: kernel 81 TS9xxx
   errors, runtime-contracts 1151, integration-queue 422, almost all inferred types on exported Schema and Effect
   constants (about 1650 annotations for those three alone). Per-package include subsets already give the 0.5–1.1 s
   per-package check without it. Revisit when a package is published with emitted `.d.ts`.
