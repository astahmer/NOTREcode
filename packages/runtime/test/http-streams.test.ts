import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute, defineOperation, definePlugin, makeKernel } from '@maocode/kernel'
import { contributeHttpStream, httpStreams, httpStreamsBase } from '@maocode/runtime-contracts/http-streams'
import { makeNodeHttpServer } from '@maocode/transport'
import { Effect, Schema, Stream } from 'effect'
import { HttpServer } from 'effect/http'
import { httpStreamsRoute } from '../src/http-streams-mount.ts'

/**
 * `GET /plugins/<plugin>/<path>/…`: a byte stream a plugin declares as data (`contributeHttpStream`), served on the web
 * app's origin by one generic route (plans/09 "External plugins X10"). The operation is the gate: it checks the
 * credential the URL carries, and its refusals keep the status the declaration gives them.
 */
class TapeRefused extends Schema.TaggedError<TapeRefused>()('TapeRefused', {
  reason: Schema.Literals(['bad-token', 'jammed']),
  message: Schema.String,
  hint: Schema.String,
}) {}

const tapePlay = defineOperation({
  id: 'tape.play',
  kind: 'stream',
  description: 'Plays one tape as bytes, for a holder of its token. Read-only.',
  input: Schema.Struct({ tapeId: Schema.String, token: Schema.String }),
  output: Schema.Uint8Array,
  error: TapeRefused,
})

const encoder = new TextEncoder()

const tape = (declared: boolean) =>
  definePlugin({
    id: 'tape',
    version: declared ? '1' : '2',
    operations: [tapePlay],
    setup: Effect.succeed([
      contribute(tapePlay).impl({
        name: 'tape',
        run: input =>
          input.token !== 'ok'
            ? Stream.fail(new TapeRefused({ reason: 'bad-token', message: 'that token opens no tape', hint: 'Ask tape.link for a fresh one.' }))
            : input.tapeId === 'jammed'
              ? Stream.fail(new TapeRefused({ reason: 'jammed', message: 'the tape is jammed', hint: 'Eject it.' }))
              : Stream.make(encoder.encode(`side ${input.tapeId}:`), encoder.encode(' hello')),
      }),
      ...(declared
        ? [
            contributeHttpStream({
              plugin: 'tape',
              entries: [
                {
                  plugin: 'tape',
                  path: 'play',
                  operation: 'tape.play',
                  description: 'A tape, as bytes.',
                  param: 'tapeId',
                  query: ['token'],
                  contentType: { default: 'audio/mpeg', by: 'format', values: { ogg: 'audio/ogg' } },
                  statuses: { 'TapeRefused.bad-token': 403 },
                },
              ],
            }),
          ]
        : []),
    ]),
  })

/** What the runtime's own plugin serves: the operation and its empty base. */
const runtime = definePlugin({ id: 'runtime', version: '1', operations: [httpStreams], setup: Effect.succeed([httpStreamsBase]) })

const get = (url: string) =>
  Effect.promise(async () => {
    const response = await fetch(url)
    return { status: response.status, type: response.headers.get('content-type'), body: await response.text() }
  })

describe('plugin HTTP streams', () => {
  it.live('serve a declared stream on its path, refuse with the status the plugin declares, and follow the plugins loaded', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([runtime, tape(true)])
      const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
      yield* server.serve(httpStreamsRoute({ kernel }).app)
      const base = `${HttpServer.formatAddress(server.address)}/plugins/tape/play`

      const played = yield* get(`${base}/A?token=ok`)
      assert.deepStrictEqual(played, { status: 200, type: 'audio/mpeg', body: 'side A: hello' })
      assert.strictEqual((yield* get(`${base}/A?token=ok&format=ogg`)).type, 'audio/ogg', 'the content type the query names')

      const refused = yield* get(`${base}/A?token=nope`)
      assert.strictEqual(refused.status, 403, 'a refusal keeps the status its tag and reason are declared with')
      assert.include(refused.body, 'Ask tape.link for a fresh one.')
      assert.strictEqual((yield* get(`${base}/jammed?token=ok`)).status, 502, 'an undeclared refusal is a bad gateway')
      assert.strictEqual((yield* get(`${base}/A`)).status, 400, 'the operation’s own Schema decides what the URL must carry')
      assert.strictEqual((yield* get(`${HttpServer.formatAddress(server.address)}/plugins/tape/rewind/A?token=ok`)).status, 404)

      // A new generation without the declaration: the route is gone with it, no restart.
      yield* kernel.reload([runtime, tape(false)])
      assert.strictEqual((yield* get(`${base}/A?token=ok`)).status, 404)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
