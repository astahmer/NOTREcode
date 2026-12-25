# @notrecode/deploy — hosting the harness on Cloudflare and on a VPS

Two entry points for the real packages, and the Alchemy stacks that ship them. Both run the same kernel
(`@notrecode/kernel`), the same threads plugin (`@notrecode/threads`) and the same transport surface
(`@notrecode/transport`'s `makeTransportApp`); only the SQLite driver differs:

1. **Cloudflare**: a Worker routes each installation to its own `ThreadsObject` Durable Object, which hosts the kernel
   on the object's SQLite (`@notrecode/storage/durable-object`, i.e. `@effect/sql-sqlite-do`) and serves the
   transport over Fetch.
2. **VPS**: `deploy/src/vps.ts` boots `@notrecode/runtime`'s `server` profile on Node 24 (`@effect/sql-sqlite-node`, the
   transport bound by `@notrecode/transport`'s `serve`), under systemd.

Replaces the retired `poc/deploy-cloudflare` spike, onto the real packages. That spike proved the profile portability; this package is the
product path. Carried over from it: the storage/HTTP/platform decisions, the workerd findings, and the open items
that still apply.

## Layout

```
src/index.ts              public API: makeWorkerApp, workerExposedOperations, WorkerAppOptions, vpsLayer
src/worker-app.ts         kernel + threads plugin + Durable Object SQLite, mounted as the transport's Fetch app
src/worker.ts             Worker entry: ThreadsObject Durable Object (one kernel per instance), installation routing
src/kernel-probe.ts       gated `GET /probe`: kernel guards, streams, subscription restart, pins, explain (from the retired spike)
src/worker-proof.ts       the edge smoke: health, auth, the seeded marker read back, installation isolation (`--seed` once, then read-only)
src/bundle.ts             the rolldown side-effect rule both bundles need to stay free of node: imports
src/build-worker.ts       local workerd bundle (dist/worker.js) + input manifest, used by the test
src/vps.ts                VPS entry: runtime server profile + NodeServices; `node src/vps.ts` runs it
alchemy.cloudflare.ts     Cloudflare stack: async Worker + ThreadsObject Durable Object, secret token binding
alchemy.vps.ts            VPS stack: Command.Exec → scripts/vps-deploy.sh (rsync + systemd), local state
wrangler.jsonc            local workerd run of dist/worker.js only (tests); not used by Alchemy
wrangler.proof.jsonc      the isolated proof profile: one Worker, one Durable Object class, workers.dev, no cache, no probe
scripts/vps-deploy.sh     ships the repo over SSH, installs the unit, restarts, waits for the port
scripts/notrecode-threads.service  systemd unit for `node deploy/src/vps.ts`
```

## Relay

`src/relay-object.ts` is the Cloudflare relay: one `RelayRoom` Durable Object per rendezvous id, routed by the Worker
from `/v1/rendezvous/<id>` (when the `RELAY` binding exists), driving the same hub as the Node relay
(`@notrecode/relay/hub`). It stores nothing and forwards ciphertext only. Point an installation at it with
`notre config set relay.url wss://<worker host>`. `test/relay.system.test.ts` pairs a device and calls `threads.list`
through it in local workerd and checks the bundle stays free of `node:`. Not yet proven on the edge (RL2 in
[plans/17-verification-debt.md](../plans/17-verification-debt.md)).

## Public API

| Export                    | What                                                                                                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `makeWorkerApp(options)`  | Builds the Fetch app for one Durable Object: `{ storage, token, participantId?, probe?, expose? }` → `{ handler, dispose }`. `handler(request)` returns a Response. |
| `workerExposedOperations` | The allow-list the Worker serves: `threads.create/get/list/rename/archive/unarchive`.                                                                               |
| `WorkerAppOptions`        | Those options; `probe: true` mounts the kernel probe, `expose` overrides the allow-list. An empty `token` refuses every request.                                    |
| `vpsLayer(options?)`      | `server` profile on `NodeServices`, `project: null`; exports the runtime services. `if (import.meta.main)` launches it.                                             |

Served operations (Worker): the allow-list above over `POST /invoke/<operation id>` with `Authorization: Bearer
<NOTRECODE_TOKEN>`, plus an unauthenticated `GET /health`. `x-notrecode-installation` picks the Durable Object (one isolated
SQLite database per installation; default `default`). With `NOTRECODE_PROBE=1` (or `probe: true`) an unauthenticated
`GET /probe` runs the kernel probe and returns one `{ name, ok, detail }` per feature. VPS: the runtime's default
exposure (`threads.*`, `messages.*`, `runs.*`, `runtime.info`, …), same HTTP contract. Both answer `GET /health` with
`{ "status": "ok" }` from the transport itself (`health: true`), so a probe treats them alike.

## Use

```ts
// Cloudflare, inside a Durable Object (`src/worker.ts`): build the app once, then serve every request.
const app = makeWorkerApp({ storage: state.storage, token: env.NOTRECODE_TOKEN })
return app.handler(request)
```

```sh
# VPS, as the systemd unit runs it
NOTRECODE_HOME=/var/lib/notrecode node deploy/src/vps.ts
```

### VPS without root: release binary + user unit (the simple path)

This is the path for a host you do not administer: no root, no Node, no pnpm, no checkout. It runs the release binary as
a **user** unit, so `systemctl --user` (and `launchctl` on macOS) from the same account manages it, and one `sudo` step —
linger — makes it start at boot.

Build the asset on a development machine (cross-compiles, no target toolchain needed):

```sh
node apps/cli/build.ts --targets linux-x64 --out-dir dist     # or darwin-arm64, darwin-x64, linux-arm64
scp dist/notre-linux-x64 alice@my-vps.example.com:~/bin/notre     # any PATH directory; the binary is self-contained
ssh alice@my-vps.example.com 'chmod +x ~/bin/notre && notre serve install --now'
```

`notre serve install` writes a systemd user unit to `~/.config/systemd/user/notrecode-serve.service` that runs this
binary's `serve` on the installation's current host and port (on a Mac it installs a guard instead:
[apps/cli/README.md](../apps/cli/README.md)). What it guarantees, and why:

1. `Restart=on-failure` plus `KillMode=process`: a restart of `notre serve` no longer kills the detached process
   supervisor or the dev servers it runs, because they share the unit's cgroup and systemd's default
   `KillMode=control-group` signals every process in it.
2. `notre serve` drains on SIGTERM/SIGINT and exits 0, so a `systemctl --user stop`/`restart` is a clean stop and systemd
   never marks the unit failed. No `SuccessExitStatus` workaround.
3. It prints the linger state. Without linger a user manager stops at logout and never starts the unit at boot, so the
   one root step is `sudo loginctl enable-linger $USER` (the command prints exactly that, once).

```sh
notre serve install            # write the unit, print it and the next commands, do not start it
notre serve install --now      # write, `systemctl --user enable --now`, print the linger step when it is off
notre serve install --remove   # disable and delete the unit, then `notre processes shutdown --yes`
systemctl --user status notrecode-serve.service
journalctl --user -u notrecode-serve.service -f
```

The served web UI answers on the bound address. Over plain HTTP on a tailnet or LAN address the browser is not a secure
context, so it has no `crypto.subtle` and no service worker; the page falls back to its own SHA-256 for the contract check
and runs, and `notre serve` prints the login link. Serve HTTPS through `tailscale serve` when the origin must be a secure
context (installable PWA, clipboard, Web Push).

## Tests

```sh
pnpm exec vitest run deploy              # from the repo root: both test files
pnpm exec vitest run --project system deploy   # worker only
pnpm exec vitest run --project unit deploy     # VPS only
```

1. `test/worker.system.test.ts` (system): builds the Worker bundle for workerd and asserts it contains no `"node:…"` or
   `"cloudflare:…"` import; starts it in local workerd through wrangler's `unstable_startWorker`; checks 401 without a
   token and with a wrong token, 200 with the bound token, `createdBy` from the token participant, 400 for invalid input,
   403 for an operation outside the allow-list, per-installation isolation; restarts workerd on the same `persist`
   directory, asserts the threads are still there and that all six kernel-probe results are ok (guards, observe tap,
   stream, timers, subscription restart + pin drift, `explain`).
2. `test/vps.test.ts` (unit): boots `vpsLayer()` on a temp `NOTRECODE_HOME` with a `config.json` and a secret token, serves
   `runtime.info`/`threads.create`/`threads.list` over HTTP with auth (401 without a token), then boots again on the same
   home and asserts the thread persisted.

`wrangler.jsonc` binds a **local test** token (`local-test-token`), participant and `NOTRECODE_PROBE=1` so the workerd test
authenticates and probes like a deploy would. Deploys do not read that file.

## The isolated proof profile, and the check that reads it back

`wrangler.proof.jsonc` is the one thing here that is meant to reach a real account, and it is deliberately small: a
Worker named `notrecode-threads-proof`, the `ThreadsObject` Durable Object class with its SQLite migration, and
`<name>.<account>.workers.dev`. No Alchemy stack, no cache Worker, no custom domain, no relay, no `NOTRECODE_PROBE`, and no
credential in the tree — the bearer is a **secret binding**, never a `var`.

`src/worker-proof.ts` is the smoke that judges the deployment, and it has two halves:

1. **`--seed`, the owner's one run.** It finds or creates the single thread titled `cloudflare-proof` in project
   `cloudflare-proof` under the installation `proof-primary`, writes it into that installation's Durable Object SQLite
   and prints its opaque id. It refuses two markers, and it never runs from a check.
2. **No `--seed`, every later run.** It reads the marker back by id under `proof-primary`, lists it once, and proves
   `proof-isolation` cannot see it (a `ThreadNotFound` wire error, an empty list) — the same ThreadsObject class, a
   different `x-notrecode-installation` header, therefore a different Durable Object and database. It also checks `GET
   /health` and that a write without the bearer, and with a known-wrong bearer, is `401`, and that `GET /probe` is `404`.

The periodic check `deploy/cloudflare-live` (`verification/src/checks/deploy.ts`) runs half 2 and nothing else:

```sh
# The owner's environment, once per machine that should check the deployment:
export NOTRECODE_VERIFY_CLOUDFLARE=1                       # the opt-in; without it the check skips
export NOTRECODE_CF_PROOF_URL=https://notrecode-threads-proof.<account>.workers.dev
export NOTRECODE_CF_PROOF_THREAD=<the id --seed printed>   # the marker is read, never created
export NOTRECODE_CF_PROOF_TOKEN=<the deployment bearer, resolved from secret:NOTRECODE_CF_PROOF_TOKEN>

pnpm run verify:periodic --only deploy/cloudflare-live --json
```

It never redeploys: the only command it builds is the smoke. It stores the status, the phase and the count of every phase
in the report, and neither the bearer nor a request or response body. A deployment that stops half-way is named by its
phase — `isolation` means both installations reached one Durable Object, `marker` means the seeded thread is gone, `auth`
means the secret binding accepts more than the deployment bearer.

### Deploying the proof profile (the owner's step)

Two credentials are involved and they are not the same one. **Deploy auth** is the official CLI's own login (`wrangler
login`, an OAuth session on the machine — golden rule 7: subscriptions and accounts through the provider's CLI, never an
extracted token). **The runtime bearer** is a separate secret the Worker itself checks: generate it with a secure random
source, keep it in the owner's secret storage as `secret:NOTRECODE_CF_PROOF_TOKEN`, and hand it to the deploy (as the secret
file below) and to the smoke (as `NOTRECODE_TOKEN`) — the deploy login is never the Worker's bearer. Commands run from `deploy/`:

```sh
node src/build-worker.ts --minify                        # dist/worker.js, the profile serves it with `no_bundle: true`
pnpm exec wrangler deploy --config wrangler.proof.jsonc --dry-run   # proves the profile without an account

# A private temp dir, mode 0700, one JSON file mode 0600, removed even on failure:
#   { "NOTRECODE_TOKEN": "<the runtime bearer>" }
pnpm exec wrangler deploy --config wrangler.proof.jsonc --secrets-file "$SECRET_FILE"

NOTRECODE_TOKEN=<the runtime bearer> node src/worker-proof.ts --origin https://notrecode-threads-proof.<account>.workers.dev --seed
NOTRECODE_TOKEN=<the runtime bearer> node src/worker-proof.ts --origin https://notrecode-threads-proof.<account>.workers.dev --thread <the id --seed printed> --json
```

Then set the four variables above and run `pnpm run verify:periodic --only deploy/cloudflare-live`.
The deployment stays deployed for the recurrence: the check is read-only, the marker is the receipt, and re-running
`--seed` finds the same marker instead of a second one.

Two refusals belong to the owner, not to a script:

1. **An existing name that is not a proven-owned resource.** `notrecode-threads-proof` is a fixed name, so a deploy into an
   account that already holds a Worker or a Durable Object of that name overwrites it. Check first (`wrangler deploy
   --dry-run` prints the bindings; the dashboard shows the Worker) and confirm the name is this proof before uploading;
   if it is being updated rather than created, record the previous deployment and version id.
2. **Removal.** Rollback and deletion are by exact name and are not automated here:
   `pnpm exec wrangler delete --config wrangler.proof.jsonc` removes the Worker, and deleting the Durable Object class's
   SQLite data is the dashboard's (or `wrangler`'s) separate step. Nothing in the repository does this, on purpose.

The state of this board: the profile validates and bundles (`deploy/artifacts/` has no receipt for it yet), and the check's
own verdict is proven offline against the smoke's output. **The real deploy is still the missing evidence** — the machine
that ran this has no Cloudflare login and no account (`wrangler whoami`: "You are not authenticated"), so D1's deploy half
and VISION 12.3 stay open until an owner runs the block above and leaves `deploy/artifacts/cloudflare-proof.txt` with the
origin, the deployment and version id, and the check's report.

## Deploying with Alchemy

Alchemy is the deployment tool for every non-local profile. Nothing below was run against a real account or host: this
machine has no credentials. Commands run from `deploy/`.

### Cloudflare (Worker + Durable Object)

`alchemy.cloudflare.ts` declares an async Worker whose `main` is `src/worker.ts` (Alchemy bundles it), binding `THREADS`
to the `ThreadsObject` Durable Object class (SQLite storage; Alchemy ships the `exports` migration), and binds
`NOTRECODE_TOKEN` from the environment as a `secret_text`. Its `build.input.treeshake` mirrors `src/bundle.ts`, so the
deployed bundle is as free of `node:` imports as the tested one.

```sh
cd deploy

# One-time: a profile with Cloudflare credentials, stored outside the repo.
pnpm exec alchemy profile create prod
pnpm exec alchemy profile edit --profile prod --add cloudflare

# The bearer token every client presents. Anything random qualifies.
export NOTRECODE_TOKEN="$(node -e 'console.log(crypto.randomUUID())')"
export ALCHEMY_PROFILE=prod

pnpm exec alchemy plan --config alchemy.cloudflare.ts --stage prod     # preview: Worker + DO namespace
pnpm exec alchemy deploy --config alchemy.cloudflare.ts --stage prod    # prints { url }

URL=<url printed by deploy>
curl "$URL/health"
curl -X POST "$URL/invoke/threads.create" -H "authorization: Bearer $NOTRECODE_TOKEN" -H 'x-notrecode-installation: me' -H 'content-type: application/json' -d '{"title":"Fix login","project":"p1"}'
curl -X POST "$URL/invoke/threads.list"   -H "authorization: Bearer $NOTRECODE_TOKEN" -H 'x-notrecode-installation: me' -H 'content-type: application/json' -d '{"project":"p1"}'

pnpm exec alchemy logs --config alchemy.cloudflare.ts --stage prod
pnpm exec alchemy destroy --config alchemy.cloudflare.ts --stage prod --yes
```

CI: set `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` and `NOTRECODE_TOKEN` and run the deploy with `--yes`. The free
plan allows 3 MB gzip per Worker; this bundle is ~130 KB gzip, so more plugins fit.

### Spend limits on the owner's account

The owner's Cloudflare account (the one that runs `notrecode-chat-bridge`) caps what Workers and Durable Objects may cost
beyond the plan, with [spend policies](https://developers.cloudflare.com/billing/manage/spend-management/) created on
2026-12-07 with Cloudflare's `cf` CLI (installed through nixfiles; `cf auth login` once per machine). Each product
emails the account address at $5 of extra usage and blocks new usage at $10, until the next billing period or a change:

| Product           | Action         | Threshold | Policy id                              |
| ----------------- | -------------- | --------- | -------------------------------------- |
| `workers`         | `notification` | 500 ¢     | `24d42f72-3c91-48d5-b283-32ed917a6b0f` |
| `workers`         | `usage_block`  | 1000 ¢    | `afe94c60-e016-4794-a33b-1cc680fe9656` |
| `durable_objects` | `notification` | 500 ¢     | `eb27e470-3a31-43df-951e-3a50718c77c6` |
| `durable_objects` | `usage_block`  | 1000 ¢    | `3d06a75b-3d3f-43d3-b7a8-843e3ba62fd4` |

A reached limit stops every Worker or Durable Object on the account, the Discord bridge included. Read them with
`cf billing spend-policies list`; raise a limit with `cf billing spend-policies get <id>` then
`cf billing spend-policies update <id> --if-match <version> …` with every option
([cf CLI guide](https://developers.cloudflare.com/billing/manage/spend-management/cli/)); threshold events with
`cf billing spend-policies audit <id>`.

### VPS (Node + node:sqlite + systemd)

`alchemy.vps.ts` binds the `Command.Exec` resource to `scripts/vps-deploy.sh`: rsync the repo to `/opt/notrecode`, install
with pnpm, install `scripts/notrecode-threads.service`, restart it and wait for the port. It works with any SSH-reachable
host that has Node ≥ 24.22.3 and pnpm; state is `Alchemy.localState()` (files on the deploying machine), and the command
re-runs only when a shipped source changes.

On the host (once), write the installation config and the secret env file:

`/var/lib/notrecode/config.json` — who may connect, and on which address/port:

```json
{
  "server": {
    "host": "0.0.0.0",
    "port": 7340,
    "tokens": [{ "token": "secret:VPS", "participant": { "id": "alice", "kind": "human" } }]
  }
}
```

`/etc/notrecode/env` (read by the unit, optional) — only the secret value, never in the repo:

```sh
NOTRECODE_SECRET_VPS=<a long random string>
```

Then deploy from the repo:

```sh
cd deploy
export NOTRECODE_VPS_HOST=root@my-vps.example.com
export NOTRECODE_VPS_PORT=7340
pnpm exec alchemy deploy --config alchemy.vps.ts --stage prod --yes

curl -s -o /dev/null -w '%{http_code}\n' "http://my-vps.example.com:7340/"   # 404 means the server is bound
curl -X POST "http://my-vps.example.com:7340/invoke/threads.create" -H 'authorization: Bearer <the VPS secret>' -H 'content-type: application/json' -d '{"title":"Fix login","project":"p1"}'
```

The runtime's server profile answers `GET /health` with `{ "status": "ok" }` (no token); `scripts/vps-deploy.sh` still
treats any non-`000` curl status as healthy.

### AWS (deferred)

Not implemented, and nothing to run. The VPS profile already runs on EC2 unchanged: point `NOTRECODE_VPS_HOST` at the
instance. The Alchemy-native route would be `@alchemy.run/aws` (installed, unused): an EC2 instance or ECS service
running `src/vps.ts`, with storage either `node:sqlite` on an EBS volume (single writer) or Postgres behind the same
`SqlClient` (`@effect/sql-pg`). Lambda is a poor fit for a long-lived kernel with subscriptions.

## Design decisions carried from the retired spike

1. **One `SqlClient` contract, two drivers.** The threads plugin's setup yields `SqlClient`; the Durable Object provides
   `durableObject(storage)` (the full storage handle, so `migrate`'s transactions and `_migrations` work), the VPS the
   runtime's Node driver. Row decoding and SQL are shared.
2. **The Fetch surface is the transport's own.** `makeTransportApp` gives auth (bearer token), `POST /invoke/:id`,
   exposure, `CurrentInvocation` provenance, the kernel's `WireError` status mapping and `/health`. The Worker only adds
   installation routing (and the opt-in probe); the VPS uses the runtime's bound server.
3. **An allow-list, not everything.** `workerExposedOperations` is the Worker's exposure: an unlisted operation is 403
   even though the kernel loaded it.
4. **One kernel per Durable Object instance.** Generations, in-flight counts and pins are memory-only and vanish on
   eviction; a durable run that must resume stores its `PinRef { identity, plugins }` itself and fails with `PlanDrift`
   when the code differs. Hot reload on Cloudflare is a deploy, not `kernel.reload` (it still works inside one instance).
5. **Build once per instance, then serve.** The DO builds the app on its first request (inside the object's event
   context, so SQLite transactions are legal) and reuses it for every later request.
6. **`node:` never enters the Worker bundle.** `@notrecode/transport`'s barrel re-exports `serve`, which imports
   `node:http`; the transport app itself does not. Both bundles therefore mark `packages/*`, `plugins/*` and published
   `@notrecode/*` modules side-effect-free (`src/bundle.ts`), which lets rolldown drop `serve` and everything under it.
   The workerd test asserts the result.
7. **`makeTransportApp` is mounted on an `HttpRouter` catch-all, not on `HttpEffect.toWebHandlerLayer` directly.** In
   workerd, `toWebHandlerLayer(makeTransportApp(...), layer)` never resolves the request (reproduced with only the
   transport and a fake plugin); the same app served through `HttpRouter.toWebHandler` answers. The catch-all handler
   builds the app per request from the route's context (two service lookups; the kernel layer is built once).
8. **Diagnostics are opt-in.** The kernel probe (carried from the retired spike) is mounted only with `NOTRECODE_PROBE=1`, so a
   deployed Worker exposes `/health` and the operation allow-list, not kernel internals. `wrangler.jsonc` sets the flag
   for the workerd test only.
9. **Alchemy async-Worker form.** `ThreadsObject` is a plain class, so `src/worker.ts` stays a plain module that the same
   rolldown settings can bundle locally; the Effect-native `Cloudflare.DurableObject<Self>()` form would tie the runtime
   to `@alchemy.run/cloudflare`.

## Measurements (Apple M4, 24 GB, Node 24.11.1, wrangler 4.167.0, rolldown 1.3.3)

| Measure                                                     | Result                                                   | Command                                                             |
| ----------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------- |
| Worker bundle, minified (kernel + Effect + threads + probe) | 418,551 B, 132,176 B gzip, ~50–150 ms                    | `node deploy/src/build-worker.ts --minify`                          |
| Same bundle, unminified                                     | 1,779,780 B, 408,940 B gzip, ~50 ms                      | `node deploy/src/build-worker.ts`                                   |
| `deploy` tests                                              | 2 files, 2 tests passed, 2.4 s (workerd test ~1.0–1.5 s) | `pnpm exec vitest run deploy`                                       |
| Rebuild reuse                                               | `reused: true` when no input changed (0 ms)              | `ensureWorker` inside the workerd test                              |
| Proof profile, `wrangler deploy --dry-run`                  | `Total Upload: 580.79 KiB / gzip: 187.74 KiB`            | `pnpm exec wrangler deploy --config wrangler.proof.jsonc --dry-run` |

The dry-run row is wrangler's own upload size for `wrangler.proof.jsonc` (`no_bundle`, so it serves `dist/worker.js`): the
numbers are the bundle's, not a CPU's, and the run needs no account.

No deploy was run, so there is no deployed latency number. The spike's latency bench was not carried over, so no
benchmark measures the same shapes against these sources yet.

## Open

1. **No real deploy was run**: both stacks import and typecheck under Node, but `alchemy plan/deploy` needs credentials
   and `scripts/vps-deploy.sh` needs a host. Unverified, including that Alchemy forwards `build.input.treeshake` to its
   rolldown build as its source says (the local bundle is the only one asserted here). The Wrangler proof profile is the
   one path built for this: its deploy is a documented owner step (["The isolated proof
   profile"](#the-isolated-proof-profile-and-the-check-that-reads-it-back)) and `deploy/cloudflare-live` reads the result,
   but no account has deployed it yet — so D1 stays open with the check proved offline and the deploy unproven.
2. **Subscriptions are not served over the network.** The Worker serves unary operations only; a browser WebSocket
   upgrade is not part of the Fetch app here (`request.upgrade` needs a server). `threads.watch`/`messages.watch` work
   in-process only. Hibernatable WebSockets in the DO and SSE on the VPS are the two routes.
3. **A single token per deployment.** Every caller shares `NOTRECODE_TOKEN` and the same participant id
   (`NOTRECODE_PARTICIPANT`, kind `service`). Multi-tenant identity needs another `Authenticate` layer (per-installation
   tokens), and the DO instance is chosen by a client-supplied header.
4. **Detached `observe` taps can be cut.** Kernel observe contributions run in a `forkDetach` fiber; a tap still running
   when the Worker returns its Response may be cancelled unless forwarded to `ctx.waitUntil`. `test/wait-until.system.test.ts`
   now exercises the host side of that: a tap that only writes 150 ms after its call returned still lands in Durable
   Object storage, and records that the write happened after the response. What stays unproven is the counterfactual —
   local workerd (Miniflare) does not cut the tap when the handoff is removed, so the test cannot show that `waitUntil`
   is what saved it. The product seam (Kernel changes wanted 1) is still not built.
5. **`/health` is liveness only** on both profiles (the transport's route): it says the process answers HTTP, not that
   SQLite or the kernel are healthy.
6. **Two bundling paths share one rule, not one config.** `src/build-worker.ts` and `alchemy.cloudflare.ts` both import
   `src/bundle.ts` for the side-effect rule, but the rest of the rolldown settings are written twice; a change to the
   tested bundle settings must be mirrored in the stack (and vice versa). Deploying the prebuilt `dist/worker.js` with
   `bundle: false` would remove the drift at the cost of an explicit build step.
7. **`observe`/`waitUntil`, per-installation auth and a DO pin store are kernel/host changes**, not made here.
8. **The spike's latency bench was not ported.** Its source left with the deleted `poc/deploy-cloudflare`; this package
   reports bundle sizes only. A port would need the runtime server boot (temp home, config, token) instead of the spike's
   bare `nodeServerLayer`.

## Kernel changes wanted (not made)

1. **A background-work hook.** Expose a `BackgroundWork` reference (default `forkDetach`) a host can replace with
   `ctx.waitUntil`, so `observe` taps are not lost when a Worker response completes.
2. **A pluggable pin store.** Pins are memory-only; a durable run across DO eviction has to persist `PinRef` itself.
3. **A Fetch-app helper that survives workerd.** `HttpEffect.toWebHandlerLayer` cannot host `makeTransportApp`
   (`HttpRouter.toWebHandler` can); ideally the transport exposes a ready-made web handler.
