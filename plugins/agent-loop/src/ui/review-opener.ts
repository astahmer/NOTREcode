import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { urlRestoredEvent } from '@notrecode/web-plugin/address-changes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { toasts } from '@notrecode/web-plugin/toast'
import { Effect, Option, Schema, Stream } from 'effect'
import { questionsGet, type Question } from '../question-contracts.ts'
import { reviewOpenEvent } from '../ui-metadata.ts'
import { OverWindow, reviewUrl } from './review-open.ts'

/**
 * The review opener (`shell.overlays`, drawing nothing): `page.agentloop.review.open` sends a page event (an inbox row's
 * Open, a notification, the palette), and this page's own opener shows that review over the thread its question belongs
 * to — it opens the thread and the stack its card is docked in, names the review in the address bar as the card's Look
 * does, and tells the page to read its parameters again, so the card that draws the question opens it. Back, Close and
 * its last screen then leave the person on that thread.
 *
 * The card is drawn in the thread's docked stack above its composer, which is folded until the person opens it: the
 * opener opens it (`page.thread.status`), since a folded one draws no review, and waits for that card to be on screen
 * before it says so (as `FocusMessageBox` waits for the message box). One opener per page: several open pages each show
 * it in their own, and the server routes nothing.
 *
 * A question already answered opens its thread and says the review is done, since nothing is left to look at.
 */

const OpenerMessage = UiSchema.TaggedEnum({
  Listening: {},
  Heard: { threadId: Schema.String, questionId: Schema.String },
  /** The question still waits on its review: its thread comes into view with the review open over it. */
  Open: { threadId: Schema.String, questionId: Schema.String },
  /** The question is answered: its thread comes into view, and the page says why the review did not open. */
  Answered: { threadId: Schema.String },
  /** The question could not be read here (no questions store on this page): its thread opens as any row's does. */
  Unknown: { threadId: Schema.String },
})

/** `questions.get` for the question a command names, as what the page can do with it. */
class ReadQuestion extends Command.Service<ReadQuestion>()('review-opener/Read', {
  args: { threadId: Schema.String, questionId: Schema.String },
  success: OpenerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly threadId: string; readonly questionId: string }) =>
        client.invoke(questionsGet, { id: input.questionId }).pipe(
          Effect.map((question: Question) => ({ threadId: question.threadId ?? input.threadId, question })),
          Effect.map(({ threadId, question }) =>
            OverWindow.any(question) ? OpenerMessage.Open({ threadId, questionId: question.id }) : OpenerMessage.Answered({ threadId }),
          ),
          Effect.catch(() => Effect.succeed(OpenerMessage.Unknown({ threadId: input.threadId }))),
        )
    }),
  )
}

const Asked = Schema.Struct({ threadId: Schema.String, questionId: Schema.String })
const decodeAsked = Schema.decodeUnknownOption(Asked)

const heard = HtmlSubscription.onCustomEvent(reviewOpenEvent, ({ detail }) =>
  Option.getOrUndefined(Option.map(decodeAsked(detail), asked => OpenerMessage.Heard({ threadId: asked.threadId, questionId: asked.questionId }))),
)

/** How long the opener waits for the card that draws the review to be on screen: 2 s, as the message box's focus waits. */
const waitForCardMs = 2_000

/**
 * Tells the page to read its parameters again (`addressChanges`) once the card that draws `questionId` is on screen, so a
 * card in the stack the person had folded opens the review after that stack did, instead of drawing one nothing shows.
 */
const toldWhenDrawn = (questionId: string) => {
  const page = globalThis.document
  const say = () => globalThis.window?.dispatchEvent(new Event(urlRestoredEvent))
  if (page === undefined || globalThis.requestAnimationFrame === undefined) return say()
  const giveUpAt = globalThis.performance.now() + waitForCardMs
  const look = () => {
    // Its own line, or the one line several waiting reviews fold to, which names them all.
    const id = CSS.escape(questionId)
    const line = [...page.querySelectorAll<HTMLElement>(`[data-question-review="${id}"], [data-question-reviews~="${id}"]`)].some(
      each => each.offsetParent !== null,
    )
    if (line || globalThis.performance.now() > giveUpAt) return say()
    globalThis.requestAnimationFrame(look)
  }
  globalThis.requestAnimationFrame(look)
}

const Opener = Html.component({
  name: 'QuestionReviewOpener',
  model: Schema.Struct({ listening: Schema.Boolean, asked: Schema.Int, opened: Schema.Int }),
  message: OpenerMessage,
  events: IslandEvents,
}).make({
  init: $ => $.set({ listening: false, asked: 0, opened: 0 }),
  subscriptions: () => [Subscription.make('listening', Stream.succeed(OpenerMessage.Listening())), heard],
  update: {
    Listening: $ => $.evolve({ listening: true }),
    Heard: ($, { threadId, questionId }) => $.evolve({ asked: $.model.asked + 1 }).run(ReadQuestion.make({ threadId, questionId })),
    Open: ($, { threadId, questionId }) => {
      // The thread comes into view with the stack its card is docked in; the address names the review, so Back closes it.
      reviewUrl.writeShared({ review: questionId }, 'push')
      toldWhenDrawn(questionId)
      return $.evolve({ opened: $.model.opened + 1 }).emit(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId } }),
        IslandEvents.RunCommand({ command: 'thread.status', input: { open: true } }),
      )
    },
    Answered: ($, { threadId }) => {
      toasts.show({ message: 'That is answered already: nothing is left to look at' })
      return $.evolve({ opened: $.model.opened + 1 }).emit(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId } }))
    },
    Unknown: ($, { threadId }) => $.emit(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId } })),
  },
  view: (h, model) =>
    h.span
      .attr('hidden', '')
      .attr('data-part', 'question-review-opener')
      .attr('data-listening', model.listening ? 'true' : 'false')
      .attr('data-asked', String(model.asked))
      .attr('data-opened', String(model.opened)),
})

export default {
  component: Opener.pipe(Component.provide([ReadQuestion.layer], { local: true })),
  events: IslandEvents,
} satisfies IslandModule
