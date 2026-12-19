# Build step: bundles, per-package builds, turbo

The question (user, 2026-11-25): would bundling with rolldown make modules load faster and smaller, so that a build
step, and then turbo, pays for itself? This plan holds the measurements, the recommendation and what shipped. Scripts
and raw numbers: [verification/bench/build-experiment/](../verification/bench/build-experiment/README.md).

## Status

| Item                                                               | Status      | Note                                                                                                                 |
| ------------------------------------------------------------------ | ----------- | -------------------------------------------------------------------------------------------------------------------- |
| Whole-program rolldown bundles for shipped entries                 | `PREFERRED` | Already the case for `notre` (and so `notre serve`, `notre tui`); [03-harness.md](03-harness.md#performance-budgets) |
| `@notrecode/sdk/bundled`, a self-contained Node bundle of the SDK  | `DECIDED`   | Kept, opt-in (user, 2026-11-25); its options take no Effect values (README)                                          |
| Bun binary compiled from the rolldown bundle, not from the sources | done        | Bug fix: the binary crashed on `notre serve`                                                                         |
| Per-package `dist/` builds (tsdown or rolldown, per package)       | `REJECTED`  | User, 2026-11-25: no gain over whole-program bundles, lose laziness (below)                                          |
| turbo                                                              | `REJECTED`  | User, 2026-11-25: nothing to cache without per-package builds; revisit only for npm publishing                       |
| `NODE_COMPILE_CACHE` for the Node bundle                           | `DECIDED`   | On for the shipped bundle (owner, 2026-12-08); finding 3                                                             |
| Bundling the web dev server (`apps/web/src/dev.ts`)                | `DECIDED`   | Stays on sources (user, 2026-11-25): a dev tool; measured only                                                       |
| LKG gate starts `notre serve`                                      | done        | A build whose server crashes is refused (`serve` check)                                                              |

## How it was measured

Apple M4 (10 cores), Node 24.11.1, hyperfine 2.0.0, Bun 1.4.2, 2026-11-25. Load average **63–101** in every run
(other agents' test suites), so wall time swings 2–10× between runs of the same command. hyperfine 2 also records CPU
time (user + system) and retired instructions per run, which barely move with load: variants are compared on
**instructions** (millions, median of 10 runs), with CPU-time medians and wall minimums as a sanity check. Servers that
never exit (`notre serve`, the web dev server) only have spawn → ready-line wall time, 10 runs after one warmup.

`node verification/bench/build-experiment/build.ts && node verification/bench/build-experiment/measure.ts --runs 10 --hyperfine "$(command -v hyperfine)"`
reproduces every row; the raw rows are in `verification/bench/build-experiment/results-2026-11-25.jsonl`.

## Numbers

### `notre` commands (hyperfine `-N`, warmup 3, 10 runs): instructions (M) · CPU median · wall min

| Variant                                    | `notre --version`       | `notre ops`              | `notre threads list`       |
| ------------------------------------------ | ----------------------- | ------------------------ | -------------------------- |
| sources (`node apps/cli/src/main.ts`)      | 4 887 · 989 ms · 5.4 s  | 5 637 · 959 ms · 1.0 s   | 10 178 · 2 396 ms · 11.6 s |
| sources + compile cache                    | 4 927 · 887 ms · 826 ms | 5 898 · 1 123 ms · 1.6 s | 10 172 · 2 264 ms · 8.1 s  |
| **rolldown bundle** (shipped)              | **687 · 108 · 129 ms**  | **1 345 · 225 · 254 ms** | **2 391 · 463 · 1 508 ms** |
| bundle + compile cache                     | 691 · 117 · 176 ms      | 1 356 · 238 · 219 ms     | 2 387 · 463 · 637 ms       |
| per-module JS (unbundled per-package dist) | 1 332 · 237 · 246 ms    | 2 136 · 391 · 545 ms     | 4 250 · 858 · 3 414 ms     |
| per-package chunks (bundled per-package)   | 1 295 · 211 · 261 ms    | 1 438 · 214 · 175 ms     | 2 751 · 510 · 643 ms       |
| Bun bytecode binary (default install)      | 513 · 98 · 100 ms       | 981 · 217 · 536 ms       | 1 653 · 397 · 617 ms       |

### Other shipped entries

| Entry (what is timed)                                 | Sources                                     | Whole-program bundle                                          | Bundle + compile cache     | Other                                                                |
| ----------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------- | -------------------------- | -------------------------------------------------------------------- |
| `notre serve --port 0` → URL line (wall median / min) | 2 476 / 1 197 ms                            | 367 / 241 ms                                                  | 321 / 254 ms               | Bun binary 160 / 117 ms (after the fix below; it crashed before)     |
| TUI `--measure` to exit (instructions · CPU)          | 7 089 M · 1 306 ms                          | 1 009 M · 168 ms                                              | 1 009 M · 167 ms           |                                                                      |
| TUI first frame (its own clock, median / min)         | 1 858 / 282 ms                              | 149 / 74 ms                                                   | 126 / 55 ms                |                                                                      |
| SDK `connectLocal()` first call + close (instr · CPU) | 8 563–8 901 M · 1 774–1 805 ms              | 1 850–1 869 M · 365–394 ms                                    | 1 860–1 874 M · 309–377 ms | workspace bundled, `effect` external: 6 494–7 554 M · 1 481–1 535 ms |
| SDK first call (its own clock, median / min)          | 8 300 / 4 101 ms                            | 746 / 552 ms                                                  | 625 / 329 ms               |                                                                      |
| Bare runtime boot, local profile (instr · CPU)        | 6 607–6 737 M · 1 108–1 220 ms              | 1 497–1 512 M · 262–300 ms                                    | 1 501–1 507 M · 276–303 ms |                                                                      |
| Web dev server → `READY` (wall median / min)          | 7 144 / 3 590 ms; 8 663 / 5 116 ms (2 runs) | 3 786 / 1 490 ms (workspace bundled, `node_modules` external) |                            | Vite dep cache warm; not the first paint                             |

### Build and check times

| Step                                                                      | Time                                            |
| ------------------------------------------------------------------------- | ----------------------------------------------- |
| CLI rolldown bundle (`apps/cli/build.ts --no-binaries`)                   | 1.1 s                                           |
| CLI bundle + Bun bytecode binary                                          | 4.7–8.9 s                                       |
| TUI / SDK / runtime fixture bundles                                       | 0.37 / 0.42 / 0.38 s                            |
| 60 per-package JS builds (every `exports` entry, deps external, no .d.ts) | 0.37 s sequential, 0.09 s concurrency 10        |
| `pnpm run typecheck` (tsrs `--fast`, whole repo)                          | 20–36 s wall, 10.3–10.5 s CPU                   |
| vitest, unit project, kernel + runtime + sdk (22 files)                   | 20.7 s: tests 62 %, import 28 %, transform 10 % |

Sizes: CLI bundle 4.2 MB on disk (a 1 KB entry plus 186 chunks); Bun binary 82 MiB; per-module JS 12 MB (unminified);
`@notrecode/sdk/bundled` 2.7 MB (502 KiB entry plus 115 chunks).

## What the numbers say

1. **Bundling is the whole win, and it is already shipped.** A rolldown bundle retires 3.5–7× fewer instructions than the
   sources on every entry (`--version` 4 887 → 687 M, `threads list` 10 178 → 2 391 M, the SDK's first call 8 563 → 1 850 M).
   Type stripping is not the cost: the per-module variant (same graph, already JS) still retires 2–1.8× more than the
   bundle. The cost is module count, and most of it is Effect: the SDK bundled with `effect` left as an import keeps
   6 494–7 554 M of the 8 563–8 901 M. Tree-shaking Effect into chunks is what pays.
2. **Per-package builds add nothing on top of a whole-program bundle, and lose laziness.** One chunk per package
   (what per-package bundled `dist/` loads) retires 1.9× the bundle's instructions on `--version` (1 295 vs 687 M) and
   15 % more on `threads list`: a command that needs one export of a package now evaluates all of it. Unbundled
   per-package output (tsdown `unbundle`) is worse everywhere (1.6–1.9×). Their only gain is for code run from sources,
   which is development, where they cost a build or watcher before every run.
3. **Compile cache: no gain.** The V8 cache is accepted (`NODE_DEBUG_NATIVE=COMPILE_CACHE` logs every chunk as accepted),
   but instructions do not move (687 → 691 M, 2 391 → 2 387 M): minified chunks are lazily compiled, so the cache only
   covers top-level code. Not worth a `node:module` exception at the entry. Reversed on 2026-12-08 ([plans/09](09-decisions.md),
   owner): on that day's bundle the cache drops a command's CPU time by 7.1–18.3 % (`notre --help` 412 → 337 ms, `status`
   2 629 → 2 410 ms, 10 interleaved runs, load 29–31), and the exception already existed for a source run. The 11-25 numbers
   above stand as measured on that tree; instructions retired were not the metric that decided it.
4. **The Bun binary was broken for `notre serve`.** `bun build` drops the namespace binding of `export * from "ws"` (in
   `@effect/platform-node-shared/NodeWS`, which only the server path loads; two-file repro in
   [upstream-issues.md](upstream-issues.md) row 4): `notre serve` died with `ReferenceError: nEt is not defined` (minified;
   `ws is not defined` without `--minify`), in today's build and yesterday's `apps/cli/dist`. `--version`, `ops` and
   `threads list` worked, which is why the LKG gate (boots, ops, storage) never saw it. Bun compiling rolldown's output
   serves: rolldown already resolved the re-export.

## Recommendation

The user accepted 1, 2 and 4 on 2026-11-25 (per-package builds and turbo `REJECTED`, the web dev server stays on
sources).

1. **Per-package builds: reject.** No startup gain over the whole-program bundles that ship (they lose code-splitting
   laziness), and they would cost: a build or watcher before `node <file>.ts` works, stale `dist/` bugs, `.d.ts` emit
   that `tsrs --fast` does not do (no `isolatedDeclarations`; every exported Effect type is inferred), and two module
   identities for every workspace package once a plugin file imports one from sources. Vitest's ceiling is its
   transform share (10 % of a 20.7 s slice); typecheck checks the same sources either way.
2. **Turbo: reject for now.** It caches task outputs per package; with no per-package build there is nothing to cache
   but typecheck, lint and vitest, which already run once from the root, and a cache key for them is the whole repo.
   Revisit if per-package builds become necessary (publishing to npm).
3. **Hot reload: unaffected by bundling, hurt by per-package builds.** Plugin files load as sources in every mode (the
   bundled `notre serve` imports `*.plugin.ts` through the plugin host), and a reload re-imports only the plugin file. With
   per-package `dist/`, editing a workspace package that a plugin imports would need a rebuild, and the ESM cache never
   drops the old `dist/` module, so a restart. (Reasoned from the module graph, not timed.)
4. **Bundle every shipped entry; keep sources for development.** Done for `notre` (including `serve` and `tui`) and now
   for the SDK's local mode (opt-in). The web dev server is the remaining source-run entry: the workspace-only bundle
   reached `READY` in 1.5 s against 3.6–5.1 s (wall minimums, loaded machine); it is a dev tool, so the recommendation
   is to leave it on sources unless its cold start becomes a complaint.

## What shipped

1. `apps/cli/build.ts`: Bun compiles `dist/notre.mjs` (rolldown's output) instead of `src/main.ts`.
   `apps/cli/test/bundle-serve.system.test.ts` builds into its own directory and asserts that `notre serve --port 0` prints
   its URL from the Node bundle and from the Bun binary; with the old input it fails (`×`, the binary prints the
   `ReferenceError` and no URL).
2. `@notrecode/sdk/bundled`: `packages/sdk/build.ts` (`pnpm --filter @notrecode/sdk run build`) writes `dist/index.mjs`, a
   self-contained bundle of `src/bundled.ts` (the Promise API: `connectLocal`, `connect`, `errorHint`, the error
   classes). Effect is inside, so its `connectLocal` takes no Effect values (`platform`, `plugins`, `builtins`); Effect
   programs keep importing `@notrecode/sdk`. `packages/sdk/test/bundle.system.test.ts` builds it, asserts no chunk
   imports `effect`, `@effect/*` or `@notrecode/*`, and runs a script from a temp directory with no `node_modules` that
   creates and lists a thread. Leaving `effect` external makes it fail (365 `effect` imports).
   Its types ship beside it (`DECIDED`, 2026-12-19, owner ask 14dvxcm8, council split 6/10 vs 4–7/10, smallest
   working version taken): `build-types.ts` emits `dist/index.d.mts` from `src/bundled.ts` with oxc's isolated
   declarations (rolldown's own `isolatedDeclarationSync`, no new dependency), plus the generated registry it reads.
   `isolatedDeclarations` is partial: only that façade is annotated, against the generated registry's JSON types, and
   each annotation is checked against the implementation it wraps; the rest of the repository stays inferred.
   `packages/sdk/test/bundled-types.system.test.ts` compiles a consumer in a temp directory with no `node_modules`, and a
   wrong input fails the compile. Nothing is published; in-repo `types` still point at `src/bundled.ts`.
3. `verification/bench/build-experiment/`: the build and measurement scripts and the raw results (build outputs deleted; rerun
   `build.ts` to measure again).
4. `apps/cli/dist` rebuilt with the fix (`serve` prints its URL from the bundle and the binary).
5. The LKG health gate gained a `serve` check (`apps/cli/src/lkg/gate.ts`): `serve --port 0` on its own home, with a
   random token, must print its URL within 60 s, for the bundle and the Bun binary. `apps/cli/test/lkg.system.test.ts`
   promotes a copy of a good build whose `serve` chunk throws and expects `refused by the health gate: serve (node)`;
   with the check forced to pass, the test fails.

## Open

1. An idle-machine run, for absolute wall times against the 50 ms / 200 ms budgets
   ([17-verification-debt.md](17-verification-debt.md) T13).
2. The Bun bundler bug is reduced to two files but not filed upstream ([upstream-issues.md](upstream-issues.md) row 4).
