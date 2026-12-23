# Typecheck cost: threads, scope, and what a change costs

`node --run typecheck` used to be one `tsrs --fast -p tsconfig.json` over the whole repository. On a 16 GiB Linux
box, several agents running that at once took the machine out of memory. Measured here on this Mac (M1, 10 cores,
16 GiB, Node 24, warm page cache), with `measure.ts` for the repeatable rows and `/usr/bin/time -l` for the cold
ones:

```sh
node verification/bench/typecheck/measure.ts                     # every scenario, one JSON line per run
node verification/bench/typecheck/measure.ts typecheck:all       # one scenario
```

Each probe row plants one file naming a `number` as a `string` — a change that carries no error of its own but makes
the run check the packages around it — then removes it. `cold` means tsrs' incremental state and the gate cache were
removed first; `warm` means the previous run left its `.tsbuildinfo`; `cached` means nothing changed (the gate
cache's own skip).

## Checker threads, whole repository

tsrs in fast mode starts one checker per core (ten here), and every checker duplicates type-checker state. This is
the knob that decided the default:

| command                                                  | wall   | peak RSS |
| -------------------------------------------------------- | ------ | -------- |
| `tsrs --noEmit --fast -p tsconfig.json` (10 checkers)    | 2.13 s | 2046 MiB |
| `tsrs --noEmit --fast --checkers 4 -p tsconfig.json`     | 2.45 s | 1525 MiB |
| `tsrs --noEmit --fast --singleThreaded -p tsconfig.json` | 5.27 s | 956 MiB  |

Four checkers cost 0.25 s and save 520 MiB, so four is the default (`NOTRECODE_TYPECHECK_CHECKERS` overrides it from
1 to 32). tsrs also offers `--fast --maxMemory <size>`, which replaces its largest checker above a budget: measured
here at 1 GiB, 1.5 GiB and 512 MiB it changed neither the wall time nor the peak (2102, 2114, 2237 MiB against
2176 MiB unset), so this gate does not use it.

## Before and after, by the gate

| run                                                         | cold             | warm            | cached          |
| ----------------------------------------------------------- | ---------------- | --------------- | --------------- |
| before: `tsrs --fast` whole repo (raw)                      | 2.13 s, 2046 MiB | —               | —               |
| `typecheck:all` whole repo                                  | 3.37 s, 1378 MiB | 1.28 s, 550 MiB | 1.07 s, 203 MiB |
| `typecheck`, leaf plugin (`plugins/acp`, 5 of 157 packages) | 1.54 s, 815 MiB  | 0.66 s, 269 MiB | 0.54 s, 166 MiB |
| `typecheck`, shared package (`packages/kernel`, 151 of 157) | 3.47 s, 1376 MiB | —               | —               |

Read it as: the local change an agent makes most of the time costs 0.66 s and 269 MiB instead of 2.13 s and
2046 MiB, because the run covers the five packages that reach that plugin and tsrs re-checks only what moved since
the last green run. A change the whole repository can see (the kernel, the lockfile, a root tsconfig) pays the
whole-repository run, now at four checkers.

## One typecheck per machine, and why seeding a fresh workspace does not pay (2026-12-07)

Measured on the owner's Mac (Apple M4, 10 cores, 24 GiB, Node 24.11, tsrs 7.1.0-beta.tsrs4, load < 3, one run at a
time, `/usr/bin/time -l node tooling/typecheck/main.ts --all --no-cache`):

| whole-repository run                                     | wall   | peak RSS |
| -------------------------------------------------------- | ------ | -------- |
| cold (no `.tsbuildinfo`)                                 | 6.26 s | 2996 MiB |
| seeded from the newest sibling workspace (same lockfile) | 7.63 s | 3109 MiB |
| own state, nothing changed                               | 2.82 s | 811 MiB  |
| own state copied back with an old mtime, nothing changed | 2.88 s | 809 MiB  |
| own state, one comment line added to a leaf plugin file  | 7.38 s | 3076 MiB |
| own state, one new file                                  | 6.48 s | 2273 MiB |

tsrs reuses its incremental state only for a tree identical to the one it last checked: one changed comment re-checks
the whole program. The state is portable (relative paths, no mtime check: the copied row), but a fresh workspace's tree
never matches a sibling's last-checked tree (on 2026-12-07 the closest of 78 siblings differed in 369 files from
main), so seeding the cache from a sibling was measured, found to cost as much as cold, and not shipped. The warm rows
above are the same case: the probe file is planted again with the same content.

