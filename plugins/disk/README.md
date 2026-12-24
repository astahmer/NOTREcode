# @notrecode/disk

What this installation's threads and shared caches cost on disk, what reclaiming them would really free, and a preview a
person confirms first. The only honest unit is the
bytes that die when a set of holders goes, so the walk counts each inode once, keeps its holders, and the receipt answers
for the whole selection (Docker's unique/shared, Nix's roots, DaisyDisk's tray).

## Operations

| Operation         | Kind     | What it does                                                                                                                                                                                                                                          |
| ----------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `disk.usage`      | query    | The volume and its floor, each thread's workspace (size, unique, shared, role breakdown, running/idle/quiet/unknown, what was checked, what is using it), the shared caches, the unattributed folder, the last reclaims, and how old the numbers are. |
| `disk.scan`       | mutation | Starts a walk in the background and answers at once; `disk.usage` keeps serving the previous snapshot meanwhile.                                                                                                                                      |
| `disk.preview`    | query    | The receipt for a selection: the items, the bytes that die with one item and with the whole set, the bytes that stay shared, the rebuild cost, what is skipped and why, and the free bytes the person will be held to. Changes nothing.               |
| `disk.reclaim`    | mutation | Prunes the shared package store a fresh preview listed, through pnpm's own prune. Human-only (the kernel's approval path), `confirm: true` and the preview's `expectedFreeBytes`; a mismatch returns a fresh preview.                                 |
| `disk.sizes`      | query    | Internal seam: the bytes of named real paths from the last walk (`null` when not measured, never 0), with the walk's age and whether clones make them an estimate.                                                                                    |
| `disk.liveness`   | query    | Internal seam: `in-use` / `idle` / `unknown` for one folder, with the process or write that holds it. Fail closed, one judgement for every panel.                                                                                                     |
| `disk.headroom`   | query    | Whether a heavy install or build fits above the floor, and the one reclaim that would make room. The pre-flight.                                                                                                                                      |
| `disk.roots`      | query    | Internal seam: each plugin that owns a root contributes it; the configured extra roots and the caches notrecode knows are added here.                                                                                                                 |
| `disk.rootAssign` | mutation | Adds one folder to what is measured, with its label and kind, through `config.set` (`disk.roots`).                                                                                                                                                    |

Every operation is exposed on every channel through the exposure entries: `notre disk`, `notre disk preview --id <thread>`,
`notre disk reclaim --id <thread> --expected-free-bytes <n> --yes`, the MCP tools, the palette, and the Storage panel.

## What it measures

- **Declared roots only** (lead decision, 2026-12-07): each thread workspace from `workspaces.list`, the pnpm store path,
  the Node compile cache, and folders a person assigns. No whole-home walk, no Full Disk Access.
- **One walk, holder sets.** A file with more than one link is recorded with the roots that reach it and how many links
  the walk found there. A root's `uniqueBytes` are the bytes whose only holder it is; `sharedBytes` are bytes another root
  also holds; `externalBytes` are bytes partly held outside every measured root (counted once, never offered as free).
- **On-disk bytes** from the platform's block count, so a sparse file is measured as the space it takes.
- **Clones are asked, not guessed**: on a volume that can share blocks (APFS clones, btrfs and xfs reflinks) the walk
  asks the filesystem which bytes each root alone holds (`src/clone-probe.ts`: APFS `ATTR_CMNEXT_PRIVATESIZE` through
  `getattrlistbulk`, Linux `FIEMAP` extents without `FIEMAP_EXTENT_SHARED`) and moves the rest from unique to shared. A
  copy's unique bytes are then a lower bound of what removing it frees, and the walk is `exact`; it stays `estimated` only
  when the probe could not answer for every root (no `python3`, a filesystem that refuses the call). Measured on this Mac,
  2026-12-19: thread-5d5e3fd1 walks 2.50 GB, holds 0.46 GB alone (its 2.05 GB node_modules: 0.008 GB alone).
- **Freed is measured**: every store prune and every Leftovers removal reads the volume's free space before and after and
  records both the walk's promise and the measured delta in the ledger (`store-prune`, `workspace-remove`); the removal
  answers `freedBytes`, which the Leftovers and Storage panels show after the run.
- **Off the request path**: the walk runs in a process of its own (`walk-main.ts`; `notre __disk-walk` in a bundle), which
  reads each folder in synchronous calls instead of one Effect per file: 3.0 s instead of 14.1 s for 131,643 files on a
  busy machine ([numbers](../../verification/bench/disk-walk/README.md)), and the server's thread stays free. It ends with the scan, or with the server. A host application whose own bundle has no such entry walks inside its
  process through Effect's `FileSystem`; both readers give the same answer (`test/walk.test.ts`). Every read answers from the SQLite
  snapshot with its age, schedules a refresh when it is stale, and never blocks. The warning check never walks.

## Safety

1. A workspace is blocked when a supervised process's cwd is inside it, when it was written within `disk.liveWriteMs`
   (default 10 min), or when nobody could tell. Blocked items are listed with the action that would unblock them.
2. The store prune goes through pnpm's own `store prune`. Removing a **workspace** is not offered here: the Leftovers
   panel owns land/abandon/remove for every path (one eligibility rule, one place that can rescue work), calls
   `workspaces.remove` as the last mile, and reads this plugin's `disk.sizes` and `disk.liveness`; the Storage row
   carries a read-only "Review in Leftovers" link whose panel param is the workspace's real root path.
3. Only a person passes the reclaim gate; an agent is offered the preview and the headroom check.
4. `freedBytes` is the measured free-space delta at settle, and each reclaim is recorded in `disk.ledger` with what it
   promised, so the panel can show how far its estimates have been off.

## Settings

`plugins.builtin.disk.config`: `roots` (extra folders), `floorBytes` (15 GiB), `percentFloor` (5 %), `warn`, `scan`,
`staleAfterMs` (10 min), `liveWriteMs` (10 min), `maxFiles` (2 000 000), `includeCaches`.

## Proof

- `plugins/disk/test/walk.test.ts` — hard links counted once, order independence, role breakdown, set-level reclaimable,
  a missing root; each with both folder readers.
- `plugins/disk/test/walk-child.test.ts` — the walk in its own process answers what the walk in this one does, and a
  process that ends early is an error, never a smaller disk.
- `plugins/disk/test/disk.test.ts` — attribution and roles through a real kernel, the two seams (bytes by path with
  `null` for an unmeasured folder, liveness naming the process that holds one), the store-prune refusal changing
  nothing, the warning crossing, the headroom pre-flight.
- `verification/bench/disk-walk` — the full walk measured on this Mac's 152 real thread workspaces (numbers in its README).
- The Storage panel's scenes and captures: `plugins/disk/ui/scenes.ts` (see the plugin's `features.json`).
