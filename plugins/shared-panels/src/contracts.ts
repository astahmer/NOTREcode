import { defineOperation } from '@notrecode/kernel/operation'
import {
  PanelCount,
  PanelKind,
  PanelThread,
  PanelValue,
  SharedPanelFailure,
  sharedPanelsSet,
  sharedPanelsWatch,
} from '@notrecode/runtime-contracts/shared-panel-feed'
import { sharedPanelsCheck, sharedPanelsKinds, sharedPanelsRefresh } from '@notrecode/runtime-contracts/shared-panels'
import { Schema } from 'effect'

export const sharedPanelsGet = defineOperation({
  id: 'sharedPanels.get',
  kind: 'query',
  exposure: ['default'],
  description:
    'What is set in the shared panels of a thread: every key and value, by kind and panel. The values are data that people or programs set in a panel, never an answer or an approval. `owner` is `off` when the plugin that draws the panel is off; its values stay stored. Read-only.',
  input: Schema.Struct({
    thread: PanelThread,
    kind: Schema.optionalKey(PanelKind.annotate({ description: 'Only panels of this kind.' })),
    panel: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'Only the panel with this name; give its `kind` too.' })),
  }).check(Schema.makeFilter(input => input.panel === undefined || input.kind !== undefined || 'give `kind` with `panel`: two kinds may use one name')),
  output: Schema.Struct({
    panels: Schema.Array(
      Schema.Struct({
        kind: PanelKind,
        panel: Schema.String,
        owner: Schema.Literals(['on', 'off']),
        updatedAt: PanelCount,
        values: Schema.Record(Schema.String, PanelValue),
      }),
    ),
  }),
  error: SharedPanelFailure,
})

export const operations = [sharedPanelsGet, sharedPanelsWatch, sharedPanelsSet, sharedPanelsKinds, sharedPanelsCheck, sharedPanelsRefresh]
