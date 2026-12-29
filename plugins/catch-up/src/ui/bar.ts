import { Command, Component, Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandParams, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { sinceFactsChannels } from '@notrecode/web-plugin/since-facts'
import { stackBanner, stackCard } from '@notrecode/web-plugin/stack-card'
import { Effect, Match, Schema } from 'effect'
import { catchUpRecap, Recap } from '../contracts.ts'
import { Jump, Landing, LandingReport } from './landing.ts'

/**
 * "Since you left" as one of the rows Status opens (`thread.composer.dock`, folded away with the other bands). Borrowed:
 * Discord's "new messages" line, Zulip's landing on the first unread message, Slack Catch Up's one-line "what happened".
 * The thread opens on the line the timeline draws, which says where the reader stopped; the row says what happened since
 * (turns, tool calls, files, how it ended, the last answer's first line) and Show (J) goes back to the line. The way
 * down to the newest message is the composer's own (`thread-edge.ts`). Once the reader scrolled from the line to the
 * newest message the row goes; the line stays until the thread is opened again. The row reads only its own panel.
 */

export const BarMessage = UiSchema.TaggedEnum({
  Reported: { report: LandingReport },
  GotRecap: { recap: Recap },
  RecapFailed: { message: Schema.String },
  ToldLine: {},
  PressedShow: {},
})
type BarMessage = typeof BarMessage.Type

/** The recap from the reader's place; a server without the plugin's operation leaves the row away. */
export class ReadRecap extends Command.Service<ReadRecap>()('catch-up/ReadRecap', { args: { after: Schema.Number }, success: BarMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams)['threadId'] ?? ''

      return ({ after }) =>
        threadId === ''
          ? Effect.succeed(BarMessage.RecapFailed({ message: 'no thread' }))
          : client.invoke(catchUpRecap, { threadId, after }).pipe(
              Effect.match({
                onSuccess: recap => BarMessage.GotRecap({ recap }),
                onFailure: error => BarMessage.RecapFailed({ message: describeError(error) }),
              }),
            )
    }),
  )
}

const BarModel = Schema.Struct({
  /** `opening` until the pane lands; `quiet` when the thread had nothing new. */
  phase: Schema.Literals(['opening', 'landed', 'quiet']),
  after: Schema.Number,
  recap: Schema.NullOr(Recap),
  dividerAbove: Schema.Boolean,
  /** The reader's place when the timeline does not hold its line: Show asks the timeline for the page around it. */
  away: Schema.Number,
  /** The reader read from the line to the newest message: the row is gone, J still finds the line. */
  readToEnd: Schema.Boolean,
  jump: Schema.NullOr(Jump),
})
type BarModel = typeof BarModel.Type

const plural = (count: number, one: string, floor = false) => `${String(count)}${floor ? '+' : ''} ${one}${count === 1 && !floor ? '' : 's'}`

const statusWord = { done: 'done', failed: 'failed', 'needs-you': 'needs you', running: 'running', unknown: '' } as const

/** A done turn whose subagents still work is not all done: `1 subagent still running`, muted after the green done. */
export const stillRunning = (recap: Recap): string =>
  recap.status === 'done' && recap.subagentsRunning > 0 ? `${plural(recap.subagentsRunning, 'subagent')} still running` : ''

/**
 * Whether the recap has something to read: an answer, tool calls, edited files, or people's messages. A turn that only
 * stamped steps while a background subagent ran is no news (owner 2026-12-14: "Since you left · 1 turn" over nothing).
 */
const hasNews = (recap: Recap): boolean =>
  recap.lastAnswer !== '' || recap.toolCalls > 0 || recap.changedFiles.length > 0 || (recap.turns === 0 && recap.messages > 0)

/** Reading a recap: whether it has anything to show. */
export class Recaps {
  static readonly hasNews = hasNews
}

/** The row's facts, `·`-joined, only the ones that hold something. */
export const recapFacts = (recap: Recap) =>
  [
    recap.turns === 0 ? plural(recap.messages, 'message', !recap.complete) : plural(recap.turns, 'turn', !recap.complete),
    recap.toolCalls === 0 ? '' : plural(recap.toolCalls, 'tool call', !recap.complete),
    recap.changedFiles.length === 0 ? '' : plural(recap.changedFiles.length, 'file'),
  ].filter(fact => fact !== '')

/** What the line in the messages says after "Since you left": the two facts that fit beside it on a phone. */
const lineFacts = (recap: Recap) =>
  [
    recap.turns === 0 ? plural(recap.messages, 'message', !recap.complete) : plural(recap.turns, 'turn', !recap.complete),
    recap.changedFiles.length === 0 ? '' : plural(recap.changedFiles.length, 'file'),
  ]
    .filter(fact => fact !== '')
    .join(' · ')

/** Tells this panel's timeline what its "Since you left" line stands for (`since-facts.ts`). */
export class TellLine extends Command.Service<TellLine>()('catch-up/TellLine', { args: { text: Schema.String }, success: BarMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return ({ text }) =>
        Effect.sync(() => {
          sinceFactsChannels.of(params['panel'] ?? '').publish({ threadId: params['threadId'] ?? '', text })
          return BarMessage.ToldLine()
        })
    }),
  )
}

