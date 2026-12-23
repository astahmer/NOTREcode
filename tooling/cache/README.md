# cache

`node tooling/cache/main.ts` runs a check or a set of test files only when no trusted pass exists for exactly the same
inputs, on this machine or on a shared remote. Prototype (`cache/v1`); the design and measured numbers are in the
remote-cache plan.

## Usage

```sh
node tooling/cache/main.ts run typecheck lint regen-check   # one JSON line per unit/task: hit, or ran and stored
node tooling/cache/main.ts vitest [--project unit] [filter…] # per test file: only the files without a cached pass run
node tooling/cache/main.ts vitest --plan [filter…]          # name the files that would run, and run nothing
node tooling/cache/main.ts key typecheck                    # one key per typecheck unit
node tooling/cache/main.ts keygen                           # a new Ed25519 seed (secret) and its public key
node tooling/cache/main.ts audit --since 24h                # rerun what the store served today and report a disagreement
```

`vitest` prints `{"failing":"<file>"}` on stderr as each red file ends; its JSON report on stdout comes when the whole batch
ended and its passes are stored.

| Flag                         | Effect                                                                                  |
| ---------------------------- | --------------------------------------------------------------------------------------- |
| `--no-read`                  | run everything, still storing passes (the uncached baseline)                            |
| `--trust signed`             | count only entries signed by a key in `trusted-keys.json` (what a gate must use)        |
| `--since <24h\|7d\|instant>` | `audit` only the passes earned at or after this moment (`7d`, `30m`, or an ISO instant) |
| `--drop`                     | `audit` also deletes each disagreeing entry from every store (never the default)        |

