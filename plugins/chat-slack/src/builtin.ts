import { chatPlatforms } from '@notrecode/chat-bridge/contracts'
import { Effect, Schema } from 'effect'

/**
 * The `chat-slack` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * It loads no plugin of its own: it offers Slack to the chat bridge (`chatPlatforms`, multiplayer M57, D140 PROPOSED),
 * which reads offers whether this entry is on or off, so the bridge names no platform package. The adapter and the fetch
 * client load on the bridge's first use.
 */
export const chatSlackBuiltin = {
  id: 'chat-slack',
  description: 'Slack as a chat-bridge platform: mirrors threads in the configured channel, heard through the Events API or a routing server’s relay.',
  enabledByDefault: false,
  config: Schema.Struct({}),
  manifest: {
    tags: ['collaboration', 'integrations'] as const,
    area: 'general' as const,
    name: 'Slack',
  },
  offers: async () => [
    chatPlatforms.offer({
      platform: 'slack',
      make: input =>
        Effect.flatMap(
          Effect.promise(() => Promise.all([import('./adapter.ts'), import('effect/http/FetchHttpClient')])),
          ([adapter, fetchClient]) => adapter.slackAdapter(input).pipe(Effect.provide(fetchClient.layer)),
        ),
    }),
  ],
  load: async () => [],
}
