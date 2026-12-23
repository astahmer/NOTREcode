# @notrecode/compute

On-demand workers. A `ComputeProvider` contract as operations (`compute.adapter.create | start | destroy`, one `impl`
per provider plugin, matched on the provider name), a durable provisioning run per machine, an XState lifecycle, a
one-time enrollment token per machine, idle-TTL release, and the cost of spawned capacity in `usage.record` so budgets
count it. `fleet.run { labels }` can provision a matching worker when no connected one carries the labels (off by default).

Answers `MUST` VT17 / L8 / L9 in [plans/14-gap-audit.md](../../plans/14-gap-audit.md) (user ruling 2026-11-25,
[plans/09-decisions.md](../../plans/09-decisions.md)).

## Operations

| Id                          | Kind     | What                                                                                                                                                                                                                                                                           |
| --------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `compute.providers`         | query    | Providers the loaded adapters offer: `configured` (or the `hint` that fixes it), cost per hour, spec fields honoured.                                                                                                                                                          |
| `compute.provision`         | mutation | Create a machine, start its fleet worker with a one-time token, wait until it joined. Idempotent on `machineId`. Spends money: runs only when the user asked.                                                                                                                  |
| `compute.list`              | query    | Machines, newest first, filterable by `states` and `provider`. Released and failed ones stay for the record.                                                                                                                                                                   |
| `compute.get`               | query    | One machine: state, worker, provisioning run id, reason, accrued cost.                                                                                                                                                                                                         |
| `compute.fork`              | mutation | Copy a ready machine `count` times (prepared tools, caches, checkouts). Each copy is a new machine with its own worker and token, enrolled by its own durable run (`create` is the adapter's `fork`). Only providers with the `fork` capability (`compute.providers` → `can`). |
| `compute.release`           | mutation | Drain the worker (`fleet.drain`), destroy the machine, record its cost. A machine still provisioning has its run cancelled and is cleaned up. `confirm: true` is required (no default).                                                                                        |
| `compute.adapter.create`    | mutation | Adapter seam (internal): create the machine, answer an opaque handle. Idempotent on `machineId`.                                                                                                                                                                               |
| `compute.adapter.start`     | mutation | Adapter seam (internal): start the worker with `token: Redacted`, handed over through the environment or stdin, never argv or a log.                                                                                                                                           |
| `compute.adapter.destroy`   | mutation | Adapter seam (internal): stop the worker, remove the machine. Succeeds when it is already gone.                                                                                                                                                                                |
| `compute.adapter.fork`      | mutation | Optional adapter seam (internal): create a machine as a copy of a running one, stopping the worker it inherited. Registered only by adapters with a `fork`.                                                                                                                    |
| `compute.adapter.forkBatch` | mutation | Optional adapter seam (internal, capability `fork-batch`): make every copy of one `compute.fork` in a single engine call before their durable runs; each copy's `compute.adapter.fork` then finds its machine. Best effort: a failure only means each copy forks on its own.   |

The six user-facing operations are exposed on every channel through `exposeTools` (applied only while the mcp plugin's
`tools.exposed` is loaded) with render specs: agent tool, MCP tool, generated `notre compute …` commands (the hand-written
ones in `src/cli/compute.ts` print the same render specs), and web palette actions. `compute.release` is
marked `destructive`. The adapter seams are `Internal` exposures: the token never reaches a tool caller.

## How it works

1. **Lifecycle** (`src/machine.ts`): `requested → booting → enrolling → ready → draining → released`, `failed` from any
   live state, `drain` accepted before `ready` so a release cancels a provisioning. The XState snapshot is persisted per
   machine (`compute_machines.lifecycle`) beside a denormalized `state` the queries read; each step restores the actor,
   sends one event and persists it in one transaction. An event the state does not accept is a no-op, so replaying a
   step after a crash is harmless.
2. **Durable provisioning** (`compute.provision` kind in the runs journal, run id `compute-provision-<machineId>`):
   activity `create` (journaled, with a saga `compensate` that destroys the machine), then activity `enroll`
   (`fleet.enroll { workerId }` → `compute.adapter.start` → `fleet.awaitWorker`). A crash after `create` resumes on boot
   recovery without creating the machine again; `enroll` restarts the worker with a fresh token unless the worker is
   already connected. The kind sets `compensateOn: ['failed', 'cancelled']`: a failed or cancelled provisioning
   destroys what it created. `notre runs timeline compute-provision-<id>` shows the steps.
3. **Enrollment** — `fleet.enroll { workerId }` issues a token bound to the machine id and spent by its first join.
   The token is never stored (not in `compute_machines`, not in the journal: `enroll` journals only `{ workerId }`),
   travels as `Redacted`, and each adapter hands it over out of band: `NOTRECODE_ENROLLMENT_TOKEN` in the worker's
   environment (local), ssh's stdin read by the remote shell (ssh), `docker run -e NOTRECODE_ENROLLMENT_TOKEN` with the
   value only in the docker CLI's environment (microvm's gVisor and docker engines).
