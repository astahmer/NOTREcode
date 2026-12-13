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
node apps/cli/build.ts                    # bundle (dist/notre.mjs) and Bun binaries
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

`node --run check` runs the focused checks for what your change touches (typecheck, lint, related tests).
`node --run typecheck:all`, `pnpm run lint`, `pnpm run fmt:check` and `pnpm test` are the full set; `pnpm run
test:acceptance` runs the end-to-end suite. Every unit and system run ends with a leak check: a process still naming a
test's temporary home fails it with the pid and a recovery hint ([tooling/test-leaks](tooling/test-leaks/leaks.ts)).

## CI

[CI](.github/workflows/ci.yml) runs checks and affected unit tests on pushes to `main` and on pull requests. Docs-only
diffs (`docs/**`, `plans/**`, Markdown anywhere, or `.agents/**`) run formatting and documentation checks only. System
tests run when their test files or fixtures change, acceptance when `verification/acceptance/` changes, and Secret Service when
`plugins/secret-stores/` changes. A lockfile, dependency or test configuration change runs the full unit suite. All
suites run nightly at 02:37 UTC; **Actions → ci → Run workflow** or `[full-ci]` in the tip commit message runs them
sooner. A full run used about 30 Linux runner minutes (system 15.6, acceptance 5.5, unit 6.3, checks 1.5, Secret
Service 1.5), measured on GitHub-hosted runners; a docs-only push about 1.5 minutes plus change detection.

The one word in [.github/ci-provider](.github/ci-provider) picks the lane that runs a push: `auto` (Sengi, then
GitHub-hosted, then CircleCI, each while its free allowance lasts) or `sengi`, `github`, `circleci` to force one.
[plans/work/ci-providers.md](plans/work/ci-providers.md) has the token `auto` needs and the CircleCI setup.

The `CI_RUNNER` repository variable holds the `sengi` lane's runner label
([plans/work/ci-providers.md](plans/work/ci-providers.md)); a forced `sengi` lane needs it. For a self-hosted fallback,
set it to `self-hosted` and run [deploy/ci-runner/install.sh](deploy/ci-runner/install.sh) in disposable Ubuntu 24.04
x86_64 guests, never on a shared host: `--help` prints the `gh api` command for the short-lived registration token,
each runner takes one job and deregisters, and it must not run untrusted pull request code or sit on a network with
access to private keys.

## Release mirror

The release workflow publishes each `cli-v*` tag's binaries, `SHA256SUMS` and the installer to an R2 bucket
(`cli/<version>/…`, `cli/install.sh`, `cli/latest.txt`) when the `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY` and `R2_BUCKET` secrets and the `NOTRE_RELEASE_BASE_URL` variable are set; unset them and the next
release skips the mirror. `notre assist` prints a one-liner from the same base (`assist.releaseBaseUrl`, or
`--release-url` for one run).
