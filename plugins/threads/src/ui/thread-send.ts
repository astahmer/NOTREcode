import { Effect, Exit, Fiber, Option, Queue, Schema, Stream } from 'effect'
import { agentReads, ThreadModelRoute } from '@notrecode/web-plugin/agent-reads'
import { draftAnnotations } from '@notrecode/web-plugin/draft-annotations'
import { messagesSend } from '@notrecode/threads/follow-contracts'
import { loadChunk } from '@notrecode/web-plugin/chunk-load'
import { describeError } from '@notrecode/web-plugin/errors'
import { threadStarts } from '@notrecode/web-plugin/thread-starts'
import { Intent, KernelClient } from '@notrecode/web-plugin/client'
import { pageSettings } from '@notrecode/web-plugin/page-settings'
import type { Pending } from '@notrecode/threads/web/attachments'
import { ThreadViewMessage, type SendInput, type QueueInput, type SteerInput, ThreadViewPart } from './thread-view-part.ts'

const {
  correlated,
  naming,
  attachmentIo,
  unconfirmedChunk,
  startChunk,
  sendFailed,
  wentUnanswered,
  hostedElsewhere,
  routeSetting,
  decodeEffort,
  unconfirmedAfter,
} = ThreadViewPart.sending

/**
 * Claims the shared draft's revision before a send leaves (`drafts.claim`, its contract loaded with the first shared send):
 * `SentByOther` when another page sent it first, nothing to report otherwise. A server that cannot answer (no drafts
 * plugin, an older one) sends anyway: a missed claim costs a duplicate at worst, never a lost message. `queuing` is the
 * queued entry the claim was for, which then leaves the page.
 */
const claimFirst = (client: typeof KernelClient.Service, claim: SendInput['claim'], queuing?: string) =>
  claim === undefined
    ? Effect.succeed(Option.none<ThreadViewMessage>())
    : loadChunk(() => import('@notrecode/drafts/contracts')).pipe(
        Effect.flatMap(({ draftsClaim }) => client.invoke(draftsClaim, claim)),
        Effect.map(answer =>
          answer.claimed
            ? Option.none()
            : Option.some(ThreadViewMessage.SentByOther({ participant: answer.by, at: answer.at, ...(queuing === undefined ? {} : { queuing }) })),
        ),
        Effect.orElseSucceed(() => Option.none<ThreadViewMessage>()),
      )

/** Another page sent this draft first: this send carried nothing, so its annotations come back. */
const carried = (answer: ThreadViewMessage) => answer._tag !== 'SentByOther'

/** Says how far a send is, while it runs. */
type Tell = (message: ThreadViewMessage) => Effect.Effect<unknown>

/** What a send says while it runs, then its answer. */
const telling = <R>(send: (tell: Tell) => Effect.Effect<ThreadViewMessage, never, R>) =>
  Stream.callback<ThreadViewMessage, never, R>(queue =>
    send(message => Queue.offer(queue, message)).pipe(
      Effect.flatMap(answer => Queue.offer(queue, answer)),
      Effect.andThen(Queue.end(queue)),
    ),
  )

/** Stores a send's files, its row saying how many the server has; the message goes after them. */
const storeFiles = Effect.fnUntraced(function* (
  client: typeof KernelClient.Service,
  input: { readonly threadId: string; readonly files: ReadonlyArray<Pending>; readonly correlationId: string },
  tell: Tell,
) {
  const total = input.files.length
  if (total === 0) return []
  const onStored = (done: number) => tell(ThreadViewMessage.Uploading({ key: input.correlationId, done, total }))
  yield* onStored(0)
  const io = yield* attachmentIo

  return yield* io.uploadAttachments(client, { ...input, onStored })
})

