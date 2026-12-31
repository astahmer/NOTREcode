import { Base64 } from 'effect/encoding'
import { Effect, FileSystem, Option, Redacted, Result, Schema } from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'
import { defaultApiKey, defaultBaseUrl, defaultModel, type VoiceConfig } from './config.ts'
import { VoiceTranscribeFailed, type VoiceMime, type VoiceTranscribeInput } from './contracts.ts'

/** One recording is bounded so a mis-set path cannot upload a huge file; 25 MB is well over ten minutes of speech. */
const maxAudioBytes = 25_000_000

const mimeExtension = {
  'audio/wav': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
} satisfies Record<VoiceMime, string>

const ErrorDetail = Schema.Struct({ message: Schema.optionalKey(Schema.String), hint: Schema.optionalKey(Schema.String) })
const AnswerJson = Schema.fromJsonString(Schema.Struct({ text: Schema.String }))

const failureOf = (error: unknown) => Option.getOrUndefined(Schema.decodeUnknownOption(ErrorDetail)(error))

const reasonOf = (error: unknown): string => failureOf(error)?.message ?? (error instanceof Error ? error.message : String(error))

const hintOf = (error: unknown, fallback: string): string => failureOf(error)?.hint ?? fallback

const fail = (message: string, hint: string) => Effect.fail(new VoiceTranscribeFailed({ message, hint }))

const readAudio = Effect.fn('voice read audio')(function* (input: VoiceTranscribeInput) {
  if (input.path !== undefined) {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.readFile(input.path).pipe(
      Effect.mapError(
        cause =>
          new VoiceTranscribeFailed({
            message: `could not read the audio file ${input.path}: ${reasonOf(cause)}`,
            hint: `Check that ${input.path} exists and is readable on the machine that runs voice.transcribe (the server for a remote TUI), then retry.`,
          }),
      ),
    )
  }
  const decoded = Base64.decode(input.base64 ?? '')
  if (Result.isFailure(decoded)) {
    return yield* fail(
      'the audio bytes are not valid base64',
      'Pass standard padded base64 without a data: prefix, or pass `path` to a file on the server instead.',
    )
  }

  return decoded.success
})

const secretOf = (config: VoiceConfig) => config.apiKey ?? defaultApiKey

const readKey = (options: { readonly resolveSecret?: ((ref: string) => Effect.Effect<Redacted.Redacted<string>, unknown>) | undefined }) => (ref: string) => {
  if (options.resolveSecret === undefined) {
    return Effect.fail(
      new VoiceTranscribeFailed({
        message: `${ref} could not be resolved: this runtime resolves no secrets`,
        hint: `Run voice.transcribe inside the NOTREcode runtime, or export NOTRECODE_SECRET_${ref.slice('secret:'.length).toUpperCase()} for the process.`,
      }),
    )
  }
  return options.resolveSecret(ref).pipe(
    Effect.mapError(
      error =>
        new VoiceTranscribeFailed({
          message: `the transcription key ${ref} could not be read: ${reasonOf(error)}`,
          hint: hintOf(
            error,
            `Set it with \`notre secrets set ${ref.slice('secret:'.length)}\` or export NOTRECODE_SECRET_${ref.slice('secret:'.length).toUpperCase()}, then retry.`,
          ),
        }),
    ),
  )
}

