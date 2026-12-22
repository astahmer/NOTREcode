import { Command, Component, Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandParams, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { stackBanner, stackCard } from '@notrecode/web-plugin/stack-card'
import { Effect, Match, Schema } from 'effect'
import { catchUpRecap, Recap } from '../contracts.ts'
import { Jump, Landing, LandingReport } from './landing.ts'

/**
 * The catch-up bar (`thread.body`, after the timeline). Borrowed: Discord's "new messages" line and its "Jump to
 * present" bar, Zulip's landing on the first unread message, Slack Catch Up's one-line "what happened". The thread opens
 * on the "Since you left" line the timeline draws; while the reader is above the newest message a quiet row sticks to
 * the pane's foot with the recap (turns, tool calls, files, how it ended, the last answer's first line), New (J) back to
 * the line and Latest down to the end. It reads as one band of the stack above the composer: one line with an ellipsis on
 * a pane, the same 6 px gap on either side, and a height that does not change as its buttons come and go. Each panel keeps
 * its own place: the row reads only its own pane.
 */

export const BarMessage = UiSchema.TaggedEnum({
  Reported: { report: LandingReport },
  /** `dismissed`: × was pressed for this place before (another mount, a reload). */
  GotRecap: { recap: Recap, dismissed: Schema.Boolean },
  RecapFailed: { message: Schema.String },
  PressedNew: {},
  PressedLatest: {},
  Dismissed: {},
  Remembered: {},
})
type BarMessage = typeof BarMessage.Type

/** × is remembered per thread for the place it hid, on this device: a newer place shows the row again. */
const dismissedKey = (threadId: string) => `notrecode.catch-up.dismissed.${threadId}`

export class RememberDismissed extends Command.Service<RememberDismissed>()('catch-up/RememberDismissed', {
  args: { after: Schema.Number },
  success: BarMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const threadId = (yield* IslandParams)['threadId'] ?? ''

      return ({ after }) =>
        Effect.sync(() => {
          globalThis.localStorage?.setItem(dismissedKey(threadId), String(after))
          return BarMessage.Remembered()
        })
    }),
  )
}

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
                onSuccess: recap => BarMessage.GotRecap({ recap, dismissed: globalThis.localStorage?.getItem(dismissedKey(threadId)) === String(recap.after) }),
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
  atBottom: Schema.Boolean,
  dividerAbove: Schema.Boolean,
  dismissed: Schema.Boolean,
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

/**
 * One line with an ellipsis on a pane, two on a phone (owner 2026-12-22): the row used to grow to two lines when "Jump to
 * latest" appeared beside a long answer and squeezed the text, so its height moved as its buttons came and went. A phone
 * keeps the status and the answer's start instead of cutting after the counts.
 */
const clampOne = {
  flex: '1',
  minWidth: 0,
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: '1',
  overflow: 'hidden',
  overflowWrap: 'anywhere',
  phone: { WebkitLineClamp: '2' },
} as const

const styles = {
  host: css.class({ display: 'contents' }),
  // Sticky to the pane's foot: at the end of the column it rests under the newest message, above it it rides along.
  bar: css.class({
    position: 'sticky',
    // One band gap under the row, whether it rests at the column's end or rides over the text (owner 2026-12-22: it
    // touched the band below it): the stack spaces every band by 6 px, and this row is one of them.
    bottom: '6px',
    zIndex: '5',
    width: '100%',
    // And the same gap above it, where the text it rides over would otherwise be cut off on its border: the row paints
    // 6 px of the pane's own background around itself, which is what the gap between two bands looks like.
    marginBlockStart: '6px',
    $raw: { boxShadow: '0 0 0 6px var(--notre-color-bg)' },
    backgroundColor: 'bg-raised',
    animation: 'enter 160ms cubic-bezier(0.23, 1, 0.32, 1)',
  }),
  text: css.class(clampOne),
  label: css.class({ color: 'accent-ink', fontWeight: 'medium' }),
  done: css.class({ color: 'success-ink' }),
  failed: css.class({ color: 'danger-ink' }),
  needs: css.class({ color: 'warning-ink' }),
  answer: css.class({ color: 'fg' }),
  actions: css.class({ display: 'flex', alignItems: 'center', gap: 0.25, flexShrink: 0 }),
  key: css.class({ fontFamily: 'mono', fontSize: '2xs', color: 'fg-subtle' }),
  touch: css.class({ touch: { minHeight: '44px', minWidth: '44px' } }),
}

const statusClass = { done: styles.done, failed: styles.failed, 'needs-you': styles.needs, running: '', unknown: '' } satisfies Record<Recap['status'], string>

const BarDef = Html.component({ name: 'CatchUpBar', model: BarModel, message: BarMessage, events: IslandEvents })

