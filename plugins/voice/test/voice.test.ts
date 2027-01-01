import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Effect, FileSystem, Path, Redacted, Ref, type Schema } from 'effect'
import { Base64 } from 'effect/encoding'
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { VoiceTranscribeFailed, voiceTranscribe } from '../src/contracts.ts'
import { voicePlugin } from '../src/plugin.ts'

/** Small ASCII WAV header and samples: enough bytes for multipart proof, and text-safe for the fixture server. */
const audioBytes = new TextEncoder().encode('RIFF$\u0000\u0000\u0000WAVEfmt \u0010\u0000\u0000\u0000datahello-voice-fixture')
const audioBase64 = Base64.encode(audioBytes)

interface Received {
  readonly method: string
  readonly path: string
  readonly authorization: string | undefined
  readonly body: string
}

/** A real transcription endpoint on an ephemeral port: records each request and answers as configured. */
const transcriptionServer = (options: { readonly status?: number; readonly answer?: Schema.Json } = {}) =>
  Effect.gen(function* () {
    const received = yield* Ref.make<ReadonlyArray<Received>>([])
    const app = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const path = request.url.split('?')[0] ?? ''
      const body = yield* request.text.pipe(Effect.orElseSucceed(() => ''))
      yield* Ref.update(received, rows => [...rows, { method: request.method, path, authorization: request.headers['authorization'], body }])
      if (request.method === 'POST' && path === '/v1/audio/transcriptions') {
        const status = options.status ?? 200
        if (status !== 200) return HttpServerResponse.jsonUnsafe({ error: { message: 'refused by fixture' } }, { status })
        return HttpServerResponse.jsonUnsafe(options.answer ?? { text: 'hello from voice' })
      }

      return HttpServerResponse.jsonUnsafe({ error: { message: 'not in the fixture' } }, { status: 404 })
    })
    const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
    yield* server.serve(app)

    return { url: HttpServer.formatAddress(server.address), received }
  })

const fixtureAudio = (name = 'clip.wav') =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-voice-' })
    const file = path.join(root, name)
    yield* fs.writeFile(file, audioBytes)

    return file
  })

const failureOf = <A, E>(exit: Effect.Effect<A, E>) =>
  Effect.flip(exit).pipe(
    Effect.map(error => {
      if (!(error instanceof VoiceTranscribeFailed)) throw new Error(`expected VoiceTranscribeFailed, got ${String(error)}`)
      return error
    }),
  )

const plainServer = (answer: Schema.Json) =>
  Effect.gen(function* () {
    const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
    yield* server.serve(Effect.succeed(HttpServerResponse.jsonUnsafe(answer)))

    return HttpServer.formatAddress(server.address)
  })