class ThreadRouteUnconfirmed extends Schema.TaggedError<ThreadRouteUnconfirmed>()('ThreadRouteUnconfirmed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** How long a route write may stay unanswered before the saved setting is read instead, and how long that read may take. */
const routePatience = '5 seconds'
/** Reads of the saved setting before the send gives up on a write that never answers: 15 to 30 seconds while connected. */
const routeChecks = 3

// A thread setting can reach disk before the client receives its acknowledgement.
// Confirm the exact choice without replaying the write or the user's message.
export class ThreadRouteSave {
  /**
   * Saves `route` before the first turn. The write is never cut by a timer: interrupting a call cancels it on the
   * server, so a slow write would never land. While it runs unanswered, the saved setting is read every
   * `routePatience` of connected time; the send continues when the write answers or the setting matches the choice.
   * Time spent reconnecting does not count: a call waits for the connection, as the send did before.
   */
  static readonly beforeSend = Effect.fn('thread confirm route')(function* <R>(options: {
    readonly route: ThreadModelRoute
    readonly write: Effect.Effect<void, unknown, R>
    readonly read: Effect.Effect<unknown, unknown, R>
    /** Ends once the client is connected (at once when it already is). */
    readonly connected: Effect.Effect<void, never, R>
    /** The message is already in the thread: only the turn is missing. */
    readonly posted: boolean
  }) {
    const { route, write, read, connected } = options
    const saving = yield* Effect.forkDetach(write)
    const matches = (reply: Option.Option<unknown>) =>
      Option.exists(
        Option.flatMap(reply, Schema.decodeUnknownOption(ThreadModelRoute)),
        found => found.model === route.model && found.account === route.account && found.effort === route.effort,
      )
    const confirmed = Effect.gen(function* () {
      for (let check = 0; check < routeChecks; check++) {
        yield* connected
        yield* Effect.sleep(routePatience)
        yield* connected
        // A failed read is one more unconfirmed check: the write may still answer.
        const reply = yield* read.pipe(
          Effect.timeoutOption(routePatience),
          Effect.catch(() => Effect.succeed(Option.none())),
        )
        if (matches(reply)) return true
      }

      return false
    })
    // The write answering (or refusing) settles it; so does the setting read back. Interrupting the join leaves the write running.
    const settled = yield* Effect.raceFirst(Fiber.join(saving).pipe(Effect.as(true)), confirmed).pipe(Effect.onInterrupt(() => Fiber.interrupt(saving)))
    if (settled) return
    // Given up: a write landing later would set a route the person was told did not save.
    yield* Fiber.interrupt(saving)

    return yield* Effect.fail(
      new ThreadRouteUnconfirmed({
        message: 'Could not confirm the model, account and effort for this thread.',
        hint: options.posted ? 'Your message is in the thread; check the model, then send a follow-up to start the turn.' : 'Check the model, then send again.',
      }),
    )
  })
}

export class ThreadSend {
  static readonly send = (
    client: typeof KernelClient.Service,
    { threadId, text, agentId, model, effort, route, modelPicked, keepRoute, files, annotations, correlationId, claim, posted, workspace, settings }: SendInput,
  ) => {
    // A replay may have recorded none; the server takes no empty key.
    const idempotencyKey = correlationId === '' ? Intent.fresh() : correlationId
    const keptRoute = keepRoute ? route : null
    const drafted = settings === undefined || Object.keys(settings).length === 0 ? null : settings
    const inOneCall = posted !== true && workspace === undefined && drafted === null && keptRoute === null && !hostedElsewhere(threadId)
    const reasoningEffort = decodeEffort(effort)
    const turn = {
      threadId,
      idempotencyKey,
      ...(route === null ? {} : { route }),
      ...(route === null || modelPicked === undefined ? {} : { modelPicked }),
      ...(agentId === '' ? {} : { agent: agentId }),
      ...(model === '' ? {} : { model }),
      ...(Option.isNone(reasoningEffort) ? {} : { reasoningEffort: reasoningEffort.value }),
    }
    const started = (run: { readonly runId: string; readonly eventsFrom?: number | undefined }) =>
      ThreadViewMessage.StartedRun({ runId: run.runId, ...(run.eventsFrom === undefined ? {} : { eventsFrom: run.eventsFrom }) })
    const post = (tell: Tell) =>
      draftAnnotations.carry({
        ids: annotations ?? [],
        carried,
        send: Effect.fnUntraced(function* (taken) {
          const lost = yield* claimFirst(client, claim)
          if (Option.isSome(lost)) return lost.value
          const attached = yield* storeFiles(client, { threadId, files, correlationId }, tell)
          const parts = [...(text === '' ? [] : [{ _tag: 'Text' as const, text }]), ...attached]
          if (keptRoute !== null) {
            const settingsView = pageSettings.of()
            const target = { thread: threadId, key: routeSetting }
            yield* ThreadRouteSave.beforeSend({
              route: keptRoute,
              write: settingsView.setThread({ ...target, value: keptRoute }),
              read: Effect.suspend(() => settingsView.thread(target)),
              connected: client.status.pipe(
                Stream.filter(status => status === 'connected'),
                Stream.runHead,
                Effect.asVoid,
              ),
              posted: posted === true,
            }).pipe(Effect.provideService(KernelClient, client))
          }
          if (inOneCall) {
            const answer = yield* agentReads.of().prompt(client, { ...turn, parts, ...naming(taken) }, correlated(correlationId))
            const refused = 'refused' in answer
            yield* tell(ThreadViewMessage.PostedMessage({ key: correlationId, ...(refused ? {} : { seq: answer.seq }) }))

            return refused ? yield* sendFailed(answer.refused, true) : started(answer)
          }
          if (posted === true) return ThreadViewMessage.PostedMessage({ key: correlationId })
          const stored = yield* client.invoke(messagesSend, { thread: threadId, parts, idempotencyKey, ...naming(taken) }, correlated(correlationId))

          return ThreadViewMessage.PostedMessage({ key: correlationId, seq: stored.seq })
        }),
      })
    // The words land before the workspace work: a repository problem can fail the setup, never leave the message unsent.
    const start = (tell: Tell) =>
      Effect.gen(function* () {
        if (workspace !== undefined) {
          const creating = (active: boolean) => tell(ThreadViewMessage.CreatingWorkspace({ threadId, active }))
          const chunk = yield* startChunk
          yield* creating(true)
          yield* chunk.ThreadStart.createWorkspace(client, { threadId, ...workspace, correlationId }).pipe(Effect.ensuring(creating(false)))
        }
        if (drafted !== null) yield* startChunk.pipe(Effect.flatMap(chunk => chunk.ThreadStart.settle(client, { threadId, settings: drafted, correlationId })))

        return started(yield* agentReads.of().run(client, turn, correlated(correlationId)))
      })
    // However the send ends, the new thread's other readers stop waiting for where it begins.
    const settled = (exit: Exit.Exit<ThreadViewMessage>) =>
      Exit.isSuccess(exit) && exit.value._tag === 'PostedMessage'
        ? Effect.void
        : threadStarts.settle(threadId, Exit.isSuccess(exit) && exit.value._tag === 'StartedRun' ? exit.value.eventsFrom : undefined)
    const sent = telling(tell =>
      post(tell).pipe(
        Effect.catch(error => sendFailed(error, posted === true, posted === true ? '' : correlationId)),
        Effect.onExit(settled),
      ),
    )
    if (inOneCall) return sent
    return sent.pipe(
      Stream.flatMap(message =>
        message._tag === 'PostedMessage'
          ? Stream.concat(
              Stream.make(message),
              telling(tell =>
                start(tell).pipe(
                  Effect.catch(error => sendFailed(error, true)),
                  Effect.onExit(settled),
                ),
              ),
            )
          : Stream.make(message),
      ),
    )
  }

  static readonly steer = (
    client: typeof KernelClient.Service,
    { runId, threadId, text, files, annotations, mode, correlationId, claim }: typeof SteerInput.Type,
  ) =>
    draftAnnotations
      .carry({
        ids: annotations ?? [],
        carried,
        send: Effect.fnUntraced(function* (taken) {
          const lost = yield* claimFirst(client, claim)
          if (Option.isSome(lost)) return lost.value
          const attachments =
            files.length === 0 ? [] : yield* attachmentIo.pipe(Effect.flatMap(io => io.uploadAttachments(client, { threadId, files, correlationId })))
          const result = yield* agentReads.of().steer(
            client,
            {
              runId,
              text,
              mode,
              ...(attachments.length === 0 ? {} : { attachments }),
              ...naming(taken),
              ...(correlationId === '' ? {} : { idempotencyKey: correlationId }),
            },
            correlated(correlationId),
          )

          return ThreadViewMessage.Steered({
            runId: result.runId,
            delivered: result.delivered,
            messageId: result.messageId ?? '',
            mode: result.mode ?? mode,
          })
        }),
      })
      .pipe(Effect.catch(error => Effect.succeed(ThreadViewMessage.SteerFailed({ message: describeError(error), text }))))

  static readonly queueTurn = (client: typeof KernelClient.Service, { threadId, id, text, files, annotations, claim, place, again, withdraw }: QueueInput) => {
    if (withdraw === true)
      return Stream.fromEffect(
        unconfirmedChunk.pipe(
          Effect.flatMap(({ Unconfirmed }) => Unconfirmed.withdraw(client, { threadId, id })),
          Effect.timeout(unconfirmedAfter),
          Effect.orElseSucceed(() => 'unknown' as const),
          Effect.map(state => ThreadViewMessage.QueueWithdrawn({ threadId, id, state })),
        ),
      )
    const unanswered = (message: string) => ThreadViewMessage.QueueUnanswered({ threadId, id, message })
    const add = (tell: Tell) =>
      Effect.fnUntraced(
        function* (taken: ReadonlyArray<string>) {
          const lost = yield* claimFirst(client, claim, id)
          if (Option.isSome(lost)) return lost.value
          const attachments = yield* storeFiles(client, { threadId, files, correlationId: id }, tell)
          yield* agentReads.of().queue.add(
            client,
            {
              threadId,
              text,
              clientId: id,
              ...(attachments.length === 0 ? {} : { attachments }),
              ...naming(taken),
              ...(place === null ? {} : { place }),
            },
            correlated(id),
          )

          return ThreadViewMessage.QueuedMessage({ threadId, id })
        },
        // Not a failure to restore: the press may have arrived, and words back in the composer would be sent twice.
        Effect.catchIf(wentUnanswered, () => Effect.succeed(unanswered(''))),
      )
    const sent = (tell: Tell) =>
      again === true
        ? unconfirmedChunk.pipe(
            Effect.flatMap(({ Unconfirmed }) => Unconfirmed.find(client, { threadId, id })),
            Effect.matchEffect({
              onFailure: error => Effect.succeed(unanswered(`Not sent again, as the server did not say whether it has the message: ${describeError(error)}`)),
              onSuccess: found => (found.state === 'missing' ? add(tell)(annotations) : Effect.succeed(ThreadViewMessage.QueuedMessage({ threadId, id }))),
            }),
          )
        : draftAnnotations.carry({ ids: annotations, carried, send: add(tell) })

    return telling(tell =>
      sent(tell).pipe(
        Effect.catch(error => Effect.succeed(ThreadViewMessage.QueueFailed({ threadId, id, message: `Could not queue it: ${describeError(error)}` }))),
      ),
    )
  }
}
