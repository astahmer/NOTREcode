import { type Duration, Effect, identity, Option, type Redacted, Schema } from 'effect'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { ListAnswer, protocolHeader, protocolVersion, results, WorkCommand } from './contract.ts'

/** The service did not do it. `status` is absent when no answer came, so the command may or may not have run. */
class WorkServiceFailed extends Schema.TaggedError<WorkServiceFailed>()('WorkServiceFailed', {
  message: Schema.String,
  hint: Schema.String,
  status: Schema.optionalKey(Schema.Int),
}) {}

/** The machine itself: the only place where a token may travel without encryption. */
const here = new Set(['localhost', '127.0.0.1', '[::1]'])
export const isWorkServiceAddress = (address: string) => {
  const url = URL.parse(address)

  return url !== null && (url.protocol === 'https:' || (url.protocol === 'http:' && here.has(url.hostname)))
}

const encodeCommand = Schema.encodeSync(WorkCommand)
const Problem = Schema.Struct({ message: Schema.String, hint: Schema.String })

export const makeWorkService = Effect.fnUntraced(function* (input: {
  /** One workspace's root, e.g. `https://<host>/workspaces/<name>`: https, or http on localhost. */
  readonly url: string
  /** Absent only to join: the answer to `Join` is the token. */
  readonly token?: Redacted.Redacted
  readonly timeout?: Duration.Input
}) {
  if (!isWorkServiceAddress(input.url))
    return yield* new WorkServiceFailed({
      message: 'The address of a work service starts with https://.',
      hint: 'Use the https address the maintainer gave you. Plain http works only for a service on this computer (localhost).',
    })
  const client = yield* HttpClient.HttpClient

  const ask = <S extends Schema.Codec<unknown, unknown>>(what: string, schema: S, request: HttpClientRequest.HttpClientRequest) =>
    Effect.gen(function* () {
      const response = yield* client.execute(
        request.pipe(
          HttpClientRequest.setHeader(protocolHeader, protocolVersion),
          input.token === undefined ? identity : HttpClientRequest.bearerToken(input.token),
        ),
      )
      if (response.status === 200) return yield* HttpClientResponse.schemaBodyJson(schema)(response)
      const problem = yield* HttpClientResponse.schemaBodyJson(Problem)(response).pipe(Effect.option)

      return yield* new WorkServiceFailed({
        status: response.status,
        ...Option.getOrElse(problem, () => ({
          message: `The work service answered ${String(response.status)} to ${what}.`,
          hint: 'Try again later. If it goes on, tell the maintainer of this list.',
        })),
      })
    }).pipe(
      Effect.timeout(input.timeout ?? '15 seconds'),
      Effect.catchIf(
        error => error._tag !== 'WorkServiceFailed',
        error =>
          Effect.fail(
            new WorkServiceFailed({
              message: `The work service at ${input.url} did not answer ${what}: ${error.message}`,
              hint: 'Check the address and the connection, then send it again: a repeated take with the same operation id never takes twice.',
            }),
          ),
      ),
      Effect.withSpan('work service ask', { attributes: { command: what } }),
    )

  return {
    send: <C extends WorkCommand>(command: C) => {
      // Taken apart, so the tag keeps the command's own type and picks that command's answer.
      const { _tag: tag }: { readonly _tag: C['_tag'] } = command

      return ask(tag, results[tag], HttpClientRequest.post(`${input.url}/command`).pipe(HttpClientRequest.bodyJsonUnsafe(encodeCommand(command))))
    },
    list: (since?: string) =>
      ask('list', ListAnswer, HttpClientRequest.get(`${input.url}/list`).pipe(HttpClientRequest.setUrlParams(since === undefined ? {} : { since }))),
  }
})