| Variable                                                                | Meaning                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NOTRECODE_CACHE_DIR`                                                   | local store, default `~/.cache/notrecode/task-cache`                                                                                                                                                                                                          |
| `NOTRECODE_CACHE_URLS`, `NOTRECODE_CACHE_TOKEN`, `NOTRECODE_CACHE_TEAM` | the ordered list of remotes speaking Turborepo's `/v8/artifacts/:hash` API (e.g. ducktors/turborepo-remote-cache over R2, or `notre serve` on each fleet host): a read answers from any, a write goes to every one. `NOTRECODE_CACHE_URL` is a one-entry list |
| `NOTRECODE_CACHE_CONFIG`, `NOTRECODE_CACHE_TIMEOUT_MS`                  | a JSON `{ "urls": [...] }` file instead of the variables, and how long one endpoint may take before a read gives up on it (default 5000)                                                                                                                      |
| `NOTRECODE_CACHE_SIGNER`, `NOTRECODE_CACHE_SIGNING_KEY`                 | this writer's name and Ed25519 seed; without them nothing is signed or uploaded                                                                                                                                                                               |

## Keys

1. The tree is read once from git: `ls-files -s` blob ids, plus `git hash-object` for what `status` reports dirty or
   untracked. Ignored files never count.
2. A task key hashes the task, its argv, the Node version, the platform, the installed dependency tree
   (`node_modules/.pnpm/lock.yaml`), its environment allowlist and every file under its roots plus every top-level file.
3. A test file is keyed by its own closure, never by the tree: the modules Vitest's record says its last run loaded, the
   files main-check traced it reading, the listing of every folder it listed and whether each path it probed exists, plus
   the toolchain (`node`, vitest, the installed `node_modules/.pnpm/lock.yaml`), the `NOTRECODE_*`/Node environment allowlist
   and the project's own inputs (its config and global setup modules). A changed plan, doc or unrelated plugin leaves the
   key alone, so the file's pass still describes these bytes and it does not run. Before 2026-12-08 the key also carried a
   hash of the whole tree outside the module graph, so any landing missed every file: 0 hits in 270 of 286 gates.
4. A checkout with no record (a fresh clone, a fixture repository) has no closure to key: every file then falls back to
   the whole-tree key — toolchain, environment and every file git tracks that is not module-shaped, every top-level file,
   every `package.json` and the harness roots — so an unrecorded checkout reruns exactly as it always did. A `system`
   file is never cached: it spawns processes no record sees.
5. `typecheck` is keyed per unit instead of per tree: a workspace package whose own sources and whose dependencies'
   sources did not move is skipped, and the units that moved run through one `tsrs` call over their include directories
   (`run typecheck`, `tooling/cache/packages.ts`). The `outside` unit covers every tsconfig include directory no package
   owns (`tooling/`, `docs/`, `deploy/*.ts`, the root configs) and hashes the packages its sources import, so a plugin's
   change rechecks the tooling that uses it and nothing else.
6. Only passes are stored, and only when the inputs did not change while the task ran — the project inputs are recomputed
   after the run, so a lane that rewrote a fixture stores nothing and the report says `global inputs changed` — no test
   was retried or flaky and the run had no unhandled error. A machine that cannot sign (no cache env on a lander) keeps
   the check's own gate cache and stores no typecheck pass, so it runs exactly what it ran before this cache existed.

One limit of that key, not claimed as covered: a module-shaped file a lane loads as data (a `.ts` fixture read through the
FileSystem) or a path outside the tree is an input only when the trace named it; a checkout with no trace and no record
falls back to the whole-tree key above, which misses rather than guesses.

## Measured

2026-12-08, replaying the last 24 h of landing gates (both landers' gate records, 112 gates with a resolvable tree and
110 consecutive pairs on the lander that gated them, keyed against the checkout's own record and trace). Before: the
whole-tree key served 0 of 124,769 selected-file runs and 9.1% of 24,750 typecheck unit-runs (only when two gates had
byte-identical trees). After: 50.5% of selected-file runs served — 30.3% on the full-run gates (where the selector
refused to narrow) and 21.5% on the selections the gate consults — and 48.6% of unit-runs. The live gates agreed before
the change: 270 of 286 gate records and 172 of the 181 `cache hits` lines in `land-queue.log` reported 0.

## Worker

`node tooling/cache/worker.ts <reviewed-full-git-sha> <typecheck|fmt|unit>` is the controlled worker lane: an account
holding a reviewed checkout earns the pass, and a land — or the next worker — reads it back, because the key hashes the
tree, the platform and the installed toolchain and both sides read the same `trusted-keys.json`.

```sh
node tooling/cache/worker.ts "$(git rev-parse HEAD)" fmt     # {"task":"fmt","sha":"…","ok":true,"detail":"earned",…}
node tooling/cache/worker.ts "$(git rev-parse HEAD)" unit    # the cache CLI's vitest: "detail":"hits:1,ran:0"
```

Before it opens the cache or starts a task the worker refuses with exit `8` and the fix, when the root it derives from
its own location is not the root of its Git work tree, when `HEAD` is not exactly the reviewed full 40-character SHA, or
when `git status --porcelain --untracked-files=all` is not empty. A pass for a tree nobody reviewed, or for bytes nobody
saw, is worse than no pass at all.

`typecheck` and `fmt` are the land's own gates from `Gates.gateList` (`typecheck:all`, `fmt:check`), run through
`Gates.runGate` against `openCache`, so a worker writes the key a land reads. `unit` delegates to this CLI's
`vitest --project unit --trust signed`, with its per-file manifests, its `unit`-only restriction and its real exit
status. The menu is fixed and no argument reaches a task; a cache miss, a red task and a cache this machine cannot use
all run cold.

### Provisioning a worker

1. **A dedicated Linux account**, never a person's login, so the key, the store and the checkout belong to the lane and a
   land can be told which machine signed what.
2. **The pin, out of band**: the reviewer's `git rev-parse HEAD` is written into the service unit, and the checkout is
   `git fetch`ed and `git checkout`ed to exactly that SHA. Never a branch, a tag or a moving remote.
3. **A frozen install at that SHA** (`pnpm install --frozen-lockfile`): the key hashes `node_modules/.pnpm/lock.yaml`,
   so a warm cache is only reusable by a machine whose dependency tree is the reviewed one.
4. **Its own signing key**, generated as that account (`node tooling/cache/main.ts keygen`), kept `0600` and
   outside the tree (`NOTRECODE_CACHE_SIGNER_FILE`), its public half enrolled by a commit to `trusted-keys.json` that is
   reviewed like code. The seed never enters argv, a task payload or a log.
5. **A scoped token** for the existing coordinator or R2 API (`NOTRECODE_CACHE_URLS`, `NOTRECODE_CACHE_TOKEN`): a cache write
   token of the installation's own, never the owner credential, which reaches `@ui` and `@admin`.
6. **Trusted checkouts only.** Vitest loads the project's code in the worker's own process: this lane is not a sandbox.
   The token and the key stay in the service manager's environment and are never handed to `fleet.run`, `fleet.exec`, an
   agent, a PR or a VCS-free snapshot. No build output is restored here and no heavy, system or acceptance suite is
   cached through it.

## Audit

`node tooling/cache/main.ts audit --since 24h` is the nightly check on the store: for every task whose signed pass the
store holds inside the window, it computes today's key, reruns the command with the cache unread and compares the fresh
verdict with the stored one. A content-addressed key means both describe the same bytes, so a disagreement is a
nondeterministic task or a pass that lied. One JSON line per disagreement (`task`, `key`, `writer`, `stored`, `fresh`,
the rerun's output) plus a summary line; any disagreement exits `1`. It stores nothing, so it needs a read credential.

Nothing is deleted without `--drop`: a stored pass is another machine's work and a person decides. `--drop` deletes the
key from each configured store through the same `store.ts` API, and the row reports which store removed it (`dropped`)
and which refused (`refused`): the wire API this version speaks has no `DELETE`, so a remote answers `refused` and the
report says so instead of claiming a removal it did not make.
