# fleet-lead

The multi-host half of a landing pipeline: the owner writes one config, and this tool answers the four questions a fleet
lead otherwise hardcodes in shell — which hosts exist and what each may run, what is waiting to land, where the next
agent sessions fit, and which argv beams a read-only host's branch home.

It is the versioned form of the lead thread's fleet scripts (`land-one.sh`, `land-queue.sh`, `import-branches.sh`,
`launch-pending.sh`, `relay-*.sh`): the logic is here and the machine names, paths, caps and ssh targets are in the
owner's config file. Nothing in this directory names a machine or a personal path, and no secret is read.

`sweep-remote.ts` is the host-side cleanup pass (orphaned worktrees and scratch `notre serve`), run with `node` on
each host. A `notre serve` is reaped only when its `NOTRECODE_HOME` sits under a scratch root
(`SWEEP_SCRATCH`) and never on a `SWEEP_KEEP` port; `SWEEP_DRY=1 SWEEP_MIN=0` prints the decision for the live process
table. 2026-12-07: without that allowlist the pass killed the live notre-live server on :7351 an hour after its restart.

`sweep-hosts.ts --host <ssh target>...` runs that pass on each host from the host's own `fleet/wt/_lander-main` checkout
(so nothing is copied to `~/fleet/bin`); a launchd agent in nixfiles runs it on the lead. It prints `<host> ok` or
`<host> FAILED …` and exits 1 when a host failed.

It does **not** land and does **not** start agents. Landing is `node --run land -- <workspace> <tests…>`, which already
proves each step; starting a session is your own agent command, because a Vibe/Claude/Codex launch line carries flags,
accounts and trust state this tool cannot guess.

```sh
node --run fleet -- hosts                     # hosts, caps, gates and where the config came from
node --run fleet -- hosts --json              # the decoded config
node --run fleet -- queue list                # validate the queue file, one line per workspace
node --run fleet -- queue add flash-2 plugins/cli-chat/test/chat.test.ts
node --run fleet -- place --need 6 --active alpha=2 --role linux
node --run fleet -- relay gamma flash-2       # print the git argv that beams that branch home
node --run fleet -- place --free-disk alpha=8589934592 # caller-supplied free bytes
node --run fleet -- place --need 2 --quota-file "$XDG_CONFIG_HOME/notrecode-fleet/quota.json" --route vibe # which account, too
node --run fleet -- bookmark-glob 'agent-*'  # print one safely encoded glob argument
node --run fleet -- sweep worker dead 1200000 0 # print keep or eligible; never kill
```

Exit codes name the failure class: 2 usage, 3 config, 4 queue, 1 anything unexpected. Run the file directly
(`node tooling/fleet-lead/main.ts …`) when a caller needs those codes: `node --run` reports every non-zero status as 1.

## Config

Resolution order: `--config <file>`, then `NOTRECODE_FLEET_CONFIG`, then the platform config directory's `notrecode-fleet/fleet.json` (`$XDG_CONFIG_HOME`, `%APPDATA%` or `~/.config`). It never
lives in this repository: [fleet.example.json](fleet.example.json) is a placeholder you copy and fill in.

| Field                                 | Meaning                                                                                         |
| ------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `hosts[].name`                        | Lowercase token; also the directory and session name. Names must be unique.                     |
| `hosts[].transport`                   | `local` or `ssh`. `ssh` needs `target`.                                                         |
| `hosts[].target`                      | The ssh alias or `user@host`. Only this tool's relay argv uses it.                              |
| `hosts[].repo`, `.worktrees`, `.logs` | Paths on that machine. Never defaulted.                                                         |
| `hosts[].sessions`                    | How many agent sessions that host may run at once. `0` is refused, not treated as "paused".     |
| `hosts[].roles`                       | Free labels (`heavy`, `linux`, `mac-only`, `read-only-remote`); `place --role` filters on them. |
| `queue`                               | The queue file: one `<workspace> [test paths…]` per line.                                       |
| `gates`                               | The commands a land must pass, cheapest first. An empty list is refused.                        |
| `branchPrefixes`                      | Prefixes an executor branch carries (`agent-`, `fix-`). Informational for now.                  |
| `relaySkip`                           | Branch prefixes a read-only host keeps local, so `relay` never beams them.                      |
| `maxTurns`                            | The turn cap to pass to your agent command.                                                     |

Unknown fields are refused, so a typo (`session` for `sessions`) fails at load instead of silently limiting nothing.

## Pipeline

```
orders ──▶ session per order (your agent command, placed with `fleet place`)
             │
             ▼
        branch on origin ──▶ `fleet queue add` / `queue list`
             │                    │
             │                    ▼
             │            `node --run land -- <workspace> <tests…>` per line
             │                    │
             ▼                    ▼
   `fleet relay <host> <branch>`   main@origin
```

1. **Plan → orders.** A read-only planner writes mechanical orders; each order gets one executor session in its own
   workspace. `place` says which host has room, given the live counts you pass in.
2. **Discovery → queue.** Any branch with new commits above `main@origin` becomes one queue line. A workspace appears at
   most once: a duplicate line is a double land of the same commits, which `queue list` refuses.
3. **Land.** One line at a time through `node --run land`, which rebases, gates and pushes, and proves the push.
4. **Repair.** A failed verdict becomes a fix brief; the fixed branch re-enters the queue when its tip moves.
5. **Relay.** A host whose deploy key is read-only never pushes; `relay` prints the fetch-into-a-staging-ref and
   force-push argv the coordinating machine runs instead.

Disk readings are caller-supplied, not probed: if any readings are supplied, hosts without a reading or with less than 8 GiB free are excluded. If no readings are supplied, placement retains its legacy behavior and does not check disk. Sweep uses caller-supplied millisecond timestamps and liveness, and only returns a decision. The batch-bisection helper is not an operational lander.