const responseFailure = (status: number, body: string, baseUrl: string, model: string) => {
  const detail = body.trim().slice(0, 200)
  if (status === 401 || status === 403) {
    return new VoiceTranscribeFailed({
      message: `the transcription provider refused the credentials (HTTP ${status})`,
      hint: 'Check that `voice.apiKey` names a secret:ALIAS holding a key for this provider (`notre secrets set OPENAI_API_KEY` sets the default), then retry.',
    })
  }
  if (status === 404) {
    return new VoiceTranscribeFailed({
      message: `the transcription endpoint answered HTTP 404 at ${baseUrl}`,
      hint: `Check \`voice.baseUrl\` (${baseUrl}): an OpenAI-compatible API serves /audio/transcriptions under it, such as ${defaultBaseUrl}.`,
    })
  }
  if (status === 413) {
    return new VoiceTranscribeFailed({
      message: 'the transcription provider refused the recording as too large (HTTP 413)',
      hint: 'Record a shorter clip (under 25 MB) or check the provider’s audio size limit, then retry.',
    })
  }
  if (status === 429) {
    return new VoiceTranscribeFailed({
      message: 'the transcription provider rate-limited the request (HTTP 429)',
      hint: 'Wait for the provider’s limit to reset, or check the plan and quota of the account behind `voice.apiKey`, then retry.',
    })
  }
  return new VoiceTranscribeFailed({
    message: `the transcription provider answered HTTP ${status}${detail === '' ? '' : `: ${detail}`}`,
    hint: `Check \`voice.baseUrl\` (${baseUrl}), \`voice.model\` (${model}) and the provider’s status page, then retry.`,
  })
}

interface TranscribeOptions {
  readonly config: VoiceConfig
  readonly resolveSecret?: ((ref: string) => Effect.Effect<Redacted.Redacted<string>, unknown>) | undefined
  readonly http: HttpClient.HttpClient
}

/**
 * One transcription: read the audio, resolve the API key reference, post multipart to `/audio/transcriptions` and
 * decode `{ text }`. One span per call, counts only (`voice.audio_bytes`), never the audio, the API key or the text.
 */
export const transcribe = Effect.fn('voice transcribe')(function* (options: TranscribeOptions, input: VoiceTranscribeInput) {
  const bytes = yield* readAudio(input)
  yield* Effect.annotateCurrentSpan({ 'voice.audio_bytes': bytes.length })
  if (bytes.length === 0) return yield* fail('the recording is empty', 'Record some speech, or pass a non-empty audio file, then retry.')
  if (bytes.length > maxAudioBytes) {
    return yield* fail(`the recording is ${bytes.length} bytes, over the ${maxAudioBytes} byte limit`, 'Record a shorter clip under 25 MB, then retry.')
  }
  const baseUrl = options.config.baseUrl ?? defaultBaseUrl
  const model = options.config.model ?? defaultModel
  const language = input.language ?? options.config.language
  const ref = secretOf(options.config)
  const key = yield* readKey(options)(ref)
  const form = new FormData()
  form.append('file', new Blob([new Uint8Array(bytes)], { type: input.mime }), `audio.${mimeExtension[input.mime]}`)
  form.append('model', model)
  if (language !== undefined) form.append('language', language)
  form.append('response_format', 'json')
  const request = HttpClientRequest.post(`${baseUrl.replace(/\/+$/u, '')}/audio/transcriptions`).pipe(
    HttpClientRequest.bearerToken(Redacted.value(key)),
    HttpClientRequest.bodyFormData(form),
  )
  const response = yield* options.http.execute(request).pipe(
    Effect.mapError(
      cause =>
        new VoiceTranscribeFailed({
          message: `the transcription provider at ${baseUrl} could not be reached: ${reasonOf(cause)}`,
          hint: `Check that \`voice.baseUrl\` is an OpenAI-compatible base URL (default ${defaultBaseUrl}) and that this machine can reach it, then retry.`,
        }),
    ),
  )
  const body = yield* response.text.pipe(
    Effect.mapError(
      cause =>
        new VoiceTranscribeFailed({
          message: `the transcription provider at ${baseUrl} closed without a readable answer: ${reasonOf(cause)}`,
          hint: 'Retry once; if it persists, check the provider’s status page and `voice.baseUrl`.',
        }),
    ),
  )
  if (response.status < 200 || response.status >= 300) return yield* Effect.fail(responseFailure(response.status, body, baseUrl, model))
  const decoded = yield* Schema.decodeUnknownEffect(AnswerJson)(body).pipe(
    Effect.mapError(
      () =>
        new VoiceTranscribeFailed({
          message: 'the transcription provider returned an unexpected answer',
          hint: `Check \`voice.model\` (${model}) and \`voice.baseUrl\` (${baseUrl}): an OpenAI-compatible /audio/transcriptions endpoint answers {"text": "…"}.`,
        }),
    ),
  )

  return { text: decoded.text }
})
