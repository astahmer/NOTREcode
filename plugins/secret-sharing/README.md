# secret-sharing

Share a `secret:ALIAS` with another of the owner's machines for one kind of run. Design and decisions:
`plans/work/secret-sharing-plan.md`. Off by default; enable it on the owner machine and on the worker.

## How it works

1. A grant is secret × machine × scope. The machine is the other installation's key (`did:key:…`, `notre federation id`
   on that machine), or `fleet:<worker>` for a fleet worker, which its join credential vouches for; the scope is the run
   kind (`bridge`, `fleet`, `agent`, a plugin id).
2. Anyone may propose a grant (`secrets.grants.propose`); it waits as `proposed`. Only a person who owns the
   installation approves it (`secrets.grants.approve`): an agent is refused with the command the person runs.
3. The worker runs `notre secrets run --owner <url> --scope bridge --secrets '[{"secret":"DISCORD_TOKEN"}]' --command
   '["node","bridge.js"]'`. It makes an X25519 key for this run only, asks `secrets.share.resolve` over `peers.ask` (a
   request signed by its installation key), and gets one lease and one envelope per secret, sealed to that key with
   drop's sealing (X25519, HKDF-SHA-256, AES-256-GCM). Federation's answer redaction never sees a value.
4. The owner checks, per secret: an active grant for that secret, the machine that signed the request, and the scope;
   and that the run is rooted at one of `secret-sharing.owners`. A refusal names the command that proposes the grant.
5. The values live in the worker's memory and the program's environment only; stdout and stderr pass through a masker
   that replaces every known value with `[redacted:ALIAS]`, also when a value is split across chunks.
6. While the program runs, the worker checks its lease every `leaseCheckMs`; a revoked grant ends its leases and the
   program is stopped. An unreachable owner does not end a lease.
7. An unreachable owner is waited for (`waiting for owner machine`, every `retryMs`, up to `waitMs`); nothing is cached.
8. A long-lived service reads its own `secret:ALIAS` references the same way: `secret-sharing.ownerMachine { url,
   secrets: ["DISCORD_BOT_TOKEN"] }` adds a read-only `owner-machine` store, last in the lookup order, that holds only
   the listed aliases. Each read makes its own key and asks under scope `bridge` (`ownerMachine.scope`); a missing grant
   or an unreachable owner fails that read with the owner's hint, and no value is kept.

## Operations

| Operation                | Kind     | Who                                                                |
| ------------------------ | -------- | ------------------------------------------------------------------ |
| `secrets.grants.list`    | query    | owner machine                                                      |
| `secrets.grants.propose` | mutation | anyone; waits for a person                                         |
| `secrets.grants.approve` | mutation | a person who owns the installation                                 |
| `secrets.grants.revoke`  | mutation | a person; without `confirm: true` it previews                      |
| `secrets.audit`          | query    | owner machine: one row per secret asked for, never the value       |
| `secrets.machines`       | query    | owner machine: fleet workers and federation peers to pick from     |
| `secrets.share.resolve`  | mutation | internal, peer-facing (federation allowlist)                       |
| `secrets.share.lease`    | query    | internal, peer-facing                                              |
| `secrets.run`            | mutation | worker: run one program with the shared secrets in its env, masked |

## Security

1. Values are never stored, logged, put in a span or an operation output; `test/sharing.test.ts` asserts a sentinel is
   absent from the run's answer, the audit, and every cell of the three tables.
   `test/owner-backend.test.ts` does the same for an owner-machine read, and a revoked grant fails the next read.
2. No transitive grants: the machine is the installation that signed the request, and federation refuses a forged hop.
3. Owner-rooted is the worker's own statement about who started the run: the grant already trusts that machine.

## Not yet

Persistent grants for long-lived services (age at rest, slice 2) are a row in `plans/31-deferred.md`.

## Design: the Secrets page

One row per secret name with its store (GitHub's and Vercel's secrets lists), a "Shared with" column of chips, one per
machine and run kind (GitHub's access column, Vercel's target chips), an inline add/edit card instead of a modal, and ×
on a chip that previews the running processes it stops before confirming. A machine is its installation key, no second
credential (Infisical's machine identity). What none of them do: a grant is per run kind and only a person approves it
(an agent may propose), revoking ends live leases and stops the process holding one, and an offline owner machine is
waited for, never answered from a cache. Output is masked as `[redacted:ALIAS]`, also across chunk boundaries (`op run`).