### Quota-gated preview

`place --quota-file <file> --route <id>` answers one question more than capacity: which recorded account on that host can
start the order. Both flags go together, and neither changes the plain answer when they are absent.

```json
{
  "readings": [
    {
      "host": "alpha",
      "account": "claude:work",
      "route": "vibe",
      "checkedAt": 1764600000000,
      "remainingPercent": 0,
      "exhausted": true,
      "resetAt": 1764605400000
    }
  ]
}
```

You write that file from authorized `accounts.list` output — it is a projection, not this tool's source of truth. Every
field is required and unknown fields are refused; `resetAt` is `null` when the provider names no reset. A reading is
**positive evidence** only when it is fresh (at most five minutes old), not exhausted, has allowance left and — when it
names a reset — that reset has not elapsed. Stale, missing and contradictory rows never become capacity.

The answer keeps the disk, role and cap ordering, adds one rule — each account backs one session, so it is claimed once —
and names the account next to the host: `session 1 → beta · vibe:main`. When every host that would otherwise fit is
spent, it prints the earliest account-ready timestamp instead of "no capacity"; when a host nobody read would fit, it says
`quota unknown` rather than guessing. Bounds are finite: 32 rows per host, 128 rows in total.

It is a preview. Nothing is spawned, no row is marked dispatched and no queue file is touched: a positive reading is
evidence about a few minutes ago, so the launch itself needs a new reading and the same account binding.

The cadence is yours: a LaunchAgent, a cron entry or a loop. This tool only answers questions, so a wrong schedule
cannot corrupt a queue.

## Secrets

No secret is read or printed. If your agent launch line needs an API key, it comes from the environment you set on that
host; name it in your own wrapper, never in `fleet.json` and never in a command this tool prints. A config committed by
mistake leaks paths, which is why the default path is outside the repository.

## What this does not cover

1. Reading live session counts. `place` takes them as input (`--active host=n`) so the caller owns how a count is read —
   a tmux listing, `ps`, or a remote command.
2. Importing branches from origin. `queue add` is explicit; a discovery loop is your scheduler's job, and doing it here
   would make this tool push.
3. Per-host gate differences. The gate list is one list; a host that cannot run one names it in its own wrapper script.
4. Killing or restarting sessions, and their trust/approval state. Those belong to the agent CLI.
5. Landing and locking from the CLI. [landing.ts](landing.ts) (batch bisection), [land-runner.ts](land-runner.ts) (stage,
   gate, then fetch, restage and **re-gate** after a rejected push), [lock.ts](lock.ts) (one lander per host, with stale
   holder reclaim) and [recovery.ts](recovery.ts) (preservation commands and a KeepAlive plist) are library functions with
   tests, not `fleet` subcommands: each one mutates a repository or a service, and the wiring belongs to the scheduler that
   owns that authority.

## Tests

`pnpm exec vitest run tooling/fleet-lead` runs these, and `tooling/fleet-lead` is in the root `tsconfig.json` so the gates
typecheck it.

| Behavior        | Where                                                        | What the test proves                                                                                                                                                                                                                                                                                                                                |
| --------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Config rules    | [test/config.test.ts](test/config.test.ts)                   | Unique names, safe tokens, caps, ssh target, refused unknown fields.                                                                                                                                                                                                                                                                                |
| Queue file      | [test/queue.test.ts](test/queue.test.ts)                     | Comments, duplicate workspace, re-queue ordering.                                                                                                                                                                                                                                                                                                   |
| Placement       | [test/placement.test.ts](test/placement.test.ts)             | Caps, roles, ties, unplaced work, unknown counts, and a host under 8 GiB — or with no disk reading at all — counting as full.                                                                                                                                                                                                                       |
| Quota placement | [test/quota-placement.test.ts](test/quota-placement.test.ts) | A spent host loses to a host with fresh evidence, spent-only names the earliest reset, stale or missing rows are never capacity, one account backs one session, and role/disk/cap still apply. A duplicate alias, an unknown host, another route, an oversized or out-of-range projection and a malformed `--active` value are refused with a hint. |
| Relay argv      | [test/relay.test.ts](test/relay.test.ts)                     | Staging ref, skipped prefixes, local host.                                                                                                                                                                                                                                                                                                          |
| Batch bisection | [test/landing.test.ts](test/landing.test.ts)                 | The culprit among six fails alone; every other member still lands; an empty batch attempts nothing.                                                                                                                                                                                                                                                 |
| Landing runner  | [test/land-runner.test.ts](test/land-runner.test.ts)         | Real `/bin/sh` children: argv stays literal, a gate failure bisects, a rejected push restages and re-gates, and a failing command is not reported as a bad branch.                                                                                                                                                                                  |
| Host lock       | [test/lock.test.ts](test/lock.test.ts)                       | A live holder blocks, a stale holder is reclaimed through a real `ps` probe on a pid that has exited, and a successor's lock survives the previous owner's release.                                                                                                                                                                                 |
| Sweep grace     | [test/sweep.test.ts](test/sweep.test.ts)                     | Only a known dead session past ten minutes of silence is eligible; unknown ownership, liveness or timestamps keep everything.                                                                                                                                                                                                                       |
| Glob quoting    | [test/import.test.ts](test/import.test.ts)                   | `d?-*` and quotes reach jj as one escaped string literal, never as a shell pattern.                                                                                                                                                                                                                                                                 |
| Recovery plans  | [test/recovery.test.ts](test/recovery.test.ts)               | Preservation commands plus the steps that block a resume; escaped KeepAlive plist.                                                                                                                                                                                                                                                                  |

The `fleet` CLI is not spawned by a test: it only wires these functions to `Stdio`.
