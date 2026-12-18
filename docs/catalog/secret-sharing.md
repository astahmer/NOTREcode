---
readme: plugins/secret-sharing/README.md
---

Let a run on another of your machines read a key from this machine's secret store, one run at a time. A grant names one
`secret:ALIAS`, one machine (its installation key) and one kind of run; anyone may propose it, and only you approve it.
The worker asks for the run's secrets over the signed peer channel, gets them sealed to a key that exists only in that
run's memory, puts them in the program's environment and masks them in its output, as `op run` does. Every read leaves
an audit row without the value. Off by default: enable it with `notre plugins enable secret-sharing` on both machines.

## Use cases

1. **The Discord bridge on the build box needs the bot token**: propose `DISCORD_TOKEN` for that machine and scope `bridge`,
   approve it, and the bridge's run resolves it from the owner machine instead of a copied file.
2. **See who read what**: `notre secrets audit` lists each resolution with the machine, run kind, run and lease, granted or
   refused and why.
3. **Stop sharing**: `notre secrets grants revoke <id> --confirm` drops the grant and ends its leases; a process that holds
   one stops at its next lease check. Rotating the key (`notre secrets set --replace`) keeps every grant.
4. **The owner machine is asleep**: the worker waits ("waiting for owner machine") and retries; it never falls back to a
   cached value.

## Key settings

1. `secret-sharing.owners`: the participants a run must be rooted at (default `["local"]`, the owner on each machine).
2. `secret-sharing.leaseTtlMs`: how long one resolution stays live (default 24 hours).
3. `secret-sharing.leaseCheckMs`: how often a running process checks its lease (default 30 seconds).
4. `secret-sharing.waitMs` and `secret-sharing.retryMs`: how long and how often a worker waits for an unreachable owner.
5. `secret-sharing.ownerMachine`: `{ url, secrets, scope }`, read the listed aliases from the owner machine when no local
   store holds them (a chat bridge's bot token); scope defaults to `bridge`.
