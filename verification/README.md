# @notrecode/verification

The checks that cannot be part of `pnpm test`: they need a real provider key, a real provider CLI with a subscription, a
real LSP server, a browser bundler, a second process, or a cloud account. Each one closes a row of
[plans/17-verification-debt.md](../plans/17-verification-debt.md), which holds every claim this repository makes that no
test proves.

```sh
pnpm run verify:periodic                # lists every check (id, spend class, what it proves) and exits 2: runs nothing
pnpm run verify:periodic --dry          # what this machine would run or skip, and why; runs nothing, writes nothing
pnpm run verify:periodic --only 'sdk.*,agents/*'
pnpm run verify:periodic --only ai-accounts/codex-quota --json
pnpm run verify:periodic --all          # every check this machine can run, token- and money-spending ones included
```

A run needs `--only` or `--all` (plans/14 X-13, dshfiles' `check:e2e` guard): nine checks spend tokens or a cloud
bill, so a mistyped or bare command costs a second, not a provider invoice. The refusal lists the checks, exits 2 and
probes no requirement; `verification/test/periodic.test.ts` proves an unfiltered run invokes no check and `--all`
invokes each, `verification/test/cli.system.test.ts` the exit code and listing of the real entry. A topic filter is
`sdk.*` or `sdk/*`.

Never part of `pnpm test`, `pnpm run test:system` or `pnpm run test:acceptance`: a run may spend tokens, a subscription
or minutes of machine time.

## Run heavy tests on a remote worker

From the root of any notrecode jj workspace with dependencies installed:

```sh
node --run test:remote -- system plugins/tools-core/test/shell.system.test.ts
node --run test:remote -- acceptance 13
```

Omit the file filters to run the whole project. The command streams both output channels prefixed with the worker that
wrote them, ends with one merged report (a status line and the tail of each worker's transcript) and returns the first
failing shard's exit code. When no worker answers the run refuses and names the workers it tried; `system`,
`acceptance` and `preflight` never run on this machine, and a `unit` batch or `typecheck` runs here only with an
explicit `--allow-local` (or `NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1`).

### Unit batches off a loaded machine

```sh
node --run test:remote -- unit --changed --typecheck   # what checks.select picks for the stack, plus the typecheck
node --run test:remote -- unit plugins/fleet/test/planner.test.ts
node --run test:remote -- typecheck
```

`--changed` asks `checks.select` (the selector the landing's affected gate uses) which unit files the stack since
`fork_point(@ | main@origin)` must run; a full-run answer sends the whole unit project, an empty one sends only the
typecheck. `--typecheck` runs `node tooling/typecheck/main.ts --all` on the worker with the most `slots`, beside the
shards. Each worker host takes at most `slots` runs at once (`"slots": 2` per worker in `.notrecode/test-workers.json`,
default 2), whichever machine sent them; the next run waits for a free slot. A host paused on this installation's
fleet (`notre fleet pause <host>`) takes no run until it is resumed or its pause ends: `"host": "<fleet host id>"`
names it when the worker's `name` differs, and the run prints each worker it skipped. When no worker is configured, none answers
or none takes the job, a `unit` or `typecheck` run refuses by default and names the workers it tried and how to retry;
`--allow-local` or `NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1` explicitly opts into running that unit batch or typecheck on
this machine instead. It is also the only way to typecheck here: on a machine with the worker list configured, every
typecheck entry — the whole repository, a scoped `-- <pkg>` or `--include` run, `--no-cache` and `typecheck:tsc` — refuses
before the checker starts and prints `node --run test:remote -- typecheck` ([tooling/typecheck](../tooling/typecheck/README.md)),
and `node --run check` sends its typecheck step there rather than skipping it. The worker keeps each run under
`$HOME/.notrecode-test-remote/runs` (not under `~/.cache` or `~/.local`: oxlint obeys every `.gitignore` above the checkout, and a home `.gitignore` often lists those), removes it when the run ends, stops its worker when the sending machine goes away (a crash or a dropped link closes
the SSH stdin it holds open), and the next run removes any a
crash left behind for more than 12 hours.

Several machines run the same project as shards, one per worker, in parallel:

```sh
NOTRECODE_TEST_REMOTE_WORKERS='worker-a=you@worker-a,worker-b=you@worker-b' node --run test:remote -- system
```

The workers come from configuration only; the repository names no machine. `NOTRECODE_TEST_REMOTE_WORKERS` carries
`name=ssh-target` pairs, or write the same list to the untracked `.notrecode/test-workers.json` (gitignored) so a repeated
run need not retype it. A workspace without that file falls back to the user-level
`$NOTRECODE_HOME/test-workers.json` (`~/.notrecode/test-workers.json` by default), so every fresh workspace shares one list:

```json
{ "workers": [{ "name": "worker-a", "ssh": "you@worker-a" }] }
```

The environment variables win over the workspace file, which wins over the user-level file.

With neither configured, `system` and `acceptance` refuse and print both forms. Each
worker runs `vitest run --shard=<i>/n` (with `--passWithNoTests`, so a file filter that leaves a chunk empty is not a
failure), and the merged report names every shard, the worker that ran it, its exit status and time. A worker that
never joins is reported with its reason and the plan is made again over the workers that did, so no file is skipped; a
worker lost mid-run has its shard re-run on another one, and the report shows both names (`moved from worker-a`).

One-time setup (safe to rerun) uses the user's existing SSH config and the tools in the worker's Nix profile:

```sh
ssh -o BatchMode=yes you@worker-a '
  set -eu
  export PATH="$HOME/.nix-profile/bin:$HOME/.local/bin:$PATH"
  command -v node pnpm bash tar flock sha256sum
  node --version
  pnpm --version
  install -d -m 700 "${XDG_CACHE_HOME:-$HOME/.cache}/notrecode/test-remote"
'
```

Use Node 24.11 or later in the 24.x line, a pnpm 12 launcher (the workspace pins its actual pnpm version), `flock`,
and OpenSSH with remote forwarding allowed. A Linux host has `flock` from util-linux; macOS ships none, so a macOS
worker gets it from the `nixfiles` `testRemoteWorker` module (its own `tar`, `sort`, `mktemp` and `sha256sum` are
enough). For a single machine, `NOTRECODE_TEST_REMOTE_SSH` names its
SSH alias or `user@host` and `NOTRECODE_TEST_REMOTE_WORKER` the name it enrolls under; both are required, because the
repository holds no machine of its own. Every worker needs the same Nix profile tools and its own SSH config entry,
plus the browser and binaries the selected tests use. Only send trusted workspaces: tests run as the remote SSH user,
not in a sandbox.

### Where unit-test time goes

About 60% of unit file-seconds boot the whole application in-process (often the real CLI entry `runCliIn`), about 20%
spawn child processes (jj, git, node scripts), and pure logic, bare kernels and local HTTP share the rest. Half of the
time sits in the slowest 4% of files, mostly `apps/cli/test/*`. Mocks would not remove that cost: a boot is real code,
a fixture cost. The owner's rule is no mocks; the fixes, in order, are:

1. One shared queue across hosts, longest files first, so the shard tail stops losing wall time to scheduling.
2. Split every file over ~40 s by behaviour.
3. Boot once per file for the slowest files, with fresh writable state per test and shuffled order to expose leaks.
4. A template home per worker (migrated SQLite and config built once, copied per test, keyed by a migration hash).
5. Narrow boots (one plugin and its real dependencies) with one full-app smoke test per plugin for wiring.

A change here must not lower reliability: shadow the old and new gate on the same revisions and require zero
regressions only the old gate caught.

### Worker recipes

Two more workers are proven, each with
`NOTRECODE_TEST_REMOTE_WORKER=<id> NOTRECODE_TEST_REMOTE_SSH=<target> node --run test:remote -- system apps/cli/test/shared-server-daemon.system.test.ts`
from a frozen workspace on `main` (6 tests, 4604 synced paths). Cold is a cache miss, warm a hit:

| Worker                            | Target     | Cold              | Warm              |
| --------------------------------- | ---------- | ----------------- | ----------------- |
| a macOS arm64 worker              | `<target>` | 52 s, 73 s wall   | 32 s, 39 s wall   |
| a Linux arm64 single-board worker | `<target>` | 603 s, 619 s wall | 209 s, 223 s wall |

The macOS arm64 worker has node 24.20, pnpm 12.23, GNU `tar`, `flock` and `sha256sum`, and Playwright Chromium in
`~/Library/Caches/ms-playwright`, so web system tests run there too. It still lacks two commands: `worker.sh` calls
`sort -z` and `mktemp --`, which BSD userland does not have. Both come from nixpkgs coreutils, and `~/.local/bin` is
already on the bootstrap `PATH`, so nothing outside the home directory changes:

```sh
nix build --out-link ~/.local/share/x-workers-tools/coreutils --print-out-paths nixpkgs#coreutils
ln -sfn ~/.local/share/x-workers-tools/coreutils/bin/sort ~/.local/bin/sort
ln -sfn ~/.local/share/x-workers-tools/coreutils/bin/mktemp ~/.local/bin/mktemp
```

Keep the laptop awake while it works (`caffeinate -dimsu`): it naps, the reverse tunnel dies with it, and a run started
while it is away fails as `SSH ended before the worker joined (exit 255)`.

The Linux arm64 single-board worker has node 24.11, pnpm 12.23, GNU tar/flock/sort/mktemp/sha256sum, `git` and `jj`. It
has no `sqlite3` binary, which no test spawns: the stores use `node:sqlite`. Its SD card is the limit: pnpm copies across
filesystems, so a cache miss builds a 1.7 GB tar of this workspace's `node_modules` against ~2 GB free. Point the
worker's private store at the machine's pnpm store first, and a miss reuses the content already on disk instead of
downloading it again:

```sh
ssh -o BatchMode=yes <target> \
  'ln -sfn ~/.local/share/pnpm/store "$HOME/.cache/notrecode/test-remote/store"'
```

That turns the miss into `reused 514, downloaded 0` in 1 min 55 s, and the archive still costs its 1.7 GB: keep 2 GB
free on `/`. `/tmp` there is a 3.9 GB tmpfs and holds the run's own copy of `node_modules`, so a 7 GB machine runs one
system file at a time. No Playwright Chromium is installed, so it takes server-side projects only.

Each run starts a private loopback coordinator and one SSH reverse tunnel per worker, enrolls them, and drains them at
the end.
`fleet.exec` sends the current jj workspace files, including local edits and new non-ignored files, not a GitHub clone.
The fleet's exclusions still apply (including symlinks, `node_modules`, VCS internals, local databases and credentials).
SSH bootstraps the worker, not the test process; the live `notre serve` and its home are not used or changed.

On a cache miss, the worker runs a frozen install with a persistent pnpm store. It keeps one archive of the linked
`node_modules` layout, keyed by the lockfile, workspace manifests and toolchain. A hit extracts a private copy before
running the tests; test writes never change the cache. Run directories and the tunnel are temporary. The only retained
state is the cache under `${XDG_CACHE_HOME:-$HOME/.cache}/notrecode/test-remote` on the worker. If its archive becomes
unreadable, remove the `modules-*.tar` archive in that directory while no run is active and retry.

## Quarantined tests

A test that flakes hides the real red behind a rerun, so it leaves the gate instead of being deleted or retried:
[`tooling/quarantine/quarantine.json`](../tooling/quarantine/quarantine.json) names the file, the test, its owner, the day
it started and the [plans/17](../plans/17-verification-debt.md) row that tracks the fix.

```sh
node tooling/quarantine/main.ts   # the list, each entry's age, and what is missing
node --run test:quarantine        # runs the listed files; reports, never gates a landing
```

`vitest.config.ts` reads the same file: the `unit` project excludes every quarantined file, and the `quarantine` project
runs them (`--project quarantine`). The vitest filter is the file, not the test, so a quarantined file's other tests leave
the gate with it: the entry names the test for the owner, the job runs the file.

CI's `quarantine` job is `continue-on-error`, so a flake there reports instead of blocking a merge. The budget is
enforced in the gate that would otherwise hide it: `tooling/quarantine/test/quarantine.test.ts` runs in the unit suite and
fails on an entry with no owner, no reason, no linked row, or one older than 14 days. At 14 days an entry is fixed and
removed, or renewed with a fresh date and a named owner. An entry is evidence of a bug in the test, never of a passing
claim: what the test proves stays in the debt ledger until the entry is gone.

### Is it the machine?

Every red case leaves one JSON line on stderr with the host's load at that moment (`tooling/vitest/load-reporter.ts`:
the 1 m load divided by the CPUs the run may use; `unavailable` where there is no `/proc`). Save the stderr of the runs
that went red and read them together:

```sh
pnpm exec vitest run <paths> 2> run.log
node tooling/vitest/load-sensitive-main.ts run.log other-run.log   # --threshold 1 by default, --json for the rows
```

A case that failed twice or more, always at or above the threshold, is `load-sensitive`: quarantine it with that output
as evidence and replace its wall-clock wait with a signal or a `TestClock`. One loaded failure is a `suspect`; a failure
below the threshold is `fails-idle`, a real bug; no ratio at all is `unknown`.

## How a check works

1. **It declares what it requires** (`verification/src/check.ts`, `Requirement`): environment variables (named, never
   printed), binaries on `PATH` or in `node_modules/.bin`, the platforms it makes sense on, and a note saying what no
   probe can see ("a signed-in CLI", "a second machine").
2. **A missing requirement is a skip with the reason**, not a failure. The reason lands in the report: `DEEPSEEK_API_KEY
   is not set`, `codex is not on PATH`, `runs on darwin only (this is linux)`.
3. **It runs, and asserts on real output**: an exit code, a part in a stream, a `known` quota reading, a test file that
   reported a passing test. No mocks; every check spawns or dials the real thing.
4. **The result is written twice**: `results/<date>.json` (one `Report`, the same shape every run) and
   `results/<date>.md` (the summary table, the evidence, and the skip reasons). A failed check exits non-zero.
5. A **skipped check is not evidence**. It stays in the debt ledger until a machine with the requirement runs it; the
   markdown summary says so.

Results are gitignored: they name a machine and a date, not a decision. The decision is the ledger row and the check.

## Checks

| Check                                   | Needs                                                                                                            | Spends  | Ledger        | What it proves                                                                                                                                                                                                                     |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `models/deepseek-flash`                 | `DEEPSEEK_API_KEY`                                                                                               | tokens  | M1            | A real DeepSeek V4.1 flash turn streams parts, a tool call and recorded usage (`plugins/models/smoke.ts`)                                                                                                                          |
| `models/anthropic-haiku`                | `ANTHROPIC_API_KEY`                                                                                              | tokens  | M2            | The same on `anthropic/claude-haiku-4-5`                                                                                                                                                                                           |
| `models/deepseek-cache`                 | `DEEPSEEK_API_KEY`                                                                                               | tokens  | CX1           | DeepSeek serves a repeated 2 048-token prefix from its automatic cache (`plugins/models/smoke-cache.ts`)                                                                                                                           |
| `models/anthropic-cache`                | `ANTHROPIC_API_KEY`                                                                                              | tokens  | CX2           | Anthropic serves the cache breakpoints’ prefix back on the second identical call (`plugins/models/smoke-cache.ts`)                                                                                                                 |
| `clis/claude-probe`                     | `claude` on PATH, signed in                                                                                      | tokens  | C1            | `claude -p … --model claude-haiku-4-5` answers `pong`                                                                                                                                                                              |
| `clis/codex-probe`                      | `codex` on PATH, signed in                                                                                       | tokens  | C2            | `codex exec --sandbox read-only` answers `pong` in a temp directory                                                                                                                                                                |
| `agent-runtimes/claude-turn`            | `claude` on PATH, signed in                                                                                      | tokens  | C3            | A whole thread turn on the real Claude Code CLI reaches `completed` (`plugins/agent-runtimes/test/smoke.ts`)                                                                                                                       |
| `agent-runtimes/codex-turn`             | `codex` on PATH, signed in                                                                                       | tokens  | C4            | A whole thread turn on the real Codex CLI reaches `completed` (`plugins/agent-runtimes/test/smoke.ts`)                                                                                                                             |
| `agent-runtimes/no-orphans`             | `claude` on PATH, signed in; `bash`, `pgrep`, `git`                                                              | tokens  | C9            | A warm Claude Code session on a scratch `notre serve --port 0` answers, its idle keeper ends it, and no process of the scratch home runs 30 s after `serve` stops (`plugins/agent-runtimes/test/warm-no-orphans.sh`)               |
| `ai-accounts/claude-quota`              | `claude`, `NOTRECODE_SMOKE_CLAUDE_PROFILE`                                                                       | tokens  | A2            | Claude Code reports real session/weekly windows (`"state": "known"`)                                                                                                                                                               |
| `ai-accounts/codex-quota`               | `codex`, `NOTRECODE_SMOKE_CODEX_PROFILE`                                                                         | tokens  | A3            | Codex's app-server probe reports a real quota reading                                                                                                                                                                              |
| `ai-accounts/fresh-isolation`           | at least one of `claude`, `codex`, `opencode`, `copilot` on PATH                                                 | none    | A1            | A fresh profile answers “signed out” for every subscription CLI on this machine                                                                                                                                                    |
| `ai-accounts/claude-default-adopted`    | macOS, a signed-in `claude` on this machine’s own `~/.claude`                                                    | none    | ON1           | An adopted Claude Code login answers status on the CLI’s own profile, without `CLAUDE_CONFIG_DIR`                                                                                                                                  |
| `secret-vaults/secret-real`             | `secret` on PATH, signed in, `NOTRECODE_VERIFY_SECRET_ITEM`, `NOTRECODE_VERIFY_SECRET_SHA256`                    | none    | SEC4          | `secret get` reads one disposable item through the real `secret` CLI, and the value’s sha256 matches                                                                                                                               |
| `secret-vaults/op-real`                 | `op` on PATH, signed in, `NOTRECODE_VERIFY_OP_ITEM`, `NOTRECODE_VERIFY_OP_SHA256`                                | none    | SEC4          | `op read` reads one disposable 1Password item, and the value’s sha256 matches                                                                                                                                                      |
| `secret-vaults/bw-real`                 | `bw` on PATH, unlocked, `NOTRECODE_VERIFY_BW_ITEM`, `NOTRECODE_VERIFY_BW_SHA256`                                 | none    | SEC4          | `bw get password` reads one disposable Bitwarden item, and the value’s sha256 matches                                                                                                                                              |
| `secret-vaults/doppler-real`            | `doppler` on PATH, signed in, `NOTRECODE_VERIFY_DOPPLER_ITEM`, `NOTRECODE_VERIFY_DOPPLER_SHA256`                 | none    | SEC4          | `doppler secrets get --plain` reads one disposable Doppler secret, and the value’s sha256 matches                                                                                                                                  |
| `agents/remote-events`                  | nothing (the models are scripted)                                                                                | none    | R1            | A remote SDK client receives live `agent.events` for a turn over the WebSocket transport                                                                                                                                           |
| `agents/plan-and-references`            | `DEEPSEEK_API_KEY`                                                                                               | tokens  | DC6           | A live model plans with `todos_write` and reads the reference attached to its thread                                                                                                                                               |
| `goals/live-round`                      | `DEEPSEEK_API_KEY`                                                                                               | tokens  | GO2           | A live model reads the goal round prompt, loads the goal tools and completes with evidence                                                                                                                                         |
| `artifacts/vision-live`                 | `ANTHROPIC_API_KEY`                                                                                              | tokens  | AT1           | A live vision model names the title of an attached chart                                                                                                                                                                           |
| `handoff/external-cli`                  | `claude` on PATH, signed in                                                                                      | tokens  | HF1           | A summarize handoff to the real Claude Code CLI reaches it as the prompt                                                                                                                                                           |
| `triggers/github-pr`                    | signed-in `gh`, `pnpm`, `NOTRECODE_VERIFY_GH_PR` naming a merged PR                                              | none    | TR2           | A merged PR fires on its first observation through the real CLI                                                                                                                                                                    |
| `backlog/github-sync`                   | signed-in `gh`, `pnpm`, `NOTRECODE_VERIFY_GH_REPO` naming a writable scratch repository                          | none    | BL1           | Imports issues, then comments, closes and reopens an issue through the real CLI                                                                                                                                                    |
| `pr-steward/check`                      | signed-in `gh`, `pnpm`, `NOTRECODE_VERIFY_GH_PR` naming a closed or merged PR                                    | none    | PS1           | Decodes real review and status rollup shapes and checks the resulting decision                                                                                                                                                     |
| `code-intel/tsrs`                       | `tsrs` (in `node_modules/.bin`), `pnpm`                                                                          | machine | L1            | A real `tsrs --lsp` server reports a type error introduced by an edit                                                                                                                                                              |
| `code-intel/typescript-language-server` | `typescript-language-server`, `pnpm`                                                                             | machine | L2            | The same with the reference TypeScript server                                                                                                                                                                                      |
| `codemode/network-isolation`            | macOS, `sandbox-exec`                                                                                            | machine | E1            | The same loopback connect is `ECONNREFUSED` without the wrapper and `EPERM` under `(deny network*)`                                                                                                                                |
| `sdk/browser-bundle`                    | nothing (rolldown is a dependency)                                                                               | machine | S1            | `@notrecode/sdk/client` bundles for the browser: one chunk, no `node:` builtin, no `process.env`, under the size cap                                                                                                               |
| `docs/key-settings`                     | nothing                                                                                                          | none    | DOC4          | The defaults the catalog pages state are the defaults the plugins apply                                                                                                                                                            |
| `language-host/reload-rss`              | macOS or Linux, `python3`; slow (four runs of 100 reloads, ~74 s)                                                | machine | LH4           | An isolated, Lua, WASM or stdio plugin generation releases its memory on drain (bound 256 KiB per reload)                                                                                                                          |
| `web-tools/brave-search`                | `NOTRECODE_SECRET_BRAVE`                                                                                         | tokens  | WT1           | A real Brave query through `web.search` returns normalized hits (`plugins/web-tools`)                                                                                                                                              |
| `web-tools/fetch-public`                | network                                                                                                          | none    | WT2           | `web.fetch` reads example.com through real DNS and the address guard; `localhost` is refused                                                                                                                                       |
| `web-tools/duckduckgo-search`           | network access to html.duckduckgo.com, which answers a captcha from a busy address                               | none    | WT3           | A real DuckDuckGo HTML query through `web.search` returns normalized hits                                                                                                                                                          |
| `web-tools/searxng-search`              | `NOTRECODE_VERIFY_SEARXNG_URL` (JSON format enabled)                                                             | none    | WT3           | A real SearXNG query through `web.search` returns normalized hits                                                                                                                                                                  |
| `web-tools/tavily-search`               | `NOTRECODE_SECRET_TAVILY` (one search credit)                                                                    | tokens  | WT3           | A real Tavily query through `web.search` returns normalized hits                                                                                                                                                                   |
| `web-tools/exa-search`                  | `NOTRECODE_SECRET_EXA` (one search)                                                                              | tokens  | WT3           | A real Exa query through `web.search` returns normalized hits                                                                                                                                                                      |
| `web/screenshots-current`               | linux (the committed PNGs were captured there); slow                                                             | machine | W7            | The committed web screenshots still match the UI the checkout draws                                                                                                                                                                |
| `web/plugins-under-load`                | linux, `comma`, `nproc`, `pnpm`; slow (20 browser runs under `stress-ng` on every core, ~10 min idle)            | machine | PI4           | The settings > plugins system test keeps its timeout rate at or under 1 in 20 while every core is busy                                                                                                                             |
| `plugins/any-off`                       | linux or macOS, `python3`, Playwright Chromium; slow (one bundle build, ~100 rows booted six ways)               | machine | PI6           | Every built-in off alone, the core pairs, the core ones by hand, every optional one and every built-in: help, doctor, serve, the page, MCP and the TUI work or name the next step; report under `verification/results/plugin-off/` |
| `web/browser-engines`                   | `pnpm`, Playwright’s WebKit and Firefox; slow (~1 min idle)                                                      | machine | AT4, RL3, SR2 | The real-clipboard paste, the relay pairing and the replay page pass on WebKit and Firefox, not only Chromium                                                                                                                      |
| `observability/otlp-collector`          | `pnpm`, Jaeger all-in-one (`nix run nixpkgs#jaeger`, or `NOTRECODE_VERIFY_JAEGER_BIN`)                           | machine | OB1           | One scripted turn's spans reach Jaeger all-in-one and Jaeger answers the store's trace id with `op agent.run`, `model call` and `shell run`                                                                                        |
| `fleet/loopback-two-processes`          | `pnpm`, `jj`, `git`                                                                                              | machine | F1            | Acceptance 9 and 10: two real processes over loopback share a thread and a shard (the stand-in for two machines)                                                                                                                   |
| `compute/docker-real`                   | `docker` daemon, `pnpm`                                                                                          | machine | CP1           | A real container worker joins through host.docker.internal, runs a command and is removed on release                                                                                                                               |
| `compute/ssh-real`                      | `NOTRECODE_VERIFY_SSH_TARGET` or `MULTI_HOST_SSH_TARGET`, `ssh`, `scp`                                           | machine | CP2           | A bundled worker on a real host over ssh joins, runs `fleet.run` there and is removed (any arm64 LAN box: `you@worker-a`)                                                                                                          |
| `compute/hetzner-real`                  | `NOTRECODE_VERIFY_SPEND=1`, `NOTRECODE_SECRET_HCLOUD_TOKEN`, `NOTRECODE_VERIFY_PUBLIC_HOST`                      | money   | CP3           | A real cx23 server boots, enrolls, runs a command and is deleted in a finalizer; spends about €0.01                                                                                                                                |
| `compute/microvm-lifecycle`             | `NOTRECODE_VERIFY_FC_TARGET` (else the CP2 target), `ssh`, `scp`; KVM, Node 22+, user namespaces on the host     | machine | CP6           | Gated on ≥1 GB memory, ≥3 GB disk, low load; a rootless Firecracker microVM under `~/.cache/notrecode-fc-check` enrolls, runs `fleet.run`, is released; everything removed, 0 leftovers checked                                    |
| `compute/microvm-real`                  | `NOTRECODE_VERIFY_MICROVM_HOSTS` (`name=user@host,…`), else the CP2 target and `VPS_DEPLOY_HOST`; `ssh`          | machine | CP5           | Read-only probe of your own hosts: OS, KVM, engines, and the engine/isolation `--provider microvm` would choose; installs and starts nothing                                                                                       |
| `memory/ledger`                         | macOS (`footprint`, `pgrep`); slow (builds the CLI and measures every `verification/bench/memory` scenario once) | none    | MEM1          | Every `verification/bench/memory` scenario stays within 10 % / 5 MB of the last recorded commit on this machine                                                                                                                    |
| `runs/fault-sweep`                      | `pnpm`; slow (~2 min, `--skip-slow` leaves it out): the exhaustive sweep plus 240 seeded schedules               | machine | R7            | A crash before every journal write of five run scenarios ends like the crash-free run, and 240 generated schedules keep I1–I6                                                                                                      |
| `verification/acceptance/boot-budget`   | `vitest`; slow (builds the CLI bundle and boots it up to 53 times)                                               | machine | T14           | `notre ops` and `notre threads list` boot under the 200 ms cold budget on this machine, with the assertion on                                                                                                                      |
| `startup/budgets`                       | macOS or Linux; slow (builds the CLI and boots it 60 times per artifact)                                         | none    | T1, T7        | Warm start, `threads list` and idle-REPL memory stay inside plans/03 for both artifacts, with plans/17 T7's three commands recorded beside them                                                                                    |
| `deploy/cloudflare-plan`                | `CLOUDFLARE_API_TOKEN`, `pnpm`                                                                                   | machine | D1            | `alchemy plan` resolves the Worker and Durable Object against the real API (creates nothing)                                                                                                                                       |
| `deploy/cloudflare-live`                | `NOTRECODE_VERIFY_CLOUDFLARE=1`, `NOTRECODE_CF_PROOF_{URL,THREAD,TOKEN}` from an owner-approved deployment       | machine | D1            | The deployed Worker answers authenticated writes from its Durable Object SQLite and keeps installations apart (it never redeploys)                                                                                                 |
| `deploy/vps-plan`                       | `NOTRECODE_VPS_HOST`, `pnpm`                                                                                     | machine | D2            | `alchemy plan` resolves the VPS stack against the real host (creates nothing)                                                                                                                                                      |
| `lander/orphans`                        | macOS or Linux, `ps`, `bash`, `NOTRECODE_LANDER_CLONE` or `LANDER_CONFIG`                                        | none    | LV2           | No process a landing gate left behind stays in the lander clone past the gate budget                                                                                                                                               |
| `assist/x64-fallback`                   | macOS on arm64 with Rosetta, `fnm` (downloads the x64 Node)                                                      | machine | AS4           | The help session, the invite flow and the iroh fallback run on an x64 Node under Rosetta, with no iroh binding and no relay                                                                                                        |
| `release/foreign-binaries`              | macOS, `bun`, `qemu-aarch64`, `arch`, Rosetta; slow (Bun downloads each target runtime)                          | machine | AS1           | The foreign release binaries start and print the version they were built with (linux-arm64 under qemu, darwin-x64 under Rosetta)                                                                                                   |

### A proof that is a system test, not a check

One row of the ledger is proved by a test file instead of a registered check, because the proof is a system test of the
deployed process and no `Check` wraps it yet:

| Ledger | Test                                                                                   | Needs                                                                  |
| ------ | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| D6     | `deploy/test/vps-tls-proxy.system.test.ts`: a real `vpsLayer` behind Caddy on loopback | `caddy` on `PATH`, else Nix; `pnpm exec vitest run --project system …` |

The registry (`verification/src/checks/index.ts`) has no entry for it, so `--dry` never lists it and CI never proves it:
run it on a machine with Caddy when a `deploy/` change touches the proxy path — `PATH="$(nix build nixpkgs#caddy --no-link
--print-out-paths)/bin:$PATH" pnpm exec vitest run --project system deploy/test/vps-tls-proxy.system.test.ts` (or `comma
caddy`). A machine with neither Caddy nor Nix reports its four cases skipped with the reason, and a skip is not evidence:
the ledger row stays open until a machine that has one runs it.

## Adding a check

1. Create `verification/src/checks/<topic>.ts` exporting a `Check` (`src/check.ts`): `id` (`<topic>/<slug>`), `title`,
   `cost` (`none` | `tokens` | `money` | `machine`), `requires`, the `ledger` row it closes, and `run`.
2. `run` gets a `CheckContext` (`repoRoot`, `env`, `platform`) and returns `Effect<CheckResult, CheckFailure, CheckServices>`
   with `FileSystem`, `Path`, a `ChildProcessSpawner` and a `Scope`. Use `runCommand` (`src/command.ts`) for a process,
   `tempDirectory` for scratch space, `passed` / `requireThat` for the assertions, and fail with `CheckFailure` (message,
   optional `hint` and `evidence`).
3. Register it in `verification/src/checks/index.ts` and add the row to the table above and to the ledger.
4. `node verification/src/main.ts --dry --only <id>` must show it as `would run` or with the exact missing requirement;
   then `--only <id>` for real.

A check must not depend on `test/` files unless it names the file and asserts a passing test, and it must never assert on
a fixed sleep: wait on a line, a signal or a reading.

## Files

| File                  | What                                                                                                             |
| --------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `src/main.ts`         | The entry: wires `runPeriodic` to the registered checks; usage errors and a refused run exit 2                   |
| `src/periodic.ts`     | `runPeriodic`: `--all`, `--only`, `--dry`, `--out`, `--timeout-ms`, `--json`; sequential so spend is predictable |
| `src/scratch/*`       | The scratch instance behind the `verify-notrecode` skill (below)                                                 |
| `src/check.ts`        | `Check`, `Requirement`, `CheckResult`, `CheckFailure`, `passed`/`failed`/`skipped`, `requireThat`                |
| `src/command.ts`      | `runCommand` (inherited environment, killed on scope close), `findBinary`, `tempDirectory`, `process.env` access |
| `src/requirements.ts` | Why a check would skip: one line per missing variable, binary or platform                                        |
| `src/report.ts`       | The `Report`, `results/<date>.json` and its markdown summary                                                     |
| `src/checks/*`        | One module per topic; `index.ts` holds the order the report lists                                                |
| `artifacts/*/`        | Screenshots and captured output next to the claim they prove; a README per topic                                 |

## Scratch instance (`verify-notrecode` skill)

`node verification/src/scratch/main.ts` (package scripts `scratch`, `scratch:smoke`, `scratch:map`) is the one scripted
way to prove a change on the running app (plans/14 X-14, adapted from dshfiles' `dshx dev up/doctor/open/shot/down`,
plans/23 §3). The agent-facing instructions are [.agents/skills/verify-notrecode/SKILL.md](../.agents/skills/verify-notrecode/SKILL.md).

| Command                                                                         | What it does                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `smoke`                                                                         | up → doctor → `notre status`, `threads new`, `-p`, `threads list` → the CLI's thread visible on web desktop and phone → down                                                                                                                                                                                             |
| `up`                                                                            | `apps/web/src/dev.ts --port 0 --home <scratch>/home`, detached (own process group), waits on `READY` in its log                                                                                                                                                                                                          |
| `doctor`                                                                        | read-only: process group alive, page served with its transport meta, home written, kernel on the scripted model                                                                                                                                                                                                          |
| `notre -- <args>`                                                               | the real CLI on the scratch home, from an empty project dir; appended to `<evidence>/cli.txt`                                                                                                                                                                                                                            |
| `shot --name <n> [--at] [--expect] [--click] [--select] [--role] [--phone-tap]` | Playwright Chromium, 1280×800 and 390×844 (touch); waits for the connection and visible `--expect` text; runs the ordered `--click`/`--select <css>`/`--role <role>:<name>` steps on each viewport, the selector and role ones scoped to the topmost open dialog and refusing unless exactly one visible element matches |
| `shot --url <url> --token secret:ALIAS`                                         | the same captures against an already-running `notre serve` elsewhere: the URL's own page is opened (the web app is embedded), or, for a transport-only URL, the repo's web app is served locally against that transport; nothing is started or torn down there                                                           |
| `smoke --url <url> --token secret:ALIAS`                                        | remote: `runtime.info`, `threads.create`, both viewports, `threads.get`, `threads.archive`; no local instance                                                                                                                                                                                                            |
| `down [--dry-run]`                                                              | SIGTERM to the process group (SIGKILL after 15 s), removes the scratch dir, fails if any process still names it                                                                                                                                                                                                          |
| `map --check [--registry <ops.json>]`                                           | the skill's feature map against every operation (all built-ins on, see 4.): unmapped, stale, duplicate, `TODO` cells, unresolved paths                                                                                                                                                                                   |
| `map --fix [--map <file>]`                                                      | write the map's registry columns from that same listing — every row's operations cell, one row per feature even when a jj or git conflict left two, a `TODO` row for a namespace nobody mapped — then check what it wrote; the answer a conflicted map gets instead of a hand merge                                      |

Decisions:

1. **Scripted model, sealed environment.** Every scratch process gets only `PATH`, `TMPDIR`, `LANG`, `TERM` plus
   `NOTRECODE_HOME`, `NOTRECODE_SCRIPTED_MODEL` and a `HOME` inside the scratch dir: no provider key, no `~/.notrecode`, no
   signed-in CLI to adopt. The instance cannot spend a token, so the skill is safe to run on every change.
2. **The CLI runs locally on the shared home**, not `--remote`: that is how a user runs `notre` beside the web app, and
   the smoke proves the two channels see one store (a thread made with `notre` shows in the web list).
3. **Detached process group, state file.** `up` returns; `<dir>/state.json` (mode 600) records the group pid, URLs and
   paths. `down` signals that group only, never by pattern, then lists `ps` lines naming the dir: zero or it fails.
4. **The map is one row per operation namespace with every operation id**, so adding an operation to an existing
   namespace still fails the check until someone places it and names its evidence. The registry is read the way
   `docs/src/collect.ts` reads it for the reference: `notre plugins list`, then `notre ops --json` and
   `tools.list {"scope":"all"}` on a fresh home with every built-in switched on. `notre ops --json` alone lists only the
   contracts a default boot loads (256 of 476 on 2026-11-25) and missed off-by-default plugins such as presence.

5. **Remote mode is a capture, not a server.** `shot`/`smoke` take `--url` (what `notre serve` printed) and `--token
   secret:ALIAS` (read from `$NOTRECODE_SECRET_<ALIAS>`, never printed). A `notre serve` serves its own page (the web app is
   embedded), so a URL that serves the app is opened as is; a transport-only URL (an older build, or the web app
   switched off) gets the repo's dev web app on a loopback port, wired to that transport by its meta tags. `up`, `down`,
   `doctor`, `notre`, `map` and `processes` refuse `--url`: `up --remote` does not exist.

**Skill or check?** Use the skill (`up` … `down`) while working on a change: you drive the feature you touched and keep
its screenshots and CLI output as the feature's evidence. `scratch map --check` and `scratch smoke` prove the harness
itself still works (the map matches the registry, an instance comes up and down clean); run them after touching the dev
entry, the CLI boot, the skill or an operation id, never instead of driving your own feature.

Evidence defaults to `verification/results/scratch/<time>/` (gitignored). The recorded clean-shell smoke run is
[evidence/scratch-smoke/](evidence/scratch-smoke/).

## Dogfooding a pass

A dogfood pass uses notrecode the way a person would, for real tasks, and turns every friction into a fix with a test
that fails without it (gap X-1). It is the check a feature's own tests cannot make: the tests prove the feature does
what it says, a pass proves the whole flow gets a person from a task to a finished item.

1. **Build the CLI.** `node apps/cli/build.ts --out-dir .tmp/dogfood/dist --no-binaries`, then
   `node .tmp/dogfood/dist/notre.mjs`; rebuild into a second `dist-fix` directory after each fix, so a friction can be
   shown again on the same home.
2. **Seal the home.** `NOTRECODE_HOME=.tmp/dogfood/home`, `HOME=.tmp/dogfood/fakehome`, and the project is a copy of the
   checkout with its own `jj git init` and a `main` bookmark, so workspaces, review gates and integration write nothing
   to the real repository. The same rules as `scratch up` (decision 1 above) apply.
3. **Spend nothing.** With no provider key set, `notre setup --yes` may adopt the Codex and OpenCode logins through
   `CODEX_HOME` / `XDG_DATA_HOME` and still choose `offline/default`; every agent turn then runs the scripted model
   (`NOTRECODE_SCRIPTED_MODEL`, `agent-loop.defaultModel = scripted/default`). Its tool calls are real, its decisions are
   scripted: a scripted pass cannot judge an investigation, so a task that needs one stays open on
   [plans/17-verification-debt.md](../plans/17-verification-debt.md). A browser surface is driven with
   `node verification/src/scratch/main.ts shot`.
4. **Do real tasks end to end**, one log per step, and drive every channel the change touches (CLI, TUI through a PTY,
   web at 1280×800 and 390×844).
5. **Turn every friction into a row**: what the person saw, the command, the log, how bad it is. Then fix it with a test
   that fails without the fix, run both ways, and name the fix's test in the row. A friction nobody fixes yet keeps its
   query into `notre improve signals` / `notre improve review` so the next pass starts ranked.
6. **Retire what no longer reproduces.** A friction whose surface was replaced is re-checked against the current code,
   never assumed fixed; whatever is still open, and cannot be re-driven today, goes to
   [plans/31-deferred.md](../plans/31-deferred.md).

The 2026-11-25 pass recorded 21 frictions (F1–F21): 19 landed with their test and their decision row in
[plans/09-decisions.md](../plans/09-decisions.md) (tagged `dogfooding F<n>`); F14 landed with `notre serve` embedding the
page, and F15's surface was replaced by the backlog plugin's board island, its remaining phone residue deferred.

## Generated evidence (`node --run proofs:generate`)

Every user-visible surface owes evidence (golden rule 9). `features:check` counts, per feature and surface (`web`,
`cli`, `tui`), the ones with neither an `evidence` block nor generated evidence, and fails when that count rises above
`verification/features/surfaces-cap.json` (`--write` lowers it, never raises it).

`node --run proofs:generate` (`src/proofs/`) fills what it can derive, on one scratch instance with the scripted model:

1. **cli**: `apps/cli/artifacts/generated/<operation>.txt` for each operation an owing feature names: `notre <cmd> --help`,
   then one invocation when the operation is a read-only query with no required input, or when
   `src/proofs/inputs.json` declares safe argv for it. Mutations never run undeclared.
2. **web** (`NOTRECODE_SCREENSHOTS=1`): `apps/web/artifacts/generated/<panel|settings>-<id>-{desktop,phone}.png` for each
   panel kind and Settings section the owing plugin contributes (`notre ui contributions`), opened the way a person does
   (the palette's `Open …` row, the Settings deep link) at 1280×800 and 390×844, dark.
3. **tui**: the plugin's own `flow-<plugin>-*` snapshots of two sizes in `apps/tui/test/__screens__`.

It writes `verification/features/generated.json` (what each surface points at, and the UI targets it captured) only
when something changed. `--only cli|web|tui` narrows a run, `--list` prints the plan, `--check` fails when the index is
stale against the catalogs and the files on disk. Heavy: run it on a remote worker (`remote-test.sh`), look at the
captures, then commit them with the index; a blank or broken capture is a generator bug, never committed.

### Captures are the same on two consecutive runs

A capture is evidence, so two runs a minute apart must leave the checkout clean. Three layers keep them steady:

1. **Settled, not just loaded** (`apps/web/test/capture-steady.ts`, `settledForCapture`): the panel body has loaded, the
   network is idle, nothing drawn carries `aria-busy="true"` (a closed drawer's list does not count), no line says `Reading…`/`Loading…`, and the page text has not
   changed for 500 ms. A read over the page's WebSocket is invisible to `networkidle`, which is how one run captured a
   Settings section's loading line and the next its answer. A page that never goes quiet is still captured after 15 s,
   and the run log names what kept it busy (`· phone settings:x never went quiet: busy <section …>`).
2. **Run-specific characters fixed** (`steadyCapture`): Playwright's page clock, installed before the page loads, is
   paused, then every text node is rewritten the way `steady`/`scrub` treat CLI recordings: clock times and dates keep
   their width with each digit `1`, a duration or an age keeps its unit with one `1` (`987ms` → `1ms`, `11m ago` →
   `1m ago`: an age grows a digit as a run slows), every run or thread id becomes the same characters (`bf87168f` →
   `a1b2c3d4`), and the scratch directory reads `<scratch>`. The hover tooltip (wherever the last press left the
   pointer) is hidden from the picture.
3. **Pixel threshold** (`packages/web-testing/src/screenshot-write.ts`): a picture under 0.1 % changed pixels keeps the committed
   file, which absorbs antialiasing.

Measured 2026-12-06, two `NOTRECODE_SCREENSHOTS=1 node --run proofs:generate -- --only web` runs back to back: on
cachyos the second run rewrote 8 of 88 generated PNGs before (up to 26 % of their pixels: a section photographed
mid-read, run ids, durations) and 1 after (a hover tooltip, hidden since); on this Mac 0 or 1 of 88 (the Clients
panel's live session counters, 0.15 % of its pixels), and a run
takes about 4.5 minutes (6 on cachyos, down from 17 while a closed drawer's list held every page busy). Scene captures
run on Playwright's fixed clock at the fixtures' newest anchor (`sceneClock` in `apps/web/test/scene-captures.ts`): two
runs rewrote 0 of their PNGs, and a retake hours later no longer moves an age.

Because of that, `node --run captures:check` lists every group whose plugin UI files changed since its captures were
stamped (one file per group in `apps/web/artifacts/capture-stamps/`, so lines that retake different groups never
conflict), and names the runner that retakes them. It does not refuse a line: the landing queue retakes the stale
groups on main after each push ([tooling/land-queue](../tooling/land-queue/README.md#captures)). Each runner stamps the
plugins whose pictures it retook, so a plugin captured for the first time is stamped too. Retake on the machine the
committed pictures came from (this Mac for the current set: font rendering differs per OS, so a Linux retake rewrites
every picture), then commit the pictures with the stamps.

What the generator may run beyond its default is data in `src/proofs/inputs.json`: `invoke` gives safe argv for an
operation with required input or a mutation, `skip` keeps an invocation out with its reason (it only refuses on a
scratch home, or dumps every tool), `captureSkip` keeps a panel kind or Settings section out with its reason
(`checkpoints`, `pull-request` and `workspaces` have no palette row on a scratch thread). Nothing undeclared is
special-cased in code. A generated web capture is the real app on an empty scratch home (`from: panel:<kind>` in the
index); fixture-driven states stay with the scene harness, and a migrated feature (`evidenceVersion: 1`) still owes its
hand evidence block.

Decided against (2026-12-05): counting the legacy `proof` screenshots and recordings (it hides the web features that can
never meet the scene rule and produces nothing new), writing evidence into each hand-authored `features.json` (one
generated index instead of churn in 108 files), and a scene per panel kind (scenes need a fixture and an island per
plugin, with nothing to derive them from).

The first run took the uncovered count from 357 to 152 (270 recordings, 43 targets × 2 captures, 4 TUI pairs). The
surfaces left are web surfaces of plugins with neither a panel nor a Settings section, cli features whose operations are
not exposed, and TUI features with no snapshot pair; the next step is seeded fixtures (`invoke` argv after a seeding
step) and panel params, lowering the cap as they land.
