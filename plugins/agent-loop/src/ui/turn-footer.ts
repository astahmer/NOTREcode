import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { pageBatch, perConnection } from '@notrecode/web-plugin/page-batch'
import { Effect, Schema } from 'effect'
import { TurnSummary, turnsSummary } from '../turn-summary-contracts.ts'

/**
 * The line under each finished agent turn (`timeline.turn.footer`), reimplementing `@dshfiles/turn-summary`'s summary
 * line (MIT, React): "ran 3 commands (1 failed) · edited 2 files · 41s", from `turns.summary`. The slot passes
 * `{ threadId, runId }`; the files the turn touched are the line's tooltip.
 */

export const TurnFooterMessage = UiSchema.TaggedEnum({
  Loaded: { turn: Schema.NullOr(TurnSummary) },
  Failed: { error: Schema.String },
})

/**
 * The footers a page draws together ask `turns.summary` once, by thread. A completed turn never changes, so scrolling back
 * to it reads nothing; any other turn can still go on.
 */
const batchOf = perConnection((client: KernelClient['Service']) =>
  pageBatch({
    max: 50,
    settled: { when: (turn: TurnSummary) => turn.state === 'completed', most: 500 },
    read: request =>
      client
        .invoke(turnsSummary, { threadId: request.group, runIds: request.ids })
        .pipe(Effect.map(output => new Map(output.turns.map(turn => [turn.runId, turn])))),
  }),
)

/** The slot's turn, read once at mount with the rest of its page. */
export class ReadSummary extends Command.Service<ReadSummary>()('turn-footer/Read', { args: {}, success: TurnFooterMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const client = yield* KernelClient
      const read = batchOf(client)

      return () =>
        read({ group: params['threadId'] ?? '', id: params['runId'] ?? '' }).pipe(
          Effect.match({
            onSuccess: turn => TurnFooterMessage.Loaded({ turn: turn ?? null }),
            onFailure: error => TurnFooterMessage.Failed({ error: describeError(error) }),
          }),
        )
    }),
  )
}

/** The files a turn touched, as the line's tooltip: one per line, `edited` first. */
const filesOf = (turn: TurnSummary): string => [...turn.counts.edited.map(file => `edited ${file}`), ...turn.counts.read.map(file => `read ${file}`)].join('\n')

/**
 * Whether the line says nothing the turn's fold does not: a turn that called no tool (its answer is the whole turn), or
 * a counted line of only other tool calls ("Worked for 19s · 1 tool call" above already says it). A summary model's
 * line says what the turn did, so it stays.
 */
const quiet = (turn: TurnSummary): boolean => {
  const counts = turn.counts
  const named = counts.commands + counts.edited.length + counts.read.length + counts.searches
  return named + counts.otherCalls === 0 || (turn.source === 'counts' && named === 0)
}

const TurnFooterModel = Schema.Struct({ turn: Schema.NullOr(TurnSummary), error: Schema.NullOr(Schema.String) })

const Def = Html.component({ name: 'TurnFooter', model: TurnFooterModel, message: TurnFooterMessage, events: IslandEvents })

export const TurnFooterNoDeps = Def.make({
  init: $ => $.set({ turn: null, error: null }).run(ReadSummary.make()),
  update: {
    Loaded: ($, { turn }) => $.set({ turn, error: null }),
    Failed: ($, { error }) => $.evolve({ error }),
  },
  view: (h, model) => {
    const turn = model.turn
    if (turn === null) return h.span.attr('data-turn-summary', model.error === null ? 'empty' : 'failed')
    if (quiet(turn)) return h.span.attr('data-turn-summary', 'quiet')
    const files = filesOf(turn)
    return h.span
      .attr('data-turn-summary', turn.source)
      .attr('data-tip', files === '' ? undefined : files)
      .children(turn.line)
  },
})

/** Each footer reads its own slot's turn (`local`). */
export const TurnFooter = TurnFooterNoDeps.pipe(Component.provide([ReadSummary.layer], { local: true }))

export default { component: TurnFooter, events: IslandEvents } satisfies IslandModule
