import { Clock, Duration, Effect, Stream } from 'effect'
import { HttpClient, HttpClientRequest, type HttpClientResponse } from 'effect/http'
import { HolderCalls } from './protocol.ts'
import { makeRedactor } from './redact.ts'
import { requestFault } from './rules.ts'
import { type KeyAnswer, type KeyRequest, KeyRequestRefused, type KeyUse } from './shapes.ts'
import type { HolderState } from './state.ts'

const answerLimit = 1_000_000
const patience = Duration.seconds(30)

type Reason = KeyRequestRefused['reason']

const hints = {
  'holder-missing': 'Ask the person who runs this machine to start the key holder.',
  stopped: 'A person stopped all use of keys. Only they can enable it again, with the holder’s `resume` command.',
  'unknown-key': 'List the keys there are with `notre secrets keys`, or ask the person to add this one.',
  'not-allowed': 'See what the key allows with `notre secrets keys`. Only a person can allow more.',
  'too-many': 'Wait a minute, then send it again.',
  unreachable: 'Check the address and that the service is up. The request may have arrived: look before you repeat one that changes something.',
  redirect: 'Send the request to the final address, if the key allows it.',
  'answer-withheld': 'The request was sent. Ask for a smaller or a plain text answer.',
  storage: 'Ask the person who runs the key holder to check its folder and its free disk space.',
} satisfies Record<Reason, string>

const refusal = (reason: Reason, message: string) => new KeyRequestRefused({ reason, message, hint: hints[reason] })

/** What the log says of an address: host and path, never the query. */
const placeOf = (text: string) => {
  const url = URL.canParse(text) ? new URL(text) : null

  return { host: url === null ? '?' : url.host.slice(0, 200), path: url === null ? '?' : url.pathname.slice(0, 500) }
}

/** The whole answer as text, or a refusal: a cut or packed answer could carry a part of the key past the redaction. */
const readText = Effect.fn('key answer read')(function* (response: HttpClientResponse.HttpClientResponse) {
  if ((response.headers['content-encoding'] ?? 'identity') !== 'identity') return yield* refusal('answer-withheld', 'the service sent a packed answer')
  const chunks: Array<Uint8Array> = []
  let size = 0
  yield* response.stream.pipe(
    Stream.mapError(() => refusal('unreachable', 'the answer broke off')),
    Stream.runForEach(chunk => {
      size += chunk.length
      chunks.push(chunk)

      return size > answerLimit ? Effect.fail(refusal('answer-withheld', 'the answer is too long')) : Effect.void
    }),
  )
  const bytes = new Uint8Array(size)
  chunks.reduce((offset, chunk) => {
    bytes.set(chunk, offset)

    return offset + chunk.length
  }, 0)
  const text = new TextDecoder().decode(bytes)

  // A NUL or an unreadable byte means a wide encoding or a file: the key would sit in it with gaps.
  return /[\0\uFFFD]/u.test(text) ? yield* refusal('answer-withheld', 'the answer is not text') : text
})

/**
 * Sends requests with keys the caller never sees. The order is the promise: the stop, the key's list and the rate come
 * first, then the log line, and only then does the request leave. Every refusal has a fixed text and is logged too.
 */
export const makeHolder = Effect.fn('key holder make')(function* (state: HolderState) {
  const http = yield* HttpClient.HttpClient
  const sentAt = new Map<string, ReadonlyArray<number>>()
  let count = 0

  const send = (
    input: typeof KeyRequest.Type,
    key: { readonly value: string; readonly header: string; readonly prefix: string },
    redact: (text: string) => string,
  ) =>
    Effect.gen(function* () {
      // Asked again at the last moment: a stop may have come since the first look. What has left finishes.
      if (yield* state.stopped) return yield* refusal('stopped', 'all use of keys is stopped')
      const response = yield* HttpClientRequest.make(input.method)(input.url).pipe(
        request => (input.body === undefined ? request : HttpClientRequest.bodyText(request, input.body, input.contentType ?? 'application/json')),
        HttpClientRequest.setHeaders({
          accept: input.accept ?? '*/*',
          'accept-encoding': 'identity',
          'user-agent': 'key-holder',
          [key.header]: `${key.prefix}${key.value}`,
        }),
        http.execute,
        // The client's error holds the request, key included.
        Effect.mapError(() => refusal('unreachable', 'the service did not answer')),
      )
      if (response.status >= 300 && response.status < 400 && response.status !== 304)
        return yield* refusal('redirect', 'the service answered with another address, and a key is never sent on')
      const body = yield* readText(response)
      const contentType = response.headers['content-type']
      const answer: KeyAnswer = { status: response.status, contentType: contentType === undefined ? null : redact(contentType), body: redact(body) }

      return answer
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({ duration: patience, orElse: () => Effect.fail(refusal('unreachable', 'the service took too long')) }),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    )

  const allowed = (input: typeof KeyRequest.Type, now: number) =>
    Effect.gen(function* () {
      if (yield* state.stopped) return yield* refusal('stopped', 'all use of keys is stopped')
      const key = (yield* state.keys).find(each => each.name === input.key)
      if (key === undefined) return yield* refusal('unknown-key', `there is no key called ${input.key}`)
      const fault = requestFault(key.grant, input)
      if (fault !== null) return yield* refusal('not-allowed', fault)
      const recent = (sentAt.get(key.name) ?? []).filter(at => at > now - 60_000)
      if (recent.length >= key.grant.perMinute) return yield* refusal('too-many', `this key allows ${key.grant.perMinute} requests a minute`)
      sentAt.set(key.name, [...recent, now])

      return { name: key.name, value: key.value, header: key.grant.header, prefix: key.grant.prefix }
    })

  const request = (input: typeof KeyRequest.Type & { readonly run: string }) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis
      count += 1
      const use = { id: `${at}-${count}`, at, key: input.key, run: input.run, method: input.method, ...placeOf(input.url) }
      const record = (outcome: KeyUse['outcome'], status: number | null, reason: Reason | null) =>
        Effect.flatMap(Clock.currentTimeMillis, now => state.record({ ...use, at: now, outcome, status, reason }))
      const refused = (error: KeyRequestRefused) => Effect.andThen(record('refused', null, error.reason), Effect.fail(error))

      const key = yield* allowed(input, at).pipe(Effect.catch(refused))
      const redact = makeRedactor(key)
      yield* record('sent', null, null)
      const answer = yield* send(input, key, redact).pipe(Effect.catch(refused))
      yield* record('answered', answer.status, null)

      return answer
    }).pipe(Effect.catchDefect(() => Effect.fail(refusal('storage', 'the key holder failed'))))

  return HolderCalls.of({
    request,
    overview: ({ limit }) =>
      Effect.all({ stopped: state.stopped, keys: Effect.map(state.keys, keys => keys.map(({ name, grant }) => ({ name, grant }))), uses: state.uses(limit) }),
    stop: () => state.stop,
  })
})
