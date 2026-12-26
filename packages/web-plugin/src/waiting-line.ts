import type { TransportClient } from '@notrecode/transport/client'
import { Clock, Effect, Latch, Scope, Stream } from 'effect'
import { Connection, KernelClient } from './client.ts'

/**
 * How many reads of the line are out at once. Agreed with the owner of the connection's order (plans/work/responsive.md):
 * the server answers calls one after the other, so a read a person waits for never stands behind more than these. Few
 * while a thread's text is still missing after `patience`; more once it is shown, or a late server gets them drop by drop.
 */
const places = { textMissing: 4, textShown: 12 }

/** How long the line waits for a thread's first messages, and how long one read without an answer keeps its place. */
export const patience = 2_000

/** A subscription that says nothing yet (`fromNow`) has been sent all the same: it gives its place back this soon. */
const quietWatch = 250

/** The hold a page starts with, until its first thread says it opens or the shell says there is none. */
export const pageOpens = 'page'

interface Waiter {
  readonly turn: Latch.Latch
  /** The read and its input. The connection sends identical reads once while one is on its way, so they leave together. */
  readonly same: string | undefined
  state: 'waits' | 'placed' | 'left'
}

const makeLine = () => {
  const holds = new Map<string, number | undefined>([[pageOpens, undefined]])
  const waiting: Array<Waiter> = []
  /** The reads that hold a place. */
  const out = new Set<string>()
  let taken = 0
  /** The threads whose first messages were not here in time. */
  const overdue = new Set<string>()
  const threads = new Set<string>()

  /** Lets go without a place of their own the reads that a read with one answers as well. */
  const joinThose = (same: string): void => {
    for (const waiter of waiting.filter(each => each.same === same)) {
      waiting.splice(waiting.indexOf(waiter), 1)
      waiter.state = 'left'
      waiter.turn.openUnsafe()
    }
  }

  const advance = (): void => {
    while (holds.size === 0 && taken < (overdue.size > 0 ? places.textMissing : places.textShown)) {
      const next = waiting.shift()
      if (next === undefined) return
      taken += 1
      next.state = 'placed'
      next.turn.openUnsafe()
      if (next.same === undefined) continue
      out.add(next.same)
      joinThose(next.same)
    }
  }

  const leave = (waiter: Waiter): void => {
    if (waiter.state === 'waits') waiting.splice(waiting.indexOf(waiter), 1)
    if (waiter.state === 'placed') {
      taken -= 1
      if (waiter.same !== undefined) out.delete(waiter.same)
    }
    waiter.state = 'left'
    advance()
  }

  /** Opens the line for `waiter` once each thread it waits for is past its time, however busy the server is. */
  const openInTime = (waiter: Waiter) =>
    Effect.gen(function* () {
      while (waiter.state === 'waits') {
        const now = yield* Clock.currentTimeMillis
        // The page's own hold counts from the first read that waits, not from when this module loaded.
        if (holds.has(pageOpens) && holds.get(pageOpens) === undefined) holds.set(pageOpens, now + patience)
        for (const [key, until] of holds) {
          if (until === undefined || until > now) continue
          holds.delete(key)
          overdue.add(key)
        }
        advance()
        const latest = Math.max(...[...holds.values()].map(until => (until ?? now) - now))
        // Waiting for a place alone: a thread that opens meanwhile is still timed.
        yield* Effect.sleep(holds.size > 0 ? latest : patience)
      }
    })

  /** Waits for a place and answers how to give it back, which `after` ms or the end of the scope do as well. */
  const place = (after: number, same?: string) =>
    Effect.gen(function* () {
      const waiter: Waiter = { turn: Latch.makeUnsafe(false), same, state: 'waits' }
      const left = Effect.sync(() => leave(waiter))
      yield* Effect.addFinalizer(() => left)
      waiting.push(waiter)
      if (same !== undefined && out.has(same)) joinThose(same)
      advance()
      if (waiter.state === 'waits') yield* Effect.forkScoped(openInTime(waiter))
      yield* waiter.turn.await
      yield* Effect.forkScoped(Effect.andThen(Effect.sleep(after), left))

      return left
    })

  /** `shown`, for a view that says it with each message: after a lost connection the line waits for the thread's next one. */
  const release = (key: string): void => {
    for (const each of [pageOpens, key]) {
      holds.delete(each)
      overdue.delete(each)
    }
    advance()
  }

  /** The thread's first messages are here, it has none, or they failed: nothing waits for it any more. */
  const shown = (key: string): Effect.Effect<void> => Effect.sync(() => release(key))

  return {
    /** What the line waits for, and the threads on the page: it waits for them again after a lost connection (`signal-timing.ts`). */
    holds,
    threads,
    release,
    /** A thread opens (`key`: its panel and its id): the line waits for `shown`. */
    opens: (key: string): Effect.Effect<void> =>
      Effect.map(Clock.currentTimeMillis, now => {
        holds.delete(pageOpens)
        overdue.delete(pageOpens)
        holds.set(key, now + patience)
      }),
    shown,
    /** The page shows no thread. */
    noThread: shown(pageOpens),
    /** `same` names the read with its input. */
    read: <A, E, R>(call: Effect.Effect<A, E, R>, same: string): Effect.Effect<A, E, R> =>
      Effect.scopedWith(scope => Effect.andThen(Scope.provide(place(patience, same), scope), call)),
    watch: <A, E, R>(events: Stream.Stream<A, E, R>): Stream.Stream<A, E, R> =>
      // A view follows its changes before it reads, but the reads of that step show something: they take their places first.
      Stream.unwrap(
        Effect.yieldNow.pipe(
          Effect.andThen(place(quietWatch)),
          Effect.map(left => events.pipe(Stream.onFirst(() => left))),
        ),
      ),
  }
}

