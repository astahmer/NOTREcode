import { CurrentInvocation, isStreamingOperation, type KernelShape } from '@maocode/kernel'
import { type HttpStream, httpStreamPrefix, httpStreams } from '@maocode/runtime-contracts/http-streams'
import { Effect, Option, Schema, Sink, Stream } from 'effect'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'
import type { MountedRoute } from './server.ts'

/** The URL is the credential the operation checks: the route runs it as a service, never as a person. */
const linkInvocation = { participant: { id: 'http-stream-link', kind: 'service' as const }, scope: {}, correlationId: 'http-stream-link' }

const refuse = (status: number, error: string) => HttpServerResponse.jsonUnsafe({ error }, { status })

/** What the route reads of a refusal before the first byte: its tag, and the reason, message and hint when it has them. */
const Refusal = Schema.Struct({
  _tag: Schema.String,
  reason: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})
const readRefusal = Schema.decodeUnknownOption(Refusal)

/** The status the declaration gives a refusal by `<Tag>.<reason>` then `<Tag>`; an unknown operation is 404, else 502. */
const refusalOf = (declared: HttpStream, error: unknown) =>
  Option.match(readRefusal(error), {
    onNone: () => refuse(502, 'the stream could not start'),
    onSome: refusal => {
      const status =
        refusal._tag === 'ResolutionError' || refusal._tag === 'UnknownOperation'
          ? 404
          : ((refusal.reason === undefined ? undefined : declared.statuses?.[`${refusal._tag}.${refusal.reason}`]) ?? declared.statuses?.[refusal._tag] ?? 502)
      const words = refusal.message === undefined ? `the stream could not start (${refusal._tag})` : `${refusal.message}. ${refusal.hint ?? ''}`.trim()
      return refuse(status, words)
    },
  })

/** One element of the body: bytes as they are, text as UTF-8. */
const Chunk = Schema.Union([Schema.Uint8Array, Schema.String])
const encoder = new TextEncoder()
const readChunk = Schema.decodeUnknownEffect(Chunk)
const isText = Schema.is(Schema.String)
const chunkOf = (element: typeof Chunk.Type) => (isText(element) ? encoder.encode(element) : element)

/**
 * `GET /plugins/<plugin>/<path>/<rest>?<query>`: the byte streams plugins declare (`contributeHttpStream`), looked up in
 * the generation serving the request, so a plugin loaded, reloaded or turned off changes the routes without a restart.
 * The first bytes are awaited before answering, so a stale link or a stream that cannot start is a 4xx/5xx with its
 * reason; after that the bytes flow until the viewer goes away, which interrupts the stream. 404 for a stream nobody
 * declares.
 */
export const httpStreamsRoute = (options: { readonly kernel: KernelShape }): MountedRoute => ({
  prefix: httpStreamPrefix,
  app: Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.method !== 'GET') return refuse(405, 'GET only')
    const [pathname = '', query = ''] = request.url.split('?')
    const [plugin = '', path = '', ...rest] = pathname.slice(httpStreamPrefix.length).split('/')
    const declared = (yield* options.kernel.invoke(httpStreams, {}).pipe(Effect.orElseSucceed((): ReadonlyArray<HttpStream> => []))).find(
      stream => stream.plugin === plugin && stream.path === path,
    )
    if (declared === undefined) return refuse(404, `no plugin serves ${httpStreamPrefix}${plugin}/${path}: \`mao ops run http.streams\` lists the streams`)
    const params = new URLSearchParams(query)
    const remainder = rest.map(segment => decodeURIComponent(segment)).join('/')
    const fields = Object.fromEntries(
      (declared.query ?? []).flatMap(name => Option.toArray(Option.fromNullishOr(params.get(name))).map(value => [name, value])),
    )
    const raw = declared.param === undefined ? fields : { ...fields, [declared.param]: remainder }
    const by = declared.contentType.by === undefined ? undefined : params.get(declared.contentType.by)
    const contentType = (by === null || by === undefined ? undefined : declared.contentType.values?.[by]) ?? declared.contentType.default

    const operation = yield* Effect.result(options.kernel.operation(declared.operation))
    if (operation._tag === 'Failure' || !isStreamingOperation(operation.success))
      return refuse(404, `${declared.operation}, which ${plugin} declares for this URL, is not a stream this server serves`)
    const stream = operation.success
    const input = yield* Effect.result(Schema.decodeUnknownEffect(stream.input)(raw))
    if (input._tag === 'Failure') return refuse(400, `this URL does not carry what ${declared.operation} needs: ${input.failure.message}`)

    const bytes = options.kernel.stream(stream, input.success).pipe(
      Stream.mapEffect(element => readChunk(element)),
      Stream.map(chunkOf),
    )
    return yield* Stream.peel(bytes, Sink.head()).pipe(
      Effect.map(([first, tail]) =>
        HttpServerResponse.stream(Option.match(first, { onNone: () => tail, onSome: chunk => Stream.concat(Stream.make(chunk), tail) }), {
          contentType,
          headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
        }),
      ),
      Effect.catch(error => Effect.succeed(refusalOf(declared, error))),
    )
  }).pipe(Effect.provideService(CurrentInvocation, linkInvocation), Effect.withSpan('http stream serve')),
})