// One line, cut to an ellipsis at the row's edge (owner 2026-12-29: "truncate earlier to keep it 1 line max").
const oneLine = { flex: '1', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const

const styles = {
  host: css.class({ display: 'contents' }),
  text: css.class(oneLine),
  label: css.class({ color: 'fg', fontWeight: 'semibold' }),
  done: css.class({ color: 'success-ink' }),
  failed: css.class({ color: 'danger-ink' }),
  needs: css.class({ color: 'warning-ink' }),
  answer: css.class({ color: 'fg' }),
}

const statusClass = { done: styles.done, failed: styles.failed, 'needs-you': styles.needs, running: '', unknown: '' } satisfies Record<Recap['status'], string>

const BarDef = Html.component({ name: 'CatchUpBar', model: BarModel, message: BarMessage, events: IslandEvents })

const nextJump = (model: BarModel) => ({ at: (model.jump?.at ?? 0) + 1 })

/** The page around the reader's place, read in one go however far back it is. */
const showPlace = (seq: number) => IslandEvents.RunCommand({ command: 'timeline.message.reveal', input: { seq } })

export const CatchUpBarNoDeps = BarDef.make({
  init: $ => $.set({ phase: 'opening', after: 0, recap: null, dividerAbove: false, away: 0, readToEnd: false, jump: null }),
  update: {
    Reported: ($, { report }) => {
      return Match.valueTags(report, {
        Landed: report => $.evolve({ phase: 'landed', after: report.seq, recap: null, readToEnd: false }).run(ReadRecap.make({ after: report.seq })),
        NothingNew: () => $.evolve({ phase: 'quiet' }),
        Scrolled: report => $.evolve({ dividerAbove: report.dividerAbove, away: report.away }),
        ReadToEnd: () => $.evolve({ readToEnd: true }),
        Grew: () => ($.model.phase === 'landed' ? $.run(ReadRecap.make({ after: $.model.after })) : $.evolve({})),
        PressedJump: () => {
          if ($.model.phase !== 'landed') return $.evolve({})
          return $.model.away > 0 ? $.evolve({}).emit(showPlace($.model.away)) : $.evolve({ jump: nextJump($.model) })
        },
      })
    },
    GotRecap: ($, { recap }) => $.evolve({ recap }).run(TellLine.make({ text: hasNews(recap) ? lineFacts(recap) : '' })),
    // A recap that cannot be read (the server restarting) keeps the one drawn; with none, the row stays away.
    RecapFailed: $ => $.evolve({}),
    ToldLine: $ => $,
    // The line is in the messages Status lies over: it closes, so the reader sees where they are taken.
    PressedShow: $ => {
      const closed = IslandEvents.RunCommand({ command: 'thread.status', input: { open: false } })
      return $.model.away > 0 ? $.evolve({}).emit(closed).emit(showPlace($.model.away)) : $.evolve({ jump: nextJump($.model) }).emit(closed)
    },
  },
  view: (h, model) => {
    const recap = model.recap
    const shown = model.phase === 'landed' && !model.readToEnd && recap !== null && hasNews(recap)
    const status = recap === null ? '' : statusWord[recap.status]
    const running = recap === null ? '' : stillRunning(recap)
    const bar =
      !shown || recap === null
        ? null
        : h.div
            .key('bar')
            .class(classes(stackCard, stackBanner.bar))
            .attr('data-catch-up', 'bar')
            .children(
              h.span.class(stackBanner.lead).attr('aria-hidden', 'true').children(h.span.class(iconMasks.history)),
              h.span
                .class(styles.text)
                .attr('data-catch-up', 'recap')
                .children(
                  h.span.class(styles.label).attr('data-banner-title', '').children('Since you left'),
                  ` ${recapFacts(recap).join(' · ')}`,
                  status !== '' && h.span.children(' · ', h.span.class(statusClass[recap.status]).children(status)),
                  running !== '' && h.span.attr('data-catch-up', 'still-running').children(` · ${running}`),
                  recap.lastAnswer !== '' && h.span.children(' — ', h.span.class(styles.answer).children(recap.lastAnswer)),
                ),
              (model.dividerAbove || model.away > 0) &&
                h.button
                  .key('show')
                  .attr('type', 'button')
                  .attr('data-catch-up', 'show')
                  .attr('aria-keyshortcuts', 'J')
                  .attr('aria-label', 'Show the first new message')
                  .attr('data-tip', 'Back to the first new message (J)')
                  .class(stackBanner.button)
                  .on('click', BarMessage.PressedShow())
                  .children('Show'),
            )
    return h.div
      .class(styles.host)
      .attr('data-catch-up', 'host')
      .attr('data-catch-up-phase', model.phase)
      .onMount(Landing({ jump: model.jump }).pipe(Mount.map(report => BarMessage.Reported({ report }))))
      .children(bar)
  },
})

export const CatchUpBar = CatchUpBarNoDeps.pipe(Component.provide([ReadRecap.layer, TellLine.layer], { local: true }))

export default { component: CatchUpBar, events: IslandEvents } satisfies IslandModule
