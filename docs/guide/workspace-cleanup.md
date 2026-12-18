# Clean up thread workspaces

Every thread started with a workspace keeps a full checkout beside the project until something removes it. Landed and
abandoned ones are the first disk to reclaim. `notre workspaces remove <thread>` is the tool: it removes one thread's
workspace and stops on work that has not landed.

## What `notre workspaces remove` does

For the thread's recorded workspace, in this order:

1. **Refuses** unless `--force` is set when:
   1. the workspace holds revisions above its base that the base does not already hold (`WorkspaceHasChanges`, listing
      each `repo: changeId description`). Revisions the land queue rewrote onto the base count as landed.
   2. the checkout folder is gone (`WorkspaceMissingDirectory`).
2. **Forgets the checkout** in each member repository: `jj workspace forget <name>` for a jj repository (and
   `git worktree prune` when the folder was already gone), or `git worktree remove` plus deleting the workspace's branch
   for a plain git repository. Submodules go with their superproject.
3. **Deletes the folder** recursively.
4. **Drops the record** and its recipe slot, so the next workspace of the project can reuse the slot and its ports.

It prints the thread, workspace name and path it removed. It asks before acting; `--yes` confirms without asking (needed
under a pipe or `--json`). `--force` also discards unlanded work and forgets a record whose folder is gone.

It does **not**:

1. check whether a live session or another jj workspace still uses that checkout as its `@`. Check that yourself first
   (step 3 below).
2. delete bookmarks or abandon revisions. `jj workspace forget` leaves the repository's history alone, so a `keep/`
   bookmark still points at its revisions after the folder is gone.

## Recipe

1. List every recorded workspace, and see which are ready to go:

   ```sh
   notre workspaces list
   notre workspaces landing --stale-after-days 7
   ```

   `landing` gives each workspace one state: `clean` (nothing left to land) is the safe target; `stale` means the base
   moved past work nobody touched for the given days; `ready`, `blocked` and `needs-you` still hold work.

2. Preview one candidate:

   ```sh
   notre workspaces changes <thread>
   notre workspaces status <thread>
   ```

   Zero revisions to land means `remove` will not refuse. Anything listed is work that `--force` would drop.

3. Make sure nobody holds it. In the project checkout, `jj workspace list` shows each workspace's `@`; do not remove one
   a running thread or another session is working in.

4. Keep what you want to find again. Put a `keep/` bookmark on it before removing; the bookmark outlives the folder:

   ```sh
   jj bookmark list 'glob:keep/*'
   ```

5. Remove:

   ```sh
   notre workspaces remove <thread>
   ```

   For a stale workspace whose work you have checked and do not want, add `--force`. For a record whose folder is already
   gone, `--force` is the only way to forget it.

## Sweeping many at once

`notre leftovers list --kinds workspace` finds thread workspaces whose thread is archived past the grace period
(`--older-than-days`, default 7), whose thread is gone, or whose checkout is gone. `notre leftovers preview remove <ids…>`
shows what removing them would free, and `notre leftovers remove <ids…>` runs `workspaces.remove` on each one without
`--force`, so a workspace that still holds unlanded work is refused, never discarded. Only a record whose checkout is
already gone is forgotten with `force`.
