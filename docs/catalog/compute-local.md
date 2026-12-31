---
readme: plugins/compute-local/README.md
---

Lets the harness start temporary workers on this machine, so runs and tests can run here without a remote machine or a cloud account. Off by default.

## Use cases

1. **Try compute without a cloud**: provision and release workers on this machine.
2. **Test the fleet end to end**: a local machine runs the same worker a remote one does.
3. **Pin the Node a worker runs**: `compute-local.nodePath` starts each worker on the Node you name, to reproduce a version-specific failure.

## Key settings

1. `compute-local.homeRoot`: where each machine's folder goes.
2. `compute-local.nodePath`: the Node that runs the worker (default this one).
