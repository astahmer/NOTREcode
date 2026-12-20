import { threadChanged } from '@notrecode/threads/latest-messages'
import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Effect, Schema, Stream } from 'effect'
import { reviewsThreadDiff } from '../thread-diff.ts'
import { diffColors } from './diff-colors.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * DSH's diff stat in the thread's top bar (owner round 5, r5-img6): "+386 −347", what the thread's workspace changed
 * against its base, and a press opens the Review panel on it. A slot item of `thread.header.actions`, before the
 * workspace chip. A thread with no workspace, or one that changed nothing yet, draws nothing.
 *
 * The totals are `reviews.threadDiff`'s, the same change set the Review panel draws, read once when the chip mounts.
 */

const Stat = Schema.Struct({
  files: Schema.Int,
  additions: Schema.Int,
  deletions: Schema.Int,
  base: Schema.String,
  /** The patch was cut at `maxBytes`: the totals count what was read, so they are a floor. */
  truncated: Schema.Boolean,
})

export const Message = UiSchema.TaggedEnum({
  Loaded: { thread: Schema.String, stat: Schema.NullOr(Stat) },
  Failed: { message: Schema.String },
  Retried: {},
  Pressed: {},
})

/** The thread's change set totals, or `null` when it has no workspace yet. */
export class Load extends Command.Service<Load>()('diff-stat/Load', { args: {}, success: Message, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams).threadId ?? ''

      return () =>
        threadId === ''
          ? Effect.succeed(Message.Loaded({ thread: '', stat: null }))
          : client.invoke(reviewsThreadDiff, { threadId }).pipe(
              Effect.match({
                onSuccess: diff =>
                  Message.Loaded({
                    thread: threadId,
                    stat:
                      diff.source === 'none'
                        ? null
                        : {
                            files: diff.stats.files,
                            additions: diff.stats.additions,
                            deletions: diff.stats.deletions,
                            base: diff.base,
                            truncated: diff.truncated,
                          },
                  }),
                onFailure: error => Message.Failed({ message: `The changes could not be read (${describeError(error)}). Click to retry.` }),
              }),
            )
    }),
  )
}

const styles = {
  fileIcon: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z'/%3E%3Cpath d='M9 10h6'/%3E%3Cpath d='M12 13V7'/%3E%3Cpath d='M9 17h6'/%3E%3C/svg%3E")`,
  }),
  numbers: css.class({ fontVariantNumeric: 'tabular-nums' }),
  added: diffColors.added,
  removed: diffColors.removed,
}

const Model = Schema.Struct({ thread: Schema.String, stat: Schema.NullOr(Stat), error: Schema.String, loaded: Schema.Boolean })

const Def = Html.component({ name: 'DiffStat', model: Model, message: Message, events: IslandEvents })

export const DiffStatNoDeps = Def.make({
  init: $ => $.set({ thread: '', stat: null, error: '', loaded: false }).run(Load.make()),
  // Lead decision (2026-12-03): re-read when an answer lands in the thread (a turn wrote it), never on a timer.
  subscriptions: ({ model }) => [
    model.thread === ''
      ? false
      : Subscription.make('answers', model.thread, (threadId: string) =>
          threadChanged({ thread: threadId, changes: event => event._tag === 'Delta' && event.message.author.kind !== 'human' }).pipe(
            Stream.map(() => Message.Retried()),
            Stream.catchCause(() => Stream.empty),
          ),
        ),
  ],
  update: {
    Loaded: ($, { thread, stat }) => $.evolve({ thread, stat, error: '', loaded: true }),
    Failed: ($, { message }) => $.evolve({ error: message, loaded: true }),
    Retried: $ => $.run(Load.make()),
    // The Review panel on this thread's change set, opened by the shell beside the thread.
    Pressed: $ => $.emit(IslandEvents.OpenPanel({ kind: 'review', params: { threadId: $.model.thread } })),
  },
  view: (h, model) => {
    if (model.stat === null && model.error !== '')
      return h.button
        .attr('type', 'button')
        .attr('data-diff-stat', 'failed')
        .attr('data-tip', model.error)
        .attr('data-tip-side', 'bottom')
        .class(headerChip.chip)
        .on('click', Message.Retried())
        .children(h.span.class(headerChip.icon, styles.fileIcon).attr('aria-hidden', 'true'), 'Changes unavailable')
    const stat = model.stat
    if (stat === null || stat.files === 0) return h.span.attr('data-diff-stat', model.loaded ? 'none' : 'loading').attr('hidden', '')
    const floor = stat.truncated ? 'at least ' : ''
    return h.button
      .attr('type', 'button')
      .attr('id', 'diff-stat')
      .attr('data-diff-stat', `+${stat.additions} -${stat.deletions}`)
      .attr(
        'aria-label',
        `Review changes: ${floor}${TextKit.plural({ count: stat.files, one: 'file' })}, ${stat.additions} added and ${stat.deletions} removed lines`,
      )
      .attr('data-tip', `${floor}${TextKit.plural({ count: stat.files, one: 'file' })} changed against ${stat.base} · open the review`)
      .attr('data-tip-side', 'bottom')
      .class(headerChip.outlined)
      .on('click', Message.Pressed())
      .children(
        h.span.class(headerChip.icon, styles.fileIcon).attr('aria-hidden', 'true'),
        h.span.class(styles.numbers).children(
          // The counts read in the diff's own tones: what was added green, what was removed red.
          h.span.class(styles.added).attr('data-part', 'diff-added').children(`+${stat.additions}`),
          ' ',
          h.span.class(styles.removed).attr('data-part', 'diff-removed').children(`−${stat.deletions}`),
        ),
      )
  },
})

/** The chip on Effect UI: its read takes this instance's thread (`local`), never a sibling island's. */
export const DiffStat = DiffStatNoDeps.pipe(Component.provide([Load.layer], { local: true }))

export default { component: DiffStat, events: IslandEvents } satisfies IslandModule
