# @notrecode/compute-hetzner

Compute provider `hetzner` for [@notrecode/compute](../compute/README.md): a Hetzner Cloud server per machine, booted with
cloud-init that installs Node and starts the fleet worker with the machine's one-time enrollment token; release deletes
the server. Answers the cloud-VM part of `MUST` L8 ([plans/14-gap-audit.md](../../plans/14-gap-audit.md)).

## How it works

| Adapter step | What happens                                                                                                                                                                                                                            |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`     | Lists the project's servers labelled `notrecode-machine==<id>`: proves the token and the API answer before the durable run journals a machine. No server yet, nothing billed.                                                           |
| `start`      | Deletes any server of an earlier attempt (its token is spent), creates `<id>-<time>` (`serverType`, `spec.region` or `location`, `spec.image` or `image`) with the cloud-init user data, and polls `GET /servers/{id}` until `running`. |
| `destroy`    | Deletes every server labelled with the machine id. A 404 counts as deleted, and no server left is success: safe to repeat, and it cleans up a server whose create answer was lost.                                                      |

1. **The token.** The API token is `secret:HCLOUD_TOKEN` (or `token`), resolved server-side per call by the runtime's
   Secrets (`NOTRECODE_SECRET_HCLOUD_TOKEN`), sent only as the `Authorization` header. A missing or refused token is
   `ComputeNotConfigured` with the variable to export.
2. **The enrollment token** reaches the worker through the server's user data only: cloud-init writes it to a root-only
   `worker.env`, the systemd unit (`Type=exec`) reads it as its `EnvironmentFile`, and the file is deleted once the unit
   started. It is never on a command line or in cloud-init's log (no `set -x`). Hetzner keeps the user data in the
   server's metadata; the token there is one-time and bound to the machine id, so it cannot enroll anything after the
   worker joined (`fleet.enroll { workerId }`).
3. **Cost.** `costMicrosPerHour` (default 11000: cx23 lists at €0.0096/h excl. VAT in November 2026, rounded up) is the
   provider's rate in `compute.providers`; compute accrues it while the machine lives and records it with
   `usage.record` at release, so budgets count it.
4. **Errors** carry Hetzner's error code and a hint per code (`unauthorized`, `invalid_input`, `resource_limit_exceeded`,
   `resource_unavailable`, `uniqueness_error`, `rate_limit_exceeded`). A server that never reaches `running` within
   `bootTimeoutMs` fails the provisioning; its saga deletes the server.

## Configuration

`plugins.builtin.compute-hetzner` in `~/.notrecode/config.json`, off by default (schema of `config` in `src/options.ts`):

```json
{
  "plugins": {
    "builtin": {
      "compute": { "config": { "enrollTimeoutMs": 420000 } },
      "compute-hetzner": {
        "enabled": true,
        "config": {
          "token": "secret:HCLOUD_TOKEN",
          "serverType": "cx23",
          "location": "fsn1",
          "coordinatorUrl": "wss://fleet.example.com",
          "installCommand": "<install Node and notre>",
          "workerCommand": ["notre", "worker", "join", "{url}"]
        }
      }
    }
  }
}
```

The server must reach the coordinator: set `coordinatorUrl` when the enrollment URL is a loopback or LAN address
(`{url}` in it is the enrollment URL). Raise `compute.enrollTimeoutMs` (default 2 min): cloud-init's Node install
takes one to two minutes on top of the boot.

## Design decisions

1. **The server is created in `start`, not `create`.** The adapter contract hands the one-time token to `start`, and
   cloud-init is the only channel into a fresh server without an ssh key; creating it in `start` means no reachable
   server ever exists without its worker's token, and a resumed provisioning replaces the server instead of trying to
   re-key a running one.
2. **Servers are found by label, not by the handle.** `destroy` with a null or stale handle still finds what this
   machine created; the handle is only the machine id.
3. **One server type per provider.** Compute records the provider's rate per machine, so `spec.cpu`/`memoryMb` do not pick
   a type (`supports` lists `image`, `region`, `labels`, `idleTtlMs`); a second type is a second configured instance.
4. **Build, not port**: the four Hetzner calls are a small `HttpClient` client (`src/api.ts`) decoded with Effect Schema;
   the hcloud Go/TS SDKs would add a dependency for four endpoints.

## Tests

`pnpm exec vitest run plugins/compute-hetzner/test`

The live check creates a billable server and deletes it on exit. Set `NOTRECODE_VERIFY_SPEND=1`,
`NOTRECODE_SECRET_HCLOUD_TOKEN` and `NOTRECODE_VERIFY_PUBLIC_HOST`, then run
`pnpm run verify:periodic --only compute/hetzner-real`.

## Open

1. **Never run against the real API** (no Hetzner token in this setup; [plans/17](../../plans/17-verification-debt.md)
   CP3): Hetzner-side behaviour (cloud-init on `ubuntu-24.04`, `latest-v24.x` naming, label selector syntax) is proven
   only against the stub.
2. **The worker install is the operator's**: the default `installCommand` installs Node only; `notre` is not published,
   so `workerCommand` must point at something the install put there (the real check downloads a bundled worker).
3. **No private networks, firewalls or volumes**; the server gets a public IPv4 and IPv6.
