import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/** Audio containers the transcription endpoint accepts; `mime` chooses the multipart filename extension. */
export const VoiceMime = Schema.Literals(['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/webm', 'audio/ogg', 'audio/flac'])
export type VoiceMime = typeof VoiceMime.Type

/** The recording to transcribe: a path on the server, or its bytes as base64 over a remote connection, never both. */
export const VoiceTranscribeInput = Schema.Struct({
  path: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description: 'Path to an audio file on the machine that runs voice.transcribe (the server for a remote TUI).',
    }),
  ),
  base64: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description: 'The audio bytes as standard base64 without a data: prefix, for a caller that holds the recording.',
    }),
  ),
  mime: VoiceMime.annotate({ description: 'The audio container type, which also names the multipart filename extension.' }),
  language: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description: 'ISO-639-1 language hint such as "en" or "fr"; omitted lets the provider detect it.',
    }),
  ),
}).check(
  Schema.makeFilter(input =>
    (input.path === undefined) === (input.base64 === undefined) ? 'give exactly one of path or base64: a file on the server, or the audio bytes' : undefined,
  ),
)
export type VoiceTranscribeInput = typeof VoiceTranscribeInput.Type

/** The transcript of one recording. */
const VoiceTranscription = Schema.Struct({
  text: Schema.String.annotate({ description: 'The transcribed speech, as the provider returned it.' }),
})

/** Every failure names what went wrong and the one next step; audio and its transcript never appear in an error. */
export class VoiceTranscribeFailed extends Schema.TaggedError<VoiceTranscribeFailed>()('VoiceTranscribeFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const voiceTranscribe = defineOperation({
  id: 'voice.transcribe',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Transcribe a recording of speech into text with the configured transcription provider: an OpenAI-compatible /audio/transcriptions endpoint (default OpenAI, model gpt-4o-mini-transcribe, key `voice.apiKey` as a secret:ALIAS such as secret:OPENAI_API_KEY). Give `path` (read on the server) or `base64` plus `mime`. Sends the audio to that provider and spends its quota; returns the text only. The provider’s implementation is a contribution another plugin may replace.',
  input: VoiceTranscribeInput,
  output: VoiceTranscription,
  error: VoiceTranscribeFailed,
})