const jumpTo = (model: BarModel, to: 'divider' | 'latest') => ({ to, at: (model.jump?.at ?? 0) + 1 })

export const CatchUpBarNoDeps = BarDef.make({
  init: $ => $.set({ phase: 'opening', after: 0, recap: null, atBottom: true, dividerAbove: false, dismissed: false, jump: null }),
  update: {
    Reported: ($, { report }) => {
      return Match.valueTags(report, {
        Landed: report => $.evolve({ phase: 'landed', after: report.seq }).run(ReadRecap.make({ after: report.seq })),
        NothingNew: () => $.evolve({ phase: 'quiet' }),
        Scrolled: report => $.evolve({ atBottom: report.atBottom, dividerAbove: report.dividerAbove }),
        Grew: () => ($.model.phase === 'landed' ? $.run(ReadRecap.make({ after: $.model.after })) : $.evolve({})),
        PressedJump: () => ($.model.phase === 'landed' ? $.evolve({ jump: jumpTo($.model, 'divider'), dismissed: false }) : $.evolve({})),
      })
    },
    GotRecap: ($, { recap, dismissed }) => $.evolve({ recap, dismissed }),
    // A recap that cannot be read (the server restarting) keeps the one drawn; with none, the row stays away.
    RecapFailed: $ => $.evolve({}),
    Remembered: $ => $.evolve({}),
    PressedNew: $ => $.evolve({ jump: jumpTo($.model, 'divider') }),
    PressedLatest: $ => $.evolve({ jump: jumpTo($.model, 'latest') }),
    Dismissed: $ => $.evolve({ dismissed: true }).run(RememberDismissed.make({ after: $.model.after })),
  },
  view: (h, model) => {
    const recap = model.recap
    const shown = model.phase === 'landed' && recap !== null && hasNews(recap) && !model.dismissed
    const status = recap === null ? '' : statusWord[recap.status]
    const running = recap === null ? '' : stillRunning(recap)
    const bar =
      !shown || recap === null
        ? null
        : h.div
            .key('bar')
            .class(classes(stackCard, stackBanner.bar, styles.bar))
            .attr('data-catch-up', 'bar')
            .attr('role', 'status')
            .children(
              h.span.class(stackBanner.lead).attr('aria-hidden', 'true'),
              h.span
                .class(styles.text)
                .attr('data-catch-up', 'recap')
                .children(
                  h.span.class(styles.label).attr('data-banner-title', '').children('Since you left'),
                  ` · ${recapFacts(recap).join(' · ')}`,
                  status !== '' && h.span.children(' · ', h.span.class(statusClass[recap.status]).children(status)),
                  running !== '' && h.span.attr('data-catch-up', 'still-running').children(` · ${running}`),
                  recap.lastAnswer !== '' && h.span.children(' — ', h.span.class(styles.answer).children(recap.lastAnswer)),
                ),
              h.span
                .class(styles.actions)
                .children(
                  model.dividerAbove &&
                    h.button
                      .key('new')
                      .attr('type', 'button')
                      .attr('data-catch-up', 'new')
                      .attr('aria-keyshortcuts', 'J')
                      .attr('data-tip', 'Back to the first new message (J)')
                      .class(`${buttonClasses.ghostSm} ${styles.touch}`)
                      .on('click', BarMessage.PressedNew())
                      .children('New', h.span.class(styles.key).attr('aria-hidden', 'true').children('J')),
                  !model.atBottom &&
                    h.button
                      .key('latest')
                      .attr('type', 'button')
                      .attr('data-catch-up', 'latest')
                      .class(`${buttonClasses.ghostSm} ${styles.touch}`)
                      .on('click', BarMessage.PressedLatest())
                      .children('Jump to latest'),
                  h.button
                    .key('dismiss')
                    .attr('type', 'button')
                    .attr('data-catch-up', 'dismiss')
                    .attr('aria-label', 'Hide the recap')
                    .attr('data-tip', 'Hide')
                    .class(`${buttonClasses.ghostSm} ${styles.touch}`)
                    .on('click', BarMessage.Dismissed())
                    .children('×'),
                ),
            )
    return h.div
      .class(styles.host)
      .attr('data-catch-up', 'host')
      .attr('data-catch-up-phase', model.phase)
      .onMount(Landing({ jump: model.jump }).pipe(Mount.map(report => BarMessage.Reported({ report }))))
      .children(bar)
  },
})

export const CatchUpBar = CatchUpBarNoDeps.pipe(Component.provide([ReadRecap.layer, RememberDismissed.layer], { local: true }))

export default { component: CatchUpBar, events: IslandEvents } satisfies IslandModule
