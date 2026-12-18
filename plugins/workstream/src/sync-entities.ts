import type { Fields, LocalEntity, Ownership } from '@notrecode/outside-sync/contracts'
import { Schema } from 'effect'
import type { RecapItem } from './contracts.ts'
import type { WorkFile, WorkId } from './markdown.ts'
import { WorkstreamProjection } from './projection.ts'

/**
 * The workstream consumer's half of the sync engine (plans/work/workstream-backends.md B4, WH28): which work node is
 * which tracker object, the three fields the repository owns, and the normalizers the comparison uses. A phase is a
 * milestone and a plan is an issue (owner decision 2); the kind is sent once with the create and is the tracker's from
 * then on, so a node that changes kind becomes a new object rather than rewriting the old one.
 *
 * An assignee, a priority and comments belong to the tracker: they are `ignored`, never compared, applied or pushed.
 */

/** The three fields the repository owns, plus the object kind the create sends once. */
export const workstreamOwnership: Ownership = {
  kind: 'create',
  title: 'local',
  checklist: 'local',
  status: 'local',
  assignee: 'ignored',
  priority: 'ignored',
  url: 'ignored',
}

/** A node's fields as the engine compares them: the task list as its Markdown text, the status folded from the items. */
const fieldsOf = (input: { readonly file: WorkFile; readonly states: ReadonlyMap<WorkId, RecapItem['state']> }): Fields => {
  const projection = WorkstreamProjection.projectionOf(input.file, input.states)
  // A tracker object is open or closed: the file's finer status (partial, reverted) rides in the checklist, which is what
  // a person reads there, so it never becomes a write of its own on every pass.
  return {
    kind: projection.kind,
    title: projection.title,
    checklist: WorkstreamProjection.checklistTextOf(projection.checklist),
    status: projection.status === 'done' ? 'done' : 'open',
  }
}

/**
 * The nodes no tracker may hold: `audience: internal` on the node, or on its workstream when the node sets none. A
 * tracker can be public, so the engine drops them before any backend sees them.
 */
export const internalNodesOf = (files: ReadonlyArray<WorkFile>): ReadonlySet<WorkId> => {
  const workstreamAudience = new Map(files.filter(file => file.kind === 'workstream').map(file => [file.id, file.audience]))
  return new Set(files.filter(file => (file.audience ?? workstreamAudience.get(file.workstream) ?? null) === 'internal').map(file => file.id))
}

/**
 * Every node the repository holds at the scanned tip, by path, one `LocalEntity` each. A workstream file makes no tracker
 * object (the repository is the workstream), so it is left out, and so is an internal node; a node missing here counts
 * as gone, which is what archives it (the engine never deletes a tracker object).
 */
export const localEntitiesOf = (input: {
  readonly files: ReadonlyArray<WorkFile>
  readonly states: ReadonlyMap<WorkId, RecapItem['state']>
}): ReadonlyArray<LocalEntity> => {
  const internal = internalNodesOf(input.files)
  return input.files
    .filter(file => (file.kind === 'phase' || file.kind === 'plan') && !internal.has(file.id))
    .toSorted((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    .map(file => ({ id: file.id, fields: fieldsOf({ file, states: input.states }) }))
}

/** A tracker that rewrites the trailing whitespace of a task list has not changed it. */
export const workstreamNormalizers = {
  checklist: (value: typeof Schema.Json.Type) => (Schema.is(Schema.String)(value) ? value.trimEnd() : value),
}
