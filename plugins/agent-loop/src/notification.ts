import { CallerGrant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { type Kernel } from '@notrecode/kernel/kernel-service'
import { type NotificationKind, NotificationKinds, type PublishReceipt } from '@notrecode/runtime-contracts/notifications'
import { Clock, Effect, Schema } from 'effect'
import { RouteLoss } from './contracts.ts'

/** The producer identity a question is published under; the center accepts the kind from this owner only. */
const agentLoopProducer: Participant = { id: 'agent-loop', kind: 'service' }

/**
 * An agent asked its person to choose, and its turn waits for the answer. The payload names the question and the labels
 * it offers, so a surface can offer one press per choice without re-reading the question's table; the body keeps the
 * preview text and the recovery command.
 */
export const questionAskedKind = NotificationKinds.define({
  id: 'questions.asked',
  title: 'An agent asks you a question',
  version: 1,
  producer: 'agent-loop',
  severity: 'blocking',
  payload: Schema.Struct({
    questionId: Schema.String.check(Schema.isMaxLength(200)),
    choices: Schema.Array(Schema.String.check(Schema.isMaxLength(80))),
  }),
})

/** The kind the center accepts from this producer, registered by whoever composes it with the center. */
export const questionNotificationKinds: ReadonlyArray<{
  readonly kind: NotificationKind<unknown>
  readonly owner: { readonly id: string; readonly kind: Participant['kind']; readonly installation: string | null }
}> = [{ kind: questionAskedKind, owner: { ...agentLoopProducer, installation: null } }]

/** What one asked question says, and the person it waits on. */
export interface AskedQuestion {
  /** `question.recipient`: the person whose answer the turn needs. */
  readonly participant: string
  /** The first question waiting: what the row opens and what its one-press choices answer. */
  readonly questionId: string
  /** The row's own key when it stands for more than one ask (a thread's waiting questions); the question id otherwise. */
  readonly key?: string
  /** When it happened, when the caller orders a thread's publishes and closes itself; the clock otherwise. */
  readonly at?: number
  /** The labels offered; the answer is one of them. */
  readonly choices: ReadonlyArray<string>
  /** The thread to answer in: the relayed parent thread, or the asking thread. */
  readonly thread: string | null
  readonly title: string
  readonly body: string
}

/** Runs a center call as the agent-loop producer, in the question's thread. */
const asProducer =
  (question: { readonly questionId: string; readonly thread: string | null }) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      withInvocation({
        participant: agentLoopProducer,
        scope: question.thread === null ? {} : { thread: question.thread },
        correlationId: `question-notification:${question.questionId}`.slice(0, 200),
      }),
      Effect.provideService(CallerGrant, undefined),
    )

/** The inbox notice of an asked question: one row per recipient and question, opened when asked and closed when it settles. */
export class QuestionNotices {
  /** One question is one row per recipient: asking the same question id again updates that row instead of stacking another. */
  static readonly dedupeKey = (id: string, participant: string): string => `question:${id}:${participant}`.slice(0, 400)

  /**
   * One neutral event, published as the agent-loop producer: a center stores it if one is loaded, and nothing happens
   * when it is not, so asking a question never depends on the inbox. The questions table stays the source of truth for
   * the answer.
   */
  static readonly publish = (question: AskedQuestion): Effect.Effect<PublishReceipt, never, Kernel> =>
    Effect.gen(function* () {
      const dedupeKey = QuestionNotices.dedupeKey(question.key ?? question.questionId, question.participant)
      const questionId = question.questionId.slice(0, 200)
      const occurredAt = question.at ?? (yield* Clock.currentTimeMillis)
      const subject = {
        kind: 'question',
        id: questionId,
        ...(question.thread === null ? {} : { thread: question.thread }),
      }
      return yield* NotificationKinds.publish({
        kind: questionAskedKind,
        payload: {
          questionId,
          choices: question.choices.slice(0, 20).map(choice => choice.slice(0, 80)),
        },
        audience: { _tag: 'Participant', participant: question.participant },
        // Each publish of a row is its own event: the row's key folds them into one row, a repeated event id would drop it.
        eventId: (question.key === undefined ? dedupeKey : `${dedupeKey}@${occurredAt}`).slice(0, 200),
        dedupeKey,
        subject,
        title: question.title.slice(0, 200),
        body: question.body.slice(0, 2_000),
        occurredAt,
      }).pipe(asProducer(question))
    })

