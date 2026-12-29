import { OperationDenied } from '@notrecode/kernel/errors'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { sharedPanelsSet } from '@notrecode/runtime-contracts/shared-panel-feed'
import { type ConnectionStatus, Disconnected } from '@notrecode/transport/client'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Latch, Schema, Stream, SubscriptionRef } from 'effect'

type SetInput = typeof sharedPanelsSet.input.Type
const isSetInput = Schema.is(sharedPanelsSet.input)

/** What the next `sharedPanels.set` of a device meets. */
type Mishap = 'answer-lost' | 'cut-before'

/**
 * A browser tab on a real kernel, with a connection a test can cut and join. It does what the client of a browser does: a
 * call in flight fails as `Disconnected`, a new one waits for the connection and then goes out, and a stream asks again.
 */
export const makeDevice = Effect.fnUntraced(function* (
  kernel: KernelShape,
  options: {
    readonly as?: Invocation
    readonly connected?: boolean
    /** Not the owner of the server, who is never told that an operation is missing, only that it is not served. */
    readonly guest?: boolean
    /** The operations the credential of this device may not call. */
    readonly withheld?: ReadonlyArray<string>
  } = {},
) {
  const as = options.as ?? human('alice')
  const status = yield* SubscriptionRef.make<ConnectionStatus>(options.connected === false ? 'reconnecting' : 'connected')
  /** The watches this device has open on the kernel now. */
  const watches = yield* SubscriptionRef.make(0)
  const elements = yield* Latch.make(true)
  const sent: Array<SetInput> = []
  const sentCount = yield* SubscriptionRef.make(0)
  let next: Mishap | undefined

  const until = (connected: boolean) =>
    SubscriptionRef.changes(status).pipe(
      Stream.filter(now => (now === 'connected') === connected),
      Stream.runHead,
      Effect.asVoid,
    )
  const lost = new Disconnected({ message: 'the connection dropped' })
  const cut = SubscriptionRef.set(status, 'reconnecting')

  /** Answers as `ensureExposed` of the transport does. */
  const served = Effect.fnUntraced(function* (operationId: string) {
    const denied = new OperationDenied({ operationId, by: 'transport', reason: `${operationId} is not exposed by this server` })
    if (options.withheld?.includes(operationId)) return yield* denied
    if (options.guest) yield* kernel.operation(operationId).pipe(Effect.mapError(() => denied))
  })

  const client = KernelClient.of({
    participant: as.participant,
    invoke: (operation, input) =>
      Effect.gen(function* () {
        const mishap = isSetInput(input) ? next : undefined
        if (mishap !== undefined) next = undefined
        if (mishap === 'cut-before') yield* cut
        yield* until(true)
        if (isSetInput(input)) {
          sent.push(input)
          yield* SubscriptionRef.set(sentCount, sent.length)
        }
        yield* served(operation.id)
        const answer = kernel.invoke(operation, input).pipe(withInvocation(as))
        if (mishap === 'answer-lost') {
          yield* answer
          yield* cut
          return yield* lost
        }
        return yield* Effect.raceFirst(Effect.andThen(until(false), Effect.fail(lost)), answer)
      }),
    invokeById: (operation, input) =>
      until(true).pipe(Effect.andThen(served(operation)), Effect.andThen(kernel.invokeEncoded(operation, input).pipe(withInvocation(as)))),
    stream: (operation, input) => {
      const open = Stream.unwrap(
        Effect.as(
          Effect.andThen(
            served(operation.id),
            Effect.acquireRelease(
              SubscriptionRef.update(watches, count => count + 1),
              () => SubscriptionRef.update(watches, count => count - 1),
            ),
          ),
          kernel.stream(operation, input).pipe(
            Stream.provideService(CurrentInvocation, as),
            Stream.tap(() => elements.await),
          ),
        ),
      )
      return SubscriptionRef.changes(status).pipe(Stream.switchMap(now => (now === 'connected' ? open : Stream.never)))
    },
    generations: kernel.generations,
    status: SubscriptionRef.changes(status),
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

  return {
    client,
    sent,
    cut,
    /** Joins again, once the cut a lost call causes has happened. */
    join: Effect.andThen(until(false), SubscriptionRef.set(status, 'connected')),
    meets: (mishap: Mishap) =>
      Effect.sync(() => {
        next = mishap
      }),
    /** Holds what the watches bring until the `release`. */
    hold: elements.close,
    release: elements.open,
    /** Waits until this many calls to set went out. */
    calls: (count: number) =>
      SubscriptionRef.changes(sentCount).pipe(
        Stream.filter(now => now === count),
        Stream.runHead,
        Effect.asVoid,
      ),
    watching: (count: number) =>
      SubscriptionRef.changes(watches).pipe(
        Stream.filter(now => now === count),
        Stream.runHead,
        Effect.asVoid,
      ),
  }
})

export type Device = Effect.Success<ReturnType<typeof makeDevice>>
