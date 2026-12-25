# cache

`node tooling/cache/main.ts` runs a check or a set of test files only when no trusted pass exists for exactly the same
inputs, on this machine or on a shared remote. Prototype (`cache/v1`); the design and measured numbers are in the
remote-cache plan.

## Usage

```sh
node tooling/cache/main.ts run typecheck lint regen-check   # one JSON line per unit/task: hit, or ran and stored
node tooling/cache/main.ts vitest [filter…]                  # per test file: only the files without a cached pass run
node tooling/cache/main.ts vitest --plan [filter…]          # name the files that would run, and run nothing
node tooling/cache/main.ts key typecheck                    # one key per typecheck unit
node tooling/cache/main.ts keygen                           # a new Ed25519 seed (secret) and its public key; an existing key needs --replace
node tooling/cache/main.ts audit --since 24h                # rerun what the store served today and report a disagreement
```

`vitest` prints `{"failing":"<file>"}` on stderr as each red file ends; its JSON report on stdout comes when the whole batch
ended and its passes are stored.

| Flag                         | Effect                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------- |
| `--no-read`                  | run everything, still storing passes (the uncached baseline)                                |
| `--trust signed`             | count only entries signed by a key in `trusted-keys.json` (what a gate must use)            |
| `--since <24h\|7d\|instant>` | `audit` only the passes earned at or after this moment (`7d`, `30m`, or an ISO instant)     |
| `--frozen-install`           | `vitest`: this run installed from the frozen lockfile itself, so its passes may be shared   |
| `--unsigned`                 | `vitest`: never read the signing key, keep passes beside the store, for runs no gate trusts |
| `--root <checkout>`          | `vitest`: run another checkout than this tool's own                                         |
| `--pool=<name>`              | `vitest`: another Vitest pool than the project's; its passes are not kept, its reds are     |
| `--drop`                     | `audit` also deletes each disagreeing entry from every store (never the default)            |

