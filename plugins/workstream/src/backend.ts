import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { type Kernel } from '@notrecode/kernel/kernel-service'
import type { Written, WriteRequest } from '@notrecode/outside-sync/contracts'
import { Effect } from 'effect'
import {
  type BackendPull,
  type Projection,
  type RecapItem,
  WorkBackend,
  WorkstreamFailure,
  workstreamBackendPull,
  workstreamBackendWrite,
  workstreamBackends,
} from './contracts.ts'
import type { WorkFile, WorkId } from './markdown.ts'
import { WorkstreamProjection } from './projection.ts'

/**
 * The tracker seam (plans/work/workstream-backends.md B1, WH28): the work files stay the one source of truth and a tracker
 * is a projection of them with per-field ownership. `defineWorkBackend` registers one; the core never names GitHub Issues
 * or Linear, so several backends project the same node and a third one costs a plugin.
 */

/** What a projection compares of one file: an edited title, an item's words or a box is a change the tracker must see. */
const signatureOf = (file: WorkFile) => JSON.stringify([file.title, file.items.map(item => [item.id, item.text, item.checked])])

/** The node that holds an item: its plan when the recap names one, else the work file whose checklist carries the id. */
const nodeOf = (item: RecapItem, files: ReadonlyArray<WorkFile>, fallback: ReadonlyArray<WorkFile>): WorkId | undefined => {
  if (item.plan !== null) return item.plan
  const holder = (candidates: ReadonlyArray<WorkFile>) => candidates.find(file => file.items.some(each => each.id === item.id))?.id
  return holder(files) ?? holder(fallback)
}

/**
 * One Projection per work node the window `from..to` changed (WH28): a plan, phase or workstream file whose title or
 * checklist moved between the two tips, or that holds an item a landed trailer advanced. The tracker object is the node,
 * its task list the node's items, and the status folds their states, so a half-done plan reads `partial` rather than
 * `open`. A node deleted at `to` is left out: its tombstone comes with the projection diff (B3), which keeps the hashes.
 */
export const projectionsOf = (input: {
  readonly from: ReadonlyArray<WorkFile>
  readonly to: ReadonlyArray<WorkFile>
  readonly changed: ReadonlyArray<RecapItem>
}): ReadonlyArray<Projection> => {
  const before = new Map(input.from.map(file => [file.path, file]))
  const stateOf = new Map(input.changed.map(item => [item.id, item.state]))
  const nodes = new Set<WorkId>()
  for (const file of input.to) {
    const previous = before.get(file.path)
    if (previous === undefined || signatureOf(previous) !== signatureOf(file)) nodes.add(file.id)
  }
  for (const item of input.changed) {
    const node = nodeOf(item, input.to, input.from)
    if (node !== undefined) nodes.add(node)
  }
  const files = input.to.filter(file => nodes.has(file.id)).toSorted((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  return files.map(file => WorkstreamProjection.projectionOf(file, stateOf))
}

/**
 * Registers a tracker backend: put the result in its plugin's setup. `workstream.backends` lists the descriptor; the
 * engine's pass reads through `pull` and writes through `write`, so the backend only speaks its tracker's protocol and
 * every remote call is an operation a guard, an approval or an observer sees.
 */
export const defineWorkBackend = (definition: {
  readonly backend: WorkBackend
  readonly pull: (input: { readonly cursor: string | null }) => Effect.Effect<BackendPull, WorkstreamFailure, Kernel>
  readonly write: (input: { readonly request: WriteRequest }) => Effect.Effect<Written, WorkstreamFailure, Kernel>
}): ReadonlyArray<Contribution> => [
  contribute(workstreamBackends).finalize({
    name: definition.backend.id,
    map: backends => Effect.succeed([...backends.filter(each => each.id !== definition.backend.id), definition.backend]),
  }),
  contribute(workstreamBackendPull).impl({
    name: definition.backend.id,
    match: { keys: [definition.backend.id] },
    run: input => definition.pull({ cursor: input.cursor }),
  }),
  contribute(workstreamBackendWrite).impl({
    name: definition.backend.id,
    match: { keys: [definition.backend.id] },
    run: input => definition.write({ request: input.request }),
  }),
]
