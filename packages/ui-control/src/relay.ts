import { Deferred, type Duration, Effect, Stream } from 'effect'

/**
 * The server half of a paired surface's request channel, shared by every driver that reaches a running surface over the
 * surface's own connection (WebMCP's browser tab, the TUI MCP's terminal). One request at a time: a caller's `send` parks
 * it, the surface's follow (`offers`) is woken and gets its ticket, the surface claims it once and finishes it once. An idle
 * surface sends nothing: its follow waits on a signal, never on a timer. Who may follow, claim or call stays each driver's
 * own check, made around these calls.
 */

/** One parked request: the ticket the surface names, what the driver asked, and the answer the caller waits on. */
interface RelayRequest<Request, Answer, E> {
  readonly ticket: string
  readonly request: Request
  readonly gate: Deferred.Deferred<Answer, E>
  claimed: boolean
}

export interface Relay<Request, Answer, E> {
  /**
   * Parks one request and waits for the surface's answer: fails with `busy` while another is in flight and with `late`
   * once `within` passed. The request is released either way.
   */
  readonly send: (options: {
    readonly ticket: string
    readonly request: Request
    readonly within: Duration.Input
    readonly busy: E
    readonly late: E
  }) => Effect.Effect<Answer, E>
  /**
   * Each new ticket once, for the surface's follow. `live` runs before every wait and fails the follow when the pairing
   * stopped being valid; the follow ends once the relay ended.
   */
  readonly offers: <E2, R>(live: Effect.Effect<void, E2, R>) => Stream.Stream<string, E2, R>
  /** The request `ticket` names while it is the one in flight. */
  readonly request: (ticket: string) => RelayRequest<Request, Answer, E> | undefined
  /** Claims a request once: false when it was already claimed. */
  readonly claim: (request: RelayRequest<Request, Answer, E>) => boolean
  /** Answers a claimed request once: false when it was not claimed, or was already answered. */
  readonly finish: (options: { readonly request: RelayRequest<Request, Answer, E>; readonly answer: Answer }) => Effect.Effect<boolean>
  /** Ends the relay: every follow ends and the request in flight fails with `reason`. */
  readonly end: (reason: E) => Effect.Effect<void>
}

export const makeRelay = <Request, Answer, E>(): Relay<Request, Answer, E> => {
  let signal = Deferred.makeUnsafe<void>()
  let pending: RelayRequest<Request, Answer, E> | undefined
  let ended = false
  const wake = Effect.suspend(() => Deferred.succeed(signal, undefined))

  const send: Relay<Request, Answer, E>['send'] = options =>
    Effect.suspend(() => {
      if (pending !== undefined) return Effect.fail(options.busy)
      const parked: RelayRequest<Request, Answer, E> = {
        ticket: options.ticket,
        request: options.request,
        gate: Deferred.makeUnsafe<Answer, E>(),
        claimed: false,
      }
      pending = parked
      return wake.pipe(
        Effect.andThen(Deferred.await(parked.gate)),
        Effect.timeoutOrElse({ duration: options.within, orElse: () => Effect.fail(options.late) }),
        Effect.ensuring(
          Effect.sync(() => {
            if (pending === parked) pending = undefined
          }),
        ),
      )
    })

  const offers = <E2, R>(live: Effect.Effect<void, E2, R>): Stream.Stream<string, E2, R> =>
    Stream.unfold<string | undefined, string, E2, R>(undefined, offered =>
      Effect.gen(function* () {
        while (!ended) {
          yield* live
          // Armed before the check: a request parked between the two has already signalled it.
          signal = Deferred.makeUnsafe<void>()
          if (pending !== undefined && !pending.claimed && pending.ticket !== offered) return [pending.ticket, pending.ticket] as const
          yield* Deferred.await(signal)
        }

        return undefined
      }),
    )

  const request: Relay<Request, Answer, E>['request'] = ticket => (pending?.ticket === ticket ? pending : undefined)

  const claim: Relay<Request, Answer, E>['claim'] = parked => {
    if (parked.claimed) return false
    parked.claimed = true
    return true
  }

  const finish: Relay<Request, Answer, E>['finish'] = options =>
    options.request.claimed ? Deferred.succeed(options.request.gate, options.answer) : Effect.succeed(false)

  const end: Relay<Request, Answer, E>['end'] = reason =>
    Effect.gen(function* () {
      ended = true
      yield* wake
      if (pending !== undefined) yield* Deferred.fail(pending.gate, reason)
    })

  return { send, offers, request, claim, finish, end }
}