describe('voice.transcribe', () => {
  it.live('posts a file as multipart to the OpenAI-compatible endpoint with the resolved secret and returns the text', () =>
    Effect.gen(function* () {
      const server = yield* transcriptionServer({ answer: { text: 'dictated words' } })
      const file = yield* fixtureAudio()
      const seen: Array<string> = []
      const kernel = yield* makeKernel([
        voicePlugin({
          config: { baseUrl: `${server.url}/v1`, model: 'test-transcribe', apiKey: 'secret:TEST_KEY' },
          resolveSecret: ref =>
            Effect.sync(() => {
              seen.push(ref)
              return Redacted.make('sk-test')
            }),
        }),
      ])
      const result = yield* kernel.invoke(voiceTranscribe, { path: file, mime: 'audio/wav', language: 'en' })
      assert.strictEqual(result.text, 'dictated words')
      assert.deepStrictEqual(seen, ['secret:TEST_KEY'])
      const requests = yield* Ref.get(server.received)
      assert.strictEqual(requests.length, 1)
      const request = requests[0]
      assert.strictEqual(request?.method, 'POST')
      assert.strictEqual(request?.path, '/v1/audio/transcriptions')
      assert.strictEqual(request?.authorization, 'Bearer sk-test')
      const body = request?.body ?? ''
      assert.include(body, 'name="file"')
      assert.include(body, 'filename="audio.wav"')
      assert.include(body, 'Content-Type: audio/wav')
      assert.include(body, 'name="model"')
      assert.include(body, 'test-transcribe')
      assert.include(body, 'name="language"')
      assert.include(body, 'name="response_format"')
      assert.include(body, 'json')
      assert.include(body, 'hello-voice-fixture')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provide(FetchHttpClient.layer)),
  )

  it.live('accepts base64 bytes, uses the default secret reference, and never puts the key in an error', () =>
    Effect.gen(function* () {
      const server = yield* transcriptionServer({ status: 401 })
      const seen: Array<string> = []
      const kernel = yield* makeKernel([
        voicePlugin({
          config: { baseUrl: `${server.url}/v1` },
          resolveSecret: ref =>
            Effect.sync(() => {
              seen.push(ref)
              return Redacted.make('sk-default')
            }),
        }),
      ])
      const failed = yield* failureOf(kernel.invoke(voiceTranscribe, { base64: audioBase64, mime: 'audio/wav' }))
      assert.include(failed.message, 'refused the credentials')
      assert.include(failed.hint, 'voice.apiKey')
      assert.include(failed.hint, 'notre secrets set OPENAI_API_KEY')
      assert.notInclude(failed.message, 'sk-default')
      assert.notInclude(failed.hint, 'sk-default')
      assert.deepStrictEqual(seen, ['secret:OPENAI_API_KEY'])
      const requests = yield* Ref.get(server.received)
      assert.strictEqual(requests[0]?.authorization, 'Bearer sk-default')
      assert.include(requests[0]?.body ?? '', 'hello-voice-fixture')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provide(FetchHttpClient.layer)),
  )

  it.live('names the next step for a missing key, an unreadable file, invalid base64 and an unexpected answer', () =>
    Effect.gen(function* () {
      const server = yield* transcriptionServer()
      const missingKey = yield* makeKernel([
        voicePlugin({
          config: { baseUrl: `${server.url}/v1`, apiKey: 'secret:MISSING_KEY' },
          resolveSecret: () =>
            Effect.fail({
              _tag: 'SecretNotFound',
              message: 'secret:MISSING_KEY is not set',
              hint: 'Export NOTRECODE_SECRET_MISSING_KEY or run notre secrets set MISSING_KEY.',
            }),
        }),
      ])
      const keyFailure = yield* failureOf(missingKey.invoke(voiceTranscribe, { base64: audioBase64, mime: 'audio/wav' }))
      assert.include(keyFailure.message, 'secret:MISSING_KEY')
      assert.include(keyFailure.hint, 'NOTRECODE_SECRET_MISSING_KEY')

      const kernel = yield* makeKernel([voicePlugin({ config: { baseUrl: `${server.url}/v1` }, resolveSecret: () => Effect.succeed(Redacted.make('ks')) })])
      const missingFile = yield* failureOf(kernel.invoke(voiceTranscribe, { path: '/nonexistent/voice-clip.wav', mime: 'audio/wav' }))
      assert.include(missingFile.message, '/nonexistent/voice-clip.wav')
      assert.include(missingFile.hint, 'exists')
      const badBase64 = yield* failureOf(kernel.invoke(voiceTranscribe, { base64: '*** not base64 ***', mime: 'audio/wav' }))
      assert.include(badBase64.message, 'base64')
      assert.include(badBase64.hint, 'path')

      const weirdUrl = yield* plainServer({ not_text: 1 })
      const weirdKernel = yield* makeKernel([voicePlugin({ config: { baseUrl: `${weirdUrl}/v1` }, resolveSecret: () => Effect.succeed(Redacted.make('k')) })])
      const weirdFailure = yield* failureOf(weirdKernel.invoke(voiceTranscribe, { base64: audioBase64, mime: 'audio/wav' }))
      assert.include(weirdFailure.message, 'unexpected answer')
      assert.include(weirdFailure.hint, '{"text"')
      assert.strictEqual((yield* Ref.get(server.received)).length, 0, 'failed input checks never reach the provider')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provide(FetchHttpClient.layer)),
  )

  it.live('another plugin replaces the default backend with its own contribution', () =>
    Effect.gen(function* () {
      const replacement = definePlugin({
        id: 'local-whisper',
        version: '1.0.0',
        operations: [],
        setup: Effect.succeed([
          contribute(voiceTranscribe).impl({
            name: 'local-whisper',
            strength: 'normal',
            run: () => Effect.succeed({ text: 'transcribed locally' }),
          }),
        ]),
      })
      const kernel = yield* makeKernel([
        voicePlugin({ config: { baseUrl: 'http://127.0.0.1:1/v1' }, resolveSecret: () => Effect.succeed(Redacted.make('unused')) }),
        replacement,
      ])
      const result = yield* kernel.invoke(voiceTranscribe, { base64: audioBase64, mime: 'audio/wav' })
      assert.strictEqual(result.text, 'transcribed locally')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provide(FetchHttpClient.layer)),
  )

  it.effect('declares voice.transcribe as the dictation backend the terminal reads from ui.contributions', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([uiHostPlugin(), voicePlugin({ resolveSecret: () => Effect.succeed(Redacted.make('unused')) })])
      const entries = yield* kernel.invoke(uiContributions, {})
      assert.deepStrictEqual(
        entries.filter(entry => entry._tag === 'Dictation'),
        [{ _tag: 'Dictation', plugin: 'voice', id: 'voice.dictation', operation: 'voice.transcribe' }],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provide(FetchHttpClient.layer)),
  )
})