4. **Idle TTL** — a reaper (acting as the service participant `compute:idle`) checks every `idleCheckMs` (30 s) and
   releases a `ready` machine with no outstanding work idle for `idleTtlMs` (15 min, or the spec's). `fleet.run` and
   `tests.run` observers refresh `lastUsedAt` on the machines they ran on. On boot it also finishes releases a crash
   left `draining`.
5. **Cost** — `costMicrosPerHour` comes from the provider; `costMicros` accrues while the machine lives and is fixed at
   release, then recorded once with `usage.record { provider: 'compute', model: <provider>, measured: false }`, so
   `usage.report` and budgets see spawned capacity next to model spend.
6. **On demand** — compute replaces fleet's `fleet.acquire` impl. With `onDemand: { enabled: true, provider, spec }`, a
   `fleet.run { labels }` that finds no matching worker provisions one (spec labels ∪ requested labels) and runs there
   (placement reason `provisioned-worker`); the next run reuses it. Off (the default), the run fails with
   `PlacementFailed` naming the switch.

## Adapters

| Plugin                                             | Provider  | State                                                                                                                                                                                                                                                    |
| -------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@notrecode/compute-local`](../compute-local)     | `local`   | A `worker-main.ts` OS process per machine (`localComputePlugin`), or an in-process fiber (`inProcessComputePlugin`, tests).                                                                                                                              |
| [`@notrecode/compute-ssh`](../compute-ssh)         | `ssh`     | A directory and a worker on a configured host, through an absolute `ssh` path in BatchMode.                                                                                                                                                              |
| [`@notrecode/compute-hetzner`](../compute-hetzner) | `hetzner` | A Hetzner Cloud server per machine; cloud-init starts the worker with the token; release deletes it.                                                                                                                                                     |
| [`@notrecode/compute-microvm`](../compute-microvm) | `microvm` | MicroVMs on hosts you own (local or ssh): Firecracker, smolvm or microsandbox, else gVisor or (warned) docker; `Machine.isolation` says which; forks Firecracker (snapshot/restore), smolvm and microsandbox machines; builds Firecracker rootfs images. |

A new provider is a plugin returning `registerAdapter(adapter)` with a `ComputeAdapter` (`info`, `create`, `start`,
`destroy`); every step must be safe to repeat. `notConfigured(info)` makes a listed-but-refusing provider. An optional `fork` gives the adapter the `fork` capability (and `forkBatch` the `fork-batch` one); `create` and `fork` may answer `{ handle, isolation }` so the machine records what isolates it.
`@notrecode/compute/ssh` (`SshTarget`, `Ssh.run`) is the ssh layer compute-ssh and compute-microvm share; `@notrecode/compute/shell` (`Shell.run`, `Shell.quote`, `Shell.workerFlags`, `Shell.containerRun`, …) runs CLIs by absolute path, never through
a local shell.

## Configuration

Compute and each of its providers are built-ins of their own: `plugins.builtin.<id>` in `~/.notrecode/config.json`, with
the switch in `enabled` and the options in `config`. Nothing is imported for one that is off:

```json
{
  "plugins": {
    "builtin": {
      "fleet": { "enabled": true },
      "compute": {
        "enabled": true,
        "config": { "idleTtlMs": 900000, "onDemand": { "enabled": false, "provider": "local", "spec": { "labels": ["spot"] } } }
      },
      "compute-local": { "enabled": true, "config": { "costMicrosPerHour": 0 } },
      "compute-ssh": {
        "enabled": true,
        "config": { "sshPath": "/usr/bin/ssh", "hosts": [{ "name": "box", "target": "me@box", "region": "eu" }] }
      },
      "compute-microvm": {
        "enabled": true,
        "config": {
          "hosts": [{ "name": "here", "transport": "local", "binaries": { "docker": "/usr/local/bin/docker" }, "image": "node:24-trixie" }],
          "engines": ["docker"],
          "allowPlainDocker": true
        }
      }
    }
  }
}
```

Every provider is off until its own `enabled`, `compute-local` included. A provider requires `compute`, and `compute`
requires `fleet`, so enabling one provider enables both. CLI: `notre compute providers | provision |
list | show | release` against `notre serve` ([recorded session](../../plugins/compute/artifacts/compute-session.txt)).

## Design decisions

1. **Adapters are operation impls, not a service interface.** `compute.adapter.*` with `matchKey: provider` lets a
   plugin add, replace (`overrides`) or wrap one provider's steps like any other operation, and keeps the "one
   contract, every adapter a plugin" rule without a registry type.
2. **XState owns legality, Effect owns effects** (AGENTS.md architecture 8). The runs journal makes the side effects
   durable; the machine snapshot makes a replayed step a no-op.
3. **Failed provisioning compensates.** A failed run is not retried in place; provisioning again is the retry, so its
   saga runs on `failed` too (runs' default is `cancelled` only).
4. **Bound, one-time tokens** instead of reusable ones: a leaked token cannot enroll a second worker, and a token
   bound to `m1` cannot enroll `intruder`.
5. **On demand is off by default** (AGENTS.md writing plugins 1: it spends money); it is `compute.onDemand.enabled`, a
   separate switch from `compute.enabled`.
6. **Not configured, not absent**: an installed provider that cannot provision yet (an ssh with no host)
   is listed by `compute.providers` with a recovery hint instead of an unknown-provider error.

## Tests

1. `test/compute.test.ts` (in-process worker, real WebSocket coordinator, sqlite): local provision → enroll → `fleet.run`
   by label → release with the cost in `usage.report`; one-time bound token absent from the database; a crash mid-provision
   resumes from the journal without a second create; a worker that cannot start fails with a hint and the machine is
   destroyed (compensation); releasing a machine stranded by a crash cancels its run instead of resuming; idle-TTL
   release under `TestClock`; `fleet.run --labels` provisioning on demand (and refusing when off); unknown provider.
2. `test/adapters.system.test.ts` (real OS processes): compute-local's worker process gets the token from its
   environment and is gone after release; compute-ssh through a fake `ssh` script that runs the remote script here,
   the token on stdin and never on any command line.
3. `test/microvm.system.test.ts` (fake hosts behind a fake ssh): the `microvm` provider's Firecracker branch (token
   through MMDS, tap/NAT torn down), its gVisor fallback (released by the idle reaper) and smolvm with `compute.fork`
   (two copies made by one batch branch, each its own worker and token) and its warm pool (refilled after the fork
   returns, failures to health), Firecracker `compute.fork` by snapshot/restore; `test/microvm-real.system.test.ts` is
   the read-only real-host probe, `../compute-microvm/test/microvm-lifecycle.system.test.ts` a real Firecracker VM and fork (CP6).
4. `compute-microvm/test/docker-real.system.test.ts`: a real container worker (the microvm `docker` engine on a local
   host); runs only from `pnpm run verify:periodic --only compute/docker-real` (`verification/src/checks/compute.ts`,
   ledger CP1).
   `test/ssh.system.test.ts`: a real host over ssh; runs only from `--only compute/ssh-real` (ledger CP2, passed on
   a Raspberry Pi 2026-11-25).
5. `test/render.test.ts`: every render spec over a real session; `NOTRECODE_SCREENSHOTS=1` rewrites
   `plugins/compute/artifacts/compute-session.txt`.
6. Adapter packages: `compute-ssh/test/ssh.test.ts` (script quoting), `compute-microvm/test/container.system.test.ts`
   (docker removal answers, URL rewrite).

## Open

1. **No cloud VM has run for real.** ssh is proven on a real Raspberry Pi and docker on a real daemon (as compute-docker, before it became
   compute-microvm's docker engine), both in periodic
   checks (`compute/ssh-real`, `compute/docker-real`); `compute-hetzner` is proven against a local API stub, and its
   real check needs `NOTRECODE_VERIFY_SPEND=1` and a token. A hosted boat.dev client, a real Firecracker run (CP6) and other clouds (EC2, Fly) are
   not written ([plans/17](../../plans/17-verification-debt.md) CP3).
2. **Images and bootstrap** are the operator's, except Firecracker rootfs images (`compute.microvm.image.build`): the
   docker or OCI image or the ssh host must already have `notre` (or Node plus the fleet package); `installCommand` is a
   hook, not a managed bootstrap.
3. **Cost is a flat rate** per provider (or per ssh host), not a provider bill.
4. **No web UI yet**: the palette actions are generated; dedicated panels are listed in the wave report.
5. **`tests.run` itself is not durable** (L10): provisioning survives a coordinator restart, a sharded run does not.
