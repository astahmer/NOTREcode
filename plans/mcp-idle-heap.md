# MCP idle heap investigation

OPEN · yzcr8pgs · 2026-12-31

Which objects stay reachable solely because the bundled `notre serve` process mounts MCP before any client connects? The 10–12 MB in [the follow-up index](31-deferred.md) is a historical lead. The current delta and its owners are unknown.

## Resume here when measurement work starts

1. Record the revision, bundle identity, Node and V8 versions, flags, host and hardware. Use identical empty scratch homes, ephemeral ports, synthetic operations and no credentials. Keep plugin registrations fixed. Compare the normal HTTP mount with a control that skips only the mount in `plugins/mcp/src/http-mount.ts`. Document the exact intervention. Disabling the entire plugin would also change the operation catalog.
2. Alternate launch order across five fresh process pairs. Wait for server readiness and startup work to drain without sending an MCP request. Force the same full collections in each process. Record V8 `old_space` used bytes before snapshotting, then report each paired difference (mounted minus control), median and range. Record total heap separately. If the sign varies, investigate startup variation before attributing a cost.
3. In separate matched runs capture post-collection heap snapshots at that same boundary. Keep raw captures private under `.tmp/mcp-idle-heap/<date>/`. Compare dominators by constructor and allocation site. For each large difference record object count, shallow bytes, retained bytes, the strong path to a GC root and the owning source location. Count nested dominators only once. Snapshot retained sizes span generations, so their sum need not equal the old-space delta.
4. Follow mount closures into `plugins/mcp/src/server.ts` and schema construction in `plugins/mcp/src/catalog.ts`. Check whether synchronization ran, whether output schemas actually exist and whether another root keeps the same data alive in the control. Trace unexplained differences beyond these candidates. A surviving shared registry alone cannot establish MCP ownership.
5. Repeat in fresh mounted processes after initialization, after the first `tools/list`, and after disconnect and session cleanup. Compare each with untouched mounted idle. Separate startup retention from first-use caches and objects surviving session teardown.

## Evidence needed before proposing a change

Report the paired data and root paths together. For a reproducible owner, isolate one cause per scratch variant and repeat the comparison. Record first-list latency and compare tool names, schemas, calls and list-change notifications across a generation change. If the difference disappears or falls within run variation, report that uncertainty and leave the implementation unchanged. Lazy synchronization and schema omission remain candidates pending evidence.
