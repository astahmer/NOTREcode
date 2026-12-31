import { VoiceConfig } from './config.ts'

/**
 * The `voice` built-in entry, as data (the runtime builds the registry entry from it). Off by default: transcribing
 * sends a recording to a provider and spends its quota, so nothing runs until `voice.enabled` is turned on (the
 * NOTREcodex pack turns it on, or a person sets it) and `/voice` is used.
 */
export const voiceBuiltin = {
  id: 'voice',
  description:
    'Voice dictation: `voice.transcribe` sends a recording (a file path or base64 audio) to an OpenAI-compatible /audio/transcriptions endpoint, with the API key kept as a `secret:ALIAS` reference, and returns the text. `/voice` in the TUI toggles recording with arecord, sox or ffmpeg and inserts the transcript into the composer without sending it. Off by default: it spends the provider’s quota.',
  enabledByDefault: false,
  config: VoiceConfig,
  manifest: {
    tags: ['integrations'] as const,
    area: 'general' as const,
    name: 'Voice',
    capabilities: {
      operations: ['voice.transcribe'],
      permissions: ['net', 'fs', 'secrets'] as const,
      access: { net: true, secrets: ['OPENAI_API_KEY'] },
    },
  },
  load: async (config: VoiceConfig) => {
    const { voicePlugin } = await import('./plugin.ts')
    return [voicePlugin({ config })]
  },
}
