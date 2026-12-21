# @notrecode/chat-discord

Discord as a chat-bridge platform: the `chat-discord` built-in offers the bridge's `chatPlatforms` contribution point a
Discord adapter (REST client, Gateway connection, Cloudflare relay). It loads no plugin of its own; the adapter and the
fetch client load on the bridge's first use. Settings live under `chat-bridge.*`.