| Variable                                                                | Meaning                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NOTRECODE_CACHE_DIR`                                                   | local store, default `~/.cache/notrecode/task-cache`                                                                                                                                                                                                          |
| `NOTRECODE_CACHE_URLS`, `NOTRECODE_CACHE_TOKEN`, `NOTRECODE_CACHE_TEAM` | the ordered list of remotes speaking Turborepo's `/v8/artifacts/:hash` API (e.g. ducktors/turborepo-remote-cache over R2, or `notre serve` on each fleet host): a read answers from any, a write goes to every one. `NOTRECODE_CACHE_URL` is a one-entry list |
| `NOTRECODE_CACHE_CONFIG`, `NOTRECODE_CACHE_TIMEOUT_MS`                  | a JSON `{ "urls": [...] }` file instead of the variables, and how long one endpoint may take before a read gives up on it (default 5000)                                                                                                                      |
| `NOTRECODE_CACHE_SIGNER`, `NOTRECODE_CACHE_SIGNING_KEY`                 | this writer's name and Ed25519 seed; without them nothing is signed or uploaded                                                                                                                                                                               |

## Keys

1. The tree is read once from git: `ls-files -s` blob ids, plus `git hash-object` for what `status` reports dirty or
   untracked. Ignored files never count in a task key.
2. A task key hashes the task, its argv, the Node version, the platform, the installed dependency tree
   (`node_modules/.pnpm/lock.yaml`), its environment allowlist and every file under its roots plus every top-level file.
3. A unit test file is keyed by what its own passing run loaded and read (`run-unit.ts`, `passes.ts`), never by the tree:
   the modules Vitest recorded, the files it read, the names in every folder it listed (every path
   below, when it listed recursively or through `import.meta.glob`) and whether each path it probed exists
   (`tooling/vitest/trace-reads.ts`), plus the toolchain, the platform, the `NOTRECODE_*`/Node environment allowlist
   (`CI=1` and `NOTRECODE_HEAVY_QUEUE=off` in every keyed run, so a gate and its shard share one key) and the project's config
   and global setup modules, except the quarantine list, which only chooses the files that run: a file that left it lately
   is keyed by the commit that last listed it (`released.ts`), so no pass from before its quarantine answers for it. What decides which file an import reaches is in the key too, because no loaded file shows it: the
   manifests nearest to every loaded file (without `scripts`, `description` and the like; one a test read counts whole), the compiler options of every tsconfig (not its `include`), `pnpm-workspace.yaml`
   and `.npmrc`. Aliases are in `vitest.config.ts`; Vitest's own module cache gets the same inputs from
   `tooling/vitest/cache-key.ts`. A file that started a child process or a worker thread, wherever and
   however late, keeps no pass, because no trace sees what a child reads (`df`, `hostname`, `ps`, `uname` and the wait that
   keeps a host awake are the exceptions). Nor does a file that loaded a module importing a bundler
   (it reads through a native addon) or that asks Vitest's main process for a value (`inject`: the shared web build). The
   report's `unseen` names them with their time, and a gate's select note sums them. Files share a worker's modules, so what a shared
   module read while it loaded counts for every later file of that worker.
4. An index entry per file and toolchain lists the closures it passed under, so a checkout with no record of its own (a
   fresh clone, another host's shard) finds the pass too. The index is only a hint: the pass key hashes every path. A red
   on the same inputs voids the pass, a pass older than three days runs again, and a `system` file is never cached. A red
   of a complete full run on main also ends every stored pass of that file, whatever its inputs (`voids.ts`): main-check
   writes the void into each landing host's own store, and a pass is served again only once it is more than five minutes
   newer, so two hosts' clocks cannot revive it. A void is unsigned: it can only make a file run.
5. `typecheck` is keyed per unit instead of per tree: a workspace package whose own sources and whose dependencies'
   sources did not move is skipped, and the units that moved run through one `tsrs` call over their include directories
   (`run typecheck`, `tooling/cache/packages.ts`). The `outside` unit covers every tsconfig include directory no package
   owns (`tooling/`, `docs/`, `deploy/*.ts`, the root configs) and hashes the packages its sources import, so a plugin's
   change rechecks the tooling that uses it and nothing else. Its passes are stored 16 at a time, in this machine's store
   first; the uploads to one endpoint get 15 s together, and the report's detail names the passes one did not take. That
   is a note, never a red: another host checks those units again.
6. Only passes are stored, and only when the inputs did not change while the task ran, no test was retried, every
   test the file holds ran and passed (a skipped one proves nothing) and the run had no unhandled error; the report's `notes` say why one was not. A red ends its file's earlier passes, so a run that was cut short
   (an early refusal, a budget, a stop) stores neither: every stop signals the process that stores before the tests' own
   processes, and a run Vitest did not finish by itself is dropped whole. What a test names that git does not track
   (a generated folder, a workspace package's `node_modules`) is keyed as it is on disk (`installed.ts`): another content
   or another name in a listed folder is another key. So are the names git ignores in a tracked folder a test listed
   (`ignored.ts`), without the scratch folders below it (`node_modules`, `.runtime`, `.tmp`, `.tmp-land-merge`); a test
   that lists a scratch folder itself has its names in the key. The pass is refused when such a path changed after
   Vitest started, by write time or change time, when another untracked folder or link was put on the way to it since
   then, or when it is a link that leaves the checkout. Where nothing is, the names git ignored before the run say whether something went, not the time of a tracked
   folder, which other tests write into. Known limit: an ignored file another process makes and removes again within one
   run, in a tracked or a scratch folder, is not seen. A package a test only imports, and everything under the root
   `node_modules`, is keyed by the installed lockfile alone: an edited or half-installed one is not seen.
   The tests run in a child process whose environment carries no `NOTRECODE_CACHE_*` setting. A machine that cannot sign
   keeps the typecheck's own gate cache and stores no typecheck pass.
7. Because of that limit, a unit pass serves another checkout or host only from a run that installed `node_modules` from
   the frozen lockfile itself and says so with `--frozen-install`: a gate, the worker lane. Any other run's
   pass is unsigned, never uploaded, and keyed by its checkout and its `node_modules` folder, so a package patched by hand
   there stays there; its reds do too. Such a checkout still reads shared passes: after patching a package, run with
   `--no-read`. The flag is the caller's word, not a check of the folder,
   so its callers are listed in `test/frozen-install-callers.test.ts`. `pnpm install --frozen-lockfile` over an
   existing `node_modules` does not repair it: an edited file stays edited and a missing one stays missing (pnpm 12.23.0,
   2026-12-23). A gate reuses its worktree between runs, so that nobody edits its `node_modules` and no test writes there is
   an assumption. The one thing checked is that a run refuses a pass when a path the test named under a package's
   `node_modules` was written since the run started; a changed package that is only imported is not seen.
   What git does not track is compared the same way: a pass is served only where the disk holds the same there. The
   platform is in every key, so a Mac and a Linux host never share a pass. The planted cases
   (`test/untracked-passes.system.test.ts`) therefore use two checkouts on one host; no case crosses two platforms.
8. `--unsigned` (a run of code no gate has checked, a gate's shard on another host) never reads the signing key and writes beside the
   store, in `<dir>-unsigned`: those passes serve later runs without `--trust signed`, never a gate.

One limit of that key, not claimed as covered: what a shared module reads inside a test and then keeps in memory is charged
to the first file that made it read. main-check runs every file and never reads the store, so its red ends such a pass.
What it runs on is the first host that answers: a pass wrong on the other platform alone lives until it is three days old.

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
`vitest --project unit --trust signed --frozen-install`, after its own frozen install, with its per-file manifests, its `unit`-only restriction and its real exit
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
6. **Trusted checkouts only.** Vitest runs in a child that is not handed the key, but under the same account, which can read the key file: this lane is not a sandbox.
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