  /**
   * Closes a question's row once the question settles (answered, skipped, withdrawn or expired), so the inbox stops counting
   * it as open and a later wait in its thread shows its own row. Like `publish`, nothing happens without a center.
   */
  static readonly resolve = (question: {
    readonly participant: string
    readonly questionId: string
    readonly key?: string
    readonly at?: number
    readonly thread: string | null
  }) =>
    Effect.gen(function* () {
      return yield* NotificationKinds.resolve({
        kind: questionAskedKind,
        dedupeKey: QuestionNotices.dedupeKey(question.key ?? question.questionId, question.participant),
        resolution: 'resolved',
        resolvedAt: question.at ?? (yield* Clock.currentTimeMillis),
      }).pipe(asProducer(question))
    })
}

/**
 * A thread's remembered route can no longer run (its account was removed, or its model retired) and a turn nobody named
 * a route for was refused on it (owner 2026-12-16, Q-B). One row per thread: the payload names the thread and the lost
 * route, so the row opens that thread, where its model picker sets a new one.
 */
const routeLostKind = NotificationKinds.define({
  id: 'agent.routeLost',
  title: 'A thread lost its model',
  version: 1,
  producer: 'agent-loop',
  severity: 'failed',
  payload: Schema.Struct({
    threadId: Schema.String.check(Schema.isMaxLength(200)),
    model: Schema.String.check(Schema.isMaxLength(200)),
    account: Schema.NullOr(Schema.String.check(Schema.isMaxLength(200))),
    reason: RouteLoss,
  }),
})

/** The route notices the center accepts from this producer, registered by whoever composes it with the center. */
export const routeNotificationKinds: ReadonlyArray<{
  readonly kind: NotificationKind<unknown>
  readonly owner: { readonly id: string; readonly kind: Participant['kind']; readonly installation: string | null }
}> = [{ kind: routeLostKind, owner: { ...agentLoopProducer, installation: null } }]

/** What one refused turn on a lost route says, and the thread it names. */
export interface LostRoute {
  readonly threadId: string
  readonly threadTitle: string
  readonly model: string
  readonly account: string | null
  readonly reason: RouteLoss
  readonly hint: string
}

/** One thread is one row: a later refusal on the same thread updates it instead of stacking another. */
const routeLostDedupeKey = (threadId: string): string => `agent.routeLost:${threadId}`.slice(0, 400)

/** Publishes the lost route to the people of its thread; nothing happens without a center, and the refusal stands either way. */
export const publishLostRoute = Effect.fn('lost route publish')(function* (lost: LostRoute): Effect.fn.Return<PublishReceipt, never, Kernel> {
  const dedupeKey = routeLostDedupeKey(lost.threadId)
  const why = lost.reason === 'account-removed' ? `its account ${lost.account ?? ''} was removed` : `${lost.model} is no longer offered`
  return yield* NotificationKinds.publish({
    kind: routeLostKind,
    payload: { threadId: lost.threadId.slice(0, 200), model: lost.model.slice(0, 200), account: lost.account?.slice(0, 200) ?? null, reason: lost.reason },
    audience: { _tag: 'Thread', thread: lost.threadId },
    eventId: `${dedupeKey}:${lost.model}:${lost.account ?? ''}:${lost.reason}`.slice(0, 200),
    dedupeKey,
    subject: { kind: 'thread', id: lost.threadId.slice(0, 200), label: lost.threadTitle.slice(0, 200) || lost.threadId.slice(0, 200), thread: lost.threadId },
    title: `${lost.threadTitle || lost.threadId} lost its model: ${why}`.slice(0, 200),
    body: lost.hint.slice(0, 2_000),
    occurredAt: yield* Clock.currentTimeMillis,
  }).pipe(
    withInvocation({ participant: agentLoopProducer, scope: { thread: lost.threadId }, correlationId: `route-lost:${lost.threadId}`.slice(0, 200) }),
    Effect.provideService(CallerGrant, undefined),
  )
})
