import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { contributeUi, type UiContribution } from '@notrecode/runtime-contracts/ui'
import { Effect, FileSystem, Layer, Option, Schema } from 'effect'
import type { Redacted } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'
import { VoiceConfig } from './config.ts'
import { voiceTranscribe } from './contracts.ts'
import { voiceExposureEntries } from './exposures.ts'
import { transcribe } from './transcribe.ts'

interface VoiceOptions {
  readonly config?: VoiceConfig | undefined
  /** Resolves `secret:ALIAS` API keys server-side; the runtime's `Secrets` service answers when omitted. Tests pass one. */
  readonly resolveSecret?: ((ref: string) => Effect.Effect<Redacted.Redacted<string>, unknown>) | undefined
  /** HTTP client for the transcription endpoint; default `FetchHttpClient.layer`. */
  readonly http?: Layer.Layer<HttpClient.HttpClient> | undefined
}
type ResolveSecret = (ref: string) => Effect.Effect<Redacted.Redacted<string>, unknown>

/**
 * What the terminal's `/voice` reads to find its backend: the operation that turns a recording into text. The terminal
 * never names it, and it is listed only while this plugin is on (`voice.enabled`), so another plugin can declare its own.
 */
const dictation = {
  _tag: 'Dictation',
  plugin: 'voice',
  id: 'voice.dictation',
  operation: voiceTranscribe.id,
} satisfies UiContribution

/**
 * `voice.transcribe`: an OpenAI-compatible `/audio/transcriptions` backend contributed as the default `impl`, so another
 * plugin can replace it with its own contribution. Off unless the runtime enables `voice`, and its key is a `secret:` ref.
 */
export const voicePlugin = (options: VoiceOptions = {}) =>
  definePlugin({
    id: 'voice',
    version: '0.1.0',
    operations: [voiceTranscribe],
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(VoiceConfig)(options.config ?? {})
      const fs = yield* FileSystem.FileSystem
      const secrets = Option.getOrUndefined(yield* Effect.serviceOption(Secrets))
      const resolveSecret: ResolveSecret | undefined = options.resolveSecret ?? (secrets === undefined ? undefined : ref => secrets.resolve(ref))
      const context = yield* Layer.build(options.http ?? FetchHttpClient.layer)
      const http = yield* HttpClient.HttpClient.pipe(Effect.provideContext(context))

      return [
        contribute(voiceTranscribe).impl({
          name: 'openai-transcription',
          strength: 'default',
          run: input =>
            transcribe({ config: settings, ...(resolveSecret === undefined ? {} : { resolveSecret }), http }, input).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
            ),
        }),
        whenLoaded(exposeTools({ name: 'voice', entries: voiceExposureEntries })),
        contributeUi({ plugin: 'voice', entries: [dictation] }),
      ]
    }),
  })
