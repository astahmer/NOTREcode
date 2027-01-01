import { secretReferenceFormat } from '@notrecode/runtime-contracts/secret-reference'
import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'

/** Default transcription endpoint: OpenAI's official audio transcriptions API. */
export const defaultBaseUrl = 'https://api.openai.com/v1'
/** Default transcription model: OpenAI's fast speech-to-text model. */
export const defaultModel = 'gpt-4o-mini-transcribe'
/** Default key reference; the value lives in the environment or home secrets store, never in configuration. */
export const defaultApiKey = 'secret:OPENAI_API_KEY'
const defaultLanguageHint = 'ISO-639-1 language hint such as "en" or "fr"; omitted lets the provider detect it.'

const SecretRef = Schema.String.check(
  Schema.isPattern(/^secret:[\w.-]+$/u, { message: 'an API key is a secret reference such as secret:OPENAI_API_KEY, never the key itself' }),
).annotate({ format: secretReferenceFormat, [settingKindKey]: 'secret' })

const Endpoint = Schema.String.check(Schema.isPattern(/^https?:\/\//u, { message: 'an endpoint is an http(s) URL' }))

/**
 * `voice` plugin configuration (`voice.*` settings). `voice.enabled` is the plugin switch itself and is false by
 * default, because transcription sends the recording to a provider and spends its quota.
 */
export const VoiceConfig = Schema.Struct({
  baseUrl: Schema.optionalKey(Endpoint).annotate({
    description: `Base URL of an OpenAI-compatible transcription API; reads /audio/transcriptions under it. Default ${defaultBaseUrl}.`,
    default: defaultBaseUrl,
  }),
  model: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: `Transcription model sent as the multipart "model" field. Default ${defaultModel}.`,
    default: defaultModel,
  }),
  apiKey: Schema.optionalKey(SecretRef).annotate({
    description: `API key as a secret:ALIAS reference, never the key itself. Default ${defaultApiKey}.`,
    default: defaultApiKey,
  }),
  language: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: defaultLanguageHint }),
})
export type VoiceConfig = typeof VoiceConfig.Type
