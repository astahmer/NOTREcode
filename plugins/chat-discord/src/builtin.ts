import { chatPlatforms } from '@notrecode/chat-bridge/contracts'
import { Effect, Schema } from 'effect'

/**
 * The `chat-discord` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * It loads no plugin of its own: it offers Discord to the chat bridge (`chatPlatforms`), which reads offers whether this entry
 * is on or off, so the bridge names no platform package. The adapter and the fetch client load on the bridge's first use.
 */
export const chatDiscordBuiltin = {
  id: 'chat-discord',
  description: 'Discord as a chat-bridge platform: mirrors open public threads in the configured channel, over the Gateway or the Cloudflare relay.',
  enabledByDefault: false,
  config: Schema.Struct({}),
  manifest: {
    tags: ['collaboration', 'integrations'] as const,
    area: 'general' as const,
    name: 'Discord',
  },
  offers: async () => [
    chatPlatforms.offer({
      platform: 'discord',
      make: input =>
        Effect.flatMap(
          Effect.promise(() => Promise.all([import('./adapter.ts'), import('effect/http/FetchHttpClient')])),
          ([adapter, fetchClient]) => adapter.discordAdapter(input).pipe(Effect.provide(fetchClient.layer)),
        ),
    }),
  ],
  load: async () => [],
}
