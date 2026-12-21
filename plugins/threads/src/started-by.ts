import type { ParticipantRef, StartedByRef } from './contracts.ts'

/**
 * Where a row's `createdBy` was written: a thread another installation hosts names its creators as its owner sees them,
 * so `installation: null` there is the owner's person, and this installation's own did is ours.
 */
export interface StartedByFrame {
  /** The did of the installation that hosts the row. */
  readonly owner: string
  /** This installation's did. */
  readonly self: string
}

/** The creator as this installation names it: `null` for one of ours. */
const localized = (createdBy: ParticipantRef, frame: StartedByFrame | undefined): string | null => {
  if (frame === undefined) return createdBy.installation
  if (createdBy.installation === null) return frame.owner
  return createdBy.installation === frame.self ? null : createdBy.installation
}

/**
 * Whether `threads.list`'s `startedBy` keeps a row that `createdBy` started (multiplayer M77): the same id and the same
 * installation, an absent one meaning this installation. Undefined keeps every row; `[]` keeps none. The store applies
 * the same rule in SQL; this one narrows the rows paired servers and shares add to a page.
 */
const keeps = (createdBy: ParticipantRef, startedBy: ReadonlyArray<StartedByRef> | undefined, frame?: StartedByFrame): boolean => {
  if (startedBy === undefined) return true
  const installation = localized(createdBy, frame)
  return startedBy.some(ref => ref.id === createdBy.id && (ref.installation ?? null) === installation)
}

export class StartedBy {
  static readonly keeps = keeps
}