What does bound the memory is the lock: `node --run typecheck` and `typecheck:all` take a per-user lock
(`$XDG_CACHE_HOME/notrecode/typecheck.lock`, else `~/.cache/notrecode/typecheck.lock`, `tooling/typecheck/machine-lock.ts`)
around tsrs, so a second run on the same machine prints the holder's pid and workspace and waits instead of starting
another 3 GiB checker. A holder whose pid is gone is reclaimed; a gate-cache skip never takes the lock;
`NOTRECODE_TYPECHECK_LOCK=off` opts out (CI, a machine with memory to spare). Editor `tsrs --lsp` processes (0.9–1.7 GiB
each loading the project) are outside it; code-intel bounds its own to two, and stops one idle for ten minutes
(`plugins/code-intel/src/lsp/servers.ts`).

## Per-package typecheck and the fleet tsbuildinfo cache (2026-12-16)

Measured on the fleet worker `emi` (Linux x86_64 WSL2, Node 24.22.3, pnpm 12.23.0, tsrs 7.1.0-beta.tsrs4) through
`test:remote` as it was then (one shard on one worker snapshot); each row is a `node tooling/typecheck/main.ts ...
--no-cache` child's wall time, so Node startup is included. `fresh` removes the workspace
`node_modules/.cache/notrecode-typecheck` while keeping the host state cache, which is what a materialized
`test:remote` snapshot sees; `warm` keeps the same workspace; `change` rewrites one probe file
(`plugins/acp/src/__measure-probe.ts`, value 1 → 2) with the host state kept.

| run                                                    | cold     | warm     | fresh    | one-file change |
| ------------------------------------------------------ | -------- | -------- | -------- | --------------- |
| before, `--all` (whole repository)                     | 26.839 s | 10.858 s | 27.321 s | 26.184 s        |
| after, `--all` (host state cache restored on fresh)    | 25.933 s | 11.650 s | 10.332 s | 10.681 s        |
| before, affected (`plugins/acp`, 5 packages)           | 4.473 s  | 2.359 s  | 4.513 s  | 4.328 s         |
| after, affected (`plugins/acp`, 5 packages)            | 4.340 s  | 2.381 s  | 3.412 s  | 2.486 s         |
| after, package (`node --run typecheck -- plugins/acp`) | 2.149 s  | 1.812 s  | 1.841 s  | 2.151 s         |

The per-package command (2.15 s cold, 1.81 s warm) costs a third of the whole-repository cold run and a sixth of its
warm run. The host state cache (`NOTRECODE_TYPECHECK_STATE_DIR`, else `$XDG_CACHE_HOME/notrecode/typecheck-state`)
mirrors the last green `<scope>.tsbuildinfo` and seeds a fresh workspace store, which is why the fresh and changed rows
whose tree differed from the previous run stop paying the whole cold check; the same workspace's warm row pays one
buildinfo copy back to the host cache (~0.8 s on the whole repository). The per-package run's include scope is
`plugins/acp/src` + `plugins/acp/test` (the package has no separate test manifest), and its scope name is the hash of
that include list, shared with an affected run over the same list.

## What the modes do

1. `node --run typecheck` reads the changed files against `origin/main` (then `main`; `NOTRECODE_TYPECHECK_BASE` names
   another base), maps each file to the workspace package that owns it — the deepest package directory above it — and
   closes that set over the pnpm workspace graph's dependents, transitively. It writes a tsconfig whose `include` holds
   those packages' directories and runs tsrs over it.
2. It falls back to the whole repository when a changed file belongs to no package (the lockfile, a tsconfig,
   `vitest.config.ts`, `tooling/`), when there is no revision to compare against (no git, no `main`), when nothing
   changed, or when the closure reaches 60% of the workspace packages, which is what a shared package looks like.
3. `node --run typecheck -- <pkg>` resolves a workspace package (full name, short name or directory; a path inside a
   package resolves to that package) and checks only the root-tsconfig include directories it owns, through the same
   generated scope config and tsbuildinfo pipeline.
4. Every scope passes `--checkers 4` and `--incremental --tsBuildInfoFile <scope>.tsbuildinfo`, under
   `node_modules/.cache/notrecode-typecheck`. The scope name is the hash of the include list, so an affected run and a
   per-package run with the same include list share one buildinfo, and a narrowed program never reuses the whole
   repository's state. Before a run the workspace file is seeded from the host state cache when missing; a green run
   copies it back.
5. `node --run typecheck:all` is the whole-repository run: CI and the landing gate use it. Its scope is `all`.

## Why dependents are in the scope

`tsrs -p <project>` checks the packages a project lists plus what they import, and tsrs refuses a project and files
together (`error TS5042`), so a narrowed project checks the changed plugin but never the packages that import it. That
is where a changed signature breaks, and it is what the closure exists for: renaming one export in
`plugins/backlog/src/contracts.ts` and changing nothing else makes `node --run typecheck` report the error in
`apps/web/src/web/views/backlog-component.ts`, a file the change never touched. `tooling/typecheck/test` pins the
closure, the fallback triggers and the include-directory expansion.
