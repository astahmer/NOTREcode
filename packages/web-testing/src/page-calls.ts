import type { Page, WebSocketRoute } from '@playwright/test'
import { Effect, Option, Schedule, Schema } from 'effect'

const decodeJoined = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ _tag: Schema.Literal('Joined'), id: Schema.String, calls: Schema.Array(Schema.Json) })),
)

/** The calls one message of the page carries, each as the text it has when it leaves alone. */
export const callsOf = (message: string | Buffer): ReadonlyArray<string> =>
  Option.match(decodeJoined(String(message)), {
    onNone: () => [String(message)],
    onSome: joined => joined.calls.map(call => JSON.stringify(call)),
  })

/**
 * `route.onMessage` for a test that holds, drops or changes single calls: the page sends its reads joined, so a test that
 * looked for one in the message's text would act on every call beside it. Each call arrives here as a message of its own,
 * and the page hears that its joined message was taken, whatever the test does with the calls.
 */
export const onCalls = (route: WebSocketRoute, handle: (message: string | Buffer) => void): void =>
  route.onMessage(message => {
    const joined = decodeJoined(String(message))
    if (Option.isNone(joined)) return handle(message)
    for (const call of callsOf(message)) handle(call)
    route.send(JSON.stringify({ _tag: 'Taken', id: joined.value.id }))
  })

/** One call the page makes; the page sends several in one message, and each counts. */
const decodeCall = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ _tag: Schema.Literals(['Invoke', 'Stream']), id: Schema.String, operation: Schema.String, input: Schema.Unknown })),
)
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))

export interface Sent {
  readonly id: string
  readonly operation: string
  /** Its input as text: the same call made twice has the same. */
  readonly input: string
  readonly at: number
}

/** The page's connection: what it asks for, with the answers of the calls `held` names kept back until `release`. */
export const watchesCalls = Effect.fn('page calls watch')(function* (page: Page) {
  const sent: Array<Sent> = []
  const kept: Array<() => void> = []
  let held: (operation: string) => boolean = () => false
  yield* Effect.promise(() =>
    page.routeWebSocket(
      () => true,
      ws => {
        const server = ws.connectToServer()
        ws.onMessage(message => {
          const calls = callsOf(message).flatMap(text => Option.toArray(decodeCall(text)))
          for (const call of calls) sent.push({ id: call.id, operation: call.operation, input: JSON.stringify(call.input) ?? '', at: performance.now() })
          server.send(message)
        })
        server.onMessage(message => {
          const id = Option.getOrUndefined(decodeAnswer(message))?.id
          const operation = sent.findLast(call => call.id === id)?.operation
          if (operation !== undefined && held(operation)) kept.push(() => ws.send(message))
          else ws.send(message)
        })
      },
    ),
  )
  /** The page sent something, and nothing more for half a second. */
  const quiet = Effect.sync(() => performance.now() - (sent.at(-1)?.at ?? Number.POSITIVE_INFINITY) > 500).pipe(
    Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: still => still }),
  )

  return {
    sent,
    quiet,
    hold: (operations: (operation: string) => boolean) => void (held = operations),
    release: () => {
      held = () => false
      for (const send of kept.splice(0)) send()
    },
  }
})