const sameRead = <I>(operation: string, input: I) => `${operation} ${JSON.stringify(input)}`

const lines = new WeakMap<TransportClient, ReturnType<typeof makeLine>>()

/** The page's one line, whichever copy of its connection asks. */
const lineOf = (client: TransportClient) => {
  const page = Connection.of(client)
  const line = lines.get(page) ?? makeLine()
  lines.set(page, line)

  return line
}

/**
 * The reads nobody waits for (a header's chips, the status bar, badges, folded strips) go out after the messages of the
 * thread being opened, in the order they were asked and a few at a time, so a page that opens on a busy Mac never puts a
 * hundred calls before the text the person came for. A read a person asks for, a question or an approval that waits for
 * them, their own messages and an older page they scroll to never enter the line.
 *
 * The line opens once every thread being opened has its first messages, an answer that it has none, or a failure; and
 * after `patience` whatever happened, still a few at a time.
 */
export const WaitingLine = {
  of: lineOf,
  /** `client`, whose reads and subscriptions wait their turn; writes never do, nor does anything while `asked` holds. */
  behind: (options: { readonly client: TransportClient; readonly asked?: () => boolean }): TransportClient => {
    const { client } = options
    const line = lineOf(client)
    const asked = options.asked ?? (() => false)

    return Connection.derived({
      base: client,
      derived: {
        ...client,
        invoke: (operation, input, request) => {
          const call = client.invoke(operation, input, request)

          return operation.kind === 'query' ? Effect.suspend(() => (asked() ? call : line.read(call, sameRead(operation.id, input)))) : call
        },
        invokeById: (operation, input, request) => {
          const call = client.invokeById(operation, input, request)

          return request?.readOnly === true ? Effect.suspend(() => (asked() ? call : line.read(call, sameRead(operation, input)))) : call
        },
        stream: (operation, input, stream) => {
          const events = client.stream(operation, input, stream)

          return Stream.suspend(() => (asked() ? events : line.watch(events)))
        },
      },
    })
  },
  /** A view's answers, read through a connection that waits its turn. */
  provided: <A, E, R>(answers: Stream.Stream<A, E, R>): Stream.Stream<A, E, Exclude<R, KernelClient> | KernelClient> =>
    Stream.unwrap(KernelClient.use(client => Effect.succeed(Stream.provideService(answers, KernelClient, KernelClient.of(WaitingLine.behind({ client })))))),
}
