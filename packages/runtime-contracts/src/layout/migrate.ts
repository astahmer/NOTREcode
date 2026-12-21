import { Effect, Record, Schema } from 'effect'
import { documentVersion, LayoutDocument, LayoutDocumentInvalid, LayoutDocumentV1 } from './document.ts'
import { Layouts } from './ops.ts'
import { emptyLayout } from './schema.ts'

const AnyVersion = Schema.Union([LayoutDocument, LayoutDocumentV1])

/** Rebuilds v1 tabs in a fresh layout: ids are minted again, so a v1 file with duplicate ids still migrates. */
const migrateV1 = (document: LayoutDocumentV1): LayoutDocument => {
  let layout = emptyLayout
  let active: string | undefined
  for (const tab of document.tabs) {
    const id = `p${layout.seq}`
    layout = Layouts.openPanel(layout, { kind: tab.kind, params: tab.params, ...(tab.title === undefined ? {} : { title: tab.title }) })
    if (tab.id === document.active) active = id
  }
  if (active !== undefined) {
    const group = Object.values(layout.groups)[0]
    if (group !== undefined) layout = { ...layout, groups: { [group.id]: { ...group, active } } }
  }
  return { version: documentVersion, layout, states: {} }
}

/** Decodes any known version and migrates it; unknown versions and broken trees fail with a recovery hint. */
const decodeDocument = (input: unknown) =>
  Schema.decodeUnknownEffect(AnyVersion)(input).pipe(
    Effect.map(document => (document.version === 1 ? migrateV1(document) : document)),
    Effect.mapError(
      error =>
        new LayoutDocumentInvalid({
          message: `the saved panel layout cannot be read: ${error.message}`,
          hint: 'Reset the layout (it falls back to the default arrangement), or apply a saved preset; the broken copy is left as it was.',
        }),
    ),
  )

/** Drops panels whose kind is not registered (an uninstalled plugin's panel), with their states. */
const pruneKinds = (document: LayoutDocument, known: (kind: string) => boolean): LayoutDocument => {
  const unknown = Object.values(document.layout.panels).filter(panel => !known(panel.kind))
  if (unknown.length === 0) return document
  const layout = unknown.reduce((next, panel) => Layouts.closePanel(next, { panel: panel.id }), document.layout)
  const states = Record.filter(document.states, (_state, id) => layout.panels[id] !== undefined)
  return { ...document, layout, states }
}

/** Reading persisted documents: every version, migrated; panels of unknown kinds pruned. */
export const Documents = { migrateV1, decodeDocument, pruneKinds }
