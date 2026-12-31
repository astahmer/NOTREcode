# @notrecode/compute-local

Compute provider `local` for [@notrecode/compute](../compute/README.md): each machine is a folder under `homeRoot`
(default `$TMPDIR/notrecode-compute/<id>`) and a fleet worker on this machine.

1. `localComputePlugin(options)` — a `worker-main.ts` OS process per machine (`nodePath`, default this Node), detached
   in its own process group, the one-time token in `NOTRECODE_ENROLLMENT_TOKEN`, stderr to `<machine>/worker.log`.
   Destroy kills the group and removes the folder. Options: `nodePath`, `workerMain`, `homeRoot`,
   `costMicrosPerHour` (0), `tools` (`node`). A relative `nodePath` makes the provider not configured, with a hint.

Config: `plugins.builtin.compute-local`, off by default: `enabled`, and in `config` `homeRoot`, `nodePath` and
`costMicrosPerHour` (schema in `src/options.ts`). Honours `cpu` (slots), `labels`, `idleTtlMs`.
Tested by `plugins/compute/test/compute.test.ts` (in-process) and `plugins/compute-local/test/adapter.system.test.ts`
(real process: joins with the token from its environment, gone after release).
