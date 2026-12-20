import { Command, Component } from '@effect/ui'
import { deviceStore } from '@notrecode/web-plugin/device-store'
import { Effect, Schema } from 'effect'

/**
 * What the thread list folded and opened on this device: its sections', projects' and extra groups' flips
 * (`ThreadList`'s `collapsed`) and the rows whose subagents are drawn under them. Device-local presentation state, kept
 * like the context column's folded cards (DSH keeps its sidebar's `collapsedSections` too), never the URL.
 */
const ListFolds = Schema.Struct({
  collapsed: Schema.Array(Schema.String),
  /** The rows the person opened with their chevron. */
  expandedParents: Schema.Array(Schema.String),
  /** The running rows the person folded; optional so folds kept before it existed still read. */
  foldedParents: Schema.optionalKey(Schema.Array(Schema.String)),
})
type ListFolds = typeof ListFolds.Type

const store = deviceStore('notrecode.thread-list.folds', ListFolds, { collapsed: [], expandedParents: [] })

export const readListFolds = (): Required<ListFolds> => {
  const folds = store.read()
  return { ...folds, foldedParents: folds.foldedParents ?? [] }
}

export const RememberListFolds = Command.make('RememberThreadListFolds', { args: { folds: ListFolds } }, ({ folds }) =>
  Effect.sync(() => store.write(folds)).pipe(Effect.as(Component.noop)),
)
