# @notrecode/outside-sync

The pure parts of one sync engine for anything with a local and a remote state (first consumer: `workstream.sync`
against Linear). It schedules nothing and calls no remote by itself.

## What it holds

1. **Contracts** ([src/contracts.ts](src/contracts.ts)): entities with field values and a per-field owner — `local`
   pushes, `remote` applies, `create` is sent once with the create and then belongs to the remote, `ignored` is never
   compared. Ownership is declared per field, explicitly.
2. **A level-triggered three-way reconcile** ([src/reconcile.ts](src/reconcile.ts)): local state at a resolved
   commit, the last agreed state and the remote state decide each field; a conflict is checked per field at dispatch.
3. **The store** ([src/store.ts](src/store.ts)): the intent and proposal tables as a migration factory taking the
   consumer's prefix, so each consumer keeps the state in its own SQLite (links, outbox, proposals, cursor).
4. **A test fixture** ([src/testing.ts](src/testing.ts)): an in-memory remote.

## Rules

1. **The consumer runs it through kernel operations.** The run, every adapter call and every proposal decision are
   operations of the consumer (`workstream.sync.*`), so guards, approvals, observers, the CLI, MCP and the web see them.
   The adapter is a `seam: true` operation matched by backend kind, as backlog's trackers are.
2. **No scheduler or lease of its own.** Timers come from `triggers`; the writer claim reuses the lease pattern of
   `runs` and `integration-queue`.
3. **Writes are frozen and single.** The patch and its expected base are frozen at enqueue; one unsent intent per
   entity, superseded by newer scans; one open proposal per field, updated in place; accepting a proposal is two-phase.
4. **Creates are idempotent.** A create carries a client id the remote keeps (Linear's `IssueCreateInput.id`), so a
   retry reads back by that id instead of sending again; per-field normalizers compare values.
5. **A tracker without compare-and-set gets no automatic update.** Linear has none, so an update of an existing issue
   keeps a read-then-write race that its history only detects; the first slice creates, pulls and proposes, and never
   runs on a trigger.

Built rather than adopted: every engine studied (Linear's own, Replicache, ElectricSQL, the owner's starboard) syncs a
backend its user owns, which a tracker is not.
