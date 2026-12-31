---
readme: plugins/compute-microvm/README.md
---

Compute providers `microvm` (microVMs or isolated containers on machines you own) and `microvm-cloud` (Microsandbox managed cloud). Off by default.

## Use cases

1. **Self-hosted sandboxes**: each machine is a microVM on this machine or a machine reached over ssh.
2. **Managed microVMs**: `microvm-cloud` rents them instead.
3. **Choose how strongly a run is fenced**: `compute-microvm.isolation` sets how far a machine is kept from the machine that runs it, and `engines` which microVM engines are tried, in order.

## Key settings

1. `compute-microvm.hosts`: the machines microVMs start on (this machine, or one reached over ssh).
2. `compute-microvm.engines`: which microVM engines to try, in order.
3. `compute-microvm.isolation`: how strongly a machine is isolated from the machine that runs it.
4. `compute-microvm.cloud`: the Microsandbox managed cloud, for `microvm-cloud`.
