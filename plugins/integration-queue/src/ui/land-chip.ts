import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { refCardChip } from '@notrecode/web-plugin/ref-card-chip'
import { Effect, Schema } from 'effect'
import { LandingStatus, landingEntry } from '../contracts.ts'
import { queuePanel } from '../ui-metadata.ts'

/**
 * A landing a message names as `land:1702` (the number `landq.sh enqueue` prints): its state's mark and the number.
 * The hover card holds the bookmark, the verdict, the commit it pushed, the gate time and the first red test; a click
 * opens the Landing queue. A slot item of `markdown.inline:land`; a number the ledger never wrote stays text.
 */

const Found = Schema.Struct({
  bookmark: Schema.String,
  status: LandingStatus,
  at: Schema.String,
  by: Schema.NullOr(Schema.String),
  sha: Schema.NullOr(Schema.String),
  gate: Schema.NullOr(Schema.String),
  firstRed: Schema.NullOr(Schema.String),
})
type Found = typeof Found.Type

export const Message = UiSchema.TaggedEnum({
  Params: { n: Schema.String },
  Resolved: { found: Found },
  Missing: {},
  Clicked: {},
  RequestedOpen: {},
  RequestedClose: {},
})

export class ReadParams extends Command.Service<ReadParams>()('land-chip/ReadParams', { args: {}, success: Message }) {
  static readonly layer = this.toLayer(Effect.map(IslandParams, params => () => Effect.succeed(Message.Params({ n: params['value'] ?? '' }))))
}

/** The attempt behind the number (`landing.entry`); a refusal or an unknown number reads as "no such landing". */
export class Resolve extends Command.Service<Resolve>()('land-chip/Resolve', { args: { n: Schema.String }, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ n }) =>
          client.invoke(landingEntry, { n: Number.parseInt(n, 10) }).pipe(
            Effect.match({
              onSuccess: entry =>
                entry === null
                  ? Message.Missing()
                  : Message.Resolved({
                      found: {
                        bookmark: entry.bookmark,
                        status: entry.status,
                        at: entry.at,
                        by: entry.by,
                        sha: entry.verdict?.sha ?? null,
                        gate: entry.verdict?.gateText ?? null,
                        firstRed: entry.verdict?.firstRed ?? null,
                      },
                    }),
              onFailure: () => Message.Missing(),
            }),
          ),
    ),
  )
}

const styles = {
  waiting: css.class({ color: 'fg-muted' }),
  moving: css.class({ color: 'accent' }),
  done: css.class({ color: 'success-ink' }),
  red: css.class({ color: 'danger-ink' }),
  quiet: css.class({ color: 'fg-subtle' }),
}

/** The Landing queue's states as one glyph each: hollow while waiting, half while a lander runs it, full once pushed. */
const marks = {
  queued: { glyph: '○', tone: styles.waiting },
  held: { glyph: '○', tone: styles.waiting },
  running: { glyph: '◐', tone: styles.moving },
  pushed: { glyph: '●', tone: styles.done },
  refused: { glyph: '✕', tone: styles.red },
  'host-failed': { glyph: '✕', tone: styles.red },
  cancelled: { glyph: '–', tone: styles.quiet },
} satisfies Record<LandingStatus, { readonly glyph: string; readonly tone: string }>

const Model = Schema.Struct({ n: Schema.String, found: Schema.NullOr(Found), open: Schema.Boolean })

const Def = Html.component({ name: 'LandChip', model: Model, message: Message, events: IslandEvents })

export const LandChipNoDeps = Def.make({
  init: $ => $.set({ n: '', found: null, open: false }).run(ReadParams.make()),
  update: {
    Params: ($, { n }) => (n === '' ? $ : $.evolve({ n }).run(Resolve.make({ n }))),
    Resolved: ($, { found }) => $.evolve({ found }),
    Missing: $ => $,
    Clicked: $ => $.evolve({ open: false }).emit(IslandEvents.OpenPanel({ kind: queuePanel.id, params: {} })),
    RequestedOpen: $ => $.evolve({ open: true }).run(Resolve.make({ n: $.model.n })),
    RequestedClose: $ => $.evolve({ open: false }),
  },
  view: (h, model) => {
    const found = model.found
    if (found === null) return h.span.children(`land:${model.n}`)
    const mark = marks[found.status]
    return refCardChip(h, {
      key: 'land-card',
      open: model.open,
      attr: 'data-land-chip',
      id: model.n,
      state: found.status,
      glyph: mark.glyph,
      glyphClass: mark.tone,
      ariaLabel: `Landing ${model.n}, ${found.status}: ${found.bookmark}. Open the Landing queue`,
      title: found.bookmark,
      facts: [
        { label: 'State', value: found.status, danger: found.status === 'refused' || found.status === 'host-failed' },
        { label: 'Since', value: found.at },
        ...(found.sha === null ? [] : [{ label: 'Commit', value: found.sha }]),
        ...(found.gate === null ? [] : [{ label: 'Gate', value: found.gate }]),
        ...(found.firstRed === null ? [] : [{ label: 'First red', value: found.firstRed, danger: true }]),
        ...(found.by === null ? [] : [{ label: 'By', value: found.by }]),
      ],
      clicked: Message.Clicked(),
      requestedOpen: Message.RequestedOpen(),
      requestedClose: Message.RequestedClose(),
    })
  },
})

/** The chip on Effect UI: its reads take this instance's number (`local`), never a sibling chip's. */
export const LandChip = LandChipNoDeps.pipe(Component.provide([ReadParams.layer, Resolve.layer], { local: true }))

export default { component: LandChip, events: IslandEvents } satisfies IslandModule
