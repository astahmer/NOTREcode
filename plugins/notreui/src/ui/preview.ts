import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Schema } from 'effect'
import { runAction } from '../lang/actions.ts'
import { parseProgram } from '../lang/parse.ts'
import type { ProgramState, Value } from '../lang/types.ts'
import { renderValue } from './render.ts'

/**
 * An evaluated value drawn through the catalog with no host: presentation state works (tabs switch, pages turn, a
 * search filters), and every press is logged instead of carried out, in the order pressed, on `data-notreui-log`
 * (one JSON line per press). What a component test and a scene mount; the live card is `card.ts`.
 */

const empty = parseProgram('')
const fresh: ProgramState = { card: { vars: {}, initials: {} }, shared: { vars: {}, initials: {} } }

export const PreviewMessage = UiSchema.TaggedEnum({
  SetUi: { key: Schema.String, value: Schema.Json },
  Logged: { entry: Schema.String },
})
export type PreviewMessage = typeof PreviewMessage.Type

const PreviewModel = Schema.Struct({
  root: Schema.Json,
  locked: Schema.Boolean,
  answered: Schema.Array(Schema.String),
  ui: Schema.Record(Schema.String, Schema.Json),
  log: Schema.Array(Schema.String),
})

/** `root` is any evaluated value (the tagged values are JSON); `locked` draws it as an answered card. */
export const previewOf = (root: Value, options: { readonly locked?: boolean; readonly answered?: ReadonlyArray<string> } = {}) =>
  Html.component({ name: 'NotreUiPreview', model: PreviewModel, message: PreviewMessage }).make({
    init: $ =>
      // SAFETY: every Value is plain JSON data (lang/types.ts): its tagged values are records of strings and Values,
      // with no functions, classes or cycles; only their interface types lack the index signature `Schema.Json` asks for.
      $.set({ root: root as Schema.Json, locked: options.locked ?? false, answered: options.answered ?? [], ui: {}, log: [] }),
    update: {
      SetUi: ($, { key, value }) => $.set({ ...$.model, ui: { ...$.model.ui, [key]: value } }),
      Logged: ($, { entry }) => $.set({ ...$.model, log: [...$.model.log, entry] }),
    },
    view: (h, model) =>
      h.div
        .attr('data-notreui-preview', '')
        .attr('data-notreui-log', model.log.join('\n'))
        .children(
          ...renderValue<PreviewMessage>(
            {
              h,
              locked: model.locked,
              answered: model.answered,
              ui: key => model.ui[key],
              setUi: (key, value) => PreviewMessage.SetUi({ key, value }),
              act: input =>
                PreviewMessage.Logged({
                  entry: JSON.stringify({ act: input.action?.ast.name ?? null, fallback: input.fallback ?? null, label: input.label ?? null }),
                }),
              bind: (binding, value) => PreviewMessage.Logged({ entry: JSON.stringify({ bind: binding.name, scope: binding.scope, value }) }),
              copy: copied => PreviewMessage.Logged({ entry: JSON.stringify({ copy: copied }) }),
              // No program here: an action reads only what it names itself (literals, helpers), like a fresh card.
              effects: action => runAction(empty, fresh, action).effects,
            },
            model.root,
            'root',
          ),
        ),
  })
